import io
import json
import logging
from pathlib import Path
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from search import agent_search as agent
from search import evidence_search as evidence
from search.search_activity import SearchJobs, SearchCancelled, retrieve_page
from retrieval.search_scope import scope_fields
from providers.search_usage import model_token_counts, read_model_response
from urllib.request import Request, urlopen
from urllib.error import HTTPError
import diagnostics


def tool(name, arguments):
    return {"calls":[{"id":"call", "name":name, "arguments":arguments}], "reasoning_content":"PRIVATE REASONING"}


def hit(number):
    return {"id":number,"library_id":7,"attachment_key":"PDF","item_key":"P", "page":number,
            "title":"Study", "quote":"Original evidence " + str(number)}


class ActivityTest(unittest.TestCase):
    def test_search_diagnostics_log_stages_without_search_text_or_model_output(self):
        private_question = "private query marker"
        private_answer = "private answer marker"
        logger = logging.Logger("test_search_diagnostics")
        with tempfile.TemporaryDirectory() as temporary, patch.object(diagnostics, "_log", logger):
            folder = Path(temporary)
            diagnostics.configure(folder)
            try:
                jobs = SearchJobs()
                data = {"library_id":7,"message":private_question}
                def runner(progress):
                    with diagnostics.stage("query_embeddings"):
                        progress(event={"type":"search_started","query":private_question})
                    return {"reply":private_answer,"results":[]}
                token = jobs.start(data, runner)
                for _ in range(100):
                    if jobs.status({**data, **token})["state"] == "complete":
                        break
                    time.sleep(.005)
                raw = (folder / "diagnostics.jsonl").read_text(encoding="utf-8")
                entries = [json.loads(line) for line in raw.splitlines()]
                self.assertNotIn(private_question, raw)
                self.assertNotIn(private_answer, raw)
                self.assertEqual([entry["stage"] for entry in entries if entry["event"] == "stage_end"],
                                 ["query_embeddings","search_job"])
                self.assertTrue(all(entry["trace"] == token["job_id"] for entry in entries if "stage" in entry))
            finally:
                for handler in logger.handlers:
                    handler.close()

    def test_rag_mean_counts_only_initial_responses_and_stays_with_its_search(self):
        engine = SimpleNamespace(search_page=Mock(return_value={"results": []}))
        jobs = SearchJobs()
        ready, release = threading.Event(), threading.Event()
        data = {"library_id":7,"message":"Find results"}

        def runner(progress):
            retrieve_page(engine, {"query":"one"}, progress)
            retrieve_page(engine, {"search_id":"stored-page"}, progress)
            retrieve_page(engine, {"query":"two"}, progress)
            ready.set()
            release.wait(2)
            return {"results":[]}

        clock = SimpleNamespace(perf_counter=Mock(side_effect=[0, .24, 1, 1.1, 1.5, 1.8]),
                                monotonic=time.monotonic)
        with patch("search.search_activity.time", clock):
            direct = retrieve_page(engine, {"query":"direct"})
            self.assertEqual(direct["rag_timing"], {"requests":1,"average_ms":240.0})
            self.assertNotIn("rag_timing", retrieve_page(engine, {"search_id":"stored-direct-page"}))
            token = jobs.start(data, runner)
            try:
                self.assertTrue(ready.wait(2))
                timing = {"requests":2,"average_ms":200.0}
                self.assertEqual(jobs.status({**data, **token})["rag_timing"], timing)
                other = jobs.start(data, lambda _: {"results":[]})
                self.assertIsNone(jobs.status({**data, **other})["rag_timing"])
            finally:
                release.set()
            for _ in range(100):
                final = jobs.status({**data, **token})
                if final["state"] == "complete":
                    break
                time.sleep(.005)
            self.assertEqual(final["result"]["rag_timing"], timing)
            self.assertEqual(clock.perf_counter.call_count, 6)

    def test_usage_counts_provider_formats_and_cached_input(self):
        fixtures = [
            ("openai", {"usage":{"input_tokens":80,"output_tokens":20,"input_tokens_details":{"cached_tokens":60}}}, (80, 20)),
            ("openai", {"usage":{"prompt_tokens":75,"completion_tokens":28}}, (75, 28)),
            ("deepseek", {"usage":{"prompt_tokens":160,"completion_tokens":40,"prompt_cache_hit_tokens":150}}, (160, 40)),
            ("anthropic", {"usage":{"input_tokens":10,"output_tokens":12,"cache_creation_input_tokens":30,
                                    "cache_read_input_tokens":60}}, (100, 12)),
            ("ollama", {"prompt_eval_count":71,"eval_count":18,"prompt_eval_cached_count":50}, (71, 18)),
            ("ollama", {"prompt_eval_count":0,"eval_count":0}, (0, 0)),
            ("ollama", {"prompt_eval_count":71}, None),
            ("deepseek", {"usage":{"prompt_tokens":True,"completion_tokens":3}}, None),
        ]
        for provider, payload, expected in fixtures:
            with self.subTest(provider=provider, payload=payload):
                self.assertEqual(model_token_counts(provider, payload), expected)

    def test_api_mean_counts_completed_cloud_responses_with_or_without_usage(self):
        jobs = SearchJobs()
        ready, release = threading.Event(), threading.Event()
        data = {"library_id":7,"message":"Find results","collect_statistics":True}
        flash = SimpleNamespace(data=b'{"model":"deepseek-flash"}')
        pro = SimpleNamespace(data=b'{"model":"deepseek-v4-pro"}')

        def runner(_):
            read_model_response(flash, "deepseek", 10)
            ready.set()
            release.wait(2)
            with self.assertRaises(HTTPError):
                read_model_response(flash, "deepseek", 10)
            read_model_response("mock", "ollama", 10)
            read_model_response(pro, "deepseek", 10)
            return {"results":[]}

        replies = [io.BytesIO(b"{}"), HTTPError("mock", 429, "Rate limited", None, None),
                   io.BytesIO(b"{}"), io.BytesIO(b'{"usage":{"prompt_tokens":2,"completion_tokens":1}}')]
        with patch("providers.search_usage.perf_counter", side_effect=[0, .4, .5, 1, 3]), \
                patch("providers.search_usage.urllib.request.urlopen", side_effect=replies):
            token = jobs.start(data, runner)
            try:
                self.assertTrue(ready.wait(2))
                self.assertEqual(jobs.status({**data, **token})["api_timing"], {"requests":1,"average_ms":400.0})
                other = jobs.start(data, lambda _: {"results":[]})
                self.assertIsNone(jobs.status({**data, **other})["api_timing"])
            finally:
                release.set()
            for _ in range(100):
                final = jobs.status({**data, **token})
                if final["state"] != "running":
                    break
                time.sleep(.005)
        self.assertEqual(final["state"], "complete", final)
        self.assertEqual(final["result"]["api_timing"], {"requests":2,"average_ms":1200.0})
        self.assertEqual(final["result"]["usage"]["calls"], 4)
        models = final["result"]["usage"]["models"]
        self.assertEqual(models["deepseek:deepseek-flash"]["calls"], 2)
        self.assertEqual(models["deepseek:deepseek-flash"]["reported_calls"], 0)
        self.assertEqual(models["deepseek:deepseek-v4-pro"]["input_tokens"], 2)
        self.assertEqual(models["deepseek:deepseek-v4-pro"]["output_tokens"], 1)

    def test_usage_tracks_routing_and_tool_calls_live_and_isolates_each_job(self):
        import server
        jobs = SearchJobs()
        ready, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        config = {"provider":"ollama","model":"test-model","ollama_url":"http://localhost:11434"}
        data = {"library_id":7,"message":"Wie wird der Fehler gemessen?"}

        def runner(progress):
            intent = server.classify_search_intent(data, config, progress)
            self.assertEqual(intent.mode, "chat")
            ready.set()
            release.wait(2)
            agent.call_agent_model([], "Find evidence", config, lambda _: "")
            server.call_llm("Review passages", config)
            return {"reply":"result"}

        responses = [{"response":'{"mode":"chat","claim":""}',"prompt_eval_count":100,"eval_count":10},
                     {"message":{"content":""},"prompt_eval_count":250,"eval_count":40},
                     {"response":"{}"}]
        with patch("urllib.request.urlopen", side_effect=[io.BytesIO(json.dumps(payload).encode()) for payload in responses]):
            token = jobs.start(data, runner)
            self.assertTrue(ready.wait(2))
            scope = {**data, **token}
            live = jobs.status(scope)
            self.assertEqual(live["usage"], {"input_tokens":100,"output_tokens":10,"calls":1,"reported_calls":1})
            release.set()
            for _ in range(100):
                final = jobs.status(scope)
                if final["state"] != "running": break
                time.sleep(.005)
        self.assertEqual(final["state"], "complete", final)
        self.assertEqual(final["result"]["usage"], {"input_tokens":350,"output_tokens":50,"calls":3,"reported_calls":2})
        other = jobs.start({**data,"library_id":8}, lambda _: {"reply":"Other result"})
        self.assertEqual(jobs.status({**data,**other,"library_id":8})["usage"]["calls"], 0)

    def test_http_chat_jobs_deliver_live_activity_before_answer(self):
        import server
        ready, release = threading.Event(), threading.Event()
        turns = []
        def model(*_, **__):
            turns.append(1)
            if len(turns) == 1: return tool("search_library", {"query":"evidence","language":"en"})
            ready.set()
            release.wait(2)
            return tool("finish_search", {"answer":"Finding [1].", "has_evidence":True, "selected_refs":[1]})
        local = server.LocalServer(("127.0.0.1", 0), server.Handler)
        thread = threading.Thread(target=local.serve_forever, daemon=True)
        thread.start()
        def post(path, data):
            request = Request(f"http://127.0.0.1:{local.server_port}" + path,
                              json.dumps(data).encode(), {"Content-Type":"application/json","X-Zitatlotse-Client":"1"})
            with urlopen(request, timeout=3) as response: return json.load(response)
        engine = SimpleNamespace(languages=Mock(return_value={"en":1}),search_page=Mock(return_value={"results":[hit(1)]}))
        data = {"library_id":7,"collection_id":10,"attachment_keys":["PDF"],"message":"Find evidence"}
        try:
            with patch.object(server, "engine", engine), patch.object(server, "chat_jobs", SearchJobs()), \
                    patch.object(server, "get_settings", return_value={"provider":"ollama","agentic_enabled":True}), \
                    patch.object(agent, "call_agent_model", side_effect=model):
                token = post("/chat/start", data)
                self.assertTrue(ready.wait(2))
                status = post("/chat/status", {**data, **token})
                self.assertEqual(status["state"], "running")
                self.assertIn("search_results", [event["type"] for event in status["activity"]])
                self.assertEqual(status["rag_timing"]["requests"], 1)
                with self.assertRaises(HTTPError) as wrong_scope:
                    post("/chat/status", {**data, **token, "collection_id":11})
                wrong_scope.exception.close()
                release.set()
                for _ in range(50):
                    status = post("/chat/status", {**data, **token})
                    if status["state"] == "complete": break
                    time.sleep(.005)
                self.assertEqual(status["state"], "complete")
                self.assertEqual(status["result"]["reply"], "Finding [1].")
                self.assertEqual(status["activity"][-1]["type"], "complete")
                engine.languages.assert_called_once_with(7, attachment_keys=["PDF"])
        finally:
            release.set()
            local.shutdown()
            local.server_close()
            thread.join(2)

    def test_live_events_are_bounded_sanitized_and_scoped(self):
        jobs = SearchJobs()
        ready, release, done = threading.Event(), threading.Event(), threading.Event()
        def runner(progress):
            progress(phase="searching",event={"type":"tool_call","tool":"search_library","query":"test query",
                     "reasoning_content":"PRIVATE REASONING", "api_key":"SECRET"})
            ready.set()
            release.wait(2)
            for i in range(300): progress(event={"type":"search_results","count":i})
            done.set()
            return {"results":[],"total_results":0}
        data = {"library_id":7,"collection_id":10,"message":"test"}
        token = jobs.start(data, runner)
        self.assertTrue(ready.wait(2))
        live = jobs.status({**data, **token})
        self.assertEqual(live["state"], "running")
        self.assertEqual(live["activity"][-1]["query"], "test query")
        self.assertNotIn("SECRET", json.dumps(live))
        self.assertNotIn("PRIVATE REASONING", json.dumps(live))
        live["activity"].clear()
        self.assertEqual(len(jobs.status({**data, **token})["activity"]), 2)
        with self.assertRaises(ValueError): jobs.status({**data, **token,"collection_id":11})
        with self.assertRaises(ValueError): jobs.status({**data, **token,"library_id":8})
        release.set()
        self.assertTrue(done.wait(2))
        for _ in range(100):
            snapshot = jobs.status({**data, **token})
            if snapshot["state"] == "complete": break
            time.sleep(.005)
        self.assertEqual(snapshot["state"], "complete")
        events = snapshot["activity"]
        self.assertEqual(len(events), 256)
        self.assertEqual(events[-1]["type"], "complete")
        self.assertEqual([e["sequence"] for e in events], sorted(set(e["sequence"] for e in events)))
        self.assertEqual(snapshot["result"]["activity"], events)

    def test_each_native_search_and_next_model_call_report_real_events_and_keep_scope(self):
        events = []
        engine = SimpleNamespace(search_page=Mock(side_effect=[{"results":[hit(1)]},{"results":[hit(2)]}]))
        data = {"library_id":7,"collection_id":10,"attachment_keys":["PDF"],"message":"Question"}
        with patch.object(agent, "call_agent_model", side_effect=[
                tool("search_library", {"query":"support", "language":"en"}),
                tool("search_library", {"query":"counter evidence", "language":"en"}),
                tool("finish_search", {"answer":"Evidence [1] and [2].", "has_evidence":True,"selected_refs":[1,2]})]):
            result = agent.agentic_search(data, engine, {"provider":"ollama"}, lambda _:"", {"en":1},
                                          lambda **event:events.append(event.get("event", {})))
        self.assertEqual([e["round"] for e in events if e.get("type") == "model_call"], [1,2,3])
        self.assertEqual([e["query"] for e in events if e.get("type") == "tool_call" and "query" in e], ["support","counter evidence"])
        self.assertEqual([e["count"] for e in events if e.get("type") == "search_results"], [1,1])
        self.assertNotIn("PRIVATE REASONING", json.dumps(events))
        self.assertTrue(all(c.args[0]["attachment_keys"] == ["PDF"] for c in engine.search_page.call_args_list))
        with self.assertRaises(ValueError):
            agent.result_store.page({"library_id":7,"collection_id":11,"search_id":result["search_id"]})

    def test_reset_cancels_before_any_fallback_or_model_call(self):
        def cancelled(**_): raise SearchCancelled("Reset")
        engine = SimpleNamespace(languages=Mock(return_value={"en":1}))
        with patch.object(agent, "call_agent_model") as model:
            with self.assertRaises(SearchCancelled):
                evidence.evidence_search({"library_id":7,"message":"claim"}, engine,
                                         {"provider":"ollama","agentic_enabled":True}, lambda _:"", Mock(), cancelled)
            model.assert_not_called()

    def test_empty_scope_is_explicit_and_incomplete_collection_scope_is_rejected(self):
        self.assertEqual(scope_fields({"collection_id":10,"attachment_keys":[]}), {"collection_id":10,"attachment_keys":[]})
        with self.assertRaises(ValueError): scope_fields({"collection_id":10})
        with self.assertRaises(ValueError): scope_fields({"attachment_keys":"PDF"})


if __name__ == "__main__": unittest.main()
