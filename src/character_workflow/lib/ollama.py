"""Ollama's local model catalogue; generation uses OpenAI chat completions."""
from urllib.parse import urlsplit

import requests

from character_workflow.lib.keys import is_local_network_url


def is_local_endpoint(base_url: str | None, *, preset: bool = False) -> bool:
    return is_local_network_url(base_url) and (preset or urlsplit(base_url).port == 11434)


def is_local_key(key) -> bool:
    return getattr(key, "provider", None) == "custom" and is_local_endpoint(
        key.base_url, preset=getattr(key, "homepage_url", None) == "https://ollama.com",
    )


def discover(base_url: str, access_key: str) -> list[dict]:
    root = base_url.rstrip("/").removesuffix("/v1")
    headers = {"Authorization": f"Bearer {access_key}"} if access_key.strip() else {}
    with requests.Session() as session:
        session.trust_env = False
        session.headers.update(headers)
        response = session.get(f"{root}/api/tags", timeout=10, allow_redirects=False)
        if not 200 <= response.status_code < 300:
            raise ValueError("Invalid tags response")
        body = response.json()
        if not isinstance(body, dict) or not isinstance(body.get("models"), list):
            raise ValueError("Missing model catalogue")
        models = {}
        for row in body["models"]:
            name = row.get("name") if isinstance(row, dict) else None
            if not isinstance(name, str) or not name.strip() or name in models:
                continue
            capabilities = []
            try:
                detail = session.post(f"{root}/api/show", json={"model": name},
                                      timeout=10, allow_redirects=False)
                if 200 <= detail.status_code < 300:
                    info = detail.json()
                    if isinstance(info, dict) and isinstance(info.get("capabilities"), list):
                        capabilities = info["capabilities"]
            except (requests.RequestException, ValueError):
                pass  # Older servers can list models without exposing their capabilities.
            models[name] = {"id": name, "name": name, "modality": "text", "category": "text",
                            "protocol": "openai-chat",
                            "input_modalities": ["text", "image"] if "vision" in capabilities else ["text"]}
    return list(models.values())
