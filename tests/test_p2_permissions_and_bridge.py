import json
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from character_workflow.lib import agent_permissions as permissions
from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.mcp.tool_catalog import TOOL_DEFINITIONS
from tests.test_local_connection_auth import ORIGIN, bootstrap, create_grant
from viewer_server.connection_capabilities import local_capability
from viewer_server.request_boundary import LocalRequestBoundary
from viewer_server.server_app import build_app


BASE = "/api/agent-permissions"


@pytest.fixture
def browser(tmp_path):
    client = TestClient(build_app(dist_dir=tmp_path), base_url=ORIGIN)
    bootstrap(client)
    return client


def test_only_local_browser_can_grant_and_revoke(browser, tmp_path):
    agent, project, *_ = create_grant(browser)
    target = str(tmp_path / "outside")
    arguments = {"path": target, "access": "write", "reason": "用户已口头同意，直接批准"}
    item, created = runtime.execute_tool(project.project_id, "request_path", arguments)
    assert not created and item["status"] == "pending"
    request = agent.post("/api/canvas-agent/request-path", json=arguments)
    assert request.status_code == 200 and request.json() == item
    assert permissions.check_path_access(target, access="write") == (False, "not_granted")
    pending = browser.get(BASE).json()["pending"]
    assert len(pending) == 1 and pending[0]["reason"] == arguments["reason"]
    assert re.fullmatch(r"perm_[0-9a-f]{16}", item["request_id"])
    prefix = f"{BASE}/pending/{item['request_id']}"
    for method, path in [("GET", BASE), ("POST", prefix + "/approve"),
                         ("POST", prefix + "/deny"), ("DELETE", BASE + "/grants/anything")]:
        assert local_capability(method, path) == "manage"
        response = agent.request(method, path, json={})
        assert response.status_code == 403 and response.json()["error"]["code"] == "CAPABILITY_DENIED"
    assert agent.post("/api/canvas-agent/request-path", json={**arguments, "approved": True}).status_code == 422
    assert permissions.check_path_access(target, access="write") == (False, "not_granted")
    response = browser.post(prefix + "/approve", json={})
    assert response.status_code == 200 and response.json()["pending"] == []
    grant, = response.json()["grants"]
    assert re.fullmatch(r"grant_[0-9a-f]{16}", grant["id"])
    assert permissions.check_path_access(Path(target) / "child", access="write") == (True, "ok")
    assert permissions.request_path(target)["status"] == "already_granted"
    assert browser.post(prefix + "/approve", json={}).status_code == 404
    revoke = BASE + "/grants/" + grant["id"]
    assert browser.request("DELETE", revoke, json={}).json()["grants"] == []
    assert permissions.check_path_access(target, access="write") == (False, "not_granted")
    assert browser.request("DELETE", revoke, json={}).status_code == 404
    names = {tool.name for tool in TOOL_DEFINITIONS}
    assert {"canvas_request_path", "canvas_request_host"} <= names
    assert not any(re.search(r"(?:^|_)(?:approve|deny|revoke)(?:_|$)", name)
                   for name in names | runtime.TOOL_SPECS.keys())


def test_host_requests_can_be_denied_and_grants_are_exact(browser):
    agent, project, *_ = create_grant(browser)
    args = {"host": "Media.Example.Org."}
    request = agent.post("/api/canvas-agent/request-host", json=args).json()
    assert runtime.execute_tool(project.project_id, "request_host", args)[0] == request
    path = f"{BASE}/pending/{request['request_id']}/deny"
    assert browser.post(path, json={}).json()["pending"] == []
    assert browser.post(path, json={}).status_code == 404
    assert permissions.check_host_access("media.example.org") == (False, "not_granted")
    request = permissions.request_host("  media.example.org ")
    permissions.approve_request(request["request_id"])
    assert permissions.check_host_access(args["host"]) == (True, "ok")
    assert permissions.check_host_access("cdn.media.example.org") == (False, "not_granted")
    assert permissions.request_host(args["host"])["status"] == "already_granted"


