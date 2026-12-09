"""OpenRouter 与 New API 额度：全部走本机假上游，不发真实请求。"""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from character_workflow.lib import provider_balance
from character_workflow.lib.keys import KeySpec


@pytest.fixture(autouse=True)
def local_network(monkeypatch):
    monkeypatch.setenv("no_proxy", "*")
    provider_balance._cache.clear()


@pytest.fixture
def upstream():
    routes: dict[str, tuple[int, object] | tuple[int, object, dict[str, str]]] = {}
    seen: list[tuple[str, str | None]] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            seen.append((self.path, self.headers.get("Authorization")))
            entry = routes.get(self.path, (404, {"error": "not found"}))
            status, body = entry[0], entry[1]
            extra_headers = entry[2] if len(entry) > 2 else {}
            data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for header, value in extra_headers.items():
                self.send_header(header, value)
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", routes, seen
        finally:
            server.shutdown()
            thread.join()


def _key(provider: str, base_url: str) -> KeySpec:
    return KeySpec(alias=f"{provider}-test", provider=provider, base_url=f"{base_url}/v1",
                   access_key="sk-test-only", models=[], created_at="2026-12-03T00:00:00Z")


def test_openrouter_balance_is_credits_minus_usage(upstream):
    url, routes, seen = upstream
    routes["/api/v1/credits"] = (200, {"data": {"total_credits": 20, "total_usage": 7.6}})
    result = provider_balance.get_balance(_key("openrouter", url))
    assert (round(result["value"], 2), result["unit"], result["detail"]) == (12.4, "usd", None)
    assert seen == [("/api/v1/credits", "Bearer sk-test-only")]


def test_new_api_unlimited_token_has_no_value(upstream):
    url, routes, seen = upstream
    routes["/api/status"] = (200, {"data": {"quota_per_unit": 500000}})
    routes["/api/usage/token"] = (200, {"code": True, "data": {"unlimited_quota": True, "total_available": -5}})
    result = provider_balance.get_balance(_key("custom", url))
    assert (result["value"], result["unit"], result["detail"]) == (None, None, "令牌不限额度")
    assert [path for path, _ in seen] == ["/api/status", "/api/usage/token"]


def test_new_api_limited_token_converts_quota_to_usd(upstream):
    url, routes, seen = upstream
    routes["/api/usage/token"] = (200, {"code": True, "data": {"unlimited_quota": False, "total_available": 6_200_000}})
    routes["/api/status"] = (200, {"data": {"quota_per_unit": 500000}})
    result = provider_balance.get_balance(_key("custom", url))
    assert (result["value"], result["unit"], result["detail"]) == (12.4, "usd", None)
    # 先不带密钥认站点，再带密钥查令牌额度。
    assert seen == [("/api/status", None), ("/api/usage/token", "Bearer sk-test-only")]


@pytest.mark.parametrize("provider", ["custom", "openrouter"])
def test_upstream_failure_returns_null_with_status(upstream, provider):
    url, routes, _seen = upstream
    routes["/api/status"] = (200, {"data": {"quota_per_unit": 500000}})
    routes["/api/usage/token"] = (401, {"code": False})
    routes["/api/v1/credits"] = (401, {"error": "invalid"})
    result = provider_balance.get_balance(_key(provider, url))
    assert (result["value"], result["unit"], result["detail"]) == (None, None, "额度查询返回 401")


def test_new_api_without_quota_unit_returns_null(upstream):
    url, routes, seen = upstream
    routes["/api/usage/token"] = (200, {"code": True, "data": {"unlimited_quota": False, "total_available": 100}})
    routes["/api/status"] = (200, "<html></html>")
    result = provider_balance.get_balance(_key("custom", url))
    assert result["value"] is None and result["detail"] is None
    assert seen == [("/api/status", None)]


def test_unsupported_relay_is_not_queried(upstream):
    url, _routes, seen = upstream
    result = provider_balance.get_balance(_key("tokendance", url))
    assert result["value"] is None and result["detail"] is None
    assert seen == []


def test_changing_key_skips_cached_balance(upstream):
    url, routes, seen = upstream
    routes["/api/v1/credits"] = (200, {"data": {"total_credits": 20, "total_usage": 7.6}})
    key = _key("openrouter", url)
    provider_balance.get_balance(key)
    provider_balance.get_balance(key)
    assert len(seen) == 1  # 同一把密钥 5 分钟内走缓存
    provider_balance.get_balance(key.model_copy(update={"access_key": "sk-test-rotated"}))
    assert seen[-1] == ("/api/v1/credits", "Bearer sk-test-rotated")


@pytest.mark.parametrize("status", [
    (404, {"error": "not found"}),
    (200, {"data": {"quota_per_unit": "500000"}}),
    (200, {"success": True, "data": {}}),
])
def test_non_new_api_site_gets_no_keyed_request(upstream, status):
    url, routes, seen = upstream
    routes["/api/status"] = status
    routes["/api/usage/token"] = (200, {"code": True, "data": {"unlimited_quota": False, "total_available": 1}})
    result = provider_balance.get_balance(_key("custom", url))
    assert (result["value"], result["unit"], result["detail"]) == (None, None, None)
    # 只认了一次站点，密钥没有发出去。
    assert seen == [("/api/status", None)]


def test_new_api_site_balance_reuses_cached_status(upstream):
    url, routes, seen = upstream
    routes["/api/status"] = (200, {"data": {"quota_per_unit": 500000}})
    routes["/api/usage/token"] = (200, {"code": True, "data": {"unlimited_quota": False, "total_available": 6_200_000}})
    first = provider_balance.get_balance(_key("custom", url))
    second = provider_balance.get_balance(_key("custom", url).model_copy(update={"alias": "custom-other"}))
    assert first["value"] == second["value"] == 12.4 and first["unit"] == "usd"
    # 同一站点的 /api/status 只请求一次；令牌额度每把密钥各查一次。
    assert seen == [("/api/status", None), ("/api/usage/token", "Bearer sk-test-only"),
                    ("/api/usage/token", "Bearer sk-test-only")]


def test_new_api_follows_same_origin_trailing_slash_redirect(upstream):
    url, routes, seen = upstream
    routes["/api/status"] = (200, {"data": {"quota_per_unit": 500000}})
    routes["/api/usage/token"] = (301, "", {"Location": "/api/usage/token/"})
    routes["/api/usage/token/"] = (200, {"code": True, "data": {"unlimited_quota": True, "total_available": -1}})
    result = provider_balance.get_balance(_key("custom", url))
    assert (result["value"], result["unit"], result["detail"]) == (None, None, "令牌不限额度")
    assert seen == [
        ("/api/status", None),
        ("/api/usage/token", "Bearer sk-test-only"),
        ("/api/usage/token/", "Bearer sk-test-only"),
    ]


def test_balance_probe_never_follows_cross_origin_redirect(upstream):
    url, routes, seen = upstream
    routes["/api/status"] = (200, {"data": {"quota_per_unit": 500000}})
    routes["/api/usage/token"] = (301, "", {"Location": "https://other-host.example/api/usage/token/"})
    result = provider_balance.get_balance(_key("custom", url))
    assert (result["value"], result["unit"], result["detail"]) == (None, None, "额度查询返回 301")
    assert seen == [("/api/status", None), ("/api/usage/token", "Bearer sk-test-only")]
