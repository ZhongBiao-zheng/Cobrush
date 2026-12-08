from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
import queue
import sys
import threading
import time

from .client import END
from .errors import CANCELED, CDP_ERROR, DISCONNECTED, INPUT_MISMATCH, LOCATOR, TIMEOUT, WebBridgeError
from . import nodes

_deadline = ContextVar("cdp_deadline", default=None)
_cancel = ContextVar("cdp_cancel", default=None)


def pause(seconds, cancel):
    if (cancel or threading.Event()).wait(seconds):
        raise WebBridgeError(CANCELED)


def stale(error):
    return error.code == CDP_ERROR and any(token in str(error).lower() for token in
        ("node", "object", "session", "context", "frame"))


class PageSession:
    def __init__(self, client, target_id: str, *, cancel=None):
        self.client = client
        self.target_id = target_id
        self.cancel = cancel
        self.guard = None
        self.sent = False
        self.session = client.send("Target.attachToTarget", {"targetId": target_id, "flatten": True},
                                   cancel=cancel)["sessionId"]
        self._children = {}
        self._child_lock = threading.Lock()
        self._stop = threading.Event()
        self._watch_error = None
        self._watcher = None
        self._events_ctx = client.subscribe(["Target.attachedToTarget", "Target.detachedFromTarget", "Page.frameNavigated"])
        self._events = self._events_ctx.__enter__()
        try:
            self._enable(self.session)
            self._watcher = threading.Thread(target=self._watch, name="cdp-frames", daemon=True)
            self._watcher.start()
        except BaseException:
            self.close()
            raise

    def _send(self, method, params=None, *, session=None, browser=False, timeout=15):
        if end := _deadline.get():
            timeout = min(timeout, max(.001, end - time.monotonic()))
        try:
            return self.client.send(method, params, session_id=None if browser else session or self.session,
                                    timeout=timeout, cancel=_cancel.get() or self.cancel)
        except WebBridgeError as error:
            if error.code == TIMEOUT and not browser:
                try:
                    self.client.send("Target.closeTarget", {"targetId": self.target_id}, timeout=1)
                except WebBridgeError:
                    pass
            raise

    def _enable(self, sid):
        self._send("Emulation.setFocusEmulationEnabled", {"enabled": True}, session=sid)
        for domain in ("Page", "DOM", "Runtime", "Accessibility"):
            self._send(domain + ".enable", session=sid)
        self._send("Network.enable", {"maxTotalBufferSize": 100_000_000,
                                     "maxResourceBufferSize": 50_000_000}, session=sid)
        self._send("Target.setAutoAttach", {"autoAttach": True, "flatten": True,
                                           "waitForDebuggerOnStart": False}, session=sid)

    def close(self):
        self._stop.set()
        if self._watcher:
            self._watcher.join(2)
        self._events_ctx.__exit__(None, None, None)
        try:
            self.client.send("Target.detachFromTarget", {"sessionId": self.session}, timeout=1)
        except WebBridgeError:
            pass

    def _watch(self):
        token = _cancel.set(self._stop)
        try:
            while not self._stop.is_set():
                try:
                    event = self._events.get(timeout=.1)
                except queue.Empty:
                    continue
                if event is END:
                    raise WebBridgeError(DISCONNECTED)
                if event.session_id != self.session and event.session_id not in self._children:
                    continue
                p = event.params
                if event.method == "Target.attachedToTarget" and p["targetInfo"]["type"] == "iframe":
                    sid = p["sessionId"]
                    try:
                        self._enable(sid)
                    except WebBridgeError as error:
                        if not stale(error):
                            raise
                    else:
                        with self._child_lock:
                            self._children[sid] = p["targetInfo"]["url"]
                elif event.method == "Target.detachedFromTarget":
                    with self._child_lock:
                        self._children.pop(p["sessionId"], None)
                elif event.method == "Page.frameNavigated" and event.session_id in self._children:
                    with self._child_lock:
                        self._children[event.session_id] = p["frame"]["url"]
        except WebBridgeError as error:
            self._watch_error = error
        finally:
            _cancel.reset(token)

    def _sessions(self):
        if self._watch_error:
            raise self._watch_error
        with self._child_lock:
            return [self.session, *self._children]

    def frame_urls(self):
        self._sessions()
        tree = self._send("Page.getFrameTree")["frameTree"]
        def urls(item):
            yield item["frame"]["url"]
            for child in item.get("childFrames", []):
                yield from urls(child)
        with self._child_lock:
            return [*urls(tree), *self._children.values()]

    def wait_until(self, predicate, *, timeout, cancel=None, guard=None):
        end = min(time.monotonic() + timeout, _deadline.get() or float("inf"))
        stop = cancel or _cancel.get() or self.cancel
        end_token, stop_token = _deadline.set(end), _cancel.set(stop)
        delay = .1
        try:
            while time.monotonic() < end:
                if stop and stop.is_set():
                    raise WebBridgeError(CANCELED)
                if guard:
                    guard()
                result = predicate()
                if result is not None and result is not False:
                    return result
                pause(min(delay, max(0, end - time.monotonic())), stop)
                delay = min(.3, delay * 1.4)
            raise WebBridgeError(TIMEOUT, "wait")
        finally:
            _deadline.reset(end_token)
            _cancel.reset(stop_token)

    def _call(self, node, function, *args):
        obj = self._send("DOM.resolveNode", {"backendNodeId": node.backend}, session=node.session)["object"]["objectId"]
        try:
            result = self._send("Runtime.callFunctionOn", {"objectId": obj, "functionDeclaration": function,
                "arguments": [{"value": v} for v in args], "returnByValue": True}, session=node.session)
            if result.get("exceptionDetails"):
                raise WebBridgeError(CDP_ERROR, "page script")
            return result["result"].get("value")
        finally:
            self._send("Runtime.releaseObject", {"objectId": obj}, session=node.session)

    def _find(self, rules, visible):
        sessions = self._sessions()
        for rule in rules:
            index = rule.get("index", 0)
            matches = []
            for sid in sessions:
                try:
                    for node in nodes.query(self, sid, rule):
                        if not visible or self._call(node, nodes.VISIBLE):
                            matches.append(node)
                            if len(matches) == index + 1:
                                return node
                except WebBridgeError as error:
                    if not stale(error):
                        raise
        return None

    def read_matches(self, rules, function, *args):
        """Read visible matches of the first working locator, in document order."""
        for rule in rules:
            values = []
            for sid in self._sessions():
                try:
                    for node in nodes.query(self, sid, rule):
                        if self._call(node, nodes.VISIBLE):
                            values.append(self._call(node, function, *args))
                except WebBridgeError as error:
                    if not stale(error):
                        raise
            if values:
                return values
        return []

    def exists(self, rule, *, visible=True):
        return self._find(rule, visible) is not None

    def wait_absent(self, rule, *, timeout=10, cancel=None):
        misses = 0
        def absent():
            nonlocal misses
            misses = 0 if self.exists(rule) else misses + 1
            return misses >= 2
        self.wait_until(absent, timeout=timeout, cancel=cancel, guard=self.guard)

    def locate(self, rule, *, timeout=10, visible=True, cancel=None):
        try:
            return self.wait_until(lambda: self._find(rule, visible), timeout=timeout, cancel=cancel, guard=self.guard)
        except WebBridgeError as error:
            if error.code == TIMEOUT and error.step == "wait":
                raise WebBridgeError(LOCATOR, "locate") from None
            raise

    def _operate(self, rule, fn, *, timeout=10, visible=True, cancel=None):
        for attempt in range(2):
            node = self.locate(rule, timeout=timeout, visible=visible, cancel=cancel)
            token = _cancel.set(cancel or self.cancel)
            try:
                return fn(node)
            except WebBridgeError as error:
                if attempt or not stale(error):
                    raise
            finally:
                _cancel.reset(token)

    def eval(self, expression: str, *, await_promise=False):
        result = self._send("Runtime.evaluate", {"expression": expression, "awaitPromise": await_promise,
                                                "returnByValue": True})
        if result.get("exceptionDetails"):
            raise WebBridgeError(CDP_ERROR, "evaluate")
        return result["result"].get("value")

    def goto(self, url, *, timeout=30, cancel=None):
        with self.client.subscribe(["Page.loadEventFired"], session_id=self.session) as events:
            token = _cancel.set(cancel or self.cancel)
            try:
                result = self._send("Page.navigate", {"url": url}, timeout=timeout)
                if result.get("errorText"):
                    raise WebBridgeError(CDP_ERROR, "navigate")
                if result.get("loaderId"):
                    self.wait_until(lambda: self._poll(events), timeout=timeout, cancel=cancel)
            finally:
                _cancel.reset(token)

    @staticmethod
    def _poll(events):
        try:
            event = events.get_nowait()
        except queue.Empty:
            return None
        if event is END:
            raise WebBridgeError(DISCONNECTED)
        return event

    def text_of(self, rule):
        return self._operate(rule, lambda node: self._call(node, "function(){return this.innerText}"))

    def attr_of(self, rule, name):
        return self._operate(rule, lambda node: self._call(node, "function(n){return this.getAttribute(n)}", name))

    def select_value(self, rule, value):
        def select(node):
            ok = self._call(node, """function(value) {
                if (!(this instanceof HTMLSelectElement) || this.disabled ||
                    !Array.from(this.options).some(o => o.value === value && !o.disabled)) return false;
                this.value = value;
                this.dispatchEvent(new Event('input', {bubbles:true}));
                this.dispatchEvent(new Event('change', {bubbles:true}));
                return this.value === value;
            }""", value)
            if not ok:
                raise WebBridgeError(LOCATOR, "select")
        self._operate(rule, select)

    def _point(self, node):
        quads = self._send("DOM.getContentQuads", {"backendNodeId": node.backend}, session=node.session)["quads"]
        if quads:
            return (sum(quads[0][::2]) / 4, sum(quads[0][1::2]) / 4)
        return None

    def click(self, rule, *, timeout=15, cancel=None):
        def act(node):
            self._send("DOM.scrollIntoViewIfNeeded", {"backendNodeId": node.backend}, session=node.session)
            def stable():
                a = self._point(node)
                pause(.08, cancel or self.cancel)
                b = self._point(node)
                if a and b and max(abs(i-j) for i, j in zip(a, b)) <= 2 and self._call(node, nodes.HIT, *b):
                    return b
            x, y = self.wait_until(stable, timeout=timeout, cancel=cancel, guard=self.guard)
            for kind in ("mouseMoved", "mousePressed", "mouseReleased"):
                args = {"type": kind, "x": x, "y": y}
                if kind != "mouseMoved":
                    args.update(button="left", clickCount=1)
                self._send("Input.dispatchMouseEvent", args, session=node.session)
        self._operate(rule, act, timeout=timeout, cancel=cancel)

    def _key(self, key, code, vk, sid, **extra):
        for kind in ("keyDown", "keyUp"):
            self._send("Input.dispatchKeyEvent", {"type": kind, "key": key, "code": code,
                       "windowsVirtualKeyCode": vk, **(extra if kind == "keyDown" else {})}, session=sid)

    def fill(self, rule, text, *, clear=True, multiline="insert", cancel=None):
        def act(node):
            sid = node.session
            self._send("DOM.focus", {"backendNodeId": node.backend}, session=sid)
            self.wait_until(lambda: self._call(node, nodes.FOCUSED), timeout=5, cancel=cancel, guard=self.guard)
            before = self._call(node, nodes.VALUE)
            if clear:
                mac = sys.platform == "darwin"
                self._key("a", "KeyA", 65, sid, modifiers=4 if mac else 2, **({"commands": ["selectAll"]} if mac else {}))
                self._key("Backspace", "Backspace", 8, sid)
            for i, line in enumerate(text.split("\n") if multiline == "shift_enter" else [text]):
                if i:
                    self._key("Enter", "Enter", 13, sid, modifiers=8, text="\r")
                if line:
                    self._send("Input.insertText", {"text": line}, session=sid)
            def clean(s):
                return s.replace("\r", "").replace("\u200b", "").replace("\ufeff", "")
            actual = clean(self._call(node, nodes.VALUE))
            expected = clean(("" if clear else before) + text)
            if actual != expected:
                raise WebBridgeError(INPUT_MISMATCH, "fill")
        self._operate(rule, act, cancel=cancel)

    def press_enter(self):
        self._key("Enter", "Enter", 13, self.session, text="\r")

    def upload(self, paths, *, input_rule=None, trigger_rule=None, timeout=30, cancel=None):
        paths = [Path(p) for p in paths]
        if not paths or any(not p.is_absolute() or not p.is_file() for p in paths):
            raise ValueError("请选择存在的绝对文件路径")
        def assign(node, files):
            self._send("DOM.setFileInputFiles", {"backendNodeId": node.backend, "files": list(map(str, files))},
                       session=node.session)
        if input_rule:
            def direct(node):
                if self._call(node, "function(){return this.multiple}"):
                    assign(node, paths)
                else:
                    for path in paths:
                        assign(node, [path])
            return self._operate(input_rule, direct, visible=False, cancel=cancel)
        if not trigger_rule:
            raise ValueError("请选择上传入口")
        for index, path in enumerate(paths):
            trigger = self.locate(trigger_rule, cancel=cancel)
            with self.client.subscribe(["Page.fileChooserOpened"], session_id=trigger.session) as events:
                self._send("Page.setInterceptFileChooserDialog", {"enabled": True}, session=trigger.session)
                try:
                    self.click(trigger_rule, timeout=timeout, cancel=cancel)
                    event = self.wait_until(lambda: self._poll(events), timeout=timeout, cancel=cancel, guard=self.guard)
                    multiple = event.params["mode"] == "selectMultiple"
                    assign(nodes.Node(trigger.session, event.params["backendNodeId"]), paths[index:] if multiple else [path])
                    if multiple:
                        break
                finally:
                    self.client.send("Page.setInterceptFileChooserDialog", {"enabled": False}, session_id=trigger.session)

    @contextmanager
    def capture(self, url_part, *, include_ws=False):
        from .network import Capture
        with Capture(self, url_part, include_ws) as capture:
            yield capture

    def download(self, url, dest_dir, *, timeout=180, cancel=None):
        from .network import download
        return download(self, url, dest_dir, timeout=timeout, cancel=cancel)

    def _window(self, state):
        wid = self._send("Browser.getWindowForTarget", {"targetId": self.target_id}, browser=True)["windowId"]
        self._send("Browser.setWindowBounds", {"windowId": wid, "bounds": {"windowState": state}}, browser=True)
        return wid

    def minimize(self):
        self._window("minimized")

    def bring_to_front(self):
        self._window("normal")
        pause(1, self.cancel)
        self._send("Target.activateTarget", {"targetId": self.target_id}, browser=True)
        self._send("Page.bringToFront")
        self.eval('if (!document.title.startsWith("Cobrush 连接")) document.title = "Cobrush 连接 · " + document.title')
