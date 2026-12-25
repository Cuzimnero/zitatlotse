"""Local LLM settings. API keys live in the operating system credential store."""
from __future__ import annotations

import json
import os
from pathlib import Path
from urllib.parse import urlparse
from retrieval.search_scope import validate_search_language


DATA_DIR = Path(__file__).parent / "data"
SETTINGS_PATH = DATA_DIR / "settings.json"
SERVICE_NAME = "Zitatlotse"
API_PROVIDERS = ("openai", "anthropic", "deepseek")
PROVIDERS = {"none", "ollama", "chatgpt", *API_PROVIDERS}
SEARCH_MODES = {"thorough", "fast"}
DEFAULT_EVIDENCE_BATCH_SIZE = 16
DEFAULT_DEEPSEEK_CONCURRENCY = 32
MAX_DEEPSEEK_CONCURRENCY = 128
DEFAULT_DEEPSEEK_BURST_SIZE = 16
DEFAULT_DEEPSEEK_PAUSE = 1
DEFAULT_MODELS = {
    "openai": "gpt-6-luna",
    "anthropic": "claude-haiku-5-5",
    "deepseek": "deepseek-flash",
    "ollama": "gemma3:4b",
}
# Defaults and local safety ceilings per evidence job. These are not provider quotas.
EVIDENCE_PARALLELISM = {
    "chatgpt": (6, 16), "openai": (4, 16), "anthropic": (4, 16),
    "ollama": (1, 4), "deepseek": (DEFAULT_DEEPSEEK_CONCURRENCY, MAX_DEEPSEEK_CONCURRENCY),
}


def evidence_parallelism(data, *, strict=False):
    values = {}
    for provider, (default, maximum) in EVIDENCE_PARALLELISM.items():
        key = f"evidence_{provider}_concurrency"
        value = data.get(key, default)
        if type(value) is not int or not 1 <= value <= maximum:
            if strict:
                raise ValueError(f"{provider}: Ganze Zahl zwischen 1 und {maximum} für gleichzeitige Anfragen erforderlich")
            value = default
        values[key] = value
    return values


def _keyring():
    import keyring
    return keyring


def get_key(provider: str) -> str:
    if provider not in API_PROVIDERS:
        return ""
    return _keyring().get_password(SERVICE_NAME, provider) or ""


def get_settings() -> dict:
    if SETTINGS_PATH.exists():
        data = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
    else:
        data = {}
    provider = data.get("provider", os.environ.get("ZQS_LLM_PROVIDER", "none"))
    if provider not in PROVIDERS:
        provider = "none"
    model = data.get("model") or os.environ.get("ZQS_LLM_MODEL") or DEFAULT_MODELS.get(provider, "")
    ollama_model = model if provider == "ollama" else data.get("ollama_model", "")
    ollama_url = data.get("ollama_url", "http://127.0.0.1:11434")
    search_mode = data.get("search_mode", "thorough")
    if not isinstance(search_mode, str) or search_mode not in SEARCH_MODES:
        search_mode = "thorough"
    try:
        search_language = validate_search_language(data.get("search_language", "auto"))
    except ValueError:
        search_language = "auto"
    evidence_batch_size = data.get("evidence_batch_size", DEFAULT_EVIDENCE_BATCH_SIZE)
    if type(evidence_batch_size) is not int or evidence_batch_size < 0:
        evidence_batch_size = DEFAULT_EVIDENCE_BATCH_SIZE
    parallelism = evidence_parallelism(data)
    # Restore the previous defaults for the 0.32.42 DeepSeek test profile.
    if ("evidence_settings_version" not in data and provider == "deepseek"
            and parallelism["evidence_deepseek_concurrency"] == 48 and evidence_batch_size in (0, 8)):
        parallelism["evidence_deepseek_concurrency"] = DEFAULT_DEEPSEEK_CONCURRENCY
        evidence_batch_size = DEFAULT_EVIDENCE_BATCH_SIZE
    burst_size = data.get("evidence_deepseek_burst_size", DEFAULT_DEEPSEEK_BURST_SIZE)
    if type(burst_size) is not int or not 1 <= burst_size <= MAX_DEEPSEEK_CONCURRENCY:
        burst_size = DEFAULT_DEEPSEEK_BURST_SIZE
    burst_pause = data.get("evidence_deepseek_pause", DEFAULT_DEEPSEEK_PAUSE)
    if type(burst_pause) is not int or not 0 <= burst_pause <= 30:
        burst_pause = DEFAULT_DEEPSEEK_PAUSE
    return {"provider": provider, "model": model, "ollama_url": ollama_url, "ollama_model": ollama_model,
            "agentic_enabled": data.get("agentic_enabled", True) is True,
            "show_ai_activity": data.get("show_ai_activity", True) is True,
            "latency_optimized": data.get("latency_optimized", True) is True,
            "evidence_two_stage": data.get("evidence_two_stage", True) is True,
            "evidence_batch_size": evidence_batch_size,
            **parallelism,
            "evidence_deepseek_burst_size": burst_size,
            "evidence_deepseek_pause": burst_pause,
            "search_mode": search_mode,
            "search_language": search_language,
            "agentic_max_steps": max(1, min(6, int(data.get("agentic_max_steps", 3)))),
            "has_key": bool(get_key(provider))}


