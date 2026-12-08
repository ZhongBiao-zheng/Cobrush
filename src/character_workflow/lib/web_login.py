"""Local web login sessions. The browser profile and its background consumer share one lease."""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
import logging
import secrets
import shutil
import threading
from time import monotonic
from urllib.parse import urlsplit

from . import jimeng_daily_credits as credits
from .web_bridge import profiles
from .web_bridge.errors import CDP_ERROR, NO_BROWSER, TIMEOUT, WebBridgeError, friendly
from .web_bridge.screencast import HEIGHT, SCALE, WIDTH, ScreencastSession


@dataclass(frozen=True)
class Site:
    start_url: str
    hosts: set[str]
    login_cookie: str
    profile: Callable[[], Path]
    on_logged_in: Callable[[], None]


SITES = {"jimeng": Site(credits.HOME_URL, credits.HOSTS, "sessionid", credits.profile_dir,
                        credits.after_login)}
_control = threading.Lock()  # Serialize start, explicit close and forget.
_registry = threading.Lock()
profile_lease = threading.Lock()  # Held until Chrome exits and the profile is finalized.
_active = None
_closed_ids = set()
CLAIM_WAIT = 60
# 纯白画面 1 倍约 8 KB、2 倍约 32 KB（base64）；按像素数放大阈值，有内容的帧才算加载出来。
CONTENT_FRAME_CHARS = 16_000 * SCALE * SCALE
_log = logging.getLogger(__name__)


class LoginBusy(Exception):
    pass


def _profile_paths(site):
    final = site.profile()
    pending = final.with_name(final.name + ".pending")
    for path in (final.parent, final, pending):
        if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
            raise ValueError("浏览器用户目录不能是符号链接")
    return final, pending


def _remove(path):
    if path.exists():
        shutil.rmtree(path)


class Session:
    def __init__(self, name, site, browser):
        self.id = secrets.token_urlsafe(16)
        self.name = name
        self.site = site
        self.browser = browser
        self.host = urlsplit(site.start_url).hostname
        if self.host not in site.hosts:
            raise ValueError("登录站点地址无效")
        self.phase = "loading"
        self.error = None
        self.started = self.idle_since = monotonic()
        self.first_frame = self.success_at = None
        self.seq = 0
        self.jpeg = None
        self.cast = None
        self.changed = threading.Condition()
        self.streams = set()
        self.done = False
        self.discard = False
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.run, name="web-login", daemon=True)

    def status(self):
        with self.changed:
            return {"phase": self.phase, "host": self.host, **({"error": self.error} if self.error else {})}

    def description(self):
        with self.changed:
            return dict(id=self.id, site=self.name, width=WIDTH, height=HEIGHT,
                        phase=self.phase, host=self.host)

    def _notify_status(self):
        for stream in self.streams:
            stream.statuses.append(self.status())
        self.changed.notify_all()

    def host_changed(self, host):
        with self.changed:
            if host and self.host != host:  # about:blank 没有主机名，保留上一个。
                self.host = host
                self.jpeg = None
                self._notify_status()

    def frame(self, jpeg):
        with self.changed:
            # 空白页的帧很小；有内容的帧才开始计时，免得把白屏当成加载完。
            if self.first_frame is None and len(jpeg) > CONTENT_FRAME_CHARS:
                self.first_frame = monotonic()
            self.seq += 1
            self.jpeg = jpeg
            self.changed.notify_all()

    def ready(self):
        with self.changed:
            if self.phase == "loading":
                self.phase = "ready"
                self._notify_status()

    def fail(self, error):
        with self.changed:
            self.phase = "error"
            safe_error = error if isinstance(error, WebBridgeError) else WebBridgeError(CDP_ERROR, type(error).__name__)
            self.error = friendly(safe_error)
            # step 是出错的 CDP 方法或异常类型，detail 是浏览器回的错误原文；都不含页面内容和输入。
            detail = str(safe_error) if str(safe_error) != safe_error.code else ""
            _log.warning("网页登录 site=%s phase=error code=%s step=%s detail=%s",
                         self.name, safe_error.code, safe_error.step or "", detail[:200])
            self._notify_status()

    def expired(self, now):
        with self.changed:
            return (now - self.started >= 900 or
                    (not self.streams and now - self.idle_since >= 60) or
                    (self.success_at is not None and now - self.success_at >= 2))

    def monitor(self, cast):
        next_check = monotonic()
        while not self.stop.is_set():
            now = monotonic()
            if self.expired(now):
                break
            if cast.error and self.phase != "logged_in":
                raise cast.error
            if self.first_frame is not None and now - self.first_frame >= 3:
                self.ready()
            if self.phase == "ready" and now >= next_check:
                next_check = now + 1
                try:
                    authenticated = cast.logged_in(self.site.login_cookie, self.site.start_url)
                except WebBridgeError as error:
                    if error.code != TIMEOUT:
                        raise
                    authenticated = False  # 浏览器忙，下一秒再查。
                if authenticated:
                    with self.changed:
                        if self.stop.is_set():
                            break
                        self.phase = "logged_in"
                        self.success_at = monotonic()
                        self._notify_status()
            self.stop.wait(.1)

    def run(self):
        promoted = False
        try:
            final, pending = _profile_paths(self.site)
            _remove(pending)
            try:
                with ScreencastSession(self.browser, pending, self.site.start_url, on_frame=self.frame,
                                       on_host=self.host_changed, on_load=self.ready) as cast:
                    self.cast = cast
                    try:
                        self.monitor(cast)
                    finally:
                        self.cast = None
                final, pending = _profile_paths(self.site)
                if self.phase == "logged_in" and not self.discard:
                    _remove(final)
                    pending.replace(final)
                    promoted = True
            finally:
                if not promoted:
                    _remove(_profile_paths(self.site)[1])
        except Exception as error:
            self.fail(error)
            while not self.expired(monotonic()) and not self.stop.wait(.2):
                pass  # Keep the status available to (re)connecting subscribers.
        finally:
            global _active
            with _registry:
                with self.changed:
                    self.done = True
                    self.jpeg = None
                    self.changed.notify_all()
                profile_lease.release()
                _log.info("网页登录结束 site=%s phase=%s elapsed=%.1f",
                          self.name, self.phase, monotonic() - self.started)
                # 先接上后台领取再撤掉会话，读状态的一方不会在两者之间看到「没在领取」。
                if promoted and not self.discard:
                    try:
                        self.site.on_logged_in()
                    except Exception:
                        _log.warning("网页登录 site=%s phase=logged_in code=claim_start_failed", self.name)
                _active = None
                _closed_ids.add(self.id)

    def input(self, event):
        cast = self.cast
        if cast and self.phase in ("loading", "ready"):
            try:
                cast.input(event)
            except WebBridgeError as error:
                if error.code == TIMEOUT:
                    return  # 页面忙时丢掉这一下输入，会话继续。
                cast.error = error  # Publish the failure through the status stream.

    def request_stop(self, *, discard=False):
        with self.changed:
            self.discard = discard
            self.stop.set()


