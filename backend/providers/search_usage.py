"""Report provider token counts and API timings without retaining prompts or replies."""
from contextlib import contextmanager
from contextvars import ContextVar
from email.utils import parsedate_to_datetime
import json
from time import perf_counter, time
import urllib.request

from providers.search_budget import take_call
from settings import API_PROVIDERS

_sink = ContextVar("search_usage_sink", default=None)
_model_sink = ContextVar("search_model_usage_sink", default=None)


class IncompleteModelResponse(ValueError):
    """The provider returned an empty or truncated model response."""


class ModelRateLimited(ValueError):
    def __init__(self, provider, retry_after):
        super().__init__(f"{provider}: HTTP 429 · KI-Anfragelimit erreicht / AI request limit reached")
        self.retry_after = retry_after

    @classmethod
    def from_headers(cls, provider, headers):
        header = headers.get("Retry-After") if headers else None
        delay = 2
        if header:
            try:
                delay = int(header)
            except ValueError:
                try:
                    delay = parsedate_to_datetime(header).timestamp() - time()
                except (TypeError, ValueError, OverflowError, OSError):
                    pass
        return cls(provider, max(0, delay))


@contextmanager
def track_model_usage(record, *, per_model=None):
    token = _sink.set(record)
    model_token = _model_sink.set(per_model)
    try:
        yield
    finally:
        _model_sink.reset(model_token)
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
    per_model = _model_sink.get()
    started = perf_counter() if record is not None and provider in (*API_PROVIDERS, "chatgpt") else None
    answer = None
    try:
        with (open_url or urllib.request.urlopen)(request, timeout=timeout) as response:
            answer = decode(response)
        return answer
    finally:
        if record is not None:
            api_ms = (perf_counter() - started) * 1000 if started is not None and isinstance(answer, dict) else None
            counts = model_token_counts(provider, answer)
            record(counts, api_ms)
            if per_model is not None:
                # Attribute costs to the requested billing ID, including any
                # alternate model used by a search stage.
                body = getattr(request, "data", None)
                try:
                    model = json.loads(body or b"{}").get("model", "")
                except (ValueError, TypeError, AttributeError):
                    model = ""
                per_model(provider, model if isinstance(model, str) else "", counts)