def saved_connections(settings: dict) -> dict:
    return {
        "api_keys": {provider: settings["has_key"] if provider == settings["provider"] else bool(get_key(provider))
                     for provider in API_PROVIDERS},
        "ollama": {"model": settings["ollama_model"], "url": settings["ollama_url"]} if settings["ollama_model"] else None,
    }


def validate_ollama_url(value: str) -> str:
    ollama_url = str(value).strip().rstrip("/")
    parsed = urlparse(ollama_url)
    if parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost"} or parsed.path not in {"", "/"}:
        raise ValueError("Ollama-Adresse muss ein lokaler HTTP-Server sein")
    if parsed.port is None:
        raise ValueError("Ollama-Port fehlt")
    return ollama_url


def save_settings(data: dict) -> dict:
    current = get_settings()
    provider = str(data.get("provider", current["provider"]))
    if provider not in PROVIDERS:
        raise ValueError("Unbekannter Anbieter")
    previous_model = current["model"] if provider == current["provider"] else ""
    if provider == "ollama":
        previous_model = current["ollama_model"]
    model = str(data.get("model", previous_model)).strip() or DEFAULT_MODELS.get(provider, "")
    if provider != "none" and not model:
        raise ValueError("Modellname fehlt")
    ollama_url = validate_ollama_url(data.get("ollama_url", current["ollama_url"]))
    agentic_enabled = data.get("agentic_enabled", current["agentic_enabled"])
    agentic_max_steps = data.get("agentic_max_steps", current["agentic_max_steps"])
    show_ai_activity = data.get("show_ai_activity", current["show_ai_activity"])
    search_mode = data.get("search_mode", current["search_mode"])
    search_language = validate_search_language(data.get("search_language", current["search_language"]))
    latency_optimized = data.get("latency_optimized", current["latency_optimized"])
    two_stage = data.get("evidence_two_stage", current["evidence_two_stage"])
    if type(two_stage) is not bool:
        raise ValueError("Ungültige Einstellung für die zweistufige Belegprüfung")
    evidence_batch_size = data.get("evidence_batch_size", current["evidence_batch_size"])
    if type(evidence_batch_size) is not int or evidence_batch_size < 0:
        raise ValueError("Die Paketgröße muss eine ganze Zahl ab 0 sein")
    parallelism = evidence_parallelism({**current, **data}, strict=True)
    burst_size = data.get("evidence_deepseek_burst_size", current["evidence_deepseek_burst_size"])
    if type(burst_size) is not int or not 1 <= burst_size <= MAX_DEEPSEEK_CONCURRENCY:
        raise ValueError(f"Anfragen je Block müssen zwischen 1 und {MAX_DEEPSEEK_CONCURRENCY} liegen")
    burst_pause = data.get("evidence_deepseek_pause", current["evidence_deepseek_pause"])
    if type(burst_pause) is not int or not 0 <= burst_pause <= 30:
        raise ValueError("Die Pause muss zwischen 0 und 30 Sekunden liegen")
    if type(latency_optimized) is not bool:
        raise ValueError("Beschleunigung: Schalter prüfen")
    if not isinstance(search_mode, str) or search_mode not in SEARCH_MODES:
        raise ValueError("Ungültiger Suchmodus")
    if type(show_ai_activity) is not bool:
        raise ValueError("KI-Ablaufanzeige: Schalter prüfen")
    if type(agentic_enabled) is not bool or type(agentic_max_steps) is not int or not 1 <= agentic_max_steps <= 6:
        raise ValueError("Mehrstufige Suche: Schalter und Anzahl der Suchschritte (1–6) prüfen")
    key = str(data.get("api_key", "")).strip()
    if key and provider in API_PROVIDERS:
        _keyring().set_password(SERVICE_NAME, provider, key)
    if data.get("clear_key") and provider in API_PROVIDERS:
        try:
            _keyring().delete_password(SERVICE_NAME, provider)
        except _keyring().errors.PasswordDeleteError:
            pass
    DATA_DIR.mkdir(exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps({"provider": provider, "model": model,
                                          "ollama_url": ollama_url, "ollama_model": model if provider == "ollama" else current["ollama_model"],
                                          "agentic_enabled": agentic_enabled,
                                          "agentic_max_steps": agentic_max_steps,
                                          "search_mode": search_mode,
                                          "search_language": search_language,
                                          "latency_optimized": latency_optimized,
                                          "evidence_two_stage": two_stage,
                                          "evidence_batch_size": evidence_batch_size,
                                          **parallelism,
                                          "evidence_deepseek_burst_size": burst_size,
                                          "evidence_deepseek_pause": burst_pause,
                                          "evidence_settings_version": 1,
                                          "show_ai_activity": show_ai_activity}, ensure_ascii=False), encoding="utf-8")
    return get_settings()
