from concurrent.futures import ThreadPoolExecutor
import threading
import time

import pytest
from websockets.sync.server import serve

from character_workflow.lib.web_bridge.client import CDPClient, END
from character_workflow.lib.web_bridge.errors import CANCELED, CDP_ERROR, DISCONNECTED, TIMEOUT, WebBridgeError
from character_workflow.lib.web_bridge.transport import WebSocketTransport
from .fakes import FakeTransport


@pytest.fixture
def bridge():
    wire = FakeTransport()
    client = CDPClient(wire)
    yield wire, client
    client.close()
    client.close()
    assert not client._reader.is_alive()


def test_out_of_order(bridge):
    wire, client = bridge
    with ThreadPoolExecutor(5) as pool:
        waits = [pool.submit(client.send, "test", {"n": i}, session_id="page") for i in range(5)]
        commands = [wire.commands.get(timeout=1) for _ in waits]
        assert all(c["sessionId"] == "page" for c in commands)
        for c in reversed(commands):
            wire.reply(c, c["params"])
        assert [wait.result() for wait in waits] == [{"n": i} for i in range(5)]


def test_events(bridge):
    wire, client = bridge
    with (client.subscribe(["change"], session_id=None) as browser,
          client.subscribe(["change"], session_id="A") as a,
          client.subscribe(["change"], session_id="B") as b,
          client.subscribe(["change"], maxsize=1) as latest):
        for sid in (None, "A", "B"):
            wire.event("change", sid)
        assert b.get(timeout=1).session_id == "B"
        assert latest.get(timeout=1).session_id == "B" and latest.dropped == 2
        assert browser.get(timeout=1).session_id is None and a.get(timeout=1).session_id == "A"
    with client.subscribe(["change"]) as alive:
        wire.event("change", "A")
        assert alive.get(timeout=1).session_id == "A" and a.empty()


def test_termination(bridge):
    wire, client = bridge
    cancel = threading.Event()
    with ThreadPoolExecutor(2) as pool, client.subscribe(["gone"]) as events:
        waiting = pool.submit(client.send, "cancel", cancel=cancel)
        wire.commands.get(timeout=1)
        start = time.monotonic()
        cancel.set()
        with pytest.raises(WebBridgeError, match=CANCELED):
            waiting.result(timeout=.2)
        assert time.monotonic() - start < .2
        with pytest.raises(WebBridgeError, match=TIMEOUT):
            client.send("timeout", timeout=.01)
        wire.commands.get(timeout=1)
        waiting = pool.submit(client.send, "error")
        cmd = wire.commands.get(timeout=1)
        wire.incoming.put({"id": cmd["id"], "error": {"message": "unknown method"}})
        with pytest.raises(WebBridgeError, match="unknown method") as error:
            waiting.result()
        assert (error.value.code, error.value.step) == (CDP_ERROR, "error")
        both = [pool.submit(client.send, "wait") for _ in range(2)]
        for _ in both:
            wire.commands.get(timeout=1)
        wire.close()
        assert events.get(timeout=1) is END
        for fut in both:
            with pytest.raises(WebBridgeError, match=DISCONNECTED):
                fut.result(timeout=.2)
        with pytest.raises(WebBridgeError, match=DISCONNECTED):
            client.send("after")


def test_cancel_wakes_multiple_waiters_and_allows_reuse(bridge):
    wire, client = bridge
    cancel = threading.Event()
    with ThreadPoolExecutor(3) as pool:
        waits = [pool.submit(client.send, "wait", {"n": i}, cancel=cancel) for i in range(3)]
        for _ in waits:
            wire.commands.get(timeout=1)
        start = time.monotonic()
        cancel.set()
        for fut in waits:
            with pytest.raises(WebBridgeError, match=CANCELED):
                fut.result(timeout=.2)
        assert time.monotonic() - start < .2

        cancel.clear()
        ok = pool.submit(client.send, "after-clear", cancel=cancel)
        cmd = wire.commands.get(timeout=1)
        wire.reply(cmd, {"ok": True})
        assert ok.result(timeout=1) == {"ok": True}

        again = pool.submit(client.send, "cancel-again", cancel=cancel)
        wire.commands.get(timeout=1)
        start = time.monotonic()
        cancel.set()
        with pytest.raises(WebBridgeError, match=CANCELED):
            again.result(timeout=.2)
        assert time.monotonic() - start < .2


@pytest.mark.parametrize("url", ["wss://localhost", "ws://example.com", "ws://127.0.0.1@evil.invalid",
                                  "ws://user@localhost"])
def test_only_local(url):
    with pytest.raises(ValueError):
        WebSocketTransport(url)


def test_local_transport():
    def echo(connection):
        connection.send(connection.recv())
    with serve(echo, "127.0.0.1", 0, max_size=None) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            wire = WebSocketTransport(f"ws://127.0.0.1:{server.socket.getsockname()[1]}")
            try:
                assert wire.recv(.01) is None
                data = "z" * (2**20 + 1)
                wire.send(data)
                assert wire.recv(2) == data
                with pytest.raises(WebBridgeError, match=DISCONNECTED):
                    wire.recv(1)
            finally:
                wire.close()
        finally:
            server.shutdown()
            thread.join(2)
