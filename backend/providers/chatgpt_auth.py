"""Sign in with ChatGPT for the Windows desktop add-on."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlencode, urlsplit

import settings
from providers.windows_crypto import protect_credentials, verify_rs256

ISSUER = "https://auth.openai.com"
AUTHORIZE = ISSUER + "/api/accounts/authorize"
TOKEN_URL = ISSUER + "/api/accounts/oauth/token"
REVOKE_URL = ISSUER + "/api/accounts/oauth/revoke"
JWKS_URL = ISSUER + "/.well-known/jwks.json"
RESOURCE = "https://api.openai.com/v1"
USAGE_URL = "https://chatgpt.com/settings/usage"
PLAN_SCOPE = "chatgpt.tokens.use.direct"
SCOPE = f"openid profile email offline_access resource.invoke {PLAN_SCOPE}"
CALLBACK = "/auth/callback"
SIGN_IN_SECONDS = 300


class ChatGPTPlanError(ValueError):
    def __init__(self, message, code=""):
        super().__init__("ChatGPT: " + message)
        self.code = code


class RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


open_request = urllib.request.build_opener(RejectRedirects()).open


def error_code(value):
    error = value.get("error", "") if isinstance(value, dict) else ""
    code = error.get("code") if isinstance(error, dict) else error
    return code if isinstance(code, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", code) else ""


def response_error(exc, message):
    with exc:
        try:
            code = error_code(json.loads(exc.read(65536)))
        except (ValueError, OSError):
            code = ""
    return ChatGPTPlanError(f"{message} (HTTP {exc.code})", code)


def request_json(url, form=None, token=None):
    headers = {"Accept":"application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = None
    if form is not None:
        data = urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    try:
        with open_request(urllib.request.Request(url, data=data, headers=headers), timeout=12) as response:
            body = response.read(1024 * 1024 + 1)
            if len(body) > 1024 * 1024:
                raise ValueError("Oversized response")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as error:
        raise response_error(error, "Authorization or account request failed") from None
    except (OSError, ValueError):
        raise ChatGPTPlanError("Authorization service is unavailable") from None


def b64url(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def unbase64(value):
    return base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)


def verified_identity(id_token, client_id, nonce, access_token):
    try:
        encoded_header, encoded_claims, encoded_sig = id_token.split(".")
        header = json.loads(unbase64(encoded_header))
        claims = json.loads(unbase64(encoded_claims))
        if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str) or not header["kid"] or header.get("crit"):
            raise ValueError()
        jwk = next(key for key in request_json(JWKS_URL)["keys"] if key.get("kid") == header["kid"]
                   and key.get("kty") == "RSA" and key.get("use", "sig") == "sig"
                   and key.get("alg", "RS256") == "RS256")
        signed = (encoded_header + "." + encoded_claims).encode("ascii")
        if not verify_rs256(unbase64(jwk["n"]), unbase64(jwk["e"]), signed, unbase64(encoded_sig)):
            raise ValueError()
        now = time.time()
        aud = claims.get("aud")
        audiences = aud if isinstance(aud, list) else [aud]
        if (claims.get("iss") != ISSUER or client_id not in audiences or
                (len(audiences) > 1 and claims.get("azp") != client_id) or
                claims.get("azp", client_id) != client_id or
                type(claims.get("exp")) is not int or claims["exp"] < now - 30 or
                type(claims.get("iat")) is not int or claims["iat"] > now + 30 or
                (claims.get("nbf") is not None and
                 (type(claims["nbf"]) is not int or claims["nbf"] > now + 30)) or
                claims.get("nonce") != nonce or not isinstance(claims.get("sub"), str) or not claims["sub"]):
            raise ValueError()
        if "at_hash" in claims:
            access_hash = b64url(hashlib.sha256(access_token.encode("ascii")).digest()[:16])
            if not hmac.compare_digest(claims["at_hash"], access_hash):
                raise ValueError()
        return claims
    except ChatGPTPlanError:
        raise
    except (AttributeError, KeyError, OSError, StopIteration, TypeError, ValueError):
        raise ChatGPTPlanError("The account identity could not be verified") from None


def token_fields(reply, previous=None):
    previous = previous or {}
    if (not isinstance(reply, dict) or str(reply.get("token_type", "")).lower() != "bearer" or
            not isinstance(reply.get("access_token"), str) or not reply["access_token"] or
            type(reply.get("expires_in")) is not int or reply["expires_in"] <= 0):
        raise ChatGPTPlanError("Authorization did not return valid credentials")
    scope = reply.get("scope")
    if scope is not None and not isinstance(scope, str):
        raise ChatGPTPlanError("Authorization returned invalid permissions")
    scopes = scope.split() if scope is not None else previous.get("scopes", [])
    refresh = reply.get("refresh_token", "")
    if not isinstance(refresh, str) or (PLAN_SCOPE in scopes and "offline_access" in scopes and not refresh):
        raise ChatGPTPlanError("Authorization did not return renewable credentials")
    earliest = reply.get("earliest_refresh_at")
    return {"access_token":reply["access_token"], "refresh_token":refresh, "scopes":scopes,
            "expires_at":time.time() + reply["expires_in"],
            "refresh_after":earliest if type(earliest) in (int, float) else 0}


class ChatGPTAccounts:
    def __init__(self):
        self.lock = threading.RLock()
        self.pending = {}

    @property
    def path(self):
        return settings.DATA_DIR / "chatgpt-accounts.dpapi"

    def _load(self):
        try:
            return json.loads(protect_credentials(self.path.read_bytes(), decrypt=True))
        except FileNotFoundError:
            return {"host_id":"", "active":"", "accounts":{}}
        except (AttributeError, OSError, ValueError):
            raise ChatGPTPlanError("The Windows account store could not be read") from None

    def _save(self, data):
        temporary = self.path.with_name(self.path.name + "." + uuid.uuid4().hex + ".tmp")
        try:
            encrypted = protect_credentials(json.dumps(data).encode())
            temporary.parent.mkdir(parents=True, exist_ok=True)
            with temporary.open("xb") as file:
                file.write(encrypted)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, self.path)
        except (AttributeError, OSError):
            raise ChatGPTPlanError("Windows could not save the protected connection") from None
        finally:
            temporary.unlink(missing_ok=True)

    def summary(self):
        with self.lock:
            data = self._load()
            return {"active":data["active"], "accounts":[
                {"id":client_id, "label":profile["label"], "connected":bool(profile.get("access_token")),
                 "plan_enabled":PLAN_SCOPE in profile.get("scopes", []) and bool(profile.get("access_token"))}
                for client_id, profile in data["accounts"].items()]}

    def active_id(self):
        with self.lock:
            return self._load()["active"]

    def select(self, client_id):
        with self.lock:
            data = self._load()
            if client_id not in data["accounts"]:
                raise ChatGPTPlanError("Choose a saved account")
            data["active"] = client_id
            self._save(data)
            return self.summary()

    def start(self, client_id=""):
        with self.lock:
            if self.pending.get("state") == "waiting":
                self.pending["state"] = "cancelled"
            saved = self._load()
            if client_id and client_id not in saved["accounts"]:
                raise ChatGPTPlanError("Choose a saved account")
            if not saved["host_id"]:
                saved["host_id"] = uuid.uuid4().urn
                self._save(saved)
            attempt = {"id":secrets.token_urlsafe(24), "oauth_state":secrets.token_urlsafe(32),
                       "nonce":secrets.token_urlsafe(32), "verifier":secrets.token_urlsafe(48),
                       "state":"waiting", "client_id":client_id}
            accounts = self

            class CallbackHandler(BaseHTTPRequestHandler):
                def setup(self):
                    self.request.settimeout(4)
                    super().setup()

                def log_message(self, *_):
                    pass

                def do_GET(self):
                    parsed = urlsplit(self.path)
                    if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}" or parsed.path != CALLBACK:
                        self.send_error(404)
                        return
                    try:
                        query = parse_qs(parsed.query, max_num_fields=12)
                    except ValueError:
                        self.send_error(400)
                        return
                    if query.get("state") != [attempt["oauth_state"]]:
                        self.send_error(400, "Invalid sign-in state")
                        return
                    accounts._finish(attempt, query)
                    ok = attempt["state"] == "complete"
                    message = ("Return to Zotero to finish setting up ChatGPT." if ok else
                               "ChatGPT sign-in did not finish. Return to Zotero for details.")
                    self.send_response(200 if ok else 400)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Referrer-Policy", "no-referrer")
                    self.end_headers()
                    self.wfile.write(message.encode())

            listener = HTTPServer(("127.0.0.1", 0), CallbackHandler)
            listener.timeout = .5
            attempt["redirect_uri"] = f"http://127.0.0.1:{listener.server_port}{CALLBACK}"
            params = {"client_id":client_id or "dynamic_agent_client", "ext_agent_host_id":saved["host_id"],
                      "response_type":"code", "redirect_uri":attempt["redirect_uri"], "resource":RESOURCE,
                      "scope":SCOPE, "state":attempt["oauth_state"], "nonce":attempt["nonce"],
                      "code_challenge_method":"S256",
                      "code_challenge":b64url(hashlib.sha256(attempt["verifier"].encode()).digest())}
            if not client_id:
                params["agent_name_hint"] = "Zitatlotse"
            elif saved["accounts"][client_id].get("email"):
                params["login_hint"] = saved["accounts"][client_id]["email"]
            self.pending = attempt
            threading.Thread(target=self._listen, args=(listener, attempt), daemon=True).start()
            return {"attempt":attempt["id"], "authorize_url":AUTHORIZE + "?" + urlencode(params)}

    def _listen(self, listener, attempt):
        deadline = time.monotonic() + SIGN_IN_SECONDS
        with listener:
            while attempt["state"] == "waiting" and time.monotonic() < deadline:
                listener.handle_request()
        with self.lock:
            if attempt["state"] == "waiting":
                attempt.update(state="failed", message="ChatGPT: Sign-in expired")

    def _finish(self, attempt, query):
        try:
            if attempt["state"] != "waiting":
                return
            if query.get("error"):
                raise ChatGPTPlanError("Sign-in was declined or interrupted")
            client_values = query.get("client_id", [])
            codes = query.get("code", [])
            saved_id = attempt["client_id"]
            client = saved_id if not client_values else client_values[0]
            if (len(client_values) > 1 or (saved_id and client != saved_id) or client == "dynamic_agent_client"
                    or not re.fullmatch(r"[a-zA-Z0-9_.-]{8,180}", client) or len(codes) != 1 or not codes[0]):
                raise ChatGPTPlanError("The sign-in callback was incomplete")
            reply = request_json(TOKEN_URL, {"grant_type":"authorization_code", "client_id":client,
                "code":codes[0], "redirect_uri":attempt["redirect_uri"], "resource":RESOURCE,
                "code_verifier":attempt["verifier"]})
            tokens = token_fields(reply)
            id_token = reply.get("id_token")
            identity = verified_identity(id_token, client, attempt["nonce"], tokens["access_token"])
            with self.lock:
                if attempt["state"] != "waiting":
                    return
                data = self._load()
                previous = data["accounts"].get(client)
                if previous and (previous["issuer"], previous["subject"]) != (identity["iss"], identity["sub"]):
                    raise ChatGPTPlanError("This sign-in returned a different account")
                email = identity.get("email", "") if identity.get("email_verified") is True else ""
                email = email[:180] if isinstance(email, str) else ""
                label = previous["label"] if previous else f"{email or 'ChatGPT'} · {len(data['accounts']) + 1}"
                data["accounts"][client] = {**tokens, "id_token":id_token, "email":email,
                    "issuer":identity["iss"], "subject":identity["sub"], "label":label}
                data["active"] = client
                self._save(data)
                attempt.update(state="complete", first_plan=not data.get("used_plan") and PLAN_SCOPE in tokens["scopes"])
        except ChatGPTPlanError as error:
            with self.lock:
                if attempt["state"] == "waiting":
                    attempt.update(state="failed", message=str(error))

    def status(self, attempt_id, cancel=False):
        with self.lock:
            attempt = self.pending
            if not re.fullmatch(r"[a-zA-Z0-9_-]{32}", attempt_id) or not hmac.compare_digest(attempt.get("id", ""), attempt_id):
                return {"state":"cancelled"}
            if cancel and attempt["state"] == "waiting":
                attempt["state"] = "cancelled"
            result = {key:attempt[key] for key in ("state", "message", "first_plan") if key in attempt}
            if result["state"] == "complete":
                result["connection"] = self.summary()
                if result.pop("first_plan", False):
                    data = self._load()
                    data["used_plan"] = True
                    self._save(data)
                    attempt["first_plan"] = False
                    result["first_plan"] = True
            return result

    def access_token(self, client_id):
        with self.lock:
            data = self._load()
            profile = data["accounts"].get(client_id, {})
            if not profile.get("access_token") or PLAN_SCOPE not in profile.get("scopes", []):
                raise ChatGPTPlanError("Connect an account and enable ChatGPT plan usage")
            now = time.time()
            if profile["expires_at"] > now and (profile["expires_at"] > now + 45 or now < profile["refresh_after"]):
                return profile["access_token"]
            if not profile["refresh_token"]:
                raise ChatGPTPlanError("Sign in again to renew access")
            try:
                reply = request_json(TOKEN_URL, {"grant_type":"refresh_token", "client_id":client_id,
                    "refresh_token":profile["refresh_token"], "resource":RESOURCE})
                tokens = token_fields(reply, profile)
            except ChatGPTPlanError as error:
                if error.code in {"invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
                                  "refresh_token_invalidated", "refresh_token_reused"}:
                    self._clear_tokens(profile)
                    self._save(data)
                    raise ChatGPTPlanError("Sign in again to renew access") from None
                raise
            profile.update(tokens)
            self._save(data)
            if PLAN_SCOPE not in tokens["scopes"]:
                raise ChatGPTPlanError("Enable ChatGPT plan usage to continue")
            return tokens["access_token"]

    @staticmethod
    def _clear_tokens(profile):
        for key in ("access_token", "refresh_token", "id_token", "scopes", "expires_at", "refresh_after"):
            profile.pop(key, None)

    def sign_out(self, client_id):
        with self.lock:
            data = self._load()
            profile = data["accounts"].get(client_id)
            if not profile:
                raise ChatGPTPlanError("Choose a saved account")
            revoked = True
            if profile.get("refresh_token"):
                try:
                    request_json(REVOKE_URL, {"token":profile["refresh_token"], "token_type_hint":"refresh_token",
                                              "client_id":client_id})
                except ChatGPTPlanError:
                    revoked = False
            self._clear_tokens(profile)
            self._save(data)
            return {"revoked":revoked, "connection":self.summary()}


chatgpt_accounts = ChatGPTAccounts()