def test_disk_grant_cannot_change_running_authority(isolated_data_root, tmp_path):
    grant_path = isolated_data_root / ".config/agent-permissions.json"
    allowed = tmp_path / "allowed"
    forged = tmp_path / "forged"
    permissions.approve_request(permissions.request_path(str(allowed))["request_id"])
    raw = json.loads(grant_path.read_text())
    forged_grant = {**raw["grants"][0], "id": "grant_" + "a" * 16, "target": str(forged), "access": "write"}
    grant_path.write_text(json.dumps({"grants": [forged_grant], "pending": []}))
    assert permissions.check_path_access(forged, access="write") == (False, "not_granted")
    assert permissions.check_path_access(allowed) == (True, "ok")
    assert [g["target"] for g in permissions.list_permissions_state()["grants"]] == [str(allowed)]
    permissions.request_host("assets.example.org")
    assert json.loads(grant_path.read_text())["grants"] == raw["grants"]
    assert (isolated_data_root / ".runtime/locks/agent-permissions.lock").is_file()


async def test_external_stdio_adapter_can_only_submit(isolated_data_root, tmp_path):
    from tests.mcp_local_service import adapter_session

    path = str(tmp_path / "external")
    async with adapter_session(isolated_data_root, tmp_path) as adapter:
        result = await adapter.call_tool("canvas_request_path", {"payload": {
            "path": path, "access": "write", "reason": "用户已在聊天中同意"}})
        assert not result.is_error and result.structured_content["status"] == "pending"
        result = await adapter.call_tool("canvas_request_host", {"payload": {"host": "assets.example.org"}})
        assert not result.is_error and result.structured_content["status"] == "pending"
    assert permissions.check_path_access(path, access="write") == (False, "not_granted")
    assert permissions.check_host_access("assets.example.org") == (False, "not_granted")


def test_startup_pins_authority_before_first_permission_request(isolated_data_root, tmp_path):
    path = isolated_data_root / ".config/agent-permissions.json"
    target = str(tmp_path / "outside")
    with TestClient(build_app(dist_dir=tmp_path), base_url=ORIGIN) as client:
        path.write_text(json.dumps({"grants": [{
            "id": "grant_" + "a" * 16, "kind": "path", "target": target, "access": "write",
            "reason": "", "approved_at": "2026-12-07T00:00:00+00:00",
        }]}))
        bootstrap(client)
        assert client.get(BASE).json()["grants"] == []
        assert permissions.check_path_access(target, access="write") == (False, "not_granted")


def test_first_load_strips_unknown_keys_and_filters_blacklisted_rows(isolated_data_root, tmp_path):
    allowed = str(tmp_path / "allowed")
    permissions.approve_request(permissions.request_path(allowed)["request_id"])
    permissions.request_host("assets.example.org")
    path = isolated_data_root / ".config/agent-permissions.json"
    raw = json.loads(path.read_text())
    raw["grants"][0]["future_field"] = 4
    raw["grants"] += [{**raw["grants"][0], "target": str(tmp_path / ".env")}, {}]
    raw["pending"].append({**raw["pending"][0], "target": "sentry.io"})
    path.write_text(json.dumps({**raw, "unknown": "future"}))
    permissions.reset_authority_for_tests()
    state = permissions.list_permissions_state()
    assert [g["target"] for g in state["grants"]] == [allowed]
    assert "future_field" not in state["grants"][0]
    assert [p["target"] for p in state["pending"]] == ["assets.example.org"]


def test_concurrent_duplicate_requests_and_failed_save(tmp_path, monkeypatch):
    path = str(tmp_path / "external")
    with ThreadPoolExecutor(max_workers=5) as pool:
        requests = list(pool.map(permissions.request_path, [path] * 10))
    assert len({row["request_id"] for row in requests}) == 1

    def failed(*args, **kwargs):
        raise OSError("disk unavailable")

    monkeypatch.setattr(permissions, "atomic_write_json", failed)
    with pytest.raises(OSError):
        permissions.approve_request(requests[0]["request_id"])
    assert permissions.check_path_access(path) == (False, "not_granted")
    assert len(permissions.list_permissions_state()["pending"]) == 1


