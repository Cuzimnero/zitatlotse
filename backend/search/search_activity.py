"""Bounded live operation events. Never store model reasoning or raw responses."""
import copy
import re
import threading
import time
import uuid

import diagnostics
from providers.search_usage import track_model_usage
from providers.chatgpt_auth import ChatGPTPlanError
from retrieval.search_scope import SearchExpired


class SearchCancelled(Exception):
    pass


EVENT_TYPES = {"started", "model_call", "tool_call", "search_started", "search_results",
               "tool_result", "cache_reused", "retry", "tool_rejected", "fallback",
               "mode_selected", "routing_fallback",
               "review_started", "review_batch", "review_batch_complete", "review_rate_limited",
               "screen_batch", "screen_started", "screen_complete", "screen_fallback", "plan_reused",
               "detail_started", "review_cached", "review_complete", "complete", "failed"}


def retrieve_page(engine, data, progress=None):
    """Measure the first local retrieval response for each submitted query."""
    if data.get("search_id"):
        return engine.search_page(data)
    started = time.perf_counter()
    page = engine.search_page(data)
    elapsed_ms = (time.perf_counter() - started) * 1000
    if progress is not None:
        progress(retrieval_ms=elapsed_ms)
        return page
    return {**page, "rag_timing": {"requests": 1, "average_ms": round(elapsed_ms, 2)}}


class SearchJobs:
    def __init__(self, prefix="chat"):
        self.prefix = prefix
        self.jobs = {}
        self.lock = threading.RLock()

    def running(self):
        with self.lock:
            return any(job["state"] == "running" for job in self.jobs.values())

    def _event(self, job, event):
        if not isinstance(event, dict) or event.get("type") not in EVENT_TYPES:
            return
        clean = {"type": event["type"], "sequence": job["sequence"] + 1,
                 "elapsed": round(time.monotonic() - job["started"], 1)}
        for field in ("query", "language", "tool", "purpose", "reason"):
            if isinstance(event.get(field), str):
                clean[field] = event[field][:500 if field == "query" else 64]
        for field in ("round", "step", "count", "completed", "total", "retry_after"):
            if type(event.get(field)) is int and event[field] >= 0:
                clean[field] = event[field]
        job["sequence"] = clean["sequence"]
        job["activity"].append(clean)
        del job["activity"][:-256]

    def start(self, data, runner):
        library_id = int(data["library_id"])
        if not str(data.get("message", "")).strip():
            raise ValueError("Suchfrage fehlt")
        with self.lock:
            now = time.monotonic()
            self.jobs = {key: job for key, job in self.jobs.items()
                         if job["state"] == "running" or now - job["touched"] < 900}
            if sum(job["state"] == "running" for job in self.jobs.values()) >= 4:
                raise ValueError("Bitte laufende Suche abwarten")
            while len(self.jobs) >= 8:
                finished = [key for key, job in self.jobs.items() if job["state"] != "running"]
                del self.jobs[min(finished, key=lambda key: self.jobs[key]["touched"])]
            token = self.prefix + "-" + uuid.uuid4().hex
            job = {"library_id": library_id, "collection_id": data.get("collection_id", 0),
                   "state": "running", "phase": "searching", "completed": 0, "total": 0,
                   "started": now, "touched": now, "activity": [], "sequence": 0, "rag_timing": None, "api_timing": None,
                   "usage": {"input_tokens": 0, "output_tokens": 0, "calls": 0, "reported_calls": 0}}
            self.jobs[token] = job
            self._event(job, {"type": "started"})
            diagnostics.event("job_started", job=token)
            threading.Thread(target=self._run, args=(token, runner, data.get("collect_statistics") is True), daemon=True).start()
            return {"job_id": token}

    def _run(self, token, runner, collect_statistics=False):
        retrieval_total = 0.0
        retrieval_count = 0
        api_total = 0.0
        api_count = 0

        def progress(**changes):
            nonlocal retrieval_total, retrieval_count
            with self.lock:
                job = self.jobs[token]
                if job["state"] == "cancelled":
                    raise SearchCancelled("Suche wurde zurückgesetzt")
                self._event(job, changes.get("event"))
                if "preview" in changes:
                    job["preview"] = changes["preview"][:1600]
                if "retrieval_ms" in changes:
                    retrieval_total += changes["retrieval_ms"]
                    retrieval_count += 1
                    job["rag_timing"] = {"requests": retrieval_count,
                                         "average_ms": round(retrieval_total / retrieval_count, 2)}
                for field in ("phase", "completed", "total", "mode", "review_batches"):
                    if field in changes:
                        job[field] = changes[field]

        def record_usage(counts, api_ms):
            nonlocal api_total, api_count
            with self.lock:
                job = self.jobs.get(token)
                if not job or job["state"] != "running":
                    return
                usage = job["usage"]
                if api_ms is not None:
                    api_total += api_ms
                    api_count += 1
                    job["api_timing"] = {"requests": api_count, "average_ms": round(api_total / api_count, 2)}
                usage["calls"] += 1
                if counts is not None:
                    usage["input_tokens"] += counts[0]
                    usage["output_tokens"] += counts[1]
                    usage["reported_calls"] += 1

        def record_model(provider, model, counts):
            with self.lock:
                job = self.jobs.get(token)
                if not job or job["state"] != "running":
                    return
                model = model if re.fullmatch(r"[a-zA-Z0-9_./:+-]{1,160}", model) else ""
                models = job["usage"].setdefault("models", {})
                group = models.setdefault(f"{provider}:{model}", {"provider": provider, "model": model,
                    "input_tokens": 0, "output_tokens": 0, "calls": 0, "reported_calls": 0})
                group["calls"] += 1
                if counts is not None:
                    group["input_tokens"] += counts[0]
                    group["output_tokens"] += counts[1]
                    group["reported_calls"] += 1

        try:
            with diagnostics.trace(token), diagnostics.stage("search_job"), track_model_usage(
                    record_usage, per_model=record_model if collect_statistics else None):
                result = runner(progress)
            with self.lock:
                job = self.jobs[token]
                if job["state"] != "cancelled":
                    job.pop("preview", None)
                    self._event(job, {"type":"complete", "reason":result.get("stop_reason"),
                                      "count":result.get("total_results", len(result.get("results", [])))})
                    result = {**result, "activity": copy.deepcopy(job["activity"]), "usage": copy.deepcopy(job["usage"]),
                              "rag_timing": job["rag_timing"], "api_timing": job["api_timing"]}
                    job.update(state="complete", result=result, touched=time.monotonic())
        except Exception as exc:
            with self.lock:
                job = self.jobs[token]
                if job["state"] != "cancelled":
                    job.pop("preview", None)
                    self._event(job, {"type": "failed"})
                    job.update(state="failed", error=str(exc), touched=time.monotonic())
                    if isinstance(exc, ChatGPTPlanError):
                        job["error_code"] = exc.code

    def status(self, data, cancel=False):
        with self.lock:
            job = self.jobs.get(str(data.get("job_id", "")))
            if (not job or job["library_id"] != int(data["library_id"]) or
                    ("collection_id" in data and job["collection_id"] != data["collection_id"])):
                raise SearchExpired()
            job["touched"] = time.monotonic()
            if cancel and job["state"] == "running":
                job.pop("preview", None)
                job["state"] = "cancelled"
            return copy.deepcopy({key: value for key, value in job.items()
                                  if key not in {"library_id", "collection_id", "started", "touched", "sequence"}})
