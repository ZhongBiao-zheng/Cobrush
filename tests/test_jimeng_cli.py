import json
import time
from pathlib import Path

import pytest

from character_workflow.lib import (
    jimeng_cli as cli, jimeng_cli_contract as contract, jimeng_cli_errors as errors, job_runner,
)


pytest_plugins = ("tests.fakes.jimeng_fixtures",)


def test_discovery(tmp_path, monkeypatch):
    monkeypatch.setattr(cli.shutil, "which", lambda _: "/from/PATH")
    assert cli.executable() == "/from/PATH"
    monkeypatch.setattr(cli.shutil, "which", lambda _: None)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("DREAMINA_CANVAS_INSTALL_DIR", str(tmp_path))
    monkeypatch.setattr(cli, "_windows", lambda: False)
    assert cli.executable() is None
    cli.invalidate()
    assert not cli.status(True)["installed"]
    for win in (False, True):
        monkeypatch.setattr(cli, "_windows", lambda: win)
        name = "dreamina-canvas.exe" if win else "dreamina-canvas"
        for folder in (tmp_path / ".local/bin", tmp_path):
            folder.mkdir(parents=True, exist_ok=True)
            path = folder / name
            path.touch()
            path.chmod(0o755)
            assert cli.executable() == str(path)


def test_status(fake):
    calls = fake(version=[{"data": {"version": "1.5.1"}}],
                 **{"auth account": [{"exit": 11}, {"data": {"userId": 1, "vipLevel": "VIP", "availableCredits": "0"}}]})
    assert not cli.status()["logged_in"]
    assert cli.status()["error"] is None
    assert len(calls()) == 2
    assert cli.status(True)["account"]["credits"] == 0
    assert len(calls()) == 4


# 1.5.1 真机 auth account 回执的形状（身份字段为假值）：availableCredits 可能是字符串或整数。
REAL_ACCOUNT = {"schemaVersion": "2", "ok": True, "data": {
    "displayName": "测试", "userId": 1, "availableCredits": "40", "isVip": False,
    "credits": {"available": "40", "details": [{"available": "40", "expiresAt": "2026-12-02T15:59:59Z"}]},
    "teamSpaceDiscovery": {"status": "ok", "hasTeamSpace": False, "teams": []}}}


@pytest.mark.parametrize("credits", ["40", 40])
def test_status_reads_real_account_shape(fake, credits):
    account = json.loads(json.dumps(REAL_ACCOUNT))
    account["data"]["availableCredits"] = credits
    fake(version=[{"data": {"version": "1.5.1"}}], **{"auth account": [{"payload": account}]})
    status = cli.status(True)
    assert status["logged_in"] and status["error"] is None
    assert status["account"] == {"membership": "非会员", "credits": 40, "credits_expiring": "2026-12-02T15:59:59Z",
                                 "is_vip": False}


def test_unreadable_reply_is_not_reported_as_update(fake, caplog):
    fake(version=[{"data": {"version": "1.5.1"}}],
         **{"auth account": [{"data": {"userId": 1, "availableCredits": {"unexpected": True}}}]})
    status = cli.status(True)
    assert status["error"] == "读不懂即梦 CLI 返回的数据（CLI 版本 1.5.1）" and status["error_action"] is None
    assert "需要更新" not in status["error"]
    assert "即梦 CLI 回执无法识别" in caplog.text and "unexpected" not in caplog.text


def test_client_upgrade_asks_to_reinstall(fake):
    fake(version=[{"data": {"version": "1.5.1"}}],
         **{"auth account": [{"exit": 1, "payload": {"ok": False, "error": {"code": 1, "message": "upgrade",
                                                                           "clientUpgrade": {"installCommands": []}}}}]})
    status = cli.status(True)
    assert status["error"] == "即梦 CLI 需要更新" and status["error_action"] == "install"


@pytest.mark.parametrize("terminal,state", [({}, "logged_in"), ({"code": 40014}, "expired"),
                                            ({"code": 40015}, "denied"), ({"code": 20005}, "failed")])
def test_login(fake, terminal, state, tmp_path, caplog):
    caplog.set_level("DEBUG")
    last = ({"exit": 1, "echo_device": True, "payload": {"error": terminal}} if terminal else {"data": {"status": "logged_in"}})
    calls = fake(**{"auth login": [{"challenge": True}], "auth wait": [
        {"exit": 20, "payload": {"error": {"code": 40011}}}, last]})
    pending = cli.login()
    assert pending == {"state": "pending", "verification_url": "https://example.test/auth", "user_code": "ABCD"}
    assert cli.login() == pending
    for _ in range(250):
        if cli.login_state()["state"] != "pending":
            break
        time.sleep(.02)
    assert cli.login_state()["state"] == state
    assert "fake-private-challenge" not in str(cli.login_state()) + caplog.text
    assert len(calls()) == 3
    assert all("fake-private-challenge" not in p.read_text("utf-8") for p in tmp_path.glob("*") if p.is_file())


def test_reused_and_cancel(fake, monkeypatch):
    calls = fake(**{"auth login": [{"data": {"status": "reused"}}, {"challenge": True}],
                    "auth wait": [{"sleep": 20}]})
    assert cli.login()["state"] == "logged_in"
    import threading
    ended = threading.Event()
    original = cli._wait

    def observe(*args):
        try:
            original(*args)
        finally:
            ended.set()
    monkeypatch.setattr(cli, "_wait", observe)
    assert cli.login()["state"] == "pending"
    for _ in range(200):
        if len(calls()) == 3:
            break
        time.sleep(.01)
    assert cli.cancel_login()["state"] == "idle"
    assert ended.wait(3) and cli.login_state()["state"] == "idle"


@pytest.mark.parametrize("exit_code,code,category", [(1, 20005, "insufficient_balance"),
                        (1, 20004, "content_rejected"), (11, 3, "unknown"), (1, 999999, "unknown")])
def test_errors(exit_code, code, category):
    error = errors.translated(exit_code, {"error": {"code": code}, "meta": {"requestId": "req"}})
    assert job_runner._error_code(error) == category
    assert job_runner._friendly_error(error) == str(error)
    assert ("请求 ID req" in str(error)) if exit_code != 11 else str(error) == errors.NOT_LOGGED_IN
    assert len(errors.MESSAGES) == 148


def test_busy(fake):
    busy = {"exit": 1, "payload": {"error": {"code": 40020}}}
    calls = fake(**{"node quote": [busy, {"data": {"totalMaxCredits": 2}}], "node run": [busy]})
    assert contract.credits(cli.run(["node", "quote"], timeout=5).checked()) == 2
    assert cli.run(["node", "run"], timeout=5).exit_code == 1
    assert len(calls()) == 3


def test_windows_flags(fake, monkeypatch):
    fake(version=[{}])
    original = cli.subprocess.Popen

    def capture(argv, **kw):
        assert kw.pop("creationflags") == 0x08000000
        return original(argv, **kw)
    monkeypatch.setattr(cli.subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    monkeypatch.setattr(cli, "_windows", lambda: True)
    monkeypatch.setattr(cli.subprocess, "Popen", capture)
    cli.run(["version"], timeout=3)
