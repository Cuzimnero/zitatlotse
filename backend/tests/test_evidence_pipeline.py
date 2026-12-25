"""Exercise provider routing, partial responses and reordered hits offline."""
import json
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import server
from search import agent_search as agent, evidence_pipeline as pipeline, evidence_search as evidence


def hit(i):
    return {"library_id":7, "id":i, "attachment_key":"PDF", "item_key":"BOOK",
            "page":i, "title":"Study", "quote":f"Original passage {i}",
            "position":{"pageIndex":i - 1}}


def engine(*rows):
    return SimpleNamespace(languages=lambda _: {"en":1},
        search_page=Mock(return_value={"results":list(rows), "has_more":False}))


class PipelineTest(unittest.TestCase):
    data = {"library_id":7, "message":"Test claim.", "ui_lang":"de", "defer_positions":True}
    config = {"provider":"deepseek", "model":pipeline.PRO, "evidence_two_stage":True,
              "evidence_batch_size":16, "evidence_deepseek_pause":0,
              "evidence_deepseek_concurrency":4, "agentic_enabled":False}

    def setUp(self):
        for name, value in [("cache",pipeline.VerdictCache()), ("sizing",pipeline.BatchSizing())]:
            change = patch.object(pipeline, name, value)
            change.start()
            self.addCleanup(change.stop)
        self.calls = []
        self.progress = Mock()

    def model(self, prompt, options):
        purpose = options["_purpose"]
        if purpose == "planning":
            self.calls.append((purpose, options["model"], []))
            return '{"queries":{"en":"validation"}}'
        sources = json.loads(prompt.split("\nPassages: ", 1)[1])
        self.calls.append((purpose, options["model"], [s["page"] for s in sources]))
        if purpose == "evidence_screen":
            return json.dumps({"neutral":[s["ref"] for s in sources if s["page"] > 10],
                               "review":[s["ref"] for s in sources if s["page"] <= 10]})
        return json.dumps({"assessments":[{"ref":s["ref"],"stance":"pro" if s["page"] <= 6 else "contra",
                           "reason":"Checked"} for s in sources]})

    def search(self, source, llm=None, data=None, **options):
        return evidence.evidence_search(data or self.data, source, {**self.config, **options},
                                        lambda _:"", llm or self.model, self.progress)

    def test_pipeline_all_1573_passages_and_repeat(self):
        rows = [hit(i) for i in range(1,1574)]
        result = self.search(engine(*rows, rows[0]))
        self.assertEqual(result["review_stats"], {"screened":1573, "detailed":10, "cached":0})
        self.assertEqual(result["evidence"], {"total":1573,"found":1573,"pro":6,"contra":4,"neutral":1563,
                                              "pro_percent":60., "contra_percent":40.})
        self.assertEqual(result["total_results"], 1573)
        self.assertTrue(all("stance" not in h for h in rows))
        self.assertEqual(self.calls[0], ("planning", pipeline.FLASH, []))
        self.assertEqual(len(self.calls), 1 + 99 + 1)
        for purpose, model, pages in self.calls[1:]:
            self.assertEqual(model, pipeline.FLASH if purpose == "evidence_screen" else pipeline.PRO)
            self.assertLessEqual(len(pages), 16)
        self.assertEqual(sorted(p for name,_,pages in self.calls if name == "evidence_screen" for p in pages),
                         list(range(1,1574)))
        self.calls.clear()
        second = self.search(engine(*reversed(rows)))
        self.assertEqual(second["review_stats"], {"screened":0, "detailed":0, "cached":1573})
        self.assertEqual(second["evidence"], result["evidence"])
        # Sorted by stance, but references must follow the new retrieval order.
        self.assertEqual(second["results"][10]["reference_number"], 1)
        self.assertEqual(second["results"][10]["stance"], "neutral")
        self.assertEqual(second["results"][5]["reference_number"], 1573)
        self.assertEqual(second["results"][5]["stance"], "pro")
        self.assertEqual(len(self.calls), 1)

    def test_pipeline_overlaps_pages_and_preserves_partial_cache(self):
        started = threading.Event()
        source = engine()
        def page(data):
            if "offset" not in data:
                self.assertTrue(data["defer_positions"])
                return {"results":[hit(1),hit(11)],"has_more":True,"search_id":"s","next_offset":2}
            self.assertTrue(started.wait(3))
            return {"results":[hit(11),hit(7)],"has_more":False}
        source.search_page.side_effect = page
        def model(prompt, options):
            if options["_purpose"] == "evidence_screen":
                started.set()
            return self.model(prompt, options)
        result = self.search(source, model, evidence_batch_size=2)
        self.assertEqual(result["review_stats"], {"screened":3, "detailed":2, "cached":0})
        again = engine(hit(11), {**hit(7),"context":"new"}, hit(1))
        self.assertEqual(self.search(again, evidence_batch_size=2)["review_stats"],
                         {"screened":1, "detailed":1, "cached":2})
        for change in ({"message":"Other claim."}, {"ui_lang":"en"}):
            self.assertEqual(self.search(again, data={**self.data, **change},
                                         evidence_batch_size=2)["review_stats"]["cached"], 0)

    def test_pipeline_invalid_partitions_and_failed_review(self):
        for i, invalid in enumerate(('{"neutral":[1],"review":[]}', '{"neutral":[1],"review":[1]}',
                                     '{"neutral":[true,2],"review":[]}', '{"neutral":[1,99],"review":[]}',
                                     'not json', None)):
            def model(prompt, options):
                if options["_purpose"] == "evidence_screen":
                    if invalid is None:
                        raise TimeoutError()
                    return invalid
                return self.model(prompt, options)
            result = self.search(engine(hit(1), hit(7)), model, data={**self.data,"message":str(i)})
            self.assertEqual(result["review_stats"]["detailed"], 2)
            self.assertEqual(result["evidence"]["pro_percent"], 50.)
        def broken(prompt, options):
            if options["_purpose"] == "evidence_review":
                return '{"assessments":[]}'
            return self.model(prompt, options)
        with self.assertRaises(ValueError):
            self.search(engine(hit(1), hit(19)), broken)
        self.assertEqual(self.search(engine(hit(1), hit(19)))["review_stats"]["cached"], 0)

    def test_pipeline_native_tools_and_scope(self):
        def tool(name, args):
            return {"calls":[{"id":"a", "name":name, "arguments":args}]}
        with patch.object(agent, "call_agent_model", side_effect=[
                tool("search_library", {"query":"validation","language":"en"}),
                tool("finish_search", {"has_evidence":True,"answer":"Result [2]","selected_refs":[2]})]):
            result = self.search(engine(hit(11), hit(1), hit(7)), agentic_enabled=True, agentic_max_steps=2)
        self.assertTrue(result["agentic_used"])
        self.assertEqual({h["page"]:h["stance"] for h in result["results"]}, {11:"neutral",1:"pro",7:"contra"})
        self.assertEqual(result["review_stats"], {"screened":3,"detailed":2,"cached":0})
        self.calls.clear()
        with self.assertRaises(ValueError):
            self.search(engine({**hit(1),"library_id":9}))
        self.assertEqual([purpose for purpose,_,_ in self.calls], ["planning"])

    def test_pipeline_single_model_and_combined_routing(self):
        for options in ({"evidence_two_stage":False}, {"provider":"ollama","model":"test-only","evidence_two_stage":False}):
            self.calls.clear()
            result = self.search(engine(hit(1)), **options)
            self.assertNotIn("review_stats", result)
            self.assertEqual([purpose for purpose,_,_ in self.calls], ["planning", "evidence_review"])
        def model(prompt, opts):
            if opts["_purpose"] == "routing":
                return '{"mode":"evidence","claim":"A claim.","queries":{"en":"validation"}}'
            return self.model(prompt, opts)
        self.calls.clear()
        with patch.object(server,"engine",engine(hit(11))), patch.object(server,"call_llm",side_effect=model), \
             patch.object(server,"search_settings",return_value={**self.config,"latency_optimized":True}):
            result = server.chat_search({**self.data, "mode":"auto"})
        self.assertEqual(result["review_stats"], {"screened":1,"detailed":0,"cached":0})
        self.assertEqual(self.calls, [("evidence_screen",pipeline.FLASH,[11])])

    def test_provider_isolation_in_both_stages_and_cache(self):
        source = engine(hit(1), hit(7), hit(15))
        for provider, profile in (("chatgpt","one"),("chatgpt","two"),("openai",""),
                                  ("anthropic",""),("ollama","")):
            config = {"provider":provider,"model":"same-id","_chatgpt_account":profile}
            self.calls.clear()
            def model(prompt, options):
                self.assertEqual(options["provider"],provider)
                self.assertEqual(options["model"],"same-id")
                self.assertEqual(options["_chatgpt_account"],profile)
                return self.model(prompt,options)
            result = self.search(source,model,**config)
            self.assertEqual(result["review_stats"],{"screened":3,"detailed":2,"cached":0})
            self.assertEqual(result["evidence"]["pro_percent"],50.)
            self.assertEqual([call[0] for call in self.calls],["planning","evidence_screen","evidence_review"])
            self.assertEqual(self.search(source,model,**config)["review_stats"]["cached"],3)
            self.assertNotIn("review_stats",self.search(source,model,evidence_two_stage=False,**config))
        self.assertEqual(self.search(source,provider="ollama",model="same-id",
                                     ollama_url="http://localhost:9000")["review_stats"]["cached"],0)

    def test_chatgpt_large_review_and_parallelism(self):
        source = engine(*(hit(n) for n in range(1,1628)))
        # Two calls must be able to run together in each phase, never a third.
        barriers = {phase:threading.Barrier(2,timeout=4) for phase in ("evidence_screen","evidence_review")}
        lock = threading.Lock()
        active = 0
        peaks = {phase:0 for phase in barriers}
        seen = {phase:[] for phase in barriers}
        def model(prompt,options):
            nonlocal active
            phase = options["_purpose"]
            if phase == "planning":
                return self.model(prompt,options)
            rows = json.loads(prompt.split("\nPassages: ",1)[1])
            with lock:
                active += 1
                peaks[phase] = max(peaks[phase],active)
                first = not seen[phase] or len(seen[phase]) == 1
                seen[phase].append([s["ref"] for s in rows])
            try:
                if first:
                    barriers[phase].wait()
                if phase == "evidence_screen":
                    return json.dumps({"review":[r["ref"] for r in rows if r["page"]<=247],
                                       "neutral":[r["ref"] for r in rows if r["page"]>247]})
                return json.dumps({"neutral":[r["ref"] for r in rows if r["page"]>10],
                                   "assessments":[{"ref":r["ref"],"stance":"pro" if r["page"]<=6 else "contra",
                                                   "reason":"Checked"} for r in rows if r["page"]<=10]})
            finally:
                with lock:
                    active -= 1
        with patch.object(evidence,"DETAIL_START_INTERVAL",0):
            result = self.search(source,model,provider="chatgpt",model="test",
                                 evidence_chatgpt_concurrency=2,evidence_batch_size=64)
        self.assertEqual(peaks,{"evidence_screen":2,"evidence_review":2})
        for phase, total in (("evidence_screen",1627),("evidence_review",247)):
            self.assertEqual(sorted(n for refs in seen[phase] for n in refs),list(range(1,total+1)))
        self.assertEqual(result["review_stats"],{"screened":1627,"detailed":247,"cached":0})
        self.assertEqual(result["evidence"]["neutral"],1617)
        self.assertEqual(result["evidence"]["pro_percent"],60.)

    def test_pipeline_stops_queued_requests_on_provider_failure(self):
        screens = []
        def broken(prompt, options):
            if options["_purpose"] == "evidence_screen":
                screens.append(1)
                raise ValueError("HTTP 401")
            return self.model(prompt, options)
        with self.assertRaisesRegex(ValueError, "HTTP 401"):
            self.search(engine(*(hit(i) for i in range(1,100))), broken,
                        evidence_batch_size=1, evidence_deepseek_concurrency=1)
        self.assertEqual(len(screens), 1)
        self.assertFalse(pipeline.cache.items)

    def test_detail_batches_balance_and_keep_every_candidate(self):
        opts = {**self.config,"evidence_batch_size":64,"evidence_deepseek_concurrency":32,
                "_detail_review":True}
        for count, expected in ((65,6),(389,20)):
            rows = [{**hit(i),"reference_number":i} for i in range(1, count+1)]
            batches = list(evidence.evidence_batches(rows, opts))
            self.assertEqual(len(batches), expected)
            self.assertEqual([row for batch in batches for row in batch], rows)
            self.assertLessEqual(max(map(len, batches)), 20)
            smaller = list(evidence.evidence_batches(rows,{**opts,"evidence_batch_size":5}))
            self.assertLessEqual(max(map(len, smaller)),5)
        original = list(evidence.evidence_batches(rows,{**opts,"_detail_review":False}))
        self.assertEqual(len(original[0]),64)

    def test_compact_detail_neutral_references_are_validated(self):
        batch = [{**hit(i),"reference_number":i} for i in (4,7,9)]
        entry = {"ref":7,"stance":"contra","point":"Limit","reason":"Counterexample."}
        def read(neutral):
            return evidence.read_assessments(json.dumps({"neutral":neutral,"assessments":[entry]}),
                                             batch, compact=True)
        self.assertEqual(read([4,9])[7],entry)
        self.assertEqual(read([9,4])[4]["stance"],"neutral")
        for invalid in ([4], [4,4], [4,7], [4,99], [True,9], [4.0,9], None):
            with self.assertRaises(evidence.EvidenceBatchError):
                read(invalid)
        with patch.object(evidence,"RATE_LIMIT_BACKOFF",.001):
            model = Mock(side_effect=[evidence.ModelRateLimited("deepseek",0),
                                     json.dumps({"neutral":[4,9],"assessments":[entry]})])
            result = evidence.review_evidence("Claim",batch,{**self.config,"_detail_review":True},"en",
                                              model,self.progress)
        self.assertEqual(model.call_count,2)
        self.assertEqual([r["stance"] for r in result],["neutral","contra","neutral"])

    def test_detail_requests_are_staggered(self):
        times = []
        now = 0.
        class FakeClockGate(threading.Condition):
            def wait(self, timeout=None):
                nonlocal now
                now += timeout
        opts = {**self.config, "_detail_review":True, "_purpose":"evidence_review"}
        with patch.object(evidence,"monotonic",lambda:now), patch.object(evidence,"Condition",FakeClockGate):
            _, request, stop = evidence.request_gate(opts,lambda *_:times.append(now),self.progress)
            for _ in range(3):
                request("data",1,opts)
            stop()
        self.assertEqual(times,[0.,.15,.30])

    def test_screen_size_updates_only_once_per_review(self):
        opts = {**self.config,"provider":"chatgpt","model":"plan-choice",
                "evidence_chatgpt_concurrency":6, "_purpose":"evidence_screen"}
        # Reproduce 13 slow completions in a 24-call wave followed by fast ones.
        now = 0.
        latency = 13.
        def fake_llm(prompt, options):
            nonlocal now
            now += latency
            return "{}"
        def target():
            return pipeline.sizing.target("chatgpt","screen")
        with patch.object(evidence,"monotonic",lambda:now):
            self.assertEqual(target(),32000)
            for i in range(7):
                _, request, stop = evidence.request_gate(opts,fake_llm,self.progress)
                previous = target()
                for n in range(24):
                    latency = 13. if n < 13 else 2.
                    request("a"*previous,50,opts)
                self.assertEqual(target(),previous)
                stop()
                stop()
                self.assertEqual(target(),max(24000,int(.9*previous)))
            self.assertEqual(target(),24000)
            self.assertEqual(pipeline.sizing.target("chatgpt","detail"),24000)
            self.assertEqual(pipeline.sizing.target("deepseek","screen"),48000)

    def test_screen_refills_while_agent_waits_and_filters_overlaps(self):
        released, second = threading.Event(), threading.Event()
        first = {**hit(1),"quote":"A sufficiently long study finding."}
        duplicate = {**first,"quote":first["quote"]+" More details."}
        rows = [first,duplicate,hit(7)]
        def agent_turn(*args,on_evidence_page,**kwargs):
            on_evidence_page(rows)
            released.set()
            if not second.wait(3):
                raise AssertionError("The second batch was blocked behind the agent")
            return {"results":rows,"has_more":False,"queries":{},"agent_steps":[]}
        def model(prompt,opts):
            if opts["_purpose"]=="evidence_screen":
                row = json.loads(prompt.split("\nPassages: ",1)[1])[0]
                if row["page"] == 1:
                    self.assertTrue(released.wait(3))
                else:
                    second.set()
            return self.model(prompt,opts)
        with patch.object(evidence,"agentic_search",side_effect=agent_turn), \
                patch.object(evidence,"DETAIL_START_INTERVAL",0):
            result = self.search(engine(),model,agentic_enabled=True,evidence_batch_size=1,
                                 evidence_deepseek_concurrency=1)
        self.assertTrue(result["agentic_used"])
        self.assertEqual([pages for phase,_,pages in self.calls if phase=="evidence_screen"],[[1],[7]])
        self.assertEqual(result["evidence"]["total"],2)
        self.assertEqual(result["evidence"]["pro_percent"],50.)

    def test_screen_context_roundtrip_and_batch_count(self):
        rows = []
        for i in range(1,1545):
            quote = "Validation example " + str(i) + " " + "x"*170
            context = "before "*35 + quote + " after"*50
            item = {**hit(i),"quote":quote,"context":context,"reference_number":i}
            row = pipeline.screening_source(item)
            self.assertEqual(row["before"]+row["quote"]+row["after"],context)
            self.assertNotIn("context",row)
            rows.append(item)
        other = {**rows[0],"context":"Different additional context"}
        self.assertEqual(pipeline.screening_source(other)["context"],other["context"])
        result = self.search(engine(*rows),provider="chatgpt",model="test",evidence_batch_size=64)
        groups = [pages for phase,_,pages in self.calls if phase=="evidence_screen"]
        self.assertLess(len(groups),55)
        self.assertLessEqual(max(map(len,groups)),64)
        self.assertEqual(sorted(page for batch in groups for page in batch),list(range(1,1545)))
        self.assertEqual(result["evidence"]["total"],1544)

    def test_pipeline_request_modes_and_cache_bounds(self):
        sent = []
        def read(req, *_):
            sent.append(json.loads(req.data))
            return {"choices":[{"message":{"content":"{}"},"finish_reason":"stop"}]}
        with patch.object(server,"get_key",return_value="fixture"), patch.object(server,"read_model_response",read):
            for purpose in ("planning","evidence_screen","evidence_review"):
                server.call_llm("test", {**self.config, "_screen_planner":True, "_purpose":purpose,
                                "model":pipeline.PRO if purpose == "evidence_review" else pipeline.FLASH})
            server.call_llm("test", {**self.config, "_purpose":"evidence_review", "_detail_review":True})
        self.assertEqual([s["thinking"]["type"] for s in sent], ["disabled","disabled","enabled","disabled"])
        self.assertEqual(sent[-1]["model"], pipeline.PRO)
        self.assertNotIn("reasoning_effort", sent[-1])
        cache = pipeline.VerdictCache(maximum=1, lifetime=5)
        with patch.object(pipeline, "monotonic", return_value=0):
            cache.put(1, "old")
            cache.put(2, "new")
            self.assertIsNone(cache.get(1))
            self.assertEqual(cache.get(2), "new")
        with patch.object(pipeline, "monotonic", return_value=6):
            self.assertIsNone(cache.get(2))
        sizing = pipeline.sizing
        initial = sizing.target("deepseek","screen")
        sizing.observe("deepseek","screen", initial, 20)
        self.assertLess(sizing.target("deepseek","screen"), initial)
        sizing.observe("deepseek","screen", initial, 1)
        self.assertGreater(sizing.target("deepseek","screen"), .9 * initial)
