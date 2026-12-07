from types import SimpleNamespace

from character_workflow.lib.generation_pricing import estimate_text_cost_cny
from character_workflow.lib.callers.openai_text import text_callable
from tests.fake_http_vendor import FakeVendor
from tests.local_client import LocalTestClient
from viewer_server.server_app import build_app


def test_discover_local_models_and_partial_show_failure():
    client = LocalTestClient(build_app(), base_url="http://127.0.0.1")
    with FakeVendor() as vendor:
        vendor.on("GET", "/api/tags", {"models": [{"name": n} for n in ("vision", "a", "a")]})
        vendor.on("POST", "/api/show", {"capabilities": ["vision"]}, (500, {}))
        url = vendor.url + "/v1"
        response = client.post("/api/keys/models-preview",
                               json={"provider": "custom", "base_url": url, "ollama": True})
        assert response.is_success
        rows = response.json()["models"]
        assert [r["input_modalities"] for r in rows] == [["text", "image"], ["text"]]
        assert [r.json() for r in vendor.calls("POST")] == [{"model": "vision"}, {"model": "a"}]
        assert all("Authorization" not in r.headers for r in vendor.calls())
        assert all(text_callable("custom", r["protocol"]) for r in rows)
        key = SimpleNamespace(provider="custom", base_url=url, homepage_url="https://ollama.com")
        assert estimate_text_cost_cny("vision", 1000, 1000, key=key) == 0
        vendor.on("GET", "/api/tags", (503, {}))
        failure = client.post("/api/keys/models-preview",
                              json={"provider": "custom", "base_url": url, "ollama": True})
        assert failure.status_code == 502 and "OLLAMA_HOST" in failure.text
