import socket
import time
import uuid

import pytest

from character_workflow.lib import collab_discovery as cd


@pytest.mark.parametrize("address", [
    "https://127.0.0.1", "user@10.0.0.1", "127.1", "169.254.169.254", "0.0.0.0",
    "127.0.0.1:1234/path", "example.com", "8.8.8.8", "192.168.1.1:65536",
])
def test_endpoint_only_accepts_literal_lan_destinations(address):
    with pytest.raises(ValueError):
        cd.lan_endpoint(address)


def test_observe_refresh_expire_and_remove(monkeypatch):
    d = cd.Discovery()
    own, other = str(uuid.uuid4()), uuid.uuid4()
    address = "192.168.1.2:5181"
    peer = cd.Peer(address, cd.Manifest(protocol_version=1, host_id=other, display_name="May", shares=[]), 1, 0)
    d.peers[address] = peer
    beacon = cd.Beacon(proto=1, host_id=other, display_name="May", port=5181,
                       share_count=1, revision=1, ts=0)
    clock = [15.]
    monkeypatch.setattr(cd.time, "monotonic", lambda: clock[0])
    assert not d.online()
    d.on_beacon(beacon.model_dump_json().encode(), "192.168.1.2", own)
    assert d.get(peer.key) is peer
    clock[0] += 13
    assert not d.online()
    beacon.share_count = 0
    d.on_beacon(beacon.model_dump_json().encode(), "192.168.1.2", own)
    assert not d.peers


def test_udp_listener_and_manual_poll_use_isolated_socket(monkeypatch):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as temp:
        temp.bind(("127.0.0.1", 0))
        port = temp.getsockname()[1]
    monkeypatch.setenv("GAME_ATELIER_COLLAB_DISCOVERY_PORT", str(port))
    host = uuid.uuid4()
    manifest = cd.Manifest(protocol_version=1, host_id=host, display_name="May", shares=[])
    monkeypatch.setattr(cd, "fetch_manifest", lambda _: manifest)
    beacon = cd.Beacon(proto=1, host_id=host, display_name="May", port=5181,
                       share_count=1, revision=1, ts=0)
    d = cd.Discovery()
    d.start(lambda: None, lambda: [])
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
            sender.sendto(beacon.model_dump_json().encode(), ("127.0.0.1", port))
        deadline = time.monotonic() + 3
        while not d.online() and time.monotonic() < deadline:
            time.sleep(.02)
        assert d.online()[0].manifest.host_id == host
    finally:
        d.stop()


def test_sweep_targets_cover_own_slash24_without_self_or_loopback():
    targets = cd.sweep_targets(["192.168.1.5", "127.0.0.1", "8.8.8.8"])
    assert len(targets) == 253
    assert "192.168.1.5" not in targets
    assert {"192.168.1.1", "192.168.1.254"} <= set(targets)
    assert cd.sweep_targets(["127.0.0.1"]) == []


def test_sweep_hosts_reports_only_listening_ports():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen()
        port = server.getsockname()[1]
        assert cd.sweep_hosts(["127.0.0.1"], port, timeout=1) == [f"127.0.0.1:{port}"]
    assert cd.sweep_hosts(["127.0.0.1"], port, timeout=1) == []


def test_sweep_runs_on_request_and_keeps_found_hosts_polled(monkeypatch):
    monkeypatch.setenv("GAME_ATELIER_COLLAB_SWEEP", "1")
    host = uuid.uuid4()
    manifest = cd.Manifest(protocol_version=1, host_id=host, display_name="May", shares=[])
    monkeypatch.setattr(cd, "fetch_manifest", lambda _: manifest)
    sweeps = []
    monkeypatch.setattr(cd, "sweep_hosts", lambda hosts: sweeps.append(hosts) or ["192.168.1.9:5181"])
    d = cd.Discovery()
    d.start(lambda: None, lambda: ["192.168.1.5"])
    try:
        time.sleep(.5)
        assert not sweeps  # 没人看共享列表就不扫
        d.request_sweep()
        deadline = time.monotonic() + 3
        while not d.online() and time.monotonic() < deadline:
            time.sleep(.02)
        assert [peer.address for peer in d.online()] == ["192.168.1.9:5181"]
        assert len(sweeps) == 1 and len(sweeps[0]) == 253
        d.request_sweep()  # 间隔内不重扫
        time.sleep(.5)
        assert len(sweeps) == 1
    finally:
        d.stop()


def test_sweep_skipped_while_broadcast_peers_are_online(monkeypatch):
    d = cd.Discovery()
    manifest = cd.Manifest(protocol_version=1, host_id=uuid.uuid4(), display_name="May", shares=[])
    d.peers["192.168.1.2:5181"] = cd.Peer("192.168.1.2:5181", manifest, 7, time.monotonic())
    d.request_sweep()
    assert not d._sweep_wanted.is_set()
    d.peers["192.168.1.2:5181"].revision = -1  # 只有手动或扫描找到的
    d.request_sweep()
    assert d._sweep_wanted.is_set()
