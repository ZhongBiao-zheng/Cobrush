from contextlib import contextmanager
import queue
import threading

import pytest

from character_workflow.lib.web_bridge import nodes
from character_workflow.lib.web_bridge.client import CDPClient
from character_workflow.lib.web_bridge.errors import CANCELED, DISCONNECTED, INPUT_MISMATCH, TIMEOUT, WebBridgeError
from character_workflow.lib.web_bridge.page import PageSession
from .fakes import FakeTransport


@contextmanager
def replay(handler):
    wire = FakeTransport()
    client = CDPClient(wire)
    calls = []
    stopped = threading.Event()
    def run():
        while not stopped.is_set():
            try:
                cmd = wire.commands.get(timeout=.05)
            except queue.Empty:
                continue
            calls.append(cmd)
            method = cmd["method"]
            if method == "Target.attachToTarget":
                wire.reply(cmd, {"sessionId": "P"})
                continue
            result = handler(method, cmd["params"], wire)
            if isinstance(result, Exception):
                wire.incoming.put({"id": cmd["id"], "error": {"message": str(result)}})
            else:
                wire.reply(cmd, result or {})
    worker = threading.Thread(target=run)
    worker.start()
    try:
        page = PageSession(client, "tab")
        try:
            yield page, calls, wire
        finally:
            page.close()
    finally:
        stopped.set()
        client.close()
        worker.join(1)


def test_replaced_node_relocates_and_uses_next_candidate(monkeypatch):
    attempts = []
    def handle(method, params, wire):
        if method == "DOM.resolveNode":
            attempts.append(params["backendNodeId"])
            if len(attempts) == 1:
                return ValueError("No node with given id")
            return {"object": {"objectId": "found"}}
        if method == "Runtime.callFunctionOn":
            return {"result": {"value": "yes"}}
    seen = []
    def query(page, session, rule):
        seen.append(rule["role"])
        return [] if rule["role"] == "missing" else [nodes.Node(session, 40 + len(attempts))]
    monkeypatch.setattr(nodes, "query", query)
    with replay(handle) as (page, calls, _):
        assert page.text_of([{"role": "missing"}, {"role": "button"}]) == "yes"
        assert seen == ["missing", "button", "missing", "button"]
        assert calls[1]["method"] == "Emulation.setFocusEmulationEnabled"


def test_cancellation_guard_and_name_matching():
    assert nodes.name_matches("  发   送  ", {"names": ["Send", "发 送"]})
    with replay(lambda *_: None) as (page, _, wire):
        stop = threading.Event()
        stop.set()
        with pytest.raises(WebBridgeError, match=CANCELED):
            page.wait_until(lambda: True, timeout=1, cancel=stop)
        with pytest.raises(WebBridgeError, match=TIMEOUT):
            page.wait_until(lambda: False, timeout=.01)
        def guard():
            raise WebBridgeError("web_risk")
        with pytest.raises(WebBridgeError, match="web_risk"):
            page.wait_until(lambda: True, timeout=1, guard=guard)
        wire.close()
        with pytest.raises(WebBridgeError, match=DISCONNECTED):
            page.eval("0")


def test_input_readback_failure_and_chooser_cleanup(tmp_path, monkeypatch):
    def handle(method, params, wire):
        if method == "DOM.resolveNode":
            return {"object": {"objectId": "node"}}
        if method == "Runtime.callFunctionOn":
            return {"result": {"value": True if params["functionDeclaration"] == nodes.FOCUSED else "old"}}
        if method == "DOM.setFileInputFiles":
            return ValueError("unavailable")
    with replay(handle) as (page, calls, wire):
        monkeypatch.setattr(page, "locate", lambda *a, **kw: nodes.Node("P", 7))
        with pytest.raises(WebBridgeError, match=INPUT_MISMATCH):
            page.fill([], "different")
        file = tmp_path / "test.txt"
        file.touch()
        monkeypatch.setattr(page, "click", lambda *a, **kw: wire.event("Page.fileChooserOpened", "P",
                            backendNodeId=8, mode="selectSingle"))
        with pytest.raises(WebBridgeError):
            page.upload([file], trigger_rule=[{"role": "button"}])
        toggles = [c["params"]["enabled"] for c in calls if c["method"] == "Page.setInterceptFileChooserDialog"]
        assert toggles == [True, False]


def test_download_canceled(tmp_path):
    url = "http://localhost/attachment"
    def handle(method, params, wire):
        if method == "Runtime.evaluate":
            if params.get("awaitPromise"):
                return {"exceptionDetails": {"text": "CORS"}}
            wire.event("Browser.downloadWillBegin", url=url, guid="abc")
            wire.event("Browser.downloadProgress", guid="abc", state="canceled")
    with replay(handle) as (page, calls, _):
        with pytest.raises(WebBridgeError, match="web_cdp_error"):
            page.download(url, tmp_path / "out")
        assert [c["params"]["behavior"] for c in calls if c["method"] == "Browser.setDownloadBehavior"] == ["allowAndName", "default"]
        assert list((tmp_path / "out").iterdir()) == []
