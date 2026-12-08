"""即梦每日免费积分：在专用浏览器里打开即梦网页，由页面自己领取。

即梦 CLI 没有领取命令；网页端打开后会调用领取接口。这里不直接请求那个接口，
只用独立的浏览器配置（用户在里面登录一次）打开首页，观察页面发出的领取请求并记下结果。
登录和后台领取分别使用独立的无头浏览器进程。
每天（北京时间）最多成功一次；失败一小时后才重试；遇到登录页或验证码就停下等用户处理。
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import logging
import shutil
import threading

from . import data_root
from .atomic_io import atomic_write_json
from .web_bridge import launcher, profiles
from .web_bridge.errors import NO_BROWSER, TIMEOUT, WebBridgeError
from .web_bridge.page import PageSession

HOME_URL = "https://jimeng.jianying.com/ai-tool/home"
HOSTS = {"jimeng.jianying.com"}
PROFILE_NAME = "jimeng-daily-credits"
RECEIVE_PATH = "/commerce/v1/benefits/credit_receive"
RETRY_AFTER = timedelta(hours=1)
_BEIJING = timezone(timedelta(hours=8))
# 已领到或当天已领过：今天不再打开浏览器。
DONE = {"claimed", "already"}
# 等用户重新登录后清掉记录。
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
    path = root / PROFILE_NAME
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
    from . import web_login
    if web_login.finishing("jimeng"):
        # 刚在网页里登录成功，马上就要领取；不再显示登录前的结果。
        return {"enabled": True, "running": True, "today": None, "last": None}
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


def refresh_balance():
    from . import jimeng_cli, jimeng_edition
    with jimeng_edition.using(jimeng_edition.CN):
        jimeng_cli.invalidate()


def after_login():
    _state_file().unlink(missing_ok=True)
    claim_in_background(refresh_balance)


def forget():
    from . import web_login
    with web_login.forgetting("jimeng"):
        path = profile_dir()
        if path.exists():
            shutil.rmtree(path)
        _state_file().unlink(missing_ok=True)


def _logged_in(page):
    cookies = page.client.send("Network.getCookies", {"urls": [HOME_URL]},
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
    browser = profiles.browser_path()
    if not browser:
        raise WebBridgeError(NO_BROWSER)
    owned = launcher.launch(browser, profile_dir(), start_url="about:blank",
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


def _reserve_claim():
    from .web_login import profile_lease
    if not profile_lease.acquire(blocking=False):
        return False
    try:
        if due():
            _running.acquire()
            return True
    except BaseException:
        profile_lease.release()
        raise
    profile_lease.release()
    return False


def _release_claim():
    from .web_login import profile_lease
    _running.release()
    profile_lease.release()


def claim():
    """打开即梦首页一次，记下页面发出的领取请求结果。同一时间只跑一个。"""
    if not _reserve_claim():
        return None
    try:
        return _claim()
    finally:
        _release_claim()


def _claim():
    try:
        with _background_page() as page:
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


def claim_in_background(on_done=None):
    """余额检测时调用：到时间了才在后台领，不挡住检测。返回是否启动了领取。"""
    if not _reserve_claim():
        return False

    def work():
        try:
            result = _claim()
        except Exception:  # noqa: BLE001 - 后台线程只记日志，不影响余额检测
            _log.exception("即梦每日积分领取异常")
            return
        finally:
            _release_claim()
        if result and result.get("outcome") == "claimed" and on_done:
            on_done()

    try:
        threading.Thread(target=work, name="jimeng-daily-credits", daemon=True).start()
    except BaseException:
        _release_claim()
        raise
    return True
