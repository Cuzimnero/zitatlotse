"""Offline streaming, usage reporting and encoder preload checks."""
from io import BytesIO
import json
from types import SimpleNamespace
import threading
import unittest
from unittest.mock import Mock, patch

import server
from providers.deepseek_stream import read_stream
from providers.search_usage import IncompleteModelResponse, track_model_usage
from retrieval import engine
from search.agent_search import answer_preview


def stream(tools=False):
    chunks = [b": keep-alive\n\n"]
    def emit(**event):
        chunks.append(b"data: " + json.dumps(event).encode() + b"\n\n")
    emit(choices=[{"delta":{"reasoning_content":"Private intermediate text."}}])
    fragments = ['{"has_evidence":true,"selected_refs":[1],"answer":"First [', '1]. Next ', 'part [1]."}']
    for i, part in enumerate(fragments):
        delta = {"content":part}
        if tools:
            fn = {"arguments":part}
            if i == 0:
                fn["name"] = "finish_search"
            delta = {"tool_calls":[{"id":"test","index":0,"function":fn}]}
        emit(choices=[{"delta":delta}])
    emit(choices=[{"delta":{},"finish_reason":"tool_calls" if tools else "stop"}])
    emit(choices=[],usage={"prompt_tokens":23,"completion_tokens":12})
    return b"".join(chunks) + b"data: [DONE]\n\n"


class SearchAccelerationTest(unittest.TestCase):
    def test_stream_cited_preview_and_counted_usage(self):
        progress, usage = Mock(), Mock()
        config = {"provider":"deepseek","model":"deepseek-v4-pro","_preview":answer_preview(progress,{1})}
        with patch.object(server,"get_key",return_value="fixture"), \
             patch("urllib.request.urlopen",return_value=BytesIO(stream())) as send, track_model_usage(usage):
            text = server.call_llm("test", config)
        payload = json.loads(send.call_args.args[0].data)
        self.assertTrue(payload["stream"] and payload["stream_options"]["include_usage"])
        self.assertEqual(json.loads(text)["answer"], "First [1]. Next part [1].")
        self.assertEqual(usage.call_args.args[0], (23,12))
        self.assertEqual([call.kwargs["preview"] for call in progress.call_args_list],
                         ["First [1]", "First [1]. Next part [1]"])
        progress.reset_mock()
        config["_preview"]('{"has_evidence":true,"selected_refs":[99],"answer":"Invalid [99]"}')
        config["_preview"]('{"has_evidence":false,"selected_refs":[1],"answer":"Invalid [1]"}')
        config["_preview"]('{"has_evidence":true,"selected_refs":[1],"answer":"Invalid [4]"}')
        progress.assert_not_called()

    def test_stream_tools_and_abrupt_end(self):
        progress = Mock()
        response = read_stream(BytesIO(stream(True)),answer_preview(progress,{1}),tools=True)
        fn = response["choices"][0]["message"]["tool_calls"][0]["function"]
        self.assertEqual(fn["name"], "finish_search")
        self.assertEqual(json.loads(fn["arguments"])["selected_refs"], [1])
        self.assertEqual(progress.call_count, 2)
        with self.assertRaises(IncompleteModelResponse):
            read_stream(BytesIO(stream().split(b"data: [DONE]")[0]), Mock())
        with self.assertRaises(IncompleteModelResponse):
            read_stream(BytesIO(b'data: {"error":{"message":"failed"}}\n\n'), Mock())
        self.assertEqual(read_stream(BytesIO(b'{"choices":[]}'), Mock()), {"choices":[]})

    def test_encoder_preload_local_once(self):
        item = SimpleNamespace(_embedder=None, rebuilding=False, model_name="intfloat/multilingual-e5-small",
                               lock=threading.RLock(), _warmup_lock=threading.Lock(), embedding_config=None)
        begin, resume = threading.Event(), threading.Event()
        def load(*args, **kwargs):
            begin.set()
            resume.wait(2)
            return "ready"
        with patch.object(engine,"load_model",side_effect=load) as loader:
            engine.Engine.warm_cached_encoder(item)
            self.assertTrue(begin.wait(2))
            engine.Engine.warm_cached_encoder(item)
            resume.set()
            self.assertTrue(item._warmup_lock.acquire(timeout=3))
            item._warmup_lock.release()
            self.assertEqual(item._embedder, "ready")
            engine.Engine.warm_cached_encoder(item)
            item._embedder, item.model_name = None, "custom/large"
            engine.Engine.warm_cached_encoder(item)
            loader.assert_called_once_with("intfloat/multilingual-e5-small", None, cache_only=True)
