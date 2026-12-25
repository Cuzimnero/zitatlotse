"""Check startup identity, OS locks and recovery without loading ML models."""
import io
import json
from contextlib import nullcontext
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import launcher


class LauncherTests(unittest.TestCase):
    def test_health_accepts_only_this_service(self):
        for value, expected in [
            ({"ok": True, "service": "zitatlotse"}, True),
            ({"ok": True, "version": "0.26.2", "models_cached": False}, True),
            ({"ok": True}, False), ({"ok": False, "service": "zitatlotse"}, False),
            ([], False),
        ]:
            with self.subTest(value=value), patch.object(launcher, "urlopen", return_value=io.StringIO(json.dumps(value))):
                self.assertEqual(launcher.service_healthy(), expected)
        with patch.object(launcher, "urlopen", side_effect=OSError("offline")):
            self.assertFalse(launcher.service_healthy())

    def test_os_lock_releases_and_stale_file_does_not_block(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "service.lock"
            first = launcher.instance_lock(path)
            self.assertIsNotNone(first)
            try:
                self.assertIsNone(launcher.instance_lock(path))
            finally:
                first.close()
            self.assertTrue(path.exists())
            second = launcher.instance_lock(path)
            self.assertIsNotNone(second)
            second.close()

    def test_duplicate_supervisor_never_spawns_worker(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(launcher, "DATA", Path(directory)):
            lock = launcher.instance_lock(Path(directory) / "service.lock")
            try:
                with patch.object(launcher.subprocess, "Popen") as spawn:
                    self.assertEqual(launcher.supervise(), 0)
                    spawn.assert_not_called()
            finally:
                lock.close()

    def test_existing_service_is_reused(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(launcher, "DATA", Path(directory)), \
             patch.object(launcher, "service_healthy", return_value=True), patch.object(launcher.subprocess, "Popen") as spawn:
            self.assertEqual(launcher.supervise(), 0)
            spawn.assert_not_called()

    def test_owner_start_waits_for_previous_supervisor_to_release_lock(self):
        owner = Mock()
        owner.exited.return_value = False
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "service.lock"
            lock = path.open("a+b")
            with patch.object(launcher, "DATA", Path(directory)), \
                 patch.object(launcher, "WindowsProcess", return_value=nullcontext(owner)), \
                 patch.object(launcher, "instance_lock", side_effect=[None, lock]) as acquire, \
                 patch.object(launcher, "supervise_worker", return_value=0) as run:
                self.assertEqual(launcher.supervise(42), 0)
                self.assertEqual(acquire.call_count, 2)
                owner.exited.assert_called_once_with(0.15)
                run.assert_called_once_with(owner)
                self.assertTrue(lock.closed)

    def test_owner_exit_while_waiting_for_lock_abandons_start(self):
        owner = Mock()
        owner.exited.return_value = True
        with patch.object(launcher, "WindowsProcess", return_value=nullcontext(owner)), \
             patch.object(launcher, "instance_lock", return_value=None) as acquire, \
             patch.object(launcher, "supervise_worker") as run:
            self.assertEqual(launcher.supervise(42), 0)
            acquire.assert_called_once()
            run.assert_not_called()

    def test_worker_crash_retries_once_then_waits_for_new_search(self):
        first = Mock(pid=101)
        first.wait.return_value = 1
        second = Mock(pid=102)
        second.wait.return_value = 2
        with tempfile.TemporaryDirectory() as directory, patch.object(launcher, "DATA", Path(directory)), \
             patch.object(launcher, "service_healthy", return_value=False), \
             patch.object(launcher.subprocess, "Popen", side_effect=[first, second]) as spawn, \
             patch.object(launcher.time, "sleep") as pause, patch("builtins.print"):
            self.assertEqual(launcher.supervise(), 1)
            self.assertEqual(spawn.call_count, 2)
            pause.assert_called_once_with(2)
            self.assertEqual(spawn.call_args.args[0][-3:], [str(launcher.ROOT / "launcher.py"), "--worker", "--watch-supervisor"])
            self.assertEqual(spawn.call_args.kwargs["cwd"], launcher.ROOT)
            state = json.loads((Path(directory) / "supervisor.json").read_text(encoding="utf-8"))
            self.assertEqual(state["reason"], "worker-failed")
            self.assertEqual(state["exit_code"], 2)
            lock = launcher.instance_lock(Path(directory) / "service.lock")
            self.assertIsNotNone(lock)
            lock.close()

    def test_idle_worker_exit_is_not_restarted(self):
        worker = Mock(pid=101)
        worker.wait.return_value = 0
        with tempfile.TemporaryDirectory() as directory, patch.object(launcher, "DATA", Path(directory)), \
             patch.object(launcher, "service_healthy", return_value=False), \
             patch.object(launcher.subprocess, "Popen", return_value=worker) as spawn:
            self.assertEqual(launcher.supervise(), 0)
            spawn.assert_called_once()
            worker.stdin.close.assert_called_once()

    def test_owner_exit_closes_worker_pipe_without_restarting(self):
        worker = Mock(pid=101)
        owner = Mock(pid=42)
        owner.exited.return_value = False
        owner.exits_before.return_value = True
        with tempfile.TemporaryDirectory() as directory, patch.object(launcher, "DATA", Path(directory)), \
             patch.object(launcher, "service_healthy", return_value=False), \
             patch.object(launcher, "WindowsProcess", return_value=nullcontext(owner)), \
             patch.dict(launcher.os.environ, {}, clear=True), \
             patch.object(launcher.subprocess, "Popen", return_value=worker) as spawn:
            self.assertEqual(launcher.supervise(42), 0)
            spawn.assert_called_once()
            self.assertEqual(spawn.call_args.kwargs["env"]["ZQS_IDLE_SECONDS"], "0")
            worker.wait.assert_called_once_with(timeout=3)
            worker.stdin.close.assert_called()
            worker.kill.assert_not_called()


if __name__ == "__main__":
    unittest.main()
