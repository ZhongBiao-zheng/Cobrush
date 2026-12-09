"""正式 Release 发现与限时缓存。源码启动器的自动更新已退役（ADR-0053）。"""
import importlib.util
import io
import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("bootstrap", REPO_ROOT / "scripts/bootstrap.py")
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


@pytest.fixture
def update_env(tmp_path, monkeypatch):
    cfg = tmp_path / "cfg"
    monkeypatch.setattr(bootstrap, "_user_config_dir", lambda: cfg)
    monkeypatch.setattr(bootstrap, "_current_version", lambda: "5.127.0")
    monkeypatch.setattr(bootstrap, "is_bundle", lambda: False)
    monkeypatch.delenv("GAME_ATELIER_NO_UPDATE_CHECK", raising=False)
    return cfg


def seed_cache(*, tag="v5.128.0", source="cnb", age=0, mode="git", **extra):
    bootstrap._write_update_cache({"channel": bootstrap.UPDATE_CACHE_CHANNEL, "mode": mode,
        "checked_at": time.time() - age, "release": bootstrap._release(tag, source) if tag else None,
        "latest": tag[1:] if tag else None, **extra})


def github_payload(tag="v5.128.0", **extra):
    return {"tag_name": tag, "draft": False, "prerelease": False,
            "published_at": "2026-10-26T00:00:00Z", **extra}


def test_fresh_fetch_and_source_cache_are_shared(update_env, monkeypatch):
    calls = []
    monkeypatch.setattr(bootstrap, "_fetch_latest_release", lambda use_git:
                        calls.append(use_git) or (bootstrap._release("v5.128.0", "cnb"), None))
    assert bootstrap.latest_release(use_git=True)["tag"] == "v5.128.0"
    assert bootstrap.update_info() == {"current": "5.127.0", "latest": "5.128.0",
                                      "update_available": True, "dismissed": False}
    assert calls == [True]


@pytest.mark.parametrize("tag", ["v5.127.0", "v5.126.0"])
def test_same_or_older_is_not_update(update_env, tag):
    seed_cache(tag=tag)
    assert not bootstrap.update_info()["update_available"]


