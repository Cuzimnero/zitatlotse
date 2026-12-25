"""Tie one local search worker to the lifetime of its Zotero process."""
from __future__ import annotations

import argparse
from contextlib import nullcontext
from datetime import datetime
import faulthandler
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import traceback
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
# Embeddable Python ignores the script directory unless we include it explicitly.
sys.path.insert(0, str(ROOT))
DATA = ROOT / "data"
HEALTH = "http://127.0.0.1:" + os.environ.get("ZQS_PORT", "8765") + "/health"


def service_healthy():
    try:
        with urlopen(HEALTH, timeout=2) as response:
            data = json.load(response)
        return isinstance(data, dict) and data.get("ok") is True and (data.get("service") == "zitatlotse" or
            isinstance(data.get("version"), str) and "models_cached" in data)
    except (OSError, ValueError, TypeError):
        return False


def instance_lock(path):
    """An OS lock releases on crashes/reboots; a stale file never blocks startup."""
    file = path.open("a+b")
    if file.tell() == 0:
        file.write(b"\0")
        file.flush()
    file.seek(0)
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return file
    except OSError:
        file.close()
        return None


def write_state(**state):
    path = DATA / "supervisor.json"
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({"pid": os.getpid(), "updated_at": datetime.now().isoformat(timespec="seconds"),
                                    **state}), encoding="utf-8")
    os.replace(temporary, path)


class WindowsProcess:
    """Wait on the original process object, even if Windows reuses its PID."""

    def __init__(self, pid):
        import ctypes
        from ctypes import wintypes

        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        self.api.OpenProcess.restype = wintypes.HANDLE
        self.api.CloseHandle.argtypes = [wintypes.HANDLE]
        self.api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        self.api.WaitForSingleObject.restype = wintypes.DWORD
        self.api.WaitForMultipleObjects.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE),
                                                   wintypes.BOOL, wintypes.DWORD]
        self.api.WaitForMultipleObjects.restype = wintypes.DWORD
        self.pid = pid
        self.handle = self.api.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        self.handle_type = wintypes.HANDLE
        self.error = lambda: ctypes.WinError(ctypes.get_last_error())

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.api.CloseHandle(self.handle)

    def exited(self, timeout=0):
        result = self.api.WaitForSingleObject(self.handle, int(timeout * 1000))
        if result == 0:
            return True
        if result == 258:  # WAIT_TIMEOUT
            return False
        raise self.error()

    def exits_before(self, worker):
        try:
            child = WindowsProcess(worker.pid)
        except OSError:
            if worker.poll() is not None:
                return False
            raise
        with child:
            handles = (self.handle_type * 2)(self.handle, child.handle)
            result = self.api.WaitForMultipleObjects(2, handles, False, 0xFFFFFFFF)
            if result in (0, 1):
                return result == 0
            raise self.error()


def stop_worker(worker):
    # EOF wakes the server even when it's blocked waiting for a request.
    worker.stdin.close()
    try:
        worker.wait(timeout=3)
    except subprocess.TimeoutExpired:
        worker.kill()
        worker.wait()


def supervise(owner_pid=0):
    owner_context = WindowsProcess(owner_pid) if owner_pid else nullcontext()
    with owner_context as owner:
        lock_path = DATA / "service.lock"
        lock = instance_lock(lock_path)
        if lock is None and owner:
            # The worker may have closed its socket while its supervisor is
            # still recording the clean exit and holding the instance lock.
            deadline = time.monotonic() + 6
            while lock is None and time.monotonic() < deadline:
                if owner.exited(0.15):
                    return 0
                lock = instance_lock(lock_path)
        if lock is None:
            return 0
        with lock:
            return supervise_worker(owner)


def supervise_worker(owner):
    if owner and owner.exited():
        return 0
    if service_healthy():
        return 0
    worker_env = os.environ.copy()
    if owner:
        # Zotero owns shutdown. Keep its search worker ready between requests.
        worker_env.setdefault("ZQS_IDLE_SECONDS", "0")
    for attempt in range(2):
        # Absolute paths and cwd work without PATH or an activated virtualenv.
        worker = subprocess.Popen([sys.executable, "-u", str(ROOT / "launcher.py"), "--worker", "--watch-supervisor"],
            cwd=ROOT, env=worker_env, stdin=subprocess.PIPE,
            stdout=sys.stdout, stderr=sys.stderr,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        try:
            write_state(state="running", worker_pid=worker.pid, owner_pid=owner.pid if owner else None)
            if owner and owner.exits_before(worker):
                stop_worker(worker)
                write_state(state="stopped", reason="owner-exited")
                return 0
            code = worker.wait()
        finally:
            worker.stdin.close()
        if code == 0:
            write_state(state="stopped", reason="idle-or-shutdown")
            return 0
        print(f"[{datetime.now().isoformat(timespec='seconds')}] Search worker exited ({code})", flush=True)
        if attempt == 0:
            write_state(state="retrying", exit_code=code, retry_in=2)
            if owner:
                if owner.exited(2):
                    write_state(state="stopped", reason="owner-exited")
                    return 0
            else:
                time.sleep(2)
    write_state(state="stopped", reason="worker-failed", exit_code=code)
    return 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--supervise", action="store_true")
    mode.add_argument("--worker", action="store_true")
    parser.add_argument("--owner-pid", type=int, default=0)
    parser.add_argument("--standalone", action="store_true")
    parser.add_argument("--watch-supervisor", action="store_true")
    args = parser.parse_args()
    # Previous Windows logon entries supplied only --supervise. They must not
    # revive an unattended service after Zotero has closed.
    if not (args.worker or args.owner_pid > 0 or args.standalone):
        return 0
    DATA.mkdir(parents=True, exist_ok=True)
    os.environ["HF_HOME"] = str(DATA / "models")
    os.environ["MPLCONFIGDIR"] = str(DATA / "matplotlib")
    # A PowerShell transcript must never lock the worker's log. pythonw has no
    # standard streams, so redirect both before importing any backend modules.
    with (DATA / "service.log").open("a", encoding="utf-8", buffering=1) as log:
        sys.stdout = sys.stderr = log
        try:
            if args.worker:
                faulthandler.enable(file=log)
                import server
                server.run(supervisor_fd=0 if args.watch_supervisor else None)
                return 0
            return supervise(args.owner_pid)
        except Exception:
            print(f"[{datetime.now().isoformat(timespec='seconds')}] Startup failed", flush=True)
            traceback.print_exc(file=log)
            return 1


if __name__ == "__main__":
    raise SystemExit(main())
