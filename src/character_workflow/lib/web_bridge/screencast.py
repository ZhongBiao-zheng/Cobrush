"""Forward a single dedicated browser viewport, including authorization popups."""
from __future__ import annotations

import queue
import threading
from contextlib import ExitStack, suppress
from urllib.parse import urlsplit

from character_workflow.lib.web_bridge import launcher
from character_workflow.lib.web_bridge.errors import CDP_ERROR, DISCONNECTED, TIMEOUT, WebBridgeError


WIDTH, HEIGHT = 1280, 800
SCALE = 2  # 按 2 倍像素出画面，高分屏上不糊；输入坐标仍按 WIDTH × HEIGHT。
_VKEY = {"Enter": 13, "Backspace": 8, "Delete": 46, "Escape": 27, "Tab": 9,
         "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40,
         "Home": 36, "End": 35}


class ScreencastSession:
    def __init__(self, browser, profile_dir, start_url, *, on_frame, on_host, on_load):
        self._on_frame = on_frame
        self._on_host = on_host
        self._on_load = on_load
        self._buttons = 0
        self._lock = threading.RLock()
        self.error = None
        self._stop = threading.Event()
        self._stack = ExitStack()
        self._thread = None
        self._navigation = None
        self._pages = []
        self._session = None
        try:
            owned = launcher.launch(browser, profile_dir, start_url="about:blank",
                                    extra_args=("--headless=new", f"--window-size={WIDTH},{HEIGHT}",
                                                f"--force-device-scale-factor={SCALE}"))
            self._stack.callback(owned.close)
            self._client = owned.client
            self._ua = self._client.send("Browser.getVersion")["userAgent"].replace(
                "HeadlessChrome", "Chrome")
            self._events = self._stack.enter_context(self._client.subscribe((
                "Page.screencastFrame", "Page.loadEventFired", "Target.targetInfoChanged",
                "Target.targetCreated", "Target.targetDestroyed")))
            self._client.send("Target.setDiscoverTargets", {"discover": True})
            existing = [t for t in self._targets() if t["type"] == "page"]
            if not existing:
                created = self._client.send("Target.createTarget", {"url": "about:blank"})
                info = self._client.send("Target.getTargetInfo", created)
                existing.append(info["targetInfo"])
            initial = next((t for t in existing if t.get("url") == "about:blank"), existing[0])
            self._initial_targets = {t["targetId"] for t in existing}
            self._context = initial.get("browserContextId")
            self._pages.append(initial["targetId"])
            self._activate(initial["targetId"])
            self._thread = threading.Thread(target=self._consume, name="web-login-frames", daemon=True)
            self._navigation = threading.Thread(target=self._navigate, args=(self._session, start_url),
                                                name="web-login-navigation", daemon=True)
            self._thread.start()
            self._navigation.start()
        except BaseException:
            self.close()
            raise

    def _navigate(self, session, url):
        # A slow first response must not block frame acknowledgements, input or cancellation.
        try:
            result = self._client.send("Page.navigate", {"url": url}, session_id=session,
                                       timeout=60, cancel=self._stop)
            if result.get("errorText"):
                raise WebBridgeError(CDP_ERROR, "Page.navigate", result["errorText"])
        except WebBridgeError as error:
            if not self._stop.is_set():
                self.error = error

    def _targets(self):
        return self._client.send("Target.getTargets")["targetInfos"]

    def _send(self, method, params=None):
        return self._client.send(method, params, session_id=self._session, timeout=5)

    def _deactivate(self):
        if self._session:
            with suppress(WebBridgeError):
                self._send("Page.stopScreencast")
            with suppress(WebBridgeError):
                self._client.send("Target.detachFromTarget", {"sessionId": self._session}, timeout=3)
            self._session = None

    def _activate(self, target):
        self._deactivate()
        self._buttons = 0
        self._session = self._client.send("Target.attachToTarget", {
            "targetId": target, "flatten": True})["sessionId"]
        self._send("Page.enable")
        self._send("Emulation.setUserAgentOverride", {"userAgent": self._ua})
        self._send("Emulation.setDeviceMetricsOverride", dict(
            width=WIDTH, height=HEIGHT, deviceScaleFactor=SCALE, mobile=False))
        self._send("Page.bringToFront")
        self._send("Page.startScreencast", {"format": "jpeg", "quality": 80, "maxWidth": WIDTH * SCALE,
                                           "maxHeight": HEIGHT * SCALE, "everyNthFrame": 1})

    def _restore(self):
        alive = {target["targetId"]: target for target in self._targets()}
        self._pages = [target for target in self._pages if target in alive]
        while self._pages:
            try:
                self._activate(self._pages[-1])
                self._on_host(urlsplit(alive[self._pages[-1]].get("url", "")).hostname or "")
                return
            except WebBridgeError:
                if self._pages[-1] in {t["targetId"] for t in self._targets()}:
                    raise
                self._pages.pop()  # A short-lived authorization window already closed.
        raise WebBridgeError(DISCONNECTED)

    def _handle(self, event):
        if event.method == "Page.screencastFrame":
            # Ack the emitting session even if the consumer is slow or has disconnected.
            try:
                self._client.send("Page.screencastFrameAck", {"sessionId": event.params["sessionId"]},
                                  session_id=event.session_id, timeout=3)
            except WebBridgeError as error:
                # 确认超时只说明浏览器忙（2 倍画面编码慢），页面还在；当作页面没了去重连反而会接连超时。
                if error.code != TIMEOUT and event.session_id == self._session:
                    self._restore()
                return
            if event.session_id != self._session:
                return
            meta = event.params["metadata"]
            if (meta["deviceWidth"], meta["deviceHeight"]) != (WIDTH, HEIGHT):
                return
            self._on_frame(event.params["data"])
        elif event.method == "Page.loadEventFired":
            if event.session_id == self._session:
                self._on_load()
        elif event.method == "Target.targetInfoChanged":
            page = event.params["targetInfo"]
            if self._pages and page["targetId"] == self._pages[-1]:
                self._on_host(urlsplit(page.get("url", "")).hostname or "")
        elif event.method == "Target.targetCreated":
            page = event.params["targetInfo"]
            if (page["type"] == "page" and page.get("browserContextId") == self._context
                    and page["targetId"] not in self._initial_targets
                    and (not page.get("openerId") or page["openerId"] in self._pages)
                    and page["targetId"] not in self._pages):
                self._pages.append(page["targetId"])
                self._restore()
        else:
            target = event.params["targetId"]
            if target in self._pages:
                active = self._pages[-1] == target
                self._pages.remove(target)
                if active:
                    self._restore()

    def _consume(self):
        try:
            while not self._stop.is_set():
                try:
                    event = self._events.get(timeout=.2)
                except queue.Empty:
                    continue
                if event is None:
                    raise WebBridgeError(DISCONNECTED)
                with self._lock:
                    if not self._stop.is_set():
                        self._handle(event)
        except Exception as exc:
            self.error = exc if isinstance(exc, WebBridgeError) else WebBridgeError(CDP_ERROR, type(exc).__name__)
        finally:
            self._stop.set()

    def input(self, event):
        # 锁里只算参数、取当前页面会话；发送放到锁外：页面很忙时输入要等渲染进程，
        # 持锁会挡住帧确认，画面跟着停住。
        with self._lock:
            if self._stop.is_set() or not self._session:
                raise WebBridgeError(DISCONNECTED)
            kind = event["type"]
            if kind == "mouse":
                action, button = event["action"], event["button"]
                mask = {"left": 1, "right": 2, "none": 0}[button]
                if action == "down":
                    self._buttons |= mask
                elif action == "up":
                    self._buttons &= ~mask
                command = ("Input.dispatchMouseEvent", dict(
                    type={"down": "mousePressed", "up": "mouseReleased", "move": "mouseMoved"}[action],
                    x=event["x"], y=event["y"], button=button, buttons=self._buttons,
                    clickCount=0 if action == "move" else 1))
            elif kind == "wheel":
                command = ("Input.dispatchMouseEvent", dict(type="mouseWheel", x=event["x"],
                           y=event["y"], deltaX=event["dx"], deltaY=event["dy"]))
            elif kind == "text":
                command = ("Input.insertText", {"text": event["text"]})
            elif kind == "key":
                key = event["key"]
                params = dict(type="keyDown" if event["action"] == "down" else "keyUp",
                              key=key, code=event["code"], modifiers=event["modifiers"])
                if key in _VKEY:
                    params["windowsVirtualKeyCode"] = _VKEY[key]
                elif len(event["code"]) == 4 and event["code"].startswith("Key"):
                    params["windowsVirtualKeyCode"] = ord(event["code"][-1])
                if key == "Enter" and event["action"] == "down" and not event["modifiers"]:
                    params["text"] = "\r"
                command = ("Input.dispatchKeyEvent", params)
            session = self._session
        self._client.send(*command, session_id=session, timeout=5)

    def logged_in(self, cookie_name, url):
        # 在浏览器层读 cookie：按页面会话读要等渲染进程，首页加载很重时会超时，还会占住锁挡住画面。
        host = urlsplit(url).hostname or ""
        params = {"browserContextId": self._context} if self._context else {}
        cookies = self._client.send("Storage.getCookies", params, timeout=5, cancel=self._stop)["cookies"]
        return any(c["name"] == cookie_name and
                   (host == c["domain"].lstrip(".") or host.endswith("." + c["domain"].lstrip(".")))
                   for c in cookies)

    def close(self):
        self._stop.set()
        for thread in (self._navigation, self._thread):
            if thread and thread.ident is not None:
                thread.join()
        try:
            with self._lock:
                self._deactivate()
        finally:
            self._stack.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
