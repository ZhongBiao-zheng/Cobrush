"""Capture one generation response. Keep headers and content in memory only."""
import base64
import json
from pathlib import Path
import queue
import tempfile
import threading
import time
from urllib.parse import urlsplit
from uuid import uuid4

from .client import END
from .errors import CDP_ERROR, DISCONNECTED, WebBridgeError


class Capture:
    def __init__(self, page, url_part, include_ws):
        self.page = page
        self.part = url_part
        self.include_ws = include_ws
        self.response = None
        self.request = None
        self.finished = False
        self.streamed = False
        self.frames_done = False
        self.error = None
        self.chunks = []
        self.frames = []
        self._state = threading.Lock()
        self._stop = threading.Event()

    def __enter__(self):
        methods = ["Network.responseReceived", "Network.dataReceived", "Network.loadingFinished", "Network.loadingFailed"]
        if self.include_ws:
            methods.extend(["Network.webSocketCreated", "Network.webSocketFrameReceived", "Network.webSocketClosed"])
        self._subscription = self.page.client.subscribe(methods, session_id=self.page.session)
        self._events = self._subscription.__enter__()
        self._worker = threading.Thread(target=self._pump, daemon=True, name="cdp-capture")
        self._worker.start()
        return self

    def __exit__(self, *_):
        self._stop.set()
        self._worker.join(2)
        self._subscription.__exit__(None, None, None)

    def _pump(self):
        sockets = set()
        try:
            while not self._stop.is_set():
                try:
                    event = self._events.get(timeout=.1)
                except queue.Empty:
                    continue
                if event is END:
                    raise WebBridgeError(DISCONNECTED)
                p = event.params
                rid = p["requestId"]
                kind = event.method.removeprefix("Network.")
                if kind == "responseReceived" and self.request is None and self.part in p["response"]["url"]:
                    response = p["response"]
                    headers = {k: v for k, v in response["headers"].items() if k.lower() not in {"cookie", "set-cookie"}}
                    with self._state:
                        self.response = (response["status"], headers)
                        self.request = rid
                    try:
                        data = self.page.client.send("Network.streamResourceContent", {"requestId": rid},
                            session_id=self.page.session, cancel=self._stop, timeout=5)
                    except WebBridgeError as error:
                        if error.code != CDP_ERROR:
                            raise
                    else:
                        with self._state:
                            self.streamed = True
                            if data.get("bufferedData"):
                                self.chunks.append(base64.b64decode(data["bufferedData"]))
                elif rid == self.request:
                    with self._state:
                        if kind == "dataReceived" and p.get("data"):
                            self.chunks.append(base64.b64decode(p["data"]))
                        if kind == "loadingFailed":
                            raise WebBridgeError(CDP_ERROR, "response")
                        if kind == "loadingFinished":
                            self.finished = True
                elif kind == "webSocketCreated" and self.part in p["url"]:
                    sockets.add(rid)
                elif rid in sockets:
                    with self._state:
                        if kind == "webSocketFrameReceived":
                            self.frames.append(p["response"]["payloadData"])
                        if kind == "webSocketClosed":
                            sockets.discard(rid)
                            self.frames_done = not sockets
        except Exception as error:
            with self._state:
                self.error = error if isinstance(error, WebBridgeError) else WebBridgeError(CDP_ERROR, "capture")

    def _wait(self, predicate, timeout, cancel):
        def read():
            with self._state:
                if self.error:
                    raise self.error
                return predicate()
        return self.page.wait_until(read, timeout=timeout, cancel=cancel, guard=self.page.guard)

    def wait_finished(self, *, timeout, cancel=None):
        return self._wait(lambda: self.finished, timeout, cancel)

    def wait_response(self, *, timeout=30, cancel=None):
        return self._wait(lambda: self.response, timeout, cancel)

    def body(self, *, timeout=180, cancel=None):
        self._wait(lambda: self.finished, timeout, cancel)
        try:
            result = self.page.client.send("Network.getResponseBody", {"requestId": self.request},
                session_id=self.page.session, timeout=timeout, cancel=cancel or self.page.cancel)
        except WebBridgeError as error:
            if error.code != CDP_ERROR or not self.streamed:
                raise
            return b"".join(self.chunks)
        return base64.b64decode(result["body"]) if result["base64Encoded"] else result["body"].encode()

    def _deliver(self, callback, websocket, timeout, cancel):
        position = 0
        end = time.monotonic() + timeout
        while True:
            def available():
                items = self.frames if websocket else self.chunks
                done = self.frames_done if websocket else self.finished
                if len(items) > position or done:
                    return items[position:], done
            batch, done = self._wait(available, end-time.monotonic(), cancel)
            for item in batch:
                if callback(item) is False:
                    return
            position += len(batch)
            if done:
                if not websocket and not self.streamed:
                    callback(self.body(timeout=timeout, cancel=cancel))
                return

    def stream(self, on_chunk, *, timeout=180, cancel=None):
        self._deliver(on_chunk, False, timeout, cancel)

    def ws_frames(self, on_frame, *, timeout=180, cancel=None):
        self._deliver(on_frame, True, timeout, cancel)


