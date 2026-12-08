from concurrent.futures import ThreadPoolExecutor
import json

import pytest

from character_workflow.lib.private_json import read_private_json
from tests.local_client import LocalTestClient
from viewer_server.server_app import build_app


pytest_plugins = ("tests.fakes.workbuddy_account",)


def complete(login):
    assert login.start() == {"status": "pending"}
    for _ in range(2):
        login.advance(2)
        assert login.poll() == {"status": "pending"}
    login.advance(2)
    return login.poll()


def test_demo_authorization_reports_only_name_and_logs_out(account_demo, caplog):
    login, events, path, _ = account_demo
    state = complete(login)
    assert state == {"status": "done", "account": "测试用户"}
    assert events == ["/fixture/start", "/fixture/poll", "/fixture/poll", "/fixture/poll"]
    saved = read_private_json(path)
    assert saved["expires_at"].endswith("+00:00") and saved["refresh_expires_at"].endswith("+00:00")
    assert not any(saved[name] in json.dumps(state) + caplog.text for name in ("access_token", "refresh_token"))
    assert login.logout() == {"status": "idle"} and not path.exists()
    assert login.poll() == {"status": "idle"}


def test_demo_authorization_timeout_and_failure(account_demo):
    login, events, path, upstream = account_demo
    assert login.start() == {"status": "pending"}
    assert login.poll() == {"status": "pending"}
    assert login.start() == {"status": "pending"}
    login.advance(600)
    assert login.poll() == {"status": "expired"}
    assert events == ["/fixture/start"]
    upstream.fail = True
    login.start()
    login.advance(2)
    assert login.poll() == {"status": "failed", "reason": "本机测试授权失败"}
    assert not path.exists()


def test_demo_refresh_is_single_across_concurrent_calls(account_demo):
    from tests.fakes.workbuddy_account import DemoAuthorizationError

    login, events, _, _ = account_demo
    complete(login)
    login.advance(180)
    assert login.credential() == "fake-access-1"
    login.advance(1)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert set(pool.map(lambda _: login.credential(), range(4))) == {"fake-access-2"}
    assert events.count("/fixture/renew") == 1
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert set(pool.map(lambda _: login.credential(rejected="fake-access-2"), range(4))) == {"fake-access-3"}
    assert events.count("/fixture/renew") == 2
    login.advance(15 * 60)
    with pytest.raises(DemoAuthorizationError, match="请重新授权"):
        login.credential()
    assert events.count("/fixture/renew") == 2


def test_application_has_no_personal_account_authorization_entry(isolated_data_root):
    client = LocalTestClient(app=build_app(), base_url="http://127.0.0.1")
    result = client.post("/api/keys", json={"alias": "personal", "provider": "workbuddy", "auth_mode": "account"})
    assert result.status_code == 422
    assert "/api/workbuddy/login" not in build_app().openapi()["paths"]
    assert not (isolated_data_root / ".config" / "workbuddy-auth.json").exists()