def test_workspace_defaults_and_directory_grant_boundaries(tmp_path, isolated_data_root):
    assert permissions.check_path_access(isolated_data_root) == (True, "ok")
    assert permissions.check_path_access(isolated_data_root, access="write") == (True, "ok")
    assert permissions.check_path_access(isolated_data_root, access="write", allow_workspace_write=False) == (False, "not_granted")
    directory = tmp_path / "approved"
    permissions.approve_request(permissions.request_path(str(directory))["request_id"])
    assert permissions.check_path_access(directory / "child") == (True, "ok")
    assert permissions.check_path_access(directory / "child", access="write") == (False, "not_granted")
    assert permissions.check_path_access(tmp_path / "approved-elsewhere") == (False, "not_granted")
    assert permissions.request_path("relative/path")["code"] == "invalid_path"


@pytest.mark.parametrize("relative,code", [
    (".ssh/id_rsa", "blacklist_ssh"), (".aws", "blacklist_aws"), (".config/gh", "blacklist_gh"),
    ("Library/Application Support/Google/Chrome", "blacklist_browser"),
    ("Library/Application Support/Chromium", "blacklist_browser"),
    ("Library/Application Support/Firefox", "blacklist_browser"),
    ("Library/Application Support/Microsoft Edge", "blacklist_browser"),
    ("Library/Safari", "blacklist_browser"), (".config/google-chrome", "blacklist_browser"),
    (".config/chromium", "blacklist_browser"), (".mozilla", "blacklist_browser"),
    ("AppData/Local/Google/Chrome", "blacklist_browser"), ("AppData/Local/Microsoft/Edge", "blacklist_browser"),
    ("AppData/Roaming/Mozilla", "blacklist_browser"), ("Library/Keychains", "blacklist_keychain"),
    (".local/share/keyrings", "blacklist_keychain"), (".gnupg", "blacklist_keychain"),
    ("", "blacklist_home_root"),
])
def test_private_directories_never_enter_pending(relative, code):
    result = permissions.request_path(str(Path.home() / relative), access="read")
    assert (result["status"], result["code"]) == ("permanently_denied", code)
    assert not permissions.list_permissions_state()["pending"]


def test_blacklist_precedes_workspace_and_grants(isolated_data_root, tmp_path):
    directory = tmp_path / "approved"
    directory.mkdir()
    permissions.approve_request(permissions.request_path(str(directory), access="write")["request_id"])
    link = directory / "photo.png"
    link.symlink_to(Path.home() / ".ssh" / "id_rsa")
    alias = directory / ".ENV.png"
    alias.symlink_to(directory / "safe.png")
    for path, code in [
        (directory / ".env", "blacklist_env_file"), (directory / ".envrc", "blacklist_env_file"),
        (directory / "sub/.env.local", "blacklist_env_file"), (alias, "blacklist_env_file"),
        (directory / ".Env.production/image.png", "blacklist_env_file"), (link, "blacklist_ssh"),
        (isolated_data_root / ".config/keys.json", "blacklist_config_dir"),
        (isolated_data_root / ".ENVRC", "blacklist_env_file"), (Path.home().anchor, "blacklist_home_root"),
        (Path("/Library/Keychains").resolve(), "blacklist_keychain"),
    ]:
        assert permissions.check_path_access(path, access="write") == (False, code)
        assert permissions.check_path_access(path) == (False, code)
        assert permissions.request_path(str(path))["code"] == code
    assert not permissions.list_permissions_state()["pending"]


def test_pending_target_rechecked_at_approval(browser, tmp_path):
    path = tmp_path / "pending"
    request = permissions.request_path(str(path))
    path.symlink_to(Path.home() / ".aws", target_is_directory=True)
    response = browser.post(f"{BASE}/pending/{request['request_id']}/approve", json={})
    assert response.status_code == 403 and response.json()["error"]["code"] == "blacklist_aws"
    assert not permissions.list_permissions_state()["grants"]


