import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import urlopen

import agent_search
import chatgpt_auth as auth
import chatgpt_responses as inference
import server
import settings
from search_usage import IncompleteModelResponse, track_model_usage


FIXTURE_JWK = {"kid":"fixture", "use":"sig", "kty":"RSA", "e":"AQAB",
               "n":"r8q_cnZqe2mEWZu-0EmELgxowGSdPuRIqOY0mTbGxGJOoA1kj1Pxlfq4Z52Xa-cTM0spJbzttAtOnTHfbGt-5OH9qU1TP75Jz84PN3hwc_2y8H3mGOJTnoKxQxLcgZMMY4YMS-TMmaqqbr19DjcJnn1wpxg6SNYc3oiDSOmBB1EGdV-RBSAG86WjCx3zqsfDn2aeegd3FipAWBBaBlQk1Ji4tiou_cwGpeio-PuPrtiMqoVGhk1Zg_AuXGwYNQfpNDcv6i-3BlCs_13_J_GR2mtLA3LRy2u1eI-7J0-pkUn78bkXrpiDBDmdsPDcd_W0wtSXzqG-JkQt1DrzJtRcGw"}
FIXTURE_ID_TOKEN = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImZpeHR1cmUifQ.eyJpc3MiOiJodHRwczovL2F1dGgub3BlbmFpLmNvbSIsImF1ZCI6Im9haWFwcF9maXh0dXJlIiwic3ViIjoidW5pdC10ZXN0IiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDM2MDAsIm5vbmNlIjoidW5pdC1ub25jZSIsImF0X2hhc2giOiJxd2Z6a0Frenk2UF92SVJLd3d0ZG93In0.TOy7mp64bT00m16kcs096YR8sw4Nlxk5pnRG1D8P8BJSTbdPY7KIJp7l6jyiGCBQxzwPm9dNuuqonfGP6XF4ep6Wu3S6CMvyn3Ky1QlznlWgw5z6rcrIo2KqiMUfcm61gfa5WXTtIivomwaMm2JShx8KtbMaR08dLPJdP8YFsudGojovW9zeUdq-lOzFdBdlZ2zOcLV60zMPfne-9nIdTHkO197qKy96DPVyCAtAb54ZsX6GO3Tr7m4ccpH3B5NZLgtAtDHnnimEsAsxLsUQJQbkbDMCq2uup6Anq4UX61aFpAxBmJC2NtFtyOyDWWNJmEQihA7sZ3KLRRkSuJYJeg"
CLIENT_ID = "oaiapp_fixture"


def tokens(access="fixture-access", refresh="fixture-refresh", scope=auth.SCOPE):
    return {"token_type":"Bearer", "expires_in":3600, "scope":scope, "access_token":access,
            "refresh_token":refresh, "id_token":"fixture"}


def sse(*events):
    return io.BytesIO(b"".join(b"data: " + json.dumps(event).encode() + b"\r\n\r\n" for event in events))


