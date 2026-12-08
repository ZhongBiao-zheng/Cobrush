import json
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from character_workflow.lib import web_login
from viewer_server.connection_capabilities import local_capability
from viewer_server.server_app import build_app
from tests.local_client import LocalTestClient


@pytest.fixture
def http(tmp_path):
    return LocalTestClient(build_app(dist_dir=tmp_path), base_url="http://127.0.0.1:5174")


@pytest.fixture
def session(monkeypatch):
    s = web_login.Session("jimeng", web_login.SITES["jimeng"], "fixture")
    s.cast = Mock()
    monkeypatch.setattr(web_login, "_active", s)
    return s


@pytest.mark.parametrize("method,path", [
    ("POST", "/api/web-login/jimeng"), ("GET", "/api/web-login/example/frames"),
    ("POST", "/api/web-login/example/input"), ("DELETE", "/api/web-login/example"),
])
def test_routes_require_local_session(tmp_path, method, path):
    assert local_capability(method, path) == "manage"
    client = TestClient(build_app(dist_dir=tmp_path), base_url="http://127.0.0.1:5174")
    assert client.request(method, path, json={}).status_code == 401


def test_start_errors_and_idempotent_delete(http, monkeypatch):
    from character_workflow.lib.web_bridge.errors import DISCONNECTED, WebBridgeError
    monkeypatch.setattr(web_login.profiles, "browser_path", lambda: None)
    assert http.post("/api/web-login/unknown").status_code == 404
    result = http.post("/api/web-login/jimeng")
    assert result.status_code == 409 and result.json()["detail"] == "需要安装 Chrome 或 Edge"
    monkeypatch.setattr(web_login.profiles, "browser_path", lambda: "fixture")
    monkeypatch.setattr(web_login, "ScreencastSession", Mock(side_effect=WebBridgeError(DISCONNECTED)))
    try:
        result = http.post("/api/web-login/jimeng")
        assert result.status_code == 200
        desc = result.json()
        assert set(desc) == {"id", "site", "host", "width", "height", "phase"}
        assert desc["width"] == 1280 and desc["height"] == 800
        path = f"/api/web-login/{desc['id']}"
        assert http.post("/api/web-login/jimeng").json()["id"] == desc["id"]
        assert http.delete(path).status_code == http.delete(path).status_code == 204
        assert http.get(path + "/frames").status_code == 404
        assert http.post(path + "/input", json={"type": "text", "text": "a"}).status_code == 404
        assert http.delete("/api/web-login/unknown").status_code == 404
    finally:
        web_login.shutdown()


def test_stream_first_packet(http, session):
    session.done = True  # Finite response for the in-process HTTP transport.
    r = http.get(f"/api/web-login/{session.id}/frames")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    name, data = r.text.strip().splitlines()
    assert name == "event: status"
    assert json.loads(data.removeprefix("data: ")) == session.status()
    assert not session.streams


@pytest.mark.parametrize("event", [
    dict(type="mouse", action="move", x=1280, y=0, button="none"),
    dict(type="wheel", x=0, y=800, dx=-2000, dy=2000),
    dict(type="key", action="up", key="a"*32, code="b"*32, modifiers=15),
    dict(type="text", text="字"*2000),
])
def test_input_boundaries_and_extra_fields(http, session, event):
    path = f"/api/web-login/{session.id}/input"
    assert http.post(path, json=event).status_code == 204
    session.cast.input.assert_called_once_with(event)
    assert http.post(path, json={**event, "extra": 1}).status_code == 422


@pytest.mark.parametrize("event", [
    dict(type="mouse", action="down", x=-1, y=1, button="left"),
    dict(type="mouse", action="up", x=0, y=801, button="left"),
    dict(type="wheel", x=1, y=1, dx=-2001, dy=0),
    dict(type="key", action="down", key="a", code="KeyA", modifiers=16),
    dict(type="key", action="down", key="a"*33, code="KeyA", modifiers=0),
    dict(type="text", text=""), dict(type="text", text="字"*2001),
])
def test_invalid_input(http, session, event):
    assert http.post(f"/api/web-login/{session.id}/input", json=event).status_code == 422
    session.cast.input.assert_not_called()


async def test_stream_changes_frame_heartbeat_and_disconnect(session, monkeypatch):
    from contextlib import aclosing
    from viewer_server import web_login_routes

    now = [0]
    monkeypatch.setattr(web_login_routes, "monotonic", lambda: now[0])
    response = await web_login_routes.frames(session.id)
    async with aclosing(response.body_iterator) as events:
        assert (await anext(events)).startswith("event: status\n")
        now[0] += 15
        assert (await anext(events)).startswith(":")
        session.host_changed("auth.test")
        session.frame("ZmFrZQ==")
        assert '"host": "auth.test"' in await anext(events)
        frame = (await anext(events)).splitlines()
        assert frame[0] == "event: frame"
        assert json.loads(frame[1].removeprefix("data: ")) == {"seq": 1, "jpeg": "ZmFrZQ=="}
    assert not session.streams