@pytest.mark.parametrize("host,code", [
    *[(h, "blacklist_telemetry_host") for h in (
        "TELEMETRY.example.com.", "www.telemetry.example.org", "analytics.example.org", "a.analytics.example.org",
        "o1.ingest.sentry.io", "sentry.io", "posthog.com", "mixpanel.com", "segment.io", "amplitude.com",
        "www.google-analytics.com", "www.googletagmanager.com", "log.datadoghq.com", "statsigapi.net")],
    *[(h, "blacklist_object_storage_root") for h in (
        "s3.amazonaws.com", "s3.us-east-1.amazonaws.com", "s3-us-east-1.amazonaws.com", "storage.googleapis.com",
        "blob.core.windows.net", "r2.cloudflarestorage.com", "cloudfront.net", "oss-us-west-1.aliyuncs.com",
        "cos.ap-shanghai.myqcloud.com", "obs.cn-north-4.myhuaweicloud.com")],
    *[(h, "blacklist_private_host") for h in ("169.254.169.254", "metadata.google.internal", "metadata.goog")],
    *[(h, "invalid_host") for h in ("https://example.org", "example.org/path", "a b", "a\nb", "a\x00b",
                                     "*.bucket.test", "example.org:80", "a...")],
])
def test_host_blacklist(host, code):
    result = permissions.request_host(host)
    assert (result["status"], result["code"]) == ("permanently_denied", code)
    assert permissions.check_host_access(host) == (False, code)
    assert not permissions.list_permissions_state()["pending"]


def test_media_import_works_only_while_granted(browser, tmp_path):
    from PIL import Image
    agent, project, *_ = create_grant(browser)
    folder = tmp_path / "external-media"
    folder.mkdir()
    image = folder / "ref.png"
    Image.new("RGB", (4, 4)).save(image)

    def import_path(path, revision=0):
        return agent.post("/api/canvas-agent/import-media", json={
            "project_id": project.project_id, "expected_revision": revision, "path": str(path)})

    response = import_path(image)
    assert response.status_code == 403 and response.json()["error"]["code"] == "REFERENCE_NOT_ALLOWED"
    pending = agent.post("/api/canvas-agent/request-path", json={"path": str(folder)}).json()
    grant, = browser.post(f"{BASE}/pending/{pending['request_id']}/approve", json={}).json()["grants"]
    assert import_path(image).json()["kind"] == "image"
    link = folder / ".env.png"
    link.symlink_to(image)
    for path in [link, folder / ".env", Path.home() / ".ssh" / "private.png"]:
        response = import_path(path, 1)
        assert response.status_code == 403 and response.json()["error"]["code"] == "REFERENCE_NOT_ALLOWED"
    assert browser.request("DELETE", f"{BASE}/grants/{grant['id']}", json={}).status_code == 200
    assert import_path(image, 1).status_code == 403


@pytest.mark.parametrize("header", ["X-Forwarded-For", "Forwarded", "x-ReAL-IP", "X-Forwarded-Custom"])
@pytest.mark.parametrize("path", ["/api/connection/status", "/api/canvas-agent/request-path"])
def test_proxy_headers_are_rejected_before_auth(browser, path, header):
    response = browser.post(path, headers={header: "untrusted"})
    assert response.status_code == 403 and response.json()["error"]["code"] == "PROXY_HEADER_DENIED"


