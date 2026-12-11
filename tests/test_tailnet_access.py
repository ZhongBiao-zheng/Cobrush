from __future__ import annotations

import asyncio
import socket

import httpx
import pytest
from fastapi.testclient import TestClient

from viewer_server import tailnet_access
from viewer_server.server_app import build_app

ORIGIN = "http://127.0.0.1:5174"


@pytest.mark.parametrize("host, expected", [
    ("100.64.0.1", True), ("100.101.102.103", True), ("100.127.255.254", True),
    ("100.63.255.255", False), ("100.128.0.0", False), ("192.168.1.2", False),
    ("127.0.0.1", False), ("testclient", False), ("", False), (None, False),
])
def test_tailnet_range_is_cgnat_only(host, expected):
    assert tailnet_access.is_tailnet_ip(host) is expected


def test_disabled_by_default_and_ignores_malformed_settings():
    assert tailnet_access.enabled() is False
    path = tailnet_access.settings_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    for raw in ("{", "[]", '{"enabled": "true"}', '{"enabled": 1}'):
        path.write_text(raw, encoding="utf-8")
        assert tailnet_access.enabled() is False
    tailnet_access.set_enabled(True)
    assert tailnet_access.enabled() is True


def _local_client(tmp_path) -> TestClient:
    client = TestClient(build_app(dist_dir=tmp_path), base_url=ORIGIN)
    client.headers.update({"Origin": ORIGIN, "Sec-Fetch-Site": "same-origin"})
    assert client.post("/api/connection/local-session", json={}).status_code == 200
    return client


def test_settings_api_requires_a_local_session(tmp_path):
    client = TestClient(build_app(dist_dir=tmp_path), base_url=ORIGIN)
    assert client.get("/api/remote-access").status_code == 401
    assert client.put("/api/remote-access", json={"enabled": True}).status_code == 401
    assert tailnet_access.enabled() is False


def test_settings_api_toggles_and_reports_missing_tailscale(tmp_path, monkeypatch):
    monkeypatch.setattr(tailnet_access, "tailnet_address", lambda: None)
    client = _local_client(tmp_path)
    assert client.get("/api/remote-access").json() == {
        "detected": False, "enabled": False, "url": None, "error": None,
    }
    assert client.put("/api/remote-access", json={"enabled": "yes"}).status_code == 422
    # 未检测到 Tailscale 时拒绝开启，并保持开关关闭。
    turned_on = client.put("/api/remote-access", json={"enabled": True}).json()
    assert turned_on == {"detected": False, "enabled": False, "url": None, "error": "Tailscale 未启动"}
    assert tailnet_access.enabled() is False
    # 若磁盘上残留旧的 enabled=True，读取状态时也会自动关闭。
    tailnet_access.set_enabled(True)
    assert client.get("/api/remote-access").json() == {
        "detected": False, "enabled": False, "url": None, "error": None,
    }
    assert tailnet_access.enabled() is False
    assert client.put("/api/remote-access", json={"enabled": False}).json()["enabled"] is False
    assert tailnet_access.enabled() is False


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


async def test_listener_serves_the_same_app_and_stops_with_the_switch(tmp_path, monkeypatch):
    # 测试机上没有 tailnet：把「Tailscale 地址」换成回环地址，验证监听器在同一事件循环里起停。
    port = _free_port()
    monkeypatch.setattr(tailnet_access, "tailnet_address", lambda: "127.0.0.1")
    monkeypatch.setattr(tailnet_access, "main_port", lambda: port)
    listener = tailnet_access.TailnetListener(build_app(dist_dir=tmp_path))

    await listener.apply()
    assert not listener.running

    tailnet_access.set_enabled(True)
    await listener.apply()
    assert listener.running
    assert listener.status()["url"] == f"http://127.0.0.1:{port}"
    async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as http:
        response = await http.get("/api/connection/status")
        assert response.status_code == 200
        assert (await http.get("/api/config")).status_code == 401

    tailnet_access.set_enabled(False)
    await listener.apply()
    assert not listener.running
    with pytest.raises(httpx.ConnectError):
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as http:
            await http.get("/api/connection/status")


async def test_listener_moves_when_the_tailscale_address_changes(tmp_path, monkeypatch):
    port = _free_port()
    address = {"value": None}
    monkeypatch.setattr(tailnet_access, "tailnet_address", lambda: address["value"])
    monkeypatch.setattr(tailnet_access, "main_port", lambda: port)
    tailnet_access.set_enabled(True)
    listener = tailnet_access.TailnetListener(build_app(dist_dir=tmp_path))
    await listener.apply()
    assert listener.error == "Tailscale 未启动"
    assert listener.status()["detected"] is False
    assert listener.status()["enabled"] is False

    address["value"] = "127.0.0.1"
    await listener.apply()
    assert listener.running and listener.status()["error"] is None
    first = listener.task
    await listener.apply()
    assert listener.task is first

    await listener.stop()
    assert not listener.running
    await asyncio.sleep(0)
