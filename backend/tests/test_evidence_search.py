from io import BytesIO
import json
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from search import evidence_search as evidence
from search import agent_search as agent
from providers.search_usage import ModelRateLimited, read_model_response, track_model_usage


def hit(number, library=7):
    return {"library_id":library, "id":number, "attachment_key":"PDF" + str(number), "item_key":"P",
            "title":"Study " + str(number), "page":number, "quote":"Original passage " + str(number),
            "position":{"pageIndex":number - 1, "rects":[[1,2,3,4]]}}


class EvidenceTest(unittest.TestCase):
    settings = {"provider":"ollama", "agentic_enabled":False}
    data = {"library_id":7, "message":"Model overfits.", "ui_lang":"de"}

    def test_all_pages_all_batches_dedup_and_sixty_forty(self):
        pages = [{"results":[hit(i) for i in range(1, 9)], "search_id":"s", "has_more":True, "next_offset":8},
                 {"results":[hit(8), hit(9), hit(10), hit(11)], "search_id":"s", "has_more":False, "next_offset":12}]
        engine = SimpleNamespace(languages=Mock(return_value={"en":1}), search_page=Mock(side_effect=pages))
        def llm(prompt, _):
            if "Passages: " not in prompt: return '{"queries":{"en":"overfitting generalization"}}'
            sources = json.loads(prompt.split("\nPassages: ", 1)[1])
            return json.dumps({"assessments":[{"ref":s["ref"], "stance":"pro" if s["ref"] <= 6 else
                "contra" if s["ref"] <= 10 else "neutral", "point":"Finding", "reason":"Reason"} for s in sources]})
        llm = Mock(side_effect=llm)
        result = evidence.evidence_search(self.data, engine, {**self.settings,"search_mode":"fast"}, lambda _:"", llm)
        self.assertEqual(result["evidence"], {"pro":6, "contra":4, "neutral":1, "total":11, "found":11,
                                              "pro_percent":60., "contra_percent":40.})
        self.assertEqual(llm.call_count, 3)
        self.assertEqual(len(result["selected_results"]), 10)
        self.assertEqual(result["results"][8]["quote"], "Original passage 9")
        self.assertEqual(engine.search_page.call_args.args[0]["offset"], 8)
        self.assertEqual(engine.search_page.call_args_list[0].args[0]["search_mode"], "fast")
        self.assertTrue(all(h["library_id"] == 7 for h in result["results"]))

    def test_evidence_manual_language_ignores_other_language_queries(self):
        engine = SimpleNamespace(languages=Mock(return_value={"en":1, "de":1}), search_page=Mock(return_value={
            "results":[hit(1)], "has_more":False}))
        llm = Mock(side_effect=['{"queries":{"en":["overfitting evidence"],"de":["Überanpassung"]}}',
            '{"assessments":[{"ref":1,"stance":"pro","reason":"Direct evidence"}]}'])
        result = evidence.evidence_search({**self.data, "search_language":"en"}, engine,
            self.settings, lambda _:"", llm)
        engine.search_page.assert_called_once()
        self.assertEqual(engine.search_page.call_args.args[0]["query"], "overfitting evidence")
        self.assertEqual(list(result["queries"].values()), ["overfitting evidence"])

    def test_neutral_only_has_no_percentage_and_no_selected_quotes(self):
        engine = SimpleNamespace(languages=Mock(return_value={"en":1}), search_page=Mock(return_value={
            "results":[hit(1)], "has_more":False}))
        llm = Mock(side_effect=['{"queries":{}}', '{"assessments":[{"ref":1,"stance":"neutral"}]}'])
        result = evidence.evidence_search(self.data, engine, self.settings, lambda _:"", llm)
        self.assertIsNone(result["evidence"]["pro_percent"])
        self.assertEqual(result["selected_results"], [])
        self.assertEqual(result["results"][0]["quote"], hit(1)["quote"])
        self.assertEqual(result["results"][0]["reason"], "")
        self.assertIn("Keine ausreichend", result["reply"])
        self.assertIn('return only ref and stance', llm.call_args.args[0])

    def test_invalid_refs_or_incomplete_review_fail_instead_of_false_balance(self):
        for answer in ('{"assessments":[]}', '{"assessments":[{"ref":99,"stance":"neutral"}]}',
                       '{"assessments":[{"ref":1,"stance":"pro"}]}', '{"assessments":[{"ref":1,"stance":"contra","reason":" "}]}'):
            with self.subTest(answer=answer), self.assertRaises(ValueError):
                evidence.review_evidence("Claim", [{**hit(1), "reference_number":1}], self.settings, "de", lambda *_:answer)

    def test_foreign_library_hits_rejected(self):
        engine = SimpleNamespace(languages=lambda _: {}, search_page=lambda _:{"results":[hit(1, 8)], "has_more":False})
        with self.assertRaisesRegex(ValueError, "Bibliothek"):
            evidence.evidence_search(self.data, engine, self.settings, lambda _:"", Mock(return_value='{"queries":{}}'))

    def test_planner_stops_open_questions_before_retrieval_or_review(self):
        data = {**self.data, "message":"Was ist Knowledge Distillation?"}
        for languages in ({"en":1}, {}):
            with self.subTest(languages=languages):
                engine = SimpleNamespace(languages=lambda _: languages, search_page=Mock())
                llm = Mock(return_value='{"action":"stop_evidence_search","queries":{"en":["distillation"]}}')
                progress = Mock()
                result = evidence.evidence_search(data, engine, self.settings, lambda _:"", llm, progress)
                self.assertEqual(result["stop_reason"], "claim_required")
                self.assertIn("prüfbare Aussage", result["reply"])
                self.assertEqual(result["results"], [])
                self.assertNotIn("evidence", result)
                llm.assert_called_once()
                self.assertIn("stop_evidence_search", llm.call_args.args[0])
                progress.assert_any_call(event={"type":"tool_call","tool":"stop_evidence_search"})
                engine.search_page.assert_not_called()

    def test_native_stop_tool_takes_precedence_over_a_search_in_the_same_turn(self):
        engine = SimpleNamespace(languages=lambda _: {"en":1}, search_page=Mock())
        settings = {"provider":"deepseek", "model":"deepseek-v4-pro", "agentic_enabled":True}
        calls = [{"id":"search", "type":"function", "function":{
            "name":"search_library", "arguments":'{"query":"distillation"}'}},
            {"id":"stop", "type":"function", "function":{"name":"stop_evidence_search", "arguments":"{}"}}]
        reply = {"choices":[{"message":{"role":"assistant", "tool_calls":calls}, "finish_reason":"tool_calls"}]}
        llm = Mock()
        with patch.object(agent, "read_model_response", return_value=reply) as send:
            result = evidence.evidence_search({**self.data,"message":"What is knowledge distillation?","ui_lang":"en"},
                engine, settings, lambda _:"fixture", llm)
        payload = json.loads(send.call_args.args[0].data)
        self.assertEqual([tool["function"]["name"] for tool in payload["tools"]],
                         ["search_library", "stop_evidence_search"])
        self.assertIn("testable proposition", payload["messages"][0]["content"])
        self.assertEqual(result["stop_reason"], "claim_required")
        self.assertIn("testable claim", result["reply"])
        self.assertTrue(result["agentic_used"])
        send.assert_called_once()
        engine.search_page.assert_not_called()
        llm.assert_not_called()

    def test_agent_collects_all_pages_even_when_finish_selects_no_quotes(self):
        def tool(name, arguments): return {"calls":[{"id":"call", "name":name,"arguments":arguments}]}
        engine = SimpleNamespace(languages=lambda _: {"en":1}, search_page=Mock(side_effect=[
            {"results":[hit(1)], "search_id":"s", "next_offset":1, "has_more":True},
            {"results":[hit(2)], "search_id":"s", "next_offset":2, "has_more":False}]))
        settings = {**self.settings,"agentic_enabled":True,"agentic_max_steps":2}
        with patch.object(agent, "call_agent_model", side_effect=[tool("search_library", {"query":"overfitting","language":"en"}),
             tool("finish_search", {"answer":"", "has_evidence":False, "selected_refs":[]})]) as model:
            llm = Mock(return_value='{"assessments":[{"ref":1,"stance":"pro","reason":"Supports"},{"ref":2,"stance":"contra","reason":"Opposes"}]}')
            data = {**self.data, "message":"Was spricht für oder gegen die Aussage, dass Modell X overfittet?"}
            result = evidence.evidence_search(data, engine, settings, lambda _:"", llm)
        self.assertTrue(model.call_args_list[0].kwargs["allow_evidence_stop"])
        self.assertFalse(model.call_args_list[1].kwargs["allow_evidence_stop"])
        self.assertTrue(result["agentic_used"])
        self.assertEqual(result["evidence"]["total"], 2)
        self.assertEqual(result["evidence"]["contra_percent"], 50.)

    def test_jobs_are_library_scoped_and_can_cancel_before_next_batch(self):
        jobs = evidence.EvidenceJobs()
        gate = threading.Event()
        def runner(progress):
            gate.wait(2)
            progress(phase="reviewing", completed=1, total=1)
            return {"test":"result"}
        job = jobs.start(self.data, runner)
        with self.assertRaises(ValueError): jobs.status({"library_id":8, **job})
        self.assertEqual(jobs.status({"library_id":7, **job}, cancel=True)["state"], "cancelled")
        gate.set()
        time.sleep(.02)
        self.assertNotIn("result", jobs.status({"library_id":7, **job}))

    def test_separate_aspect_queries_collect_all_pages_before_next_search(self):
        pages = [{"results":[hit(1)], "search_id":"benefit", "has_more":True, "next_offset":1},
                 {"results":[hit(2)], "search_id":"benefit", "has_more":False},
                 {"results":[hit(2), hit(3)], "search_id":"cost", "has_more":False}]
        engine = SimpleNamespace(languages=lambda _: {"en":1}, search_page=Mock(side_effect=pages))
        def llm(prompt, _):
            if "Passages: " not in prompt:
                return '{"queries":{"en":["patch representation quality","patch computational throughput","extra variant"]}}'
            sources = json.loads(prompt.split("\nPassages: ", 1)[1])
            return json.dumps({"assessments":[{"ref":s["ref"], "stance":"pro" if s["ref"] < 3 else "contra",
                "scope":"aspect", "point":"Measured aspect", "reason":"Overall judgment remains open"} for s in sources]})
        result = evidence.evidence_search(self.data, engine, self.settings, lambda _:"", llm)
        calls = [c.args[0] for c in engine.search_page.call_args_list]
        self.assertEqual([c.get("query") for c in calls], ["patch representation quality", None, "patch computational throughput"])
        self.assertEqual(calls[1]["search_id"], "benefit")
        self.assertTrue(all(c["library_id"] == 7 for c in calls))
        self.assertEqual(calls[0]["retrieval_mode"], "evidence")
        self.assertEqual(result["evidence"]["total"], 3, "Deduplicate shared passages across aspect searches")
        self.assertTrue(all(h["evidence_scope"] == "aspect" for h in result["selected_results"]))

    def test_batch_size_reviews_all_1573_passages_despite_legacy_limit(self):
        passages = [hit(i) for i in range(1, 1574)]

        def page(data):
            offset = data.get("offset", 0)
            end = min(offset + data["limit"], len(passages))
            return {"results":passages[offset:end], "search_id":"s", "has_more":end < len(passages), "next_offset":end}

        for size, expected in ((0, [16] * 98 + [5]), (160, [160] * 9 + [133])):
            with self.subTest(size=size):
                checked = []
                sizes = []
                engine = SimpleNamespace(languages=lambda _: {"en":1}, search_page=Mock(side_effect=page))

                def llm(prompt, options):
                    if "\nPassages: " not in prompt:
                        return '{"queries":{"en":"patch representation evidence"}}'
                    self.assertEqual(options["_purpose"], "evidence_review")
                    sources = json.loads(prompt.split("\nPassages: ", 1)[1])
                    sizes.append(len(sources))
                    checked.extend(source["page"] for source in sources)
                    entries = []
                    for source in sources:
                        stance = {1:"pro", 2:"contra"}.get(source["page"] % 8, "neutral")
                        entry = {"ref":source["ref"], "stance":stance}
                        if stance != "neutral":
                            entry["reason"] = "Controlled finding"
                        entries.append(entry)
                    return json.dumps({"assessments":entries})

                settings = {**self.settings, "provider":"deepseek", "evidence_batch_size":size,
                            "evidence_max_passages":60, "evidence_deepseek_pause":0}
                result = evidence.evidence_search(self.data, engine, settings, lambda _:"", llm)
                self.assertCountEqual(sizes, expected)
                self.assertCountEqual(checked, range(1, 1574))
                self.assertEqual(result["evidence"]["found"], 1573)
                self.assertEqual(result["evidence"]["total"], 1573)
                self.assertEqual(result["evidence"]["pro"], 197)
                self.assertEqual(result["evidence"]["contra"], 197)
                self.assertEqual(result["evidence"]["neutral"], 1179)
                self.assertTrue(all(h["quote"].startswith("Original passage ") for h in result["results"]))

    def test_large_incomplete_batch_splits_and_retains_every_reference(self):
        hits = [{**hit(i), "reference_number":i} for i in range(1, 61)]
        calls = []

        def llm(prompt, _):
            sources = json.loads(prompt.split("\nPassages: ", 1)[1])
            calls.append(len(sources))
            if len(sources) > 30:
                return '{"assessments":[]}'
            return json.dumps({"assessments":[{"ref":source["ref"], "stance":"pro", "reason":"Supports"} for source in sources]})

        settings = {"provider":"deepseek", "model":"deepseek-v4-pro", "latency_optimized":True, "evidence_batch_size":60}
        result = evidence.review_evidence("Claim", hits, settings, "en", llm)
        self.assertEqual(calls, [60, 30, 30])
        self.assertEqual([entry["reference_number"] for entry in result], list(range(1,61)))
        self.assertTrue(all(entry["stance"] == "pro" for entry in result))

    def test_api_review_runs_provider_specific_batches_in_parallel_and_counts_tokens(self):
        for provider, workers, override in (("deepseek", 32, {}), ("deepseek", 128, {"evidence_deepseek_concurrency":128}),
                                            ("openai", 4, {}), ("anthropic", 4, {}), ("ollama", 1, {}),
                                            ("chatgpt", 6, {}), ("chatgpt", 2, {"evidence_chatgpt_concurrency":2}),
                                            ("ollama", 2, {"evidence_ollama_concurrency":2})):
            with self.subTest(provider=provider, workers=workers):
                references = range(1, (workers if workers >= 8 else 2 * workers) + 1)
                hits = [{**hit(i), "reference_number":i} for i in references]
                group = threading.Barrier(workers, timeout=8)
                usage = []
                timings = []
                threads = set()
                progress = []

                def record(tokens, api_ms):
                    usage.append(tokens)
                    timings.append(api_ms)

                def llm(prompt, _):
                    threads.add(threading.get_ident())
                    group.wait()
                    source = json.loads(prompt.split("\nPassages: ", 1)[1])[0]
                    read_model_response("mock", provider, 10)
                    return json.dumps({"assessments":[{"ref":source["ref"], "stance":"pro",
                                                     "reason":"Supports"}]})

                if provider == "ollama":
                    tokens = {"prompt_eval_count":10, "eval_count":2}
                elif provider == "anthropic":
                    tokens = {"usage":{"input_tokens":10, "output_tokens":2}}
                else:
                    tokens = {"usage":{"prompt_tokens":10, "completion_tokens":2}}
                with patch("providers.search_usage.urllib.request.urlopen", side_effect=lambda *_, **__: BytesIO(json.dumps(tokens).encode())), \
                        track_model_usage(record):
                    assessed = evidence.review_evidence("Claim", hits, {"provider":provider, "evidence_batch_size":1,
                        "evidence_deepseek_pause":0, **override},
                        "en", llm, lambda **changes: progress.append(changes["completed"]) if "completed" in changes else None)
                self.assertEqual(len(threads), workers)
                self.assertEqual(usage, [(10, 2)] * len(hits))
                self.assertEqual(len(timings), len(hits))
                if provider == "ollama":
                    self.assertEqual(timings, [None] * len(hits))
                else:
                    self.assertTrue(all(ms is not None and ms >= 0 for ms in timings))
                self.assertEqual(progress, list(range(len(hits) + 1)))
                self.assertEqual([entry["reference_number"] for entry in assessed], list(references))

    def test_cancelled_parallel_review_stops_before_queuing_more_batches(self):
        hits = [{**hit(i), "reference_number":i} for i in range(1, 41)]
        entered = threading.Barrier(33, timeout=3)
        release, finished = threading.Event(), threading.Event()
        calls = []

        def llm(prompt, _):
            source = json.loads(prompt.split("\nPassages: ", 1)[1])[0]
            calls.append(source["ref"])
            entered.wait()
            release.wait(3)
            return json.dumps({"assessments":[{"ref":source["ref"], "stance":"pro", "reason":"Supports"}]})

        def run(progress):
            try:
                return evidence.review_evidence("Claim", hits, {"provider":"deepseek", "evidence_batch_size":1,
                                                "evidence_deepseek_pause":0},
                                                "en", llm, progress)
            finally:
                finished.set()

        jobs = evidence.EvidenceJobs()
        job = {"library_id":7, **jobs.start(self.data, run)}
        try:
            entered.wait()
            status = jobs.status(job)
            self.assertEqual(status["review_batches"], {"completed":0, "total":40})
            self.assertEqual(status["completed"], 0)
            self.assertEqual(sum(event["type"] == "review_batch" for event in status["activity"]), 32)
            self.assertEqual(jobs.status(job, cancel=True)["state"], "cancelled")
        finally:
            release.set()
        self.assertTrue(finished.wait(3))
        self.assertCountEqual(calls, range(1, 33))
        self.assertNotIn("result", jobs.status(job))

    def test_review_retries_a_rate_limited_batch_and_keeps_its_passages(self):
        hits = [{**hit(1), "reference_number":1}]
        llm = Mock(side_effect=[ModelRateLimited("deepseek", 0), ModelRateLimited("deepseek", 0),
                                '{"assessments":[{"ref":1,"stance":"pro","reason":"Supports"}]}'])
        events = []
        with patch.object(evidence, "RATE_LIMIT_BACKOFF", .01):
            result = evidence.review_evidence("Claim", hits, {"provider":"deepseek"}, "en", llm,
                                              lambda **changes: events.append(changes.get("event", {})))
        self.assertEqual(result[0]["reference_number"], 1)
        self.assertEqual(llm.call_count, 3)
        self.assertEqual([event["count"] for event in events if event.get("type") == "review_rate_limited"], [16, 8])
        self.assertEqual(sum(event.get("type") == "review_batch_complete" for event in events), 1)

    def test_deepseek_pauses_before_starting_the_next_request_group(self):
        hits = [{**hit(i), "reference_number":i} for i in range(1, 6)]
        now = 0.0
        started = []
        settings = {"provider":"deepseek", "evidence_batch_size":1, "evidence_deepseek_concurrency":1,
                    "evidence_deepseek_burst_size":2, "evidence_deepseek_pause":1}

        class FakeClockGate(threading.Condition):
            def wait(self, timeout=None):
                nonlocal now
                now += timeout

        def llm(prompt, _):
            source = json.loads(prompt.split("\nPassages: ", 1)[1])[0]
            started.append(now)
            return json.dumps({"assessments":[{"ref":source["ref"], "stance":"neutral"}]})

        with patch.object(evidence, "monotonic", lambda: now), patch.object(evidence, "Condition", FakeClockGate):
            result = evidence.review_evidence("Claim", hits, settings, "en", llm)
        self.assertEqual(started, [0, 0, 1, 1, 2])
        self.assertEqual([entry["reference_number"] for entry in result], list(range(1, 6)))

    def test_deepseek_rate_limit_pauses_other_requests_in_the_same_search(self):
        hits = [{**hit(i), "reference_number":i} for i in range(1, 7)]
        first_group = threading.Barrier(4, timeout=3)
        limited, release, next_call = threading.Event(), threading.Event(), threading.Event()
        finished = threading.Event()
        calls = []

        def llm(prompt, _):
            source = json.loads(prompt.split("\nPassages: ", 1)[1])[0]
            ref = source["ref"]
            calls.append(ref)
            if limited.is_set():
                next_call.set()
            else:
                first_group.wait()
                if ref == 1:
                    raise ModelRateLimited("deepseek", 0)
                release.wait(3)
            return json.dumps({"assessments":[{"ref":ref, "stance":"neutral"}]})

        def run(progress):
            def report(**changes):
                progress(**changes)
                if changes.get("event", {}).get("type") == "review_rate_limited":
                    limited.set()
            try:
                return {"results":evidence.review_evidence("Claim", hits,
                    {"provider":"deepseek", "evidence_batch_size":1, "evidence_deepseek_concurrency":4,
                     "evidence_deepseek_pause":0}, "en", llm, report)}
            finally:
                finished.set()

        jobs = evidence.EvidenceJobs()
        with patch.object(evidence, "RATE_LIMIT_BACKOFF", .01):
            job = {"library_id":7, **jobs.start(self.data, run)}
            try:
                self.assertTrue(limited.wait(3))
                self.assertFalse(next_call.wait(.1), "The reduced limit is below the number of active requests")
                self.assertCountEqual(calls, range(1, 5))
            finally:
                release.set()
            self.assertTrue(finished.wait(3))
            for _ in range(100):
                status = jobs.status(job)
                if status["state"] != "running":
                    break
                time.sleep(.005)
        self.assertEqual(status["state"], "complete", status)
        self.assertCountEqual(calls, [1, 1, 2, 3, 4, 5, 6])
        self.assertEqual(len(status["result"]["results"]), 6)


if __name__ == "__main__": unittest.main()
