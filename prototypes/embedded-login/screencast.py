"""Run via demo_app.py. Coordinates here are viewport CSS pixels (device scale 1)."""
from __future__ import annotations

import queue
import tempfile
import threading
from contextlib import ExitStack, suppress
from pathlib import Path

from character_workflow.lib.web_bridge import launcher
from character_workflow.lib.web_bridge.errors import WebBridgeError


def temporary_profile(path):
    resolved = Path(path).resolve()
    roots = {Path(tempfile.gettempdir()).resolve(), Path("/tmp").resolve()}
    if not any(root in resolved.parents for root in roots):
        raise ValueError("实验配置目录必须在系统临时目录内")
    return resolved


class ScreencastSession:
    def __init__(self, browser, profile_dir, start_url, *, width=960, height=640,
                 quality=75, max_width=960):
        if not 0 <= quality <= 100 or not 1 <= max_width <= 4096:
            raise ValueError("JPEG 参数无效")
        self.width, self.height = width, height
        self._quality, self._max_width = quality, max_width
        self._lock = threading.RLock()
        self._frames = threading.Condition()
        self._latest = None
        self._sequence = 0
        self._generation = 0
        self.error = None
        self._stop = threading.Event()
        self._stack = ExitStack()
        self._thread = None
        self._pages = []
        self._session = None
        try:
            owned = launcher.launch(browser, temporary_profile(profile_dir), start_url="about:blank",
                                    extra_args=("--headless=new", f"--window-size={width},{height}"))
            self._stack.callback(owned.close)
            self._client = owned.client
            self._ua = self._client.send("Browser.getVersion")["userAgent"].replace(
                "HeadlessChrome", "Chrome")
            self._events = self._stack.enter_context(self._client.subscribe((
                "Page.screencastFrame", "Target.targetCreated", "Target.targetDestroyed")))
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
            result = self._send("Page.navigate", {"url": start_url})
            if result.get("errorText"):
                raise RuntimeError("无法加载起始页")
            self._thread = threading.Thread(target=self._consume, name="prototype-frames", daemon=True)
            self._thread.start()
        except BaseException:
            self.close()
            raise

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
        with self._frames:
            self._latest = None
        self._generation += 1
        self._session = self._client.send("Target.attachToTarget", {
            "targetId": target, "flatten": True})["sessionId"]
        self._send("Page.enable")
        self._send("Emulation.setUserAgentOverride", {"userAgent": self._ua})
        self.resize(self.width, self.height)
        self._send("Page.bringToFront")
        self._send("Page.startScreencast", {"format": "jpeg", "quality": self._quality,
                                           "maxWidth": self._max_width, "everyNthFrame": 1})

    def _restore(self):
        alive = {target["targetId"] for target in self._targets()}
        self._pages = [target for target in self._pages if target in alive]
        while self._pages:
            try:
                self._activate(self._pages[-1])
                return
            except WebBridgeError:
                if self._pages[-1] in {t["targetId"] for t in self._targets()}:
                    raise
                self._pages.pop()  # A short-lived authorization window already closed.
        raise RuntimeError("所有页面均已关闭")

    def _handle(self, event):
        if event.method == "Page.screencastFrame":
            # Ack the emitting session even if the consumer is slow or has disconnected.
            try:
                self._client.send("Page.screencastFrameAck", {"sessionId": event.params["sessionId"]},
                                  session_id=event.session_id, timeout=3)
            except WebBridgeError:
                if event.session_id == self._session:
                    self._restore()
                return
            if event.session_id != self._session:
                return
            meta = event.params["metadata"]
            if (meta["deviceWidth"], meta["deviceHeight"]) != (self.width, self.height):
                return  # A frame queued before resize.
            with self._frames:
                self._sequence += 1
                self._latest = dict(seq=self._sequence, generation=self._generation,
                                    width=self.width, height=self.height, jpeg=event.params["data"])
                self._frames.notify_all()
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
                    raise RuntimeError("浏览器已断开")
                with self._lock:
                    if not self._stop.is_set():
                        self._handle(event)
        except Exception as exc:
            self.error = getattr(exc, "code", "screencast_closed")
        finally:
            self._stop.set()
            with self._frames:
                self._frames.notify_all()

    def next_frame(self, after, timeout=1):
        with self._frames:
            self._frames.wait_for(lambda: self._stop.is_set() or
                                  (self._latest and self._latest["seq"] > after), timeout)
            if self._stop.is_set():
                raise RuntimeError(self.error or "screencast_closed")
            return self._latest if self._latest and self._latest["seq"] > after else None

    def click(self, x, y):
        with self._lock:
            for kind in ("mousePressed", "mouseReleased"):
                self._send("Input.dispatchMouseEvent", dict(type=kind, x=x, y=y,
                                                           button="left", clickCount=1))

    def move(self, x, y):
        with self._lock:
            self._send("Input.dispatchMouseEvent", dict(type="mouseMoved", x=x, y=y))

    def wheel(self, x, y, dy):
        with self._lock:
            self._send("Input.dispatchMouseEvent", dict(type="mouseWheel", x=x, y=y,
                                                       deltaX=0, deltaY=dy))

    def insert_text(self, text):
        with self._lock:
            self._send("Input.insertText", {"text": text})

    def key(self, key, code):
        vk = {"Enter": 13, "Backspace": 8, "Delete": 46, "Escape": 27, "Tab": 9,
              "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40,
              "Home": 36, "End": 35}.get(key, 0)
        with self._lock:
            for kind in ("keyDown", "keyUp"):
                params = dict(type=kind, key=key, code=code, windowsVirtualKeyCode=vk)
                if kind == "keyDown" and (key == "Enter" or len(key) == 1):
                    params["text"] = "\r" if key == "Enter" else key
                self._send("Input.dispatchKeyEvent", params)

    def resize(self, w, h):
        if not (64 <= w <= 4096 and 64 <= h <= 4096):
            raise ValueError("视口尺寸超出范围")
        with self._lock:
            self._send("Emulation.setDeviceMetricsOverride", dict(width=w, height=h,
                       deviceScaleFactor=1, mobile=False))
            self.width, self.height = w, h

    def from_frame(self, event, generation, w, h):
        """Serialize target validation, coordinate conversion and input dispatch."""
        with self._lock:
            if (self._stop.is_set() or generation != self._generation
                    or (w, h) != (self.width, self.height)):
                return False
            action = event["type"]
            if action in {"click", "move", "wheel"}:
                x, y = event["x"] * w, event["y"] * h
                if action == "wheel":
                    self.wheel(x, y, event["dy"])
                else:
                    getattr(self, action)(x, y)
            elif action == "key":
                self.key(event["key"], event["code"])
            elif action == "insert_text":
                self.insert_text(event["text"])
            elif action == "resize":
                self.resize(event["w"], event["h"])
            return True

    def logged_in(self, cookie_name, url):
        with self._lock:
            cookies = self._send("Network.getCookies", {"urls": [url]})["cookies"]
            return any(c["name"] == cookie_name for c in cookies)

    def close(self):
        self._stop.set()
        with self._frames:
            self._frames.notify_all()
        if self._thread:
            self._thread.join()
        try:
            self._deactivate()
        finally:
            self._stack.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
