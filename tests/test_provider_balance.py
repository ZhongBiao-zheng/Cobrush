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
    assert provider_balance.get_balance(_key("openai", url))["value"] is None
    assert provider_balance.get_balance(_key("seedream", url))["value"] is None
    assert seen == []


def test_tokendance_balance_converts_micro_cny_to_cny(upstream):
    url, routes, seen = upstream
    routes["/portal/api/v1/user/balance"] = (
        200,
        {"balance": {"credits": 6_490_000_000, "credits_used": 6_422_423_236, "balance": 67_576_764}},
    )
    result = provider_balance.get_balance(_key("tokendance", url))
    assert (round(result["value"], 2), result["unit"], result["detail"]) == (67.58, "cny", None)
    assert seen == [("/portal/api/v1/user/balance", "Bearer sk-test-only")]


def test_zhenzhen_wallet_balance_reads_wallet_and_currency_symbol(upstream, monkeypatch):
    from character_workflow.lib.callers import zhenzhen_common

    url, routes, seen = upstream
    monkeypatch.setattr(zhenzhen_common, "is_zhenzhen_gateway", lambda _u: True)
    routes["/api/status"] = (200, {"data": {"quota_per_unit": 500000, "custom_currency_symbol": "¥"}})
    routes["/api/usage/wallet/"] = (
        200,
        {"code": True, "data": {"amount": 18.48312, "display_type": "CUSTOM", "used_amount": 1.51688}},
    )
    result = provider_balance.get_balance(_key("custom", url))
    assert (round(result["value"], 2), result["unit"], result["detail"]) == (18.48, "cny", None)
    assert seen == [("/api/usage/wallet/", "Bearer sk-test-only"), ("/api/status", None)]

    # display_type=USD 直接识别美元，不回退到 /api/usage/token
    routes["/api/usage/wallet/"] = (200, {"code": True, "data": {"amount": 9.5, "display_type": "USD"}})
    usd = provider_balance.get_balance(_key("custom", url), refresh=True)
    assert (usd["value"], usd["unit"], usd["detail"]) == (9.5, "usd", None)


def test_volcengine_billing_query_v4_signing_and_errors(upstream, monkeypatch):
    from urllib.parse import urlsplit
    from character_workflow.lib import volcengine_billing

    url, routes, seen = upstream
    host = urlsplit(url).netloc
    monkeypatch.setattr(volcengine_billing, "BILLING_HOST", host)
    orig_query = volcengine_billing.query_balance
    monkeypatch.setattr(
        volcengine_billing,
        "query_balance",
        lambda ak, sk, **kw: orig_query(ak, sk, host=host, scheme="http", **kw),
    )

    routes["/?Action=QueryBalanceAcct&Version=2022-01-01"] = (
        200,
        {"ResponseMetadata": {"Action": "QueryBalanceAcct"}, "Result": {"AvailableBalance": "74.18", "Currency": "CNY"}},
    )
    key = _key("seedream", url).model_copy(update={"billing_access_key": "AKLTtest123456", "billing_secret_key": "sk-secret"})
    res = provider_balance.get_balance(key)
    assert (res["value"], res["unit"], res["detail"]) == (74.18, "cny", None)
    assert len(seen) == 1
    path, auth = seen[0]
    assert path == "/?Action=QueryBalanceAcct&Version=2022-01-01"
    assert auth and auth.startswith("HMAC-SHA256 Credential=AKLTtest123456/")
    assert "cn-beijing/billing/request" in auth

    # 权限不足给出明确中文提示
    routes["/?Action=QueryBalanceAcct&Version=2022-01-01"] = (
        403,
        {"ResponseMetadata": {"Error": {"Code": "AccessDenied", "Message": "no permission"}}},
    )
    denied = provider_balance.get_balance(key, refresh=True)
    assert denied["value"] is None and "billing:QueryBalanceAcct" in (denied["detail"] or "")

    # 换绑 AK/SK 立即失效缓存
    routes["/?Action=QueryBalanceAcct&Version=2022-01-01"] = (
        200,
        {"Result": {"AvailableBalance": "120.50", "Currency": "USD"}},
    )
    rotated = provider_balance.get_balance(key.model_copy(update={"billing_access_key": "AKLTnew987654"}))
    assert (rotated["value"], rotated["unit"]) == (120.5, "usd")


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