def download(page, url, dest_dir, *, timeout, cancel):
    if urlsplit(url).scheme not in {"http", "https", "blob"}:
        raise ValueError("不支持的下载地址")
    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    end = time.monotonic() + timeout
    stop = cancel or page.cancel
    def send(method, params, browser=False):
        return page.client.send(method, params, session_id=None if browser else page.session,
                                cancel=stop, timeout=max(.001, end-time.monotonic()))
    group = "download-" + uuid4().hex
    dest = dest_dir / group
    from .page import pause
    with tempfile.TemporaryDirectory(dir=dest_dir) as folder:
        root = Path(folder)
        try:
            result = send("Runtime.evaluate", {"expression": "(async()=>{const r=await fetch(" + json.dumps(url)
                + ",{credentials:'include'}); if(!r.ok)throw Error();return r.blob()})()",
                "awaitPromise": True, "objectGroup": group})
            if not result.get("exceptionDetails"):
                obj = result["result"]["objectId"]
                def blob_call(fn, args):
                    r = send("Runtime.callFunctionOn", {"objectId": obj, "functionDeclaration": fn,
                        "arguments": [{"value": v} for v in args], "awaitPromise": True, "returnByValue": True})
                    if r.get("exceptionDetails"):
                        raise WebBridgeError(CDP_ERROR, "download")
                    return r["result"]["value"]
                size = blob_call("function(){return this.size}", [])
                chunk = 2 * 1024 * 1024
                source = root / "part"
                with source.open("wb") as stream:
                    for offset in range(0, size, chunk):
                        data = blob_call("""async function(i,n){const b=this.slice(i,i+n);
                            return await new Promise((resolve,reject)=>{const r=new FileReader();
                            r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=reject;r.readAsDataURL(b);});}""",
                            [offset, chunk])
                        stream.write(base64.b64decode(data))
            else:
                source = _native(page, send, url, root, end, stop)
            while True:
                try:
                    source.replace(dest)
                    return dest
                except PermissionError:
                    if time.monotonic() >= end:
                        raise
                    pause(.05, stop)
        finally:
            page.client.send("Runtime.releaseObjectGroup", {"objectGroup": group}, session_id=page.session, timeout=1)


def _native(page, send, url, root, end, stop):
    methods = ["Browser.downloadWillBegin", "Browser.downloadProgress"]
    with page.client.subscribe(methods, session_id=None) as events:
        send("Browser.setDownloadBehavior", {"behavior": "allowAndName", "downloadPath": str(root.resolve()),
                                           "eventsEnabled": True}, True)
        try:
            send("Runtime.evaluate", {"expression": "(()=>{const a=document.createElement('a');a.href=" +
                json.dumps(url) + ";a.download='result';a.target='_blank';document.body.append(a);a.click();a.remove()})()"})
            guid = None
            def completed():
                nonlocal guid
                while event := page._poll(events):
                    p = event.params
                    if event.method == methods[0] and p["url"] == url:
                        guid = p["guid"]
                    if guid and p.get("guid") == guid:
                        if p.get("state") == "canceled":
                            raise WebBridgeError(CDP_ERROR, "download")
                        if p.get("state") == "completed" and Path(guid).name == guid:
                            return root / guid
            return page.wait_until(completed, timeout=end-time.monotonic(), cancel=stop, guard=page.guard)
        finally:
            page.client.send("Browser.setDownloadBehavior", {"behavior": "default"}, timeout=1)
