from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from viewer_server.request_boundary import DEV_ORIGIN_ENV, LocalRequestBoundary, development_origin
from viewer_server.server_app import build_app


@pytest.fixture
def client(tmp_path):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>Atelier</html>", encoding="utf-8")
    return TestClient(build_app(dist_dir=dist), base_url="http://127.0.0.1:5174")


@pytest.mark.parametrize("host", [
    "attacker.example:5174", "localhost:5174", "127.0.0.1:5175", "127.0.0.1",
    "127.0.0.1:5174.attacker.example", "127.0.0.1.:5174", "2130706433:5174",
    "127.0.0.1:05174", "127.0.0.1:5174 ", "[::1]:5174",
])
def test_rebinding_or_wrong_port_host_is_rejected_before_routing(client, host):
    response = client.get("/api/connection/status", headers={"Host": host})
    assert response.status_code == 421
    assert response.json()["error"]["code"] == "HOST_DENIED"
    assert "instance_id" not in response.text


@pytest.mark.parametrize("path", [
    "/api/connection/status", "/api/config", "/api/raw", "/api/gallery/image", "/api/keys",
    "/api/creation-assets/a/content", "/api/canvas/projects/a/export", "/events",
    "/docs", "/redoc", "/openapi.json", "/api/not-registered", "/", "/assets/main.js",
])
def test_foreign_origins_cannot_reach_api_media_sse_docs_or_static_routes(client, path):
    response = client.get(path, headers={"Origin": "https://attacker.example"})
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "ORIGIN_DENIED"
    assert "access-control-allow-origin" not in response.headers
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("origin", [
    "null", "file://", "http://localhost:5174", "http://127.0.0.1:5175",
    "http://127.0.0.1:5174/", "https://127.0.0.1:5174", "http://127.0.0.1:5174@evil.test",
    "http://127.0.0.1:5174 https://evil.test", "",
])
def test_origin_must_match_exactly(client, origin):
    assert client.post("/api/projects", json={}, headers={"Origin": origin}).status_code == 403


@pytest.mark.parametrize("site", ["cross-site", "same-site", "none", "unknown"])
def test_fetch_metadata_blocks_originless_browser_requests_to_private_routes(client, site):
    response = client.get("/api/config", headers={"Sec-Fetch-Site": site})
    assert response.status_code == 403


@pytest.mark.parametrize("metadata", [
    {"Sec-Fetch-Mode": "no-cors"},
    {"Sec-Fetch-Dest": "image"},
    {"Sec-Fetch-User": "?1"},
    {"Sec-Fetch-Storage-Access": "none"},
    {"Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image"},
])
@pytest.mark.parametrize("origin", [None, "http://127.0.0.1:5174"])
def test_incomplete_metadata_is_not_treated_as_a_native_client(client, metadata, origin):
    headers = dict(metadata)
    if origin is not None:
        headers["Origin"] = origin
    assert client.get("/api/raw", headers=headers).status_code == 403


def test_public_status_advertises_protocol_without_granting_a_session(client):
    for headers in ({}, {"Origin": "http://127.0.0.1:5174", "Sec-Fetch-Site": "same-origin"}):
        response = client.get("/api/connection/status", headers=headers)
        assert response.status_code == 200
        assert response.json()["protocol"] == "atelier-local/2"
        assert "set-cookie" not in response.headers
        assert "access-control-allow-origin" not in response.headers


def test_direct_navigation_can_open_the_local_page_but_cannot_navigate_to_private_data(client):
    headers = {"Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"}
    assert client.get("/studio", headers=headers).status_code == 200
    assert client.get("/studio", headers={**headers, "Sec-Fetch-Site": "cross-site"}).status_code == 403
    for path in ("/api", "/api/config", "/api/raw", "/events", "/docs", "/openapi.json"):
        assert client.get(path, headers=headers).status_code == 403
    assert client.post("/api/projects", headers=headers, json={}).status_code == 403


