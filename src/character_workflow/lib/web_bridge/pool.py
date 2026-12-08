"""One owned window and one generation lease per site."""
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
import random
import threading
import time

from .errors import CANCELED, WebBridgeError
from .launcher import LaunchedBrowser, launch


@dataclass
class _Slot:
    lease: threading.Lock = field(default_factory=threading.Lock)
    state: threading.RLock = field(default_factory=threading.RLock)
    browser: LaunchedBrowser | None = None
    released: float | None = None
    foreground: bool = False
    retired: bool = False
    idle_timer: threading.Timer | None = None


class BrowserPool:
    def __init__(self, *, clock=time.monotonic, interval=lambda: random.uniform(3, 8),
                 idle_seconds=600, launcher=launch):
        self._clock = clock
        self._interval = interval
        self._idle_seconds = idle_seconds
        self._launch = launcher
        self._lock = threading.RLock()
        self._slots: dict[str, _Slot] = {}

    def _slot(self, key):
        with self._lock:
            return self._slots.setdefault(key, _Slot())

    def _page(self, slot, browser, profile_dir, start_url, host_match, cancel=None):
        from .page import PageSession
        with slot.state:
            if slot.retired:
                raise WebBridgeError(CANCELED)
            if slot.idle_timer:
                slot.idle_timer.cancel()
                slot.idle_timer = None
            fresh = not slot.browser or slot.browser.process.poll() is not None
            if fresh:
                if slot.browser:
                    slot.browser.close()
                slot.browser = self._launch(browser, profile_dir, start_url="about:blank")
                slot.foreground = False
            client = slot.browser.client
            targets = client.send("Target.getTargets", cancel=cancel)["targetInfos"]
            target = next((t["targetId"] for t in targets if t["type"] == "page" and host_match(t["url"])), None)
            navigate = not target
            if not target and fresh:
                target = next((t["targetId"] for t in targets if t["type"] == "page"
                               and t["url"] in ("", "about:blank")), None)
            if not target:
                target = client.send("Target.createTarget", {"url": "about:blank"}, cancel=cancel)["targetId"]
            page = PageSession(client, target, cancel=cancel)
            try:
                if not slot.foreground:
                    page.minimize()
                if navigate:
                    # Wait for the first document before checking its origin or login state.
                    page.goto(start_url, cancel=cancel)
                return page
            except BaseException:
                page.close()
                raise

    @contextmanager
    def acquire(self, key: str, *, browser: Path, profile_dir: Path, start_url: str,
                host_match: Callable[[str], bool], cancel=None) -> Iterator:
        slot = self._slot(key)
        stop = cancel or threading.Event()
        while not stop.is_set():
            if slot.lease.acquire(timeout=.1):
                break
        else:
            raise WebBridgeError(CANCELED)
        try:
            with self._lock:
                if self._slots.get(key) is not slot:
                    raise WebBridgeError(CANCELED)
            if slot.released is not None:
                delay = slot.released + self._interval() - self._clock()
                if stop.wait(max(0, delay)):
                    raise WebBridgeError(CANCELED)
            page = self._page(slot, browser, profile_dir, start_url, host_match, stop)
            try:
                yield page
            finally:
                page.close()
        finally:
            with slot.state:
                slot.released = self._clock()
                slot.lease.release()
                if slot.browser and not slot.foreground:
                    def expire():
                        with slot.state:
                            if slot.idle_timer is timer and not slot.lease.locked() and not slot.foreground:
                                self._stop(slot)
                    timer = threading.Timer(self._idle_seconds, expire)
                    timer.daemon = True
                    timer.name = "web-browser-idle"
                    slot.idle_timer = timer
                    timer.start()

    def bring_to_front(self, key, *, browser, profile_dir, start_url, host_match, on_open=None):
        slot = self._slot(key)
        with slot.state:
            page = self._page(slot, browser, profile_dir, start_url, host_match)
            try:
                page.bring_to_front()
                slot.foreground = True
                if on_open is not None and not slot.lease.locked():
                    on_open(page)
            finally:
                page.close()

    def running(self, key):
        with self._lock:
            slot = self._slots.get(key)
            return bool(slot and slot.browser and slot.browser.process.poll() is None)

    @staticmethod
    def _stop(slot):
        if slot.idle_timer:
            slot.idle_timer.cancel()
            slot.idle_timer = None
        if slot.browser:
            slot.browser.close()
            slot.browser = None

    def close(self, key):
        with self._lock:
            if slot := self._slots.pop(key, None):
                with slot.state:
                    slot.retired = True
                    self._stop(slot)

    def close_all(self):
        with self._lock:
            for key in list(self._slots):
                self.close(key)


browser_pool = BrowserPool()