def test_failures_have_one_diagnostic_and_failure_ttl(update_env, monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(bootstrap, "_fetch_latest_release", lambda use_git: calls.append(1) or (None, "offline"))
    assert bootstrap.update_info()["latest"] is None
    assert bootstrap.update_info()["latest"] is None
    assert calls == [1]
    assert capsys.readouterr().err.count("无法检查更新：offline") == 1
    seed_cache(tag=None, age=bootstrap.UPDATE_CACHE_TTL_FAIL + 1)
    bootstrap.update_info()
    assert calls == [1, 1]


def test_success_cache_expires_and_old_main_cache_is_ignored(update_env, monkeypatch):
    calls = []
    monkeypatch.setattr(bootstrap, "_fetch_latest_release", lambda use_git:
                        calls.append(1) or (bootstrap._release("v5.128.0", "github"), None))
    seed_cache(age=bootstrap.UPDATE_CACHE_TTL_OK + 1)
    bootstrap.update_info()
    bootstrap._write_update_cache({"latest": "99.0.0", "checked_at": time.time()})
    assert bootstrap.update_info()["latest"] == "5.128.0"
    assert calls == [1, 1]


def test_bundle_cannot_reuse_source_only_tag_cache(update_env, monkeypatch):
    seed_cache(tag="v99.0.0")
    monkeypatch.setattr(bootstrap, "is_bundle", lambda: True)
    calls = []
    monkeypatch.setattr(bootstrap, "_fetch_latest_release", lambda use_git:
                        calls.append(use_git) or (bootstrap._release("v5.128.0", "github"), None))
    assert bootstrap.update_info()["latest"] == "5.128.0"
    assert calls == [False]


def test_dismiss_is_version_specific(update_env):
    seed_cache()
    assert bootstrap.dismiss_update() == 0
    assert bootstrap.update_info()["dismissed"] is True
    seed_cache(tag="v5.129.0", dismissed="5.128.0")
    assert not bootstrap.update_info()["dismissed"]


def test_kill_switch_does_not_query_or_write(update_env, monkeypatch):
    monkeypatch.setenv("GAME_ATELIER_NO_UPDATE_CHECK", "1")
    assert bootstrap.update_info() is None
    assert bootstrap.latest_release(use_git=True) is None
    assert not update_env.exists()


def test_cnb_selects_largest_strict_semver_without_http(monkeypatch):
    tags = "\n".join("a" * 40 + "\trefs/tags/" + tag for tag in
                     ["v5.9.0", "v5.128.0", "v5.129.0-rc1", "unrelated", "v05.200.0"])
    def run(command, **kwargs):
        assert command == ["git", "ls-remote", "--tags", "--refs", bootstrap.CNB_URL]
        assert kwargs["timeout"] <= 1.5
        return subprocess.CompletedProcess(command, 0, tags, "")
    monkeypatch.setattr(bootstrap.subprocess, "run", run)
    monkeypatch.setattr(bootstrap.urllib.request, "urlopen", lambda *a, **k: pytest.fail("无需HTTP"))
    assert bootstrap._query_latest_release(True, time.monotonic() + 3)["tag"] == "v5.128.0"


def test_cnb_timeout_leaves_budget_for_github(monkeypatch):
    def timeout(*a, **k):
        raise subprocess.TimeoutExpired("git", 1.5)
    monkeypatch.setattr(bootstrap.subprocess, "run", timeout)
    def urlopen(request, timeout):
        assert request.full_url == bootstrap.LATEST_RELEASE_URL
        # Windows 的 monotonic 精度约 15.6 ms，(t + 3) - t 的浮点舍入可能比 3 大 3e-14。
        assert 0 < timeout <= 3 + 1e-9
        return io.BytesIO(json.dumps(github_payload()).encode())
    monkeypatch.setattr(bootstrap.urllib.request, "urlopen", urlopen)
    assert bootstrap._query_latest_release(True, time.monotonic() + 3)["source"] == "github"


@pytest.mark.parametrize("payload", [
    github_payload(draft=True), github_payload(prerelease=True), github_payload(published_at=None),
    github_payload("v5.128.0-rc1"), github_payload("main"), {"version": "5.128.0"}, [],
])
def test_http_rejects_unpublished_or_invalid_release(monkeypatch, payload):
    monkeypatch.setattr(bootstrap.urllib.request, "urlopen", lambda *a, **k:
                        io.BytesIO(json.dumps(payload).encode()))
    with pytest.raises((OSError, ValueError)):
        bootstrap._query_latest_release(False, time.monotonic() + 3)


def test_slow_response_cannot_exceed_total_budget_or_write_late_cache(update_env, monkeypatch):
    # 不靠时间余量：慢响应被事件挡住（最多 5 秒），预算是 0.05 秒。等慢响应就要 5 秒，
    # 只要总耗时远小于它，就证明主线程按预算返回、没有等上游；CI 机器慢一些也不会误报。
    monkeypatch.setattr(bootstrap, "UPDATE_FETCH_TIMEOUT", .05)
    release_slow = threading.Event()
    slow_finished = threading.Event()

    def slow(*args):
        try:
            release_slow.wait(5)
            return bootstrap._release("v99.0.0", "github")
        finally:
            slow_finished.set()

    monkeypatch.setattr(bootstrap, "_query_latest_release", slow)
    start = time.monotonic()
    assert bootstrap.latest_release() is None
    assert time.monotonic() - start < 2.5
    assert not slow_finished.is_set()  # 返回时慢响应确实还没回来
    release_slow.set()
    assert slow_finished.wait(5)
    assert bootstrap._read_update_cache()["release"] is None  # 迟到的结果不写缓存


def git(repo, *args):
    return subprocess.check_output(["git", *args], cwd=repo, text=True, encoding="utf-8").strip()


@pytest.fixture
def version_line_repos(tmp_path):
    remote = tmp_path / "version-line.git"
    subprocess.run(["git", "init", "--bare", str(remote)], check=True, capture_output=True)
    producer = tmp_path / "version-producer"
    producer.mkdir()
    git(producer, "init", "-b", "main")
    git(producer, "config", "user.email", "test@example.invalid")
    git(producer, "config", "user.name", "Test")
    git(producer, "remote", "add", "origin", str(remote))
    (producer / ".claude-plugin").mkdir()
    (producer / "web/dist").mkdir(parents=True)
    (producer / "web/dist/index.html").write_text("fixture")
    for version in ["5.132.0", "5.133.0"]:
        (producer / ".claude-plugin/plugin.json").write_text(json.dumps({"version": version}))
        git(producer, "add", ".")
        git(producer, "commit", "-m", version)
        git(producer, "tag", f"v{version}")
    git(producer, "push", "origin", "main", "--tags")
    local = tmp_path / "version-client"
    subprocess.run(["git", "clone", "-b", "main", str(remote), str(local)],
                   check=True, capture_output=True)
    (producer / ".claude-plugin/plugin.json").write_text('{"version":"0.5.134"}')
    git(producer, "commit", "-am", "0.5.134")
    git(producer, "tag", "v0.5.134")
    git(producer, "push", "origin", "main", "v0.5.134")
    return local, remote


def test_version_line_cnb_prefers_new_numbering(version_line_repos, update_env, monkeypatch):
    _, remote = version_line_repos
    monkeypatch.setattr(bootstrap, "CNB_URL", str(remote))
    assert bootstrap.latest_release(use_git=True)["tag"] == "v0.5.134"


def test_version_line_transition_client_sees_new_release(update_env, monkeypatch):
    monkeypatch.setattr(bootstrap, "_current_version", lambda: "5.133.0")
    seed_cache(tag="v0.5.134")
    assert bootstrap.update_info()["update_available"] is True


def test_version_line_new_client_does_not_offer_legacy_downgrade(
    version_line_repos, update_env, monkeypatch,
):
    _, remote = version_line_repos
    monkeypatch.setattr(bootstrap, "_current_version", lambda: "0.5.134")
    monkeypatch.setattr(bootstrap, "CNB_URL", str(remote))
    assert bootstrap.update_info() == {"current": "0.5.134", "latest": "0.5.134",
                                      "update_available": False, "dismissed": False}


def test_version_line_old_clients_can_reach_transition_release(update_env, monkeypatch):
    tags = ["v5.132.0", "v5.133.0"]
    output = "\n".join(f"{'a' * 40}\trefs/tags/{tag}" for tag in tags)
    monkeypatch.setattr(bootstrap.subprocess, "run", lambda command, **kwargs:
                        subprocess.CompletedProcess(command, 0, output, ""))
    monkeypatch.setattr(bootstrap, "_current_version", lambda: "5.132.0")
    assert bootstrap.latest_release(use_git=True)["tag"] == "v5.133.0"
    assert bootstrap.update_info()["update_available"] is True
    # 未安装过渡版的旧更新器仍按纯数字元组比较，也能发现过渡版。
    def old_rank(tag):
        return tuple(int(part) for part in tag[1:].split("."))
    assert max(tags, key=old_rank) == "v5.133.0"
    assert old_rank("v5.133.0") > old_rank("v5.132.0")


def test_cache_only_lookup_never_touches_the_network(update_env, monkeypatch):
    monkeypatch.setattr(bootstrap, "_fetch_latest_release",
                        lambda *args, **kwargs: pytest.fail("must not fetch"))
    assert bootstrap.update_info(network=False)["latest"] is None
    seed_cache(age=bootstrap.UPDATE_CACHE_TTL_OK + 1)
    assert bootstrap.update_info(network=False)["latest"] == "5.128.0"


def test_bundle_check_reads_the_cache_without_waiting_for_the_network(update_env, monkeypatch, capsys):
    # The page waits for --check before it renders; bundle updates come from the server itself.
    monkeypatch.setattr(bootstrap, "is_bundle", lambda: True)
    monkeypatch.setattr(bootstrap, "_fetch_latest_release",
                        lambda *args, **kwargs: pytest.fail("must not fetch"))
    monkeypatch.setattr(sys, "argv", ["bootstrap.py", "--check"])
    assert bootstrap.main() == 0
    assert json.loads(capsys.readouterr().out)["runtime_mode"] == "bundle"