def test_cross_site_iframes_and_images_cannot_use_navigation_exception(client):
    for dest in ("iframe", "image", "empty"):
        headers = {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": dest}
        assert client.get("/", headers=headers).status_code == 403


def test_options_does_not_enable_cross_origin_requests(client):
    response = client.options("/api/projects", headers={
        "Origin": "https://test.vercel.app", "Access-Control-Request-Method": "POST",
    })
    assert response.status_code == 403
    assert "access-control-allow-origin" not in response.headers


def test_forwarded_headers_cannot_replace_socket_identity(client):
    response = client.get("/api/config", headers={
        "Host": "evil.test", "X-Forwarded-Host": "127.0.0.1:5174",
        "Forwarded": 'host="127.0.0.1:5174";proto=http',
    })
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "PROXY_HEADER_DENIED"


@pytest.mark.parametrize("name,value", [
    ("Host", "127.0.0.1:5174"), ("Origin", "http://127.0.0.1:5174"),
    ("Sec-Fetch-Site", "same-origin"),
    ("Sec-Fetch-Mode", "cors"), ("Sec-Fetch-Dest", "empty"),
    ("Sec-Fetch-User", "?1"),
])
def test_duplicate_security_headers_are_not_coalesced_into_a_trusted_value(client, name, value):
    response = client.get("/api/config", headers=[(name, value), (name, value)])
    assert response.status_code == 403


def test_dev_origin_requires_explicit_registration_and_exact_match(client, monkeypatch, tmp_path):
    headers = {"Origin": "http://localhost:5173", "Sec-Fetch-Site": "same-origin"}
    assert client.get("/api/config", headers=headers).status_code == 403
    monkeypatch.setenv(DEV_ORIGIN_ENV, "http://localhost:5173")
    dev = TestClient(build_app(dist_dir=tmp_path), base_url="http://127.0.0.1:5174")
    assert dev.get("/api/connection/status", headers=headers).status_code == 200
    assert dev.get("/api/connection/status", headers={
        **headers, "Origin": "http://localhost:5176",
    }).status_code == 403
    # Vite must rewrite Host but preserve the browser's Origin.
    assert dev.get("/api/connection/status", headers={**headers, "Host": "localhost:5173"}).status_code == 421


@pytest.mark.parametrize("origin", [
    "", "*", "https://test.vercel.app", "http://localhost", "http://localhost:5173/",
    "http://localhost:0", "http://localhost:65536", "http://user@localhost:5173",
    "http://127.0.0.1:5173?x=1", "http://localhost:5173#x", "null", "http://[::1]:5173",
])
def test_invalid_dev_allowlist_fails_at_startup(monkeypatch, origin):
    monkeypatch.setenv(DEV_ORIGIN_ENV, origin)
    with pytest.raises(ValueError, match="exact loopback"):
        development_origin()


@pytest.mark.parametrize("path", ["/api/uploads", "/api/canvas/projects/a/document"])
async def test_rejection_precedes_body_reads_and_any_inner_side_effects(path):
    async def forbidden(*_args):
        pytest.fail("untrusted request reached a body reader or business handler")

    messages = []

    async def send(message):
        messages.append(message)

    app = LocalRequestBoundary(forbidden)
    await app({
        "type": "http", "method": "PUT", "path": path, "server": ("127.0.0.1", 5174),
        "headers": [(b"host", b"127.0.0.1:5174"), (b"origin", b"https://evil.test")],
    }, forbidden, send)
    assert messages[0]["status"] == 403
    assert json.loads(messages[1]["body"])["error"]["code"] == "ORIGIN_DENIED"


async def test_middleware_order_rejects_before_canvas_body_limit(tmp_path):
    app = build_app(dist_dir=tmp_path)
    messages = []

    async def receive():
        pytest.fail("body limit should not read untrusted upload")

    async def send(message):
        messages.append(message)

    await app({
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "scheme": "http",
        "method": "PUT", "path": "/api/canvas/projects/a/document", "query_string": b"",
        "server": ("127.0.0.1", 5174), "client": ("127.0.0.1", 50000),
        "headers": [(b"host", b"127.0.0.1:5174"), (b"origin", b"https://evil.test")],
    }, receive, send)
    assert messages[0]["status"] == 403


async def test_unknown_socket_address_fails_closed():
    messages = []

    async def forbidden(*_args):
        pytest.fail("invalid socket reached inner application")

    async def send(message):
        messages.append(message)

    await LocalRequestBoundary(forbidden)({
        "type": "http", "server": None, "headers": [(b"host", b"127.0.0.1:5174")],
    }, forbidden, send)
    assert messages[0]["status"] == 421


async def test_websocket_is_not_an_unreviewed_bypass():
    messages = []

    async def forbidden(*_args):
        pytest.fail("WebSocket reached application without a defined connection contract")

    async def send(message):
        messages.append(message)

    await LocalRequestBoundary(forbidden)({"type": "websocket"}, forbidden, send)
    assert messages == [{"type": "websocket.close", "code": 1008}]


def test_boundary_error_shape_matches_typescript_contract(client):
    from pathlib import Path

    response = client.get("/api/config", headers={"Origin": "https://evil.test"})
    assert set(response.json()) == {"error"}
    error = response.json()["error"]
    assert set(error) == {"code", "message", "request_id"}
    schema = (Path(__file__).parents[1] / "web/src/schema/connection.ts").read_text(encoding="utf-8")
    for field in error:
        assert f"    {field}:" in schema
    assert "'HOST_DENIED' | 'ORIGIN_DENIED'" in schema


def test_localhost_document_navigation_redirects_to_loopback_address(client):
    # 手输 / 收藏 http://localhost:<port> 的用户应被送到 127.0.0.1，而不是看到 JSON 错误页。
    response = client.get("/canvas/abc?x=1", headers={
        "Host": "localhost:5174", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Site": "none",
    }, follow_redirects=False)
    assert response.status_code == 307
    assert response.headers["location"] == "http://127.0.0.1:5174/canvas/abc?x=1"
    # API 与非导航请求照旧拒绝：不给 localhost 来源任何数据。
    api = client.get("/api/connection/status", headers={"Host": "localhost:5174"})
    assert api.status_code == 421
    fetch = client.get("/", headers={"Host": "localhost:5174", "Sec-Fetch-Mode": "cors",
                                     "Sec-Fetch-Dest": "empty"})
    assert fetch.status_code == 421


# Tailscale 远程访问（ADR-0050）：监听器只绑 tailnet 地址，边界把它当本机地址，但 Host / Origin /
# Fetch Metadata 校验照旧。
TAILNET_HOST = "100.101.102.103:5174"
TAILNET_ORIGIN = f"http://{TAILNET_HOST}"
MAGIC_DNS = "mac.tail0000.ts.net:5174"
PHONE = ("100.88.1.2", 50123)


@pytest.fixture
def tailnet_client(tmp_path):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>Atelier</html>", encoding="utf-8")
    return TestClient(build_app(dist_dir=dist), base_url=TAILNET_ORIGIN, client=PHONE)


@pytest.mark.parametrize("host", [TAILNET_HOST, MAGIC_DNS])
def test_tailnet_listener_accepts_its_own_address_and_magic_dns(tailnet_client, host):
    response = tailnet_client.get("/api/connection/status", headers={"Host": host})
    assert response.status_code == 200
    page = tailnet_client.get("/", headers={
        "Host": host, "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document",
    })
    assert page.status_code == 200


@pytest.mark.parametrize("host", [
    "100.101.102.104:5174", "100.101.102.103:5175", "100.101.102.103", "127.0.0.1:5174",
    "localhost:5174", "attacker.example:5174", "mac.tail0000.ts.net", "mac.tail0000.ts.net:5175",
    "mac.tail0000.ts.net.attacker.example:5174", "ts.net:5174", "MAC.tail0000.ts.net:5174",
    "mac_1.tail0000.ts.net:5174", "192.168.1.10:5174",
])
def test_tailnet_listener_rejects_foreign_hosts(tailnet_client, host):
    response = tailnet_client.get("/api/connection/status", headers={"Host": host})
    assert response.status_code == 421
    assert response.json()["error"]["code"] == "HOST_DENIED"


def test_tailnet_localhost_navigation_is_not_redirected(tailnet_client):
    response = tailnet_client.get("/", headers={
        "Host": "localhost:5174", "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
    }, follow_redirects=False)
    assert response.status_code == 421


@pytest.mark.parametrize("host, origin", [
    (TAILNET_HOST, "http://127.0.0.1:5174"),
    (TAILNET_HOST, f"http://{MAGIC_DNS}"),
    (MAGIC_DNS, TAILNET_ORIGIN),
    (TAILNET_HOST, "https://100.101.102.103:5174"),
    (TAILNET_HOST, "https://attacker.example"),
    (TAILNET_HOST, "null"),
])
def test_tailnet_origin_must_match_the_host_used(tailnet_client, host, origin):
    response = tailnet_client.post("/api/connection/local-session", json={}, headers={
        "Host": host, "Origin": origin, "Sec-Fetch-Site": "same-origin",
    })
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "ORIGIN_DENIED"
    assert "set-cookie" not in response.headers


@pytest.mark.parametrize("site", ["cross-site", "same-site", "none"])
def test_tailnet_fetch_metadata_still_blocks_cross_site_requests(tailnet_client, site):
    response = tailnet_client.get("/api/config", headers={"Sec-Fetch-Site": site})
    assert response.status_code == 403


@pytest.mark.parametrize("host", [TAILNET_HOST, MAGIC_DNS])
def test_tailnet_browser_gets_a_full_local_session(tailnet_client, host):
    headers = {"Host": host, "Origin": f"http://{host}", "Sec-Fetch-Site": "same-origin"}
    tailnet_client.headers.update(headers)
    session = tailnet_client.post("/api/connection/local-session", json={})
    assert session.status_code == 200, session.text
    assert "set-cookie" in session.headers
    assert tailnet_client.post("/api/connection/editor-lease", json={"client_id": "phone"}).status_code == 200
    tailnet_client.headers["X-Atelier-Client"] = "phone"
    assert tailnet_client.get("/api/config").status_code == 200
    created = tailnet_client.post("/api/canvas/projects", json={"name": "手机"})
    assert created.status_code in {200, 201}, created.text


def test_tailnet_session_cannot_be_replayed_from_another_origin(tailnet_client):
    tailnet_client.headers.update({"Origin": TAILNET_ORIGIN, "Sec-Fetch-Site": "same-origin"})
    assert tailnet_client.post("/api/connection/local-session", json={}).status_code == 200
    replay = tailnet_client.post("/api/canvas/projects", json={"name": "x"}, headers={
        "Host": MAGIC_DNS, "Origin": f"http://{MAGIC_DNS}",
    })
    assert replay.status_code == 403


@pytest.mark.parametrize("peer", [("192.168.1.20", 50000), ("8.8.8.8", 50000), ("testclient", 50000)])
def test_tailnet_listener_rejects_peers_outside_the_tailnet(tmp_path, peer):
    client = TestClient(build_app(dist_dir=tmp_path), base_url=TAILNET_ORIGIN, client=peer)
    response = client.get("/api/connection/status")
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "NON_LOOPBACK_DENIED"


def test_tailnet_peer_cannot_use_the_loopback_listener_or_a_lan_address(tmp_path):
    for base_url in ("http://127.0.0.1:5174", "http://192.168.1.10:5174"):
        client = TestClient(build_app(dist_dir=tmp_path), base_url=base_url, client=PHONE)
        assert client.get("/api/connection/status").status_code == 403


def test_tailnet_browser_without_fetch_metadata_still_connects(tailnet_client):
    # http 的 tailnet 地址不是安全上下文，Safari / Chrome 都不发 Sec-Fetch-*。
    tailnet_client.headers.update({"Origin": TAILNET_ORIGIN})
    assert tailnet_client.post("/api/connection/local-session", json={}).status_code == 200
    assert tailnet_client.post("/api/connection/editor-lease", json={"client_id": "phone"}).status_code == 200
    del tailnet_client.headers["Origin"]
    assert tailnet_client.get("/api/config").status_code == 200  # 同源 GET 不带 Origin


def test_tailnet_bootstrap_without_metadata_still_requires_matching_origin(tailnet_client):
    assert tailnet_client.post("/api/connection/local-session", json={}).status_code == 403
    denied = tailnet_client.post("/api/connection/local-session", json={},
                                 headers={"Origin": "http://127.0.0.1:5174"})
    assert denied.status_code == 403


def test_tailnet_writes_without_origin_are_rejected(tailnet_client):
    tailnet_client.headers.update({"Origin": TAILNET_ORIGIN})
    assert tailnet_client.post("/api/connection/local-session", json={}).status_code == 200
    assert tailnet_client.post("/api/canvas/projects", json={"name": "x"},
                               headers={"Origin": ""}).status_code == 403


def test_loopback_still_requires_fetch_metadata_for_bootstrap(client):
    response = client.post("/api/connection/local-session", json={}, headers={"Origin": "http://127.0.0.1:5174"})
    assert response.status_code == 403
