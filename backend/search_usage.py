"""Report provider token counts and API timings without retaining prompts or replies."""
from contextlib import contextmanager
from contextvars import ContextVar
import json
from time import perf_counter
import urllib.request

from search_budget import take_call
from settings import API_PROVIDERS

_sink = ContextVar("search_usage_sink", default=None)


class IncompleteModelResponse(ValueError):
    """The provider returned an empty or truncated model response."""


class ModelRateLimited(ValueError):
    def __init__(self, provider, retry_after):
        super().__init__(f"{provider}: HTTP 429 · KI-Anfragelimit erreicht / AI request limit reached")
        self.retry_after = retry_after


@contextmanager
def track_model_usage(record):
    token = _sink.set(record)
    try:
        yield
    finally:
        _sink.reset(token)


def model_token_counts(provider, answer):
    if not isinstance(answer, dict):
        return None
    usage = answer.get("usage")
    usage = usage if isinstance(usage, dict) else {}
    if provider == "ollama":
        pairs = (answer.get("prompt_eval_count"), answer.get("eval_count"))
    elif provider == "anthropic" or (provider in {"openai", "chatgpt"} and "input_tokens" in usage):
        pairs = (usage.get("input_tokens"), usage.get("output_tokens"))
    else:
        pairs = (usage.get("prompt_tokens"), usage.get("completion_tokens"))
    if not all(type(count) is int and count >= 0 for count in pairs):
        return None
    input_tokens, output_tokens = pairs
    if provider == "anthropic":
        # Anthropic reports cached input separately from the uncached portion.
        for field in ("cache_read_input_tokens", "cache_creation_input_tokens"):
            count = usage.get(field)
            if type(count) is int and count >= 0:
                input_tokens += count
    return input_tokens, output_tokens


def read_model_response(request, provider, timeout, *, decode=json.load, open_url=None):
    timeout = take_call(timeout)
    record = _sink.get()
    started = perf_counter() if record is not None and provider in (*API_PROVIDERS, "chatgpt") else None
    answer = None
    try:
        with (open_url or urllib.request.urlopen)(request, timeout=timeout) as response:
            answer = decode(response)
        return answer
    finally:
        if record is not None:
            api_ms = (perf_counter() - started) * 1000 if started is not None and isinstance(answer, dict) else None
            record(model_token_counts(provider, answer), api_ms)
