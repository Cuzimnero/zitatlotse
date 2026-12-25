"""Use the public Responses API with a granted ChatGPT plan connection."""

import json
import time
import urllib.error
from urllib.request import Request

from providers.chatgpt_auth import ChatGPTPlanError, RESOURCE, chatgpt_accounts, error_code, open_request, request_json, response_error
from providers.search_usage import IncompleteModelResponse, ModelRateLimited, read_model_response

LIMIT_CODE = "subscription_sharing_usage_limit_exceeded"
TEMPORARY_LIMITS = {"rate_limit_exceeded", "rate_limit_error", "too_many_requests"}


def plan_error(code):
    messages = {
        LIMIT_CODE: "Plan or app usage limit reached. Manage usage in ChatGPT settings.",
        "subscription_sharing_user_not_eligible": "This account or workspace cannot share its ChatGPT plan",
        "subscription_sharing_usage_unavailable": "ChatGPT plan usage is temporarily unavailable",
        "subscription_sharing_unsupported_capability": "This model or account does not support the requested feature",
        "subscription_sharing_invalid_user": "The connection is no longer valid. Sign in again.",
        "chatpass_v2_scope_not_authorized": "Enable ChatGPT plan usage for this connection",
    }
    return ChatGPTPlanError(messages.get(code, "The model request failed"), code)


def models_for_account(account):
    listing = request_json(RESOURCE + "/models", token=chatgpt_accounts.access_token(account))
    models, seen = [], set()
    for item in listing.get("models", []):
        if not isinstance(item, dict) or item.get("visibility") != "list":
            continue
        slug = item.get("slug")
        if not isinstance(slug, str) or not slug or len(slug) > 150 or slug in seen:
            continue
        seen.add(slug)
        models.append({"id":slug, "label":str(item.get("display_name") or slug)[:150]})
    return models


def completed_response(response, deadline):
    data = []
    size = 0
    for raw in response:
        if time.monotonic() > deadline:
            raise TimeoutError("ChatGPT did not finish in time")
        size += len(raw)
        if size > 8 * 1024 * 1024:
            raise IncompleteModelResponse("ChatGPT returned an oversized response")
        line = raw.rstrip(b"\r\n")
        if line.startswith(b"data:"):
            data.append(line[5:].lstrip(b" "))
        if line or not data:
            continue
        event = json.loads(b"\n".join(data))
        data.clear()
        if not isinstance(event, dict):
            raise IncompleteModelResponse("ChatGPT returned an invalid response event")
        kind = event.get("type")
        result = event.get("response")
        if kind == "response.completed":
            if not isinstance(result, dict):
                raise IncompleteModelResponse("ChatGPT returned no completed response")
            return result
        if kind in {"error", "response.failed"}:
            raw_code = event.get("code")
            code = error_code(result) or error_code(event) or (raw_code if isinstance(raw_code, str) else "")
            raise plan_error(code)
        if kind == "response.incomplete":
            raise IncompleteModelResponse("ChatGPT did not finish the response")
    raise IncompleteModelResponse("ChatGPT closed the stream before completion")


def responses(payload, settings, timeout=120):
    profile = (settings["_chatgpt_account"] if "_chatgpt_account" in settings else chatgpt_accounts.active_id())
    access = chatgpt_accounts.access_token(profile)
    if not settings.get("model"):
        raise ChatGPTPlanError("Choose a model from the connected account")
    request = Request(RESOURCE + "/responses",
                      data=json.dumps({**payload, "model":settings["model"], "store":False, "stream":True}).encode(),
                      headers={"Authorization":"Bearer " + access, "Content-Type":"application/json",
                               "Accept":"text/event-stream"}, method="POST")
    deadline = time.monotonic() + timeout
    review = settings.get("_purpose") in {"evidence_screen", "evidence_review"}
    try:
        return read_model_response(request, "chatgpt", timeout, open_url=open_request,
                                   decode=lambda response: completed_response(response, deadline))
    except urllib.error.HTTPError as error:
        failure = response_error(error, "Model request failed")
        # A depleted subscription or invalid grant must stop the job immediately.
        if review and error.code == 429 and (not failure.code or failure.code in TEMPORARY_LIMITS):
            raise ModelRateLimited.from_headers("chatgpt", error.headers) from None
        raise (plan_error(failure.code) if failure.code else failure) from None
    except ChatGPTPlanError as error:
        if review and error.code in TEMPORARY_LIMITS:
            raise ModelRateLimited("chatgpt", 2) from None
        raise


def call_text(prompt, settings):
    answer = responses({"input":[{"role":"user", "content":prompt}],
                        "text":{"format":{"type":"json_object"}}}, settings)
    text = "".join(part.get("text", "") for item in answer.get("output", []) if item.get("type") == "message"
                   for part in item.get("content", []) if part.get("type") == "output_text")
    if not text.strip():
        raise IncompleteModelResponse("ChatGPT did not return a usable text response")
    return text
