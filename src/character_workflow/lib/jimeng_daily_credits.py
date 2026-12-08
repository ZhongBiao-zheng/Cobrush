"""即梦每日免费积分：在专用浏览器里打开即梦网页，由页面自己领取。

即梦 CLI 没有领取命令；网页端打开后会调用领取接口。这里不直接请求那个接口，
只用独立的浏览器配置（用户在里面登录一次）打开首页，观察页面发出的领取请求并记下结果。
后台领取用无头模式启动，不弹窗口；只有用户点「打开网页」时才显示窗口。
每天（北京时间）最多成功一次；失败一小时后才重试；遇到登录页或验证码就停下等用户处理。
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import logging
import shutil
import threading
from urllib.parse import urlsplit

from . import data_root
from .atomic_io import atomic_write_json
from .web_bridge import launcher, profiles
from .web_bridge.errors import NO_BROWSER, TIMEOUT, WebBridgeError
from .web_bridge.page import PageSession
from .web_bridge.pool import browser_pool

HOME_URL = "https://jimeng.jianying.com/ai-tool/home"
HOSTS = {"jimeng.jianying.com"}
POOL_KEY = "jimeng-daily-credits"
RECEIVE_PATH = "/commerce/v1/benefits/credit_receive"
RETRY_AFTER = timedelta(hours=1)
_BEIJING = timezone(timedelta(hours=8))
# 已领到或当天已领过：今天不再打开浏览器。
DONE = {"claimed", "already"}
# 要用户在窗口里处理；打开窗口时清掉记录。
WAITING_USER = {"login_required", "captcha"}
# 后台领取：无头启动，不出现窗口和程序坞图标。
HEADLESS_ARGS = ("--headless=new", "--window-size=1440,900")

_log = logging.getLogger(__name__)
_running = threading.Lock()


def _now():
    return datetime.now(_BEIJING)


def _state_file():
    return data_root.runtime_dir() / "jimeng-daily-credits.json"


def profile_dir():
    root = profiles.profiles_root()
    path = root / POOL_KEY
    if root.is_symlink() or path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
        raise ValueError("浏览器用户目录不能是符号链接")
    return path


def _read_state():
    try:
        value = json.loads(_state_file().read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_state(outcome, detail=None):
    now = _now()
    state = {"date": now.date().isoformat(), "at": now.isoformat(timespec="seconds"), "outcome": outcome}
    if detail:
        state["detail"] = detail
    atomic_write_json(_state_file(), state)
    return state


def status():
    """设置页显示用：是否开启（有专用浏览器配置）、今天的领取结果。"""
    state = _read_state()
    return {
        "enabled": profile_dir().is_dir(),
        "running": _running.locked(),
        "today": state.get("outcome") if state.get("date") == _now().date().isoformat() else None,
        "last": state or None,
    }


def due(now=None):
    if not profile_dir().is_dir():
        return False
    state = _read_state()
    if state.get("outcome") in WAITING_USER:
        return False
    now = now or _now()
    if state.get("date") != now.date().isoformat():
        return True
    if state.get("outcome") in DONE:
        return False
    try:
        return now - datetime.fromisoformat(state["at"]) >= RETRY_AFTER
    except (KeyError, TypeError, ValueError):
        return True


def _matches(url):
    parsed = urlsplit(url)
    return parsed.scheme == "https" and parsed.hostname in HOSTS


def _options():
    browser = profiles.browser_path()
    if not browser:
        raise WebBridgeError(NO_BROWSER)
    return dict(browser=browser, profile_dir=profile_dir(), host_match=_matches)


def open_window():
    """前台打开即梦网页，让用户登录或处理验证；同时开启每日领取。"""
    options = _options()
    # 等后台领取结束：它占着同一个浏览器配置，而且是无头的，复用它就看不到窗口。
    with _running:
        profile_dir().mkdir(parents=True, exist_ok=True)
        _state_file().unlink(missing_ok=True)
        browser_pool.bring_to_front(POOL_KEY, start_url=HOME_URL, **options)


def forget():
    """关闭每日领取：关掉窗口并删除专用浏览器配置（登录状态一起删除）。"""
    browser_pool.close(POOL_KEY)
    path = profile_dir()
    if path.exists():
        shutil.rmtree(path)
    _state_file().unlink(missing_ok=True)


def _logged_in(page):
    cookies = page.client.send("Network.getCookies", {"urls": ["https://jimeng.jianying.com/"]},
                               session_id=page.session, timeout=5)["cookies"]
    # 只看有没有登录 cookie，不读它的值。
    return any(c.get("name") == "sessionid" for c in cookies)


def _challenged(page):
    return any(part in url for url in page.frame_urls() for part in ("captcha", "verifycenter"))


def _summary(capture):
    status_code, _headers = capture.response
    detail = {"status": status_code}
    try:
        body = json.loads(capture.body(timeout=10))
    except (ValueError, WebBridgeError):
        return detail
    if isinstance(body, dict):
        for key in ("ret", "errmsg"):
            if isinstance(body.get(key), (str, int)):
                detail[key] = body[key]
    return detail


def _outcome(detail):
    if detail.get("status") != 200:
        return "failed"
    return "claimed" if str(detail.get("ret", "0")) == "0" else "already"


@contextmanager
def _background_page():
    """没开着登录窗口时用：无头启动专用浏览器，用完就关。"""
    options = _options()
    owned = launcher.launch(options["browser"], options["profile_dir"], start_url="about:blank",
                            extra_args=HEADLESS_ARGS)
    try:
        client = owned.client
        targets = client.send("Target.getTargets")["targetInfos"]
        target = next((t["targetId"] for t in targets if t["type"] == "page"), None) \
            or client.send("Target.createTarget", {"url": "about:blank"})["targetId"]
        page = PageSession(client, target)
        try:
            # 无头模式的 UA 带 HeadlessChrome，换成普通 Chrome 的写法。
            agent = client.send("Browser.getVersion")["userAgent"].replace("HeadlessChrome", "Chrome")
            client.send("Emulation.setUserAgentOverride", {"userAgent": agent}, session_id=page.session)
            yield page
        finally:
            page.close()
    finally:
        owned.close()


def claim():
    """打开即梦首页一次，记下页面发出的领取请求结果。同一时间只跑一个。"""
    if not _running.acquire(blocking=False):
        return None
    # 用户正开着登录窗口时复用它，领完不关；否则无头启动，领完就关。
    was_running = browser_pool.running(POOL_KEY)
    try:
        opened = (browser_pool.acquire(POOL_KEY, start_url="about:blank", **_options()) if was_running
                  else _background_page())
        with opened as page:
            if was_running and not _logged_in(page):
                # 用户正在窗口里登录：不刷新他的页面，下次检测再领。
                return None
            with page.capture(RECEIVE_PATH) as capture:
                try:
                    page.goto(HOME_URL, timeout=15)
                except WebBridgeError as error:
                    # 即梦首页有长连接，load 事件可能迟迟不来；领取请求通常早已发出，接着往下看。
                    if error.code != TIMEOUT:
                        raise
                if _challenged(page):
                    return _write_state("captcha")
                if not _logged_in(page):
                    return _write_state("login_required")
                try:
                    capture.wait_response(timeout=20)
                except WebBridgeError as error:
                    if error.code != TIMEOUT:
                        raise
                    return _write_state("not_seen")
                detail = _summary(capture)
        return _write_state(_outcome(detail), detail)
    except WebBridgeError as error:
        _log.warning("即梦每日积分领取失败：%s", error.code)
        return _write_state("failed", {"code": error.code})
    finally:
        _running.release()


def claim_in_background(on_done=None):
    """余额检测时调用：到时间了才在后台领，不挡住检测。返回是否启动了领取。"""
    if _running.locked() or not due():
        return False

    def work():
        try:
            result = claim()
        except Exception:  # noqa: BLE001 - 后台线程只记日志，不影响余额检测
            _log.exception("即梦每日积分领取异常")
            return
        if result and result.get("outcome") == "claimed" and on_done:
            on_done()

    threading.Thread(target=work, name="jimeng-daily-credits", daemon=True).start()
    return True