class ChatGPTTest(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt", "Windows CNG")
    def test_chatgpt_validates_id_signature_nonce_audience_and_access_hash(self):
        with patch.object(auth, "request_json", return_value={"keys":[FIXTURE_JWK]}), \
                patch.object(auth.time, "time", return_value=1800000010):
            self.assertEqual(auth.verified_identity(FIXTURE_ID_TOKEN, CLIENT_ID, "unit-nonce", "fixture-access")["sub"],
                             "unit-test")
            for arguments in [
                (FIXTURE_ID_TOKEN, CLIENT_ID, "wrong", "fixture-access"),
                (FIXTURE_ID_TOKEN, "wrong-audience", "unit-nonce", "fixture-access"),
                (FIXTURE_ID_TOKEN, CLIENT_ID, "unit-nonce", "wrong-access"),
                (FIXTURE_ID_TOKEN[:-10] + "A" * 10, CLIENT_ID, "unit-nonce", "fixture-access"),
            ]:
                with self.assertRaises(auth.ChatGPTPlanError):
                    auth.verified_identity(*arguments)

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_chatgpt_loopback_rejects_bad_state_and_saves_protected_accounts(self):
        manager = auth.ChatGPTAccounts()
        identity = {"iss":auth.ISSUER, "sub":"fixture", "email":"fixture@example.invalid", "email_verified":True}
        with tempfile.TemporaryDirectory() as folder, patch.object(settings, "DATA_DIR", Path(folder)), \
                patch.object(auth, "request_json", return_value=tokens()) as exchange, \
                patch.object(auth, "verified_identity", return_value=identity):
            started = manager.start()
            url = urlsplit(started["authorize_url"])
            parameters = {key:items[0] for key, items in parse_qs(url.query).items()}
            self.assertEqual(url.hostname, "auth.openai.com")
            self.assertEqual(parameters["client_id"], "dynamic_agent_client")
            redirect = parameters["redirect_uri"]
            with self.assertRaises(HTTPError) as wrong:
                urlopen(redirect + "?state=wrong&code=test", timeout=3)
            wrong.exception.close()
            exchange.assert_not_called()
            callback = {"state":parameters["state"], "code":"test", "client_id":CLIENT_ID}
            with urlopen(redirect + "?" + urlencode(callback), timeout=3) as reply:
                self.assertEqual(reply.status, 200)
            expected_url, grant = exchange.call_args.args
            self.assertEqual(expected_url, auth.TOKEN_URL)
            self.assertEqual(grant["client_id"], CLIENT_ID)
            self.assertEqual(grant["redirect_uri"], redirect)
            self.assertEqual(parameters["code_challenge"], auth.b64url(hashlib.sha256(grant["code_verifier"].encode()).digest()))
            done = manager.status(started["attempt"])
            self.assertTrue(done["first_plan"])
            self.assertNotIn("first_plan", manager.status(started["attempt"]))
            self.assertEqual(done["connection"]["active"], CLIENT_ID)
            self.assertNotIn("fixture-access", json.dumps(done))
            self.assertNotIn(b"fixture-refresh", manager.path.read_bytes())
            self.assertEqual(auth.ChatGPTAccounts().access_token(CLIENT_ID), "fixture-access")
            again = manager.start(CLIENT_ID)
            params = parse_qs(urlsplit(again["authorize_url"]).query)
            self.assertEqual(params["client_id"], [CLIENT_ID])
            self.assertEqual(params["ext_agent_host_id"], [parameters["ext_agent_host_id"]])
            self.assertEqual(manager.status(again["attempt"], cancel=True)["state"], "cancelled")
            self.assertTrue(manager.sign_out(CLIENT_ID)["revoked"])
            self.assertEqual(exchange.call_args.args[0], auth.REVOKE_URL)
            with self.assertRaises(auth.ChatGPTPlanError):
                manager.access_token(CLIENT_ID)

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_chatgpt_serializes_refresh_and_rotates_the_saved_token(self):
        manager = auth.ChatGPTAccounts()
        with tempfile.TemporaryDirectory() as folder, patch.object(settings, "DATA_DIR", Path(folder)):
            original = {**auth.token_fields(tokens()), "expires_at":time.time() - 1}
            manager._save({"host_id":"fixture", "active":CLIENT_ID, "accounts":{CLIENT_ID:original}})
            results = []
            with patch.object(auth, "request_json", return_value=tokens("new-access","new-refresh")) as exchange:
                workers = [threading.Thread(target=lambda: results.append(manager.access_token(CLIENT_ID))) for _ in range(3)]
                for worker in workers:
                    worker.start()
                for worker in workers:
                    worker.join(3)
                self.assertEqual(results, ["new-access"] * 3)
                exchange.assert_called_once()
            self.assertEqual(manager._load()["accounts"][CLIENT_ID]["refresh_token"], "new-refresh")

    def test_chatgpt_models_come_from_the_selected_account_catalog(self):
        listing = {"models":[{"slug":"fixture-model", "display_name":"Fixture Model", "visibility":"list"},
                             {"slug":"hidden", "display_name":"Hidden", "visibility":"hidden"}]}
        with patch.object(auth.chatgpt_accounts, "access_token", return_value="fixture-access") as access, \
                patch.object(inference, "request_json", return_value=listing) as send:
            result = inference.models_for_account(CLIENT_ID)
        access.assert_called_once_with(CLIENT_ID)
        send.assert_called_once_with(auth.RESOURCE + "/models", token="fixture-access")
        self.assertEqual(result, [{"id":"fixture-model", "label":"Fixture Model"}])

    def test_chatgpt_uses_responses_stream_and_reports_usage(self):
        reply = {"output":[{"type":"message","content":[{"type":"output_text","text":'{"ok":true}'}]}],
                 "usage":{"input_tokens":31,"output_tokens":4}}
        measured = []
        with patch.object(auth.chatgpt_accounts, "access_token", return_value="fixture-access"), \
                patch.object(inference, "open_request", return_value=sse({"type":"response.completed", "response":reply})) as send, \
                track_model_usage(lambda usage, elapsed: measured.append((usage, elapsed))):
            self.assertEqual(server.call_llm("Return JSON", {"provider":"chatgpt","model":"fixture","_chatgpt_account":CLIENT_ID}),
                             '{"ok":true}')
        sent = send.call_args.args[0]
        self.assertEqual(sent.full_url, auth.RESOURCE + "/responses")
        self.assertEqual(sent.get_header("Authorization"), "Bearer fixture-access")
        request = json.loads(sent.data)
        self.assertTrue(request["stream"])
        self.assertFalse(request["store"])
        self.assertNotIn("max_output_tokens", request)
        self.assertEqual(measured[0][0], (31, 4))

    def test_chatgpt_plan_limit_is_distinct_from_an_interrupted_stream(self):
        with self.assertRaises(auth.ChatGPTPlanError) as limited:
            inference.completed_response(sse({"type":"response.failed","response":{"error":{"code":inference.LIMIT_CODE}}}),
                                         time.monotonic() + 1)
        self.assertEqual(limited.exception.code, inference.LIMIT_CODE)
        with self.assertRaises(IncompleteModelResponse):
            inference.completed_response(sse({"type":"response.output_text.delta","delta":"Partial"}), time.monotonic() + 1)

    def test_chatgpt_native_tools_use_a_namespace_and_preserve_references(self):
        messages = [{"role":"user","content":"Find a passage"}]
        native = {"type":"function_call","call_id":"call_1","name":"search_library",
                  "arguments":'{"query":"methods","language":"en"}'}
        with patch.object(agent_search, "responses", return_value={"output":[native]}) as send:
            turn = agent_search.call_agent_model(messages, "Search first", {"provider":"chatgpt","model":"fixture"},
                                                 lambda _: "", search_only=True)
        self.assertEqual(send.call_args.args[0]["tools"][0]["type"], "namespace")
        self.assertEqual(turn["calls"][0]["id"], "call_1")
        agent_search.append_tool_results(messages, "chatgpt", [(turn["calls"][0], {"passages":[]})])
        self.assertEqual(messages[-1]["call_id"], "call_1")
