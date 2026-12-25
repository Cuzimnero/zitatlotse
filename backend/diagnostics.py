"""Local search diagnostics without queries, document text or credentials."""
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import faulthandler
import json
import logging
from logging.handlers import RotatingFileHandler
import os
import re
import sys
import threading
import time


_log = logging.getLogger("zitatlotse.diagnostics")
_log.propagate = False
trace_id = ContextVar("diagnostic_trace_id", default=None)
_watch_lock = threading.Lock()
_active_searches = 0


def configure(directory):
    if _log.handlers:
        return
    try:
        handler = RotatingFileHandler(directory / "diagnostics.jsonl", maxBytes=512 * 1024,
                                      backupCount=2, encoding="utf-8")
    except OSError:
        print("Could not open the search diagnostics file", file=sys.stderr)
        return
    _log.addHandler(handler)
    _log.setLevel(logging.INFO)


def request_id(value):
    return value if re.fullmatch(r"[a-f0-9]{32}", value or "") else None


def elapsed_ms(started):
    return round((time.monotonic() - started) * 1000)


def event(name, **fields):
    if not _log.handlers:
        return
    entry = {"time": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
             "pid": os.getpid(), "event": name, **fields}
    if correlation := trace_id.get():
        entry["trace"] = correlation
    _log.info(json.dumps(entry, separators=(",", ":")))


@contextmanager
def trace(value):
    token = trace_id.set(value)
    try:
        yield
    finally:
        trace_id.reset(token)


@contextmanager
def stage(name):
    started = time.monotonic()
    event("stage_start", stage=name)
    try:
        yield
    except Exception as error:
        event("stage_error", stage=name, elapsed_ms=elapsed_ms(started), error=type(error).__name__)
        raise
    else:
        event("stage_end", stage=name, elapsed_ms=elapsed_ms(started))


@contextmanager
def watch_retrieval():
    """Take a single thread snapshot if retrieval stalls while the process lives."""
    global _active_searches
    if not _log.handlers or sys.stderr is None:
        yield
        return
    with _watch_lock:
        if _active_searches == 0:
            faulthandler.dump_traceback_later(30, file=sys.stderr)
        _active_searches += 1
    try:
        yield
    finally:
        with _watch_lock:
            _active_searches -= 1
            if _active_searches == 0:
                faulthandler.cancel_dump_traceback_later()
