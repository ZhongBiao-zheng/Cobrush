"""Embedded login through a local fake website, then claim with the promoted Chrome profile."""
from dataclasses import replace
import socket
import threading
import time

import pytest
import uvicorn

from character_workflow.lib import jimeng_daily_credits as credits, web_login
from character_workflow.lib.web_bridge import launcher
from tests.fixtures.web_login.app import app
from tests.web_bridge.conftest import OFFLINE_ARGS


def test_login_then_claim_with_installed_browser(monkeypatch):
    browser = launcher.find_browser()
    if not browser:
        pytest.skip("需要安装 Chrome 或 Edge")
    refreshed = threading.Event()
    launch = launcher.launch

    def launch_offline(browser, profile, *, start_url, extra_args):
        return launch(browser, profile, start_url=start_url, extra_args=(*extra_args, *OFFLINE_ARGS))

    monkeypatch.setattr(launcher, "launch", launch_offline)
    monkeypatch.setattr(web_login.profiles, "browser_path", lambda: browser)
    monkeypatch.setattr(credits, "refresh_balance", refreshed.set)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}/"
        monkeypatch.setattr(credits, "HOME_URL", url)
        monkeypatch.setitem(web_login.SITES, "jimeng", replace(
            web_login.SITES["jimeng"], start_url=url, hosts={"127.0.0.1"}))
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="warning"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 5
            while not server.started:
                assert thread.is_alive() and time.monotonic() < deadline
                time.sleep(.01)
            s = web_login.start("jimeng")
            with web_login.Stream(s) as stream:
                deadline = time.monotonic() + 30
                while s.phase != "ready" or not s.cast or not s.jpeg:
                    assert s.phase != "error", s.error
                    assert time.monotonic() < deadline
                    stream.read(.2)
                assert not credits.status()["enabled"]
                for action in ("down", "up"):
                    s.input(dict(type="mouse", action=action, x=60, y=420, button="left"))
                while True:
                    kind, payload = stream.read(5)
                    assert time.monotonic() < deadline
                    if kind == "status" and payload["phase"] == "logged_in":
                        break
            assert refreshed.wait(45)
            assert credits.status()["today"] == "claimed"
        finally:
            web_login.shutdown()
            # Wait for any already scheduled claim before restoring the test paths.
            credits.forget()
            server.should_exit = True
            thread.join(5)
