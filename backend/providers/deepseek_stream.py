"""Reassemble DeepSeek SSE responses while previewing only cited answer text."""
import json

from providers.search_usage import IncompleteModelResponse


def read_stream(response, preview, *, tools=False):
    message = {"role":"assistant", "content":""}
    calls = {}
    usage = finish = None
    for line in response:
        line = line.strip()
        if not line or line.startswith(b":"):
            continue
        if not line.startswith(b"data:"):
            # Some compatible transports return ordinary JSON despite stream=true.
            if line.startswith(b"{") and finish is None and not calls and not message["content"]:
                return json.loads(line + response.read())
            continue
        data = line[5:].strip()
        if data == b"[DONE]":
            if not finish:
                break
            if calls:
                message["tool_calls"] = [calls[i] for i in sorted(calls)]
            return {"choices":[{"message":message, "finish_reason":finish}], "usage":usage}
        event = json.loads(data)
        if event.get("error"):
            raise IncompleteModelResponse("DeepSeek stream interrupted")
        usage = event.get("usage") or usage
        for choice in event.get("choices", []):
            finish = choice.get("finish_reason") or finish
            delta = choice.get("delta") or {}
            for field in ("reasoning_content", "content"):
                if delta.get(field):
                    message[field] = message.get(field, "") + delta[field]
            if not tools and delta.get("content") and len(message["content"]) <= 4096:
                preview(message["content"])
            for fragment in delta.get("tool_calls") or []:
                call = calls.setdefault(fragment["index"], {"type":"function",
                    "function":{"name":"", "arguments":""}})
                if fragment.get("id"):
                    call["id"] = fragment["id"]
                fn = call["function"]
                update = fragment.get("function") or {}
                fn["name"] += update.get("name") or ""
                fn["arguments"] += update.get("arguments") or ""
                if tools and len(calls) == 1 and fn["name"] == "finish_search" and len(fn["arguments"]) <= 4096:
                    preview(fn["arguments"])
    raise IncompleteModelResponse("DeepSeek stream ended before completion")
