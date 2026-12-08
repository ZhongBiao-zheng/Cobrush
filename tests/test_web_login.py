from dataclasses import replace
import threading
from unittest.mock import Mock

import pytest

from character_workflow.lib import jimeng_daily_credits as credits, web_login
from character_workflow.lib.web_bridge.errors import DISCONNECTED, WebBridgeError


@pytest.fixture
def cast(monkeypatch):
    class Cast:
        error = None
        def __init__(self, browser, profile, url, **callbacks):
            profile.mkdir(parents=True)
            (profile / "fixture").touch()
            self.callbacks = callbacks

        def __enter__(self):
            return self

        def __exit__(self, *_):
            closed.set()

        def logged_in(self, name, url):
            return authenticated.is_set()

    closed, authenticated = threading.Event(), threading.Event()
    observations = []
    callback = Mock(side_effect=lambda: observations.append(
        (closed.is_set(), credits.profile_dir().is_dir(), web_login._active is not None)))
    callback.observations = observations
    site = replace(web_login.SITES["jimeng"], on_logged_in=callback)
    monkeypatch.setitem(web_login.SITES, "jimeng", site)
    monkeypatch.setattr(web_login.profiles, "browser_path", lambda: "fixture")
    monkeypatch.setattr(web_login, "ScreencastSession", Cast)
    yield authenticated, closed, callback
    web_login.shutdown()


def wait_for(predicate):
    import time
    deadline = time.monotonic() + 5
    while not predicate():
        assert time.monotonic() < deadline
        time.sleep(.01)


def test_login_promotes_after_close_and_triggers_claim(cast):
    authenticated, closed, callback = cast
    profile = credits.profile_dir()
    profile.mkdir(parents=True)
    (profile / "old").touch()
    credits._write_state("login_required")
    session = web_login.start("jimeng")
    assert web_login.start("jimeng") is session
    wait_for(lambda: session.cast)
    assert session.phase == "loading"
    assert credits.claim() is None
    with web_login.Stream(session) as stream:
        assert stream.read(0) == ("status", {"phase": "loading", "host": "jimeng.jianying.com"})
        session.cast.callbacks["on_load"]()
        authenticated.set()
        assert stream.read(1)[1]["phase"] == "ready"
        assert stream.read(2)[1]["phase"] == "logged_in"
        assert (profile / "old").exists()
        # 收尾期间就报「领取中」，不再显示登录前的「需要登录」。
        assert credits.status() == {"enabled": True, "running": True, "today": None, "last": None}
        session.thread.join(4)
    assert closed.is_set() and not session.thread.is_alive()
    assert (profile / "fixture").is_file() and not (profile / "old").exists()
    assert not profile.with_suffix(".pending").exists()
    callback.assert_called_once()
    # 后台领取在会话撤掉之前接上，读状态不会落在两者之间。
    assert callback.observations == [(True, True, True)]
    assert not web_login.finishing("jimeng")


def test_cancel_and_forget_discard_pending(cast):
    session = web_login.start("jimeng")
    wait_for(lambda: session.cast)
    assert not credits.status()["enabled"]
    credits.forget()
    assert cast[1].is_set()
    assert not credits.profile_dir().with_suffix(".pending").exists()
    assert not credits.status()["enabled"]
    cast[2].assert_not_called()


def test_browser_exit_reports_safe_error(cast):
    session = web_login.start("jimeng")
    wait_for(lambda: session.cast)
    session.cast.error = WebBridgeError(DISCONNECTED, message="private input")
    wait_for(lambda: session.phase == "error")
    assert session.error == "浏览器连接已断开"


def test_frame_ready_and_idle_and_lifetime(cast, monkeypatch):
    now = [1000]
    monkeypatch.setattr(web_login, "monotonic", lambda: now[0])
    s = web_login.start("jimeng")
    wait_for(lambda: s.cast)
    with web_login.Stream(s):
        s.frame("blank")  # 白屏帧不开始计时
        now[0] += 10
        assert s.phase == "loading"
        s.frame("x" * (web_login.CONTENT_FRAME_CHARS + 1))
        now[0] += 2
        assert s.phase == "loading"
        now[0] += 1
        wait_for(lambda: s.phase == "ready")
        assert not s.expired(now[0] + 65)
        assert s.expired(s.started + 900)
    now[0] += 60
    s.thread.join(2)
    assert not s.thread.is_alive()


def test_wait_for_claim_timeout_and_release(cast, monkeypatch):
    monkeypatch.setattr(web_login, "CLAIM_WAIT", .02)
    with web_login.profile_lease:
        with pytest.raises(web_login.LoginBusy):
            web_login.start("jimeng")
    assert web_login.start("jimeng")


@pytest.mark.parametrize("pending", [True, False])
def test_refuses_linked_profile(tmp_path, cast, pending):
    target = tmp_path / "keep"
    target.mkdir()
    profile = credits.profile_dir()
    profile.parent.mkdir(parents=True)
    link = profile.with_suffix(".pending") if pending else profile
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError:
        pytest.skip("无法创建符号链接")
    s = web_login.start("jimeng")
    wait_for(lambda: s.phase == "error")
    web_login.close(s.id)
    assert target.exists() and link.is_symlink()


def test_start_waits_for_active_claim(cast, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    credits.profile_dir().mkdir(parents=True)

    def claim():
        entered.set()
        assert release.wait(3)
        return {"outcome": "already"}

    monkeypatch.setattr(credits, "_claim", claim)
    assert credits.claim_in_background()
    assert entered.wait(1) and credits.status()["running"]
    started = threading.Event()
    session = []

    def open_session():
        session.append(web_login.start("jimeng"))
        started.set()

    thread = threading.Thread(target=open_session)
    thread.start()
    try:
        assert not started.wait(.05)
    finally:
        release.set()
        thread.join(2)
    assert started.is_set() and session[0].name == "jimeng"
    assert not credits.claim_in_background()


def test_forget_after_cookie_detection_does_not_schedule_claim(cast):
    authenticated, closed, callback = cast
    s = web_login.start("jimeng")
    wait_for(lambda: s.cast)
    s.cast.callbacks["on_load"]()
    authenticated.set()
    wait_for(lambda: s.phase == "logged_in")
    credits.forget()
    assert closed.is_set() and not credits.status()["enabled"]
    callback.assert_not_called()