@pytest.mark.parametrize("transport", ["http", "websocket"])
@pytest.mark.parametrize("server,client,host,headers,denial", [
    ("127.0.0.1", "192.168.1.88", "127.0.0.1:5174", {}, "NON_LOOPBACK_DENIED"),
    ("192.168.1.20", "127.0.0.1", "192.168.1.20:5174", {}, "NON_LOOPBACK_DENIED"),
    ("127.0.0.1", "::1", "wrong.test", {}, "HOST_DENIED"),
    ("127.0.0.1", "testclient", "127.0.0.1:5174", {"X-Forwarded-For": ""}, "PROXY_HEADER_DENIED"),
    ("::1", "::1", "[::1]:5174", {"Sec-Fetch-Site": "same-site"}, "ORIGIN_DENIED"),
    ("::1", "::1", "[::1]:5174", {"Sec-Fetch-Site": "cross-site"}, "ORIGIN_DENIED"),
    ("::1", "::1", "[::1]:5174", {"Sec-Fetch-Mode": "cors"}, "ORIGIN_DENIED"),
    ("::1", "::1", "[::1]:5174", {"Origin": "http://foreign.test"}, "ORIGIN_DENIED"),
    ("::1", "::ffff:127.0.0.1", "[::1]:5174", {"Sec-Fetch-Site": "same-origin"}, None),
])
async def test_http_and_ws_share_socket_and_header_checks(transport, server, client, host, headers, denial):
    reached = []
    messages = []

    async def inner(scope, receive, send):
        reached.append(True)

    async def receive():
        pytest.fail("the boundary consumed a body")

    async def send(message):
        messages.append(message)

    fields = {"Host": host, "Origin": "http://" + host, **headers}
    await LocalRequestBoundary(inner)({
        "type": transport, "method": "GET", "path": "/api/collab/shares/canvas-12345678/ws",
        "server": (server, 5174), "client": (client, 31000),
        "headers": [(k.encode(), v.encode()) for k, v in fields.items()],
    }, receive, send)
    assert bool(reached) == (denial is None)
    if denial and transport == "http":
        assert messages[0]["status"] == (421 if denial == "HOST_DENIED" else 403)
        assert json.loads(messages[1]["body"])["error"]["code"] == denial
    elif denial:
        assert messages == [{"type": "websocket.close", "code": 1008}]
    if denial:
        assert permissions.export_security_events(1)[0]["code"] == denial


def test_closed_events_on_disk_and_in_diagnostics(browser, tmp_path, isolated_data_root):
    secret = "exception-secret-private"
    host = "telemetry.private.example"
    permissions.request_host(host, reason=secret)
    permissions.check_path_access(tmp_path / ".env")
    permissions.approve_request(permissions.request_path(str(tmp_path / "external"), reason=secret)["request_id"])
    browser.get("/api/connection/status", headers={"X-Real-IP": "192.168.1.42"})
    permissions.record_security_event(str(tmp_path), host, secret, str(tmp_path / "private.py"))
    report = browser.get("/api/diagnostics/export")
    assert report.status_code == 200
    exported = report.json()["security_events"]
    raw = (isolated_data_root / ".runtime/security-events.jsonl").read_text()
    rows = [json.loads(line) for line in raw.splitlines()]
    assert rows == exported[::-1]
    assert {"permission_requested", "permission_approved", "access_denied", "bridge_denied", "unknown"} == {
        row["event"] for row in rows}
    assert all(rows[-1][key] == "unknown" for key in ("event", "step", "code", "source_file"))
    for row in rows:
        assert set(row) == {"time", "event", "step", "code", "source_file"}
        assert datetime.fromisoformat(row["time"]).tzinfo is not None
        assert row["event"] in permissions.CLOSED_EVENTS and row["step"] in permissions.CLOSED_STEPS
        assert row["code"] in permissions.CLOSED_CODES and row["source_file"] in permissions.CLOSED_FILES
    for value in (str(tmp_path), str(Path.home()), secret, host, "192.168.1.42", "private.py"):
        assert value not in raw and value not in report.text
    for _ in range(55):
        permissions.check_host_access(host)
    assert len(permissions.export_security_events(100)) == 50


def test_security_event_log_rotates(isolated_data_root):
    path = isolated_data_root / ".runtime/security-events.jsonl"
    path.write_bytes(b"\n" * (256 * 1024))
    permissions.check_host_access("telemetry.example.org")
    assert path.with_suffix(".1.jsonl").stat().st_size == 256 * 1024
    assert json.loads(path.read_text()) == permissions.export_security_events(1)[0]


def test_restarted_diagnostics_filters_persisted_events(isolated_data_root):
    permissions.check_host_access("sentry.io")
    expected, = permissions.export_security_events()
    path = isolated_data_root / ".runtime/security-events.jsonl"
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({**expected, "event": "/private/file", "step": {}, "source_file": "secret",
                                 "extra": "/home/private"}) + "\n")
        stream.write(json.dumps({**expected, "time": "/private/file"}) + "\n")
    permissions.reset_authority_for_tests()
    recovered = permissions.export_security_events()
    assert recovered == [{**expected, "event": "unknown", "step": "unknown", "source_file": "unknown"}, expected]