def test_tuzi_mcp_oauth_login_refresh_and_logout(monkeypatch):
    import base64
    import hashlib
    import requests
    from urllib.parse import parse_qs, urlsplit
    from character_workflow.lib import tuzi_mcp_auth

    state = {
        "client_id": "mcp_native_test_client",
        "access_token": "tok-v1",
        "refresh_token": "ref-v1",
        "balance_cny": 88.5,
        "expired_once": False,
        "revoked": [],
        "last_verifier": None,
        "expected_challenge": None,
    }

    class MockMcpServer(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def _send(self, code: int, body: object, content_type: str = "application/json", extra: dict | None = None):
            data = body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length).decode("utf-8")
            if self.path == "/mcp/oauth/register":
                payload = json.loads(raw)
                assert payload["token_endpoint_auth_method"] == "none"
                self._send(201, {"client_id": state["client_id"]})
                return
            if self.path == "/mcp/oauth/token":
                form = {k: v[0] for k, v in parse_qs(raw).items()}
                if form["grant_type"] == "authorization_code":
                    digest = hashlib.sha256(form["code_verifier"].encode("ascii")).digest()
                    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
                    assert challenge == state["expected_challenge"]
                    self._send(200, {
                        "access_token": state["access_token"],
                        "refresh_token": state["refresh_token"],
                        "expires_in": 3600,
                        "scope": "account:read offline_access",
                    })
                    return
                if form["grant_type"] == "refresh_token":
                    assert form["refresh_token"] == state["refresh_token"]
                    state["access_token"] = "tok-v2"
                    state["refresh_token"] = "ref-v2"
                    self._send(200, {
                        "access_token": state["access_token"],
                        "refresh_token": state["refresh_token"],
                        "expires_in": 3600,
                    })
                    return
            if self.path == "/mcp/oauth/revoke":
                form = {k: v[0] for k, v in parse_qs(raw).items()}
                state["revoked"].append(form.get("token"))
                self._send(200, {"ok": True})
                return
            if self.path == "/mcp":
                auth = self.headers.get("Authorization")
                if auth != f"Bearer {state['access_token']}":
                    self._send(401, {"error": "expired"})
                    return
                rpc = json.loads(raw)
                method = rpc.get("method")
                if method == "initialize":
                    self._send(
                        200,
                        {"jsonrpc": "2.0", "id": rpc["id"], "result": {"protocolVersion": "2025-03-26"}},
                        extra={"Mcp-Session-Id": "sess-1"},
                    )
                    return
                if method == "notifications/initialized":
                    self._send(202, "")
                    return
                if method == "tools/call":
                    assert self.headers.get("Mcp-Session-Id") == "sess-1"
                    if state["expired_once"]:
                        sse = "event: message\ndata: " + json.dumps({
                            "jsonrpc": "2.0", "id": rpc["id"],
                            "result": {"structuredContent": {"username": "小郑", "balance_cny": state["balance_cny"]}},
                        }) + "\n\n"
                        self._send(200, sse, content_type="text/event-stream")
                    else:
                        self._send(200, {
                            "jsonrpc": "2.0", "id": rpc["id"],
                            "result": {"content": [{"type": "text", "text": json.dumps({
                                "username": "小郑", "balance_cny": state["balance_cny"],
                            })}]},
                        })
                    return
            self._send(404, {"error": "not found"})

    with ThreadingHTTPServer(("127.0.0.1", 0), MockMcpServer) as srv:
        thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        base = f"http://127.0.0.1:{srv.server_port}"
        monkeypatch.setattr(tuzi_mcp_auth, "TUZI_ISSUER", base)
        monkeypatch.setattr(tuzi_mcp_auth, "TUZI_MCP_RESOURCE", f"{base}/mcp")
        monkeypatch.setattr(tuzi_mcp_auth, "AUTHORIZE_ENDPOINT", f"{base}/mcp/authorize")
        monkeypatch.setattr(tuzi_mcp_auth, "REGISTER_ENDPOINT", f"{base}/mcp/oauth/register")
        monkeypatch.setattr(tuzi_mcp_auth, "TOKEN_ENDPOINT", f"{base}/mcp/oauth/token")
        monkeypatch.setattr(tuzi_mcp_auth, "REVOKE_ENDPOINT", f"{base}/mcp/oauth/revoke")
        monkeypatch.setattr(tuzi_mcp_auth, "MCP_ENDPOINT", f"{base}/mcp")
        try:
            started = tuzi_mcp_auth.start_login()
            assert started["pending"] is True and started["logged_in"] is False
            qs = parse_qs(urlsplit(started["authorize_url"]).query)
            state["expected_challenge"] = qs["code_challenge"][0]
            redirect_uri = qs["redirect_uri"][0]
            oauth_state = qs["state"][0]

            # State mismatch must be rejected
            bad = requests.get(f"{redirect_uri}?code=abc&state=wrong", timeout=5)
            assert bad.status_code == 400
            assert tuzi_mcp_auth.status()["logged_in"] is False

            # Valid callback finishes login and caches username
            ok = requests.get(f"{redirect_uri}?code=good-code&state={oauth_state}&iss={base}", timeout=5)
            assert ok.status_code == 200
            st = tuzi_mcp_auth.status()
            assert st["logged_in"] is True and st["pending"] is False and st["username"] == "小郑"

            tuzi_key = KeySpec(
                alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
                access_key="sk-tuzi", models=[], created_at="2026-12-09T00:00:00Z",
            )
            bal = provider_balance.get_balance(tuzi_key, refresh=True)
            assert (bal["value"], bal["unit"], bal["detail"]) == (88.5, "cny", "兔子账号 · 小郑")

            # Simulate access_token expiring on server -> automatic refresh + SSE parse
            state["access_token"] = "server-rotated"
            state["balance_cny"] = 66.25
            state["expired_once"] = True
            bal2 = provider_balance.get_balance(tuzi_key, refresh=True)
            assert (bal2["value"], bal2["unit"], bal2["detail"]) == (66.25, "cny", "兔子账号 · 小郑")

            # Logout revokes refresh token and clears credentials
            after = tuzi_mcp_auth.logout()
            assert after["logged_in"] is False
            assert state["revoked"] == ["ref-v2"]
        finally:
            tuzi_mcp_auth.cancel_login()
            srv.shutdown()
            thread.join()


@pytest.mark.parametrize("payload,expected", [
    ({"structuredContent": {"username": "a", "balance_cny": 12.5}}, (12.5, "cny", "兔子账号 · a")),
    ({"structuredContent": {"username": "b", "balance_usd": 9.2}}, (9.2, "usd", "兔子账号 · b")),
    ({"structuredContent": {"username": "c", "quota": 2_500_000, "quota_per_unit": 500_000}}, (5.0, "usd", "兔子账号 · c")),
    ({"content": [{"type": "text", "text": "账号: d\n余额: ¥42.80"}]}, (42.8, "cny", "兔子账号 · d")),
    ({"content": [{"type": "text", "text": '{"account":{"display_name":"e","balance":"$7.50"}}'}]}, (7.5, "usd", "兔子账号 · e")),
])
def test_parse_tuzi_account_balance_variants(payload, expected):
    from character_workflow.lib.tuzi_mcp_auth import parse_account_balance
    value, unit, detail, _username = parse_account_balance(payload)
    assert (value, unit, detail) == expected
