import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import settings


class FakeKeyring:
    def __init__(self):
        self.keys = {}

    def set_password(self, service, account, key):
        self.keys[(service, account)] = key

    def get_password(self, service, account):
        return self.keys.get((service, account))


class SettingsTest(unittest.TestCase):
    def test_speed_mode_default_persistence_provider_preservation_and_validation(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            self.assertEqual(settings.get_settings()["search_mode"], "thorough")
            self.assertTrue(settings.get_settings()["evidence_two_stage"])
            settings.save_settings({"evidence_two_stage":False})
            with self.assertRaises(ValueError):
                settings.save_settings({"evidence_two_stage":"false"})
            settings.save_settings({"provider":"ollama","model":"test","agentic_enabled":False})
            saved = settings.save_settings({"search_mode":"fast"})
            self.assertFalse(saved["evidence_two_stage"])
            self.assertEqual(saved["search_mode"], "fast")
            self.assertEqual(saved["provider"], "ollama")
            self.assertFalse(saved["agentic_enabled"])
            self.assertEqual(settings.get_settings()["search_mode"], "fast")
            self.assertEqual(settings.save_settings({"show_ai_activity":False})["search_mode"], "fast")
            for invalid in ("turbo", None, False, [], {}):
                with self.assertRaises(ValueError): settings.save_settings({"search_mode":invalid})
            self.assertEqual(settings.get_settings()["search_mode"], "fast")
            self.assertEqual(settings.save_settings({"search_mode":"thorough"})["search_mode"], "thorough")

    def test_search_language_persists_normalizes_and_validates(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            self.assertEqual(settings.get_settings()["search_language"], "auto")
            self.assertEqual(settings.save_settings({"search_language":"EN-us"})["search_language"], "en")
            self.assertEqual(settings.save_settings({"provider":"ollama", "model":"test"})["search_language"], "en")
            for value in (None, False, [], "all", "und", "English", "en<script>"):
                with self.assertRaises(ValueError):
                    settings.save_settings({"search_language":value})
            self.assertEqual(settings.get_settings()["search_language"], "en")

    def test_activity_display_persists_across_provider_changes(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            self.assertTrue(settings.get_settings()["show_ai_activity"])
            result = settings.save_settings({"show_ai_activity":False})
            self.assertFalse(result["show_ai_activity"])
            result = settings.save_settings({"provider":"ollama","model":"test"})
            self.assertFalse(result["show_ai_activity"])
            result = settings.save_settings({"show_ai_activity":True})
            self.assertEqual(result["model"], "test")
            self.assertTrue(result["show_ai_activity"])
            with self.assertRaises(ValueError): settings.save_settings({"show_ai_activity":"false"})

    def test_agent_options_persist_without_overwriting_provider_and_validate_limits(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            result = settings.save_settings({"provider":"ollama", "model":"local-model"})
            self.assertTrue(result["agentic_enabled"])
            self.assertEqual(result["agentic_max_steps"], 3)
            result = settings.save_settings({"agentic_enabled":False, "agentic_max_steps":2})
            self.assertEqual(result["provider"], "ollama")
            self.assertEqual(result["model"], "local-model")
            self.assertFalse(result["agentic_enabled"])
            result = settings.save_settings({"provider":"deepseek", "model":"test"})
            self.assertFalse(result["agentic_enabled"])
            self.assertEqual(result["agentic_max_steps"], 2)
            for changes in ({"agentic_max_steps":7}, {"agentic_max_steps":True}, {"agentic_enabled":"false"}):
                with self.assertRaises(ValueError): settings.save_settings(changes)

    def test_key_is_kept_out_of_settings_file_and_response(self):
        with tempfile.TemporaryDirectory() as folder:
            fake = FakeKeyring()
            with patch.object(settings, "DATA_DIR", Path(folder)), \
                    patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                    patch.object(settings, "_keyring", return_value=fake):
                result = settings.save_settings({"provider": "openai", "model": "test-model",
                                                 "api_key": "secret-123"})
                self.assertTrue(result["has_key"])
                self.assertNotIn("secret-123", json.dumps(result))
                self.assertNotIn("secret-123", (Path(folder) / "settings.json").read_text())
                self.assertEqual(settings.get_key("openai"), "secret-123")

    def test_ollama_rejects_remote_endpoint(self):
        with self.assertRaises(ValueError):
            settings.save_settings({"provider": "ollama", "model": "local-model",
                                    "ollama_url": "https://example.com:11434"})

    def test_saved_connections_keep_key_presence_and_ollama_after_switching(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            self.assertIsNone(settings.saved_connections(settings.get_settings())["ollama"])
            settings.save_settings({"provider":"deepseek", "api_key":"dummy-deepseek-key"})
            settings.save_settings({"provider":"ollama", "model":"local-8b", "ollama_url":"http://localhost:11435"})
            settings.save_settings({"provider":"openai", "api_key":"dummy-openai-key"})
            saved = settings.saved_connections(settings.get_settings())
            self.assertEqual(saved, {"api_keys":{"deepseek":True,"openai":True,"anthropic":False},
                                    "ollama":{"model":"local-8b","url":"http://localhost:11435"}})
            self.assertNotIn("dummy-", json.dumps(saved))
            self.assertEqual(settings.save_settings({"provider":"ollama"})["model"], "local-8b")

    def test_evidence_batch_size_persists_and_ignores_legacy_run_limit(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            settings.SETTINGS_PATH.write_text('{"evidence_max_passages":60}', encoding="utf-8")
            self.assertEqual(settings.get_settings()["evidence_batch_size"], 16)
            settings.save_settings({"evidence_batch_size":160})
            settings.save_settings({"provider":"ollama", "model":"test"})
            self.assertEqual(settings.get_settings()["evidence_batch_size"], 160)
            self.assertNotIn("evidence_max_passages", json.loads(settings.SETTINGS_PATH.read_text(encoding="utf-8")))
            self.assertEqual(settings.save_settings({"evidence_batch_size":0})["evidence_batch_size"], 0)
            for value in (True, -1, 1.5, "30", None):
                with self.assertRaises(ValueError):
                    settings.save_settings({"evidence_batch_size":value})
            self.assertEqual(settings.get_settings()["evidence_batch_size"], 0)

    def test_provider_evidence_limits_are_saved_independently(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings,"DATA_DIR",Path(folder)), \
                patch.object(settings,"SETTINGS_PATH",Path(folder)/"settings.json"), \
                patch.object(settings,"_keyring",return_value=FakeKeyring()):
            settings.SETTINGS_PATH.write_text('{"evidence_deepseek_concurrency":20,"evidence_two_stage":false}')
            values = settings.get_settings()
            self.assertEqual(values["evidence_chatgpt_concurrency"],6)
            self.assertFalse(values["evidence_two_stage"])
            for name, value in (("chatgpt",7),("openai",8),("anthropic",3),("ollama",2)):
                key = "evidence_" + name + "_concurrency"
                settings.save_settings({"provider":name,"model":"test",key:value})
                for bad in (0,-1,"3",True,1.5,settings.EVIDENCE_PARALLELISM[name][1]+1):
                    with self.assertRaises(ValueError):
                        settings.save_settings({key:bad})
            saved = settings.save_settings({"provider":"chatgpt","model":"test"})
            self.assertEqual([saved["evidence_"+k+"_concurrency"] for k in
                              ("chatgpt","openai","anthropic","ollama","deepseek")],[7,8,3,2,20])

    def test_deepseek_evidence_concurrency_persists_within_supported_range(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            key = "evidence_deepseek_concurrency"
            self.assertEqual(settings.get_settings()[key], 32)
            self.assertEqual(settings.save_settings({key:128})[key], 128)
            self.assertEqual(settings.save_settings({"provider":"ollama", "evidence_batch_size":160})[key], 128)
            for value in (0, 129, True, 1.5, "8"):
                with self.assertRaises(ValueError):
                    settings.save_settings({key:value})
            self.assertEqual(settings.get_settings()[key], 128)
            self.assertEqual(settings.get_settings()["evidence_batch_size"], 160)

    def test_deepseek_experimental_profile_rolls_back_without_resetting_other_preferences(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            key = "evidence_deepseek_concurrency"
            old = {"provider":"deepseek", "model":"deepseek-v4-pro", key:48, "search_language":"en"}
            for size in (0, 8):
                settings.SETTINGS_PATH.write_text(json.dumps({**old, "evidence_batch_size":size}), encoding="utf-8")
                restored = settings.get_settings()
                self.assertEqual(restored[key], 32)
                self.assertEqual(restored["evidence_batch_size"], 16)
                self.assertEqual(restored["model"], "deepseek-v4-pro")
                self.assertEqual(restored["search_language"], "en")
            self.assertEqual(settings.save_settings({key:48})[key], 48)
            settings.SETTINGS_PATH.write_text(json.dumps({**old, "evidence_batch_size":32}), encoding="utf-8")
            self.assertEqual(settings.get_settings()[key], 48)
            self.assertEqual(settings.get_settings()["evidence_batch_size"], 32)

    def test_deepseek_request_group_size_and_pause_are_configurable(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            size, pause = "evidence_deepseek_burst_size", "evidence_deepseek_pause"
            self.assertEqual(settings.get_settings()[size], 16)
            self.assertEqual(settings.get_settings()[pause], 1)
            settings.save_settings({size:4})
            saved = settings.save_settings({pause:0})
            self.assertEqual((saved[size], saved[pause]), (4, 0))
            for value in ({size:0}, {size:129}, {pause:-1}, {pause:31}, {pause:True}):
                with self.assertRaises(ValueError):
                    settings.save_settings(value)
            self.assertEqual((settings.get_settings()[size], settings.get_settings()[pause]), (4, 0))

    def test_deepseek_flash_is_the_default_and_a_saved_model_takes_precedence(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(settings, "SETTINGS_PATH", Path(folder) / "settings.json"), \
                patch.object(settings, "_keyring", return_value=FakeKeyring()):
            saved = settings.save_settings({"provider":"deepseek"})
            self.assertEqual(saved["model"], "deepseek-flash")
            self.assertEqual(saved["evidence_batch_size"], 16)
            self.assertEqual(saved["evidence_deepseek_concurrency"], 32)
            self.assertEqual(saved["evidence_deepseek_burst_size"], 16)
            self.assertEqual(saved["evidence_deepseek_pause"], 1)
            settings.save_settings({"model":"deepseek-v4-pro"})
            self.assertEqual(settings.get_settings()["model"], "deepseek-v4-pro")


if __name__ == "__main__":
    unittest.main()