class Stream:
    def __init__(self, session):
        self.session = session
        self.statuses = deque()
        self.seq = 0

    def __enter__(self):
        with self.session.changed:
            self.session.streams.add(self)
            self.statuses.append(self.session.status())
        return self

    def __exit__(self, *_):
        with self.session.changed:
            self.session.streams.discard(self)
            self.session.idle_since = monotonic()

    def read(self, timeout):
        s = self.session
        with s.changed:
            s.changed.wait_for(lambda: self.statuses or s.done or (s.jpeg and s.seq > self.seq), timeout)
            if self.statuses:
                return "status", self.statuses.popleft()
            if s.done:
                return "end", None
            if s.jpeg and s.seq > self.seq:
                self.seq = s.seq
                return "frame", {"seq": s.seq, "jpeg": s.jpeg}
            return None, None


def start(name):
    global _active
    site = SITES[name]
    with _control:
        with _registry:
            if _active:
                if _active.name == name:
                    return _active
                raise LoginBusy("已有登录会话")
        browser = profiles.browser_path()
        if not browser:
            raise WebBridgeError(NO_BROWSER)
        if not profile_lease.acquire(timeout=CLAIM_WAIT):
            raise LoginBusy("后台领取尚未结束，请稍后重试")
        try:
            session = Session(name, site, browser)
            with _registry:
                _active = session
                session.thread.start()
        except BaseException:
            with _registry:
                _active = None
                profile_lease.release()
            raise
        return session


def finishing(name):
    """登录已成功、会话还在收尾（关浏览器、保存配置）时为真。"""
    with _registry:
        session = _active
    if not session or session.name != name:
        return False
    with session.changed:
        return session.phase == "logged_in"


def get(session_id):
    with _registry:
        if _active and _active.id == session_id:
            return _active
    raise KeyError(session_id)


def close(session_id):
    with _control:
        with _registry:
            if session_id in _closed_ids:
                return
            if not _active or _active.id != session_id:
                raise KeyError(session_id)
            session = _active
        session.request_stop()
        session.thread.join()


def _stop_site(name=None, *, discard=False):
    with _registry:
        session = _active
        if session and name is not None and session.name != name:
            return
        if session:
            session.request_stop(discard=discard)
    if session:
        session.thread.join()


def shutdown():
    with _control:
        _stop_site()


@contextmanager
def forgetting(name):
    with _control:
        _stop_site(name, discard=True)
        with profile_lease:
            _remove(_profile_paths(SITES[name])[1])
            yield
