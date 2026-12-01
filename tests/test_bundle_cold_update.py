"""冷启动自动切换：按已就绪的版本目录选版本，每次判定都留下记录。"""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from viewer_server import bundle_update


def make_version(root: Path, version: str) -> None:
    folder = root / "versions" / version
    python = folder / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    python.parent.mkdir(parents=True)
    python.write_text("")
    entry = folder / "app/scripts/bootstrap.py"
    entry.parent.mkdir(parents=True)
    entry.write_text("")
    (folder / "VERSION").write_text(version)


@pytest.fixture
def bundle(tmp_path, monkeypatch):
    root = tmp_path / "GameAtelier"
    runtime = tmp_path / "data/.runtime"
    (root / "updates").mkdir(parents=True)
    runtime.mkdir(parents=True)
    make_version(root, "5.138.0")
    (root / "last-good").write_text("5.138.0\n")
    (root / "current").write_text("5.138.0\n")
    monkeypatch.setattr(bundle_update, "read_pid", lambda _runtime: None)
    monkeypatch.setattr(bundle_update, "_server_alive", lambda *_args: True)
    applied = []

    def fake_apply(root_, runtime_, to, update_id):
        applied.append(to)
        (root_ / "updates/pending.json").unlink()
        return 0

    monkeypatch.setattr(bundle_update, "apply_update", fake_apply)
    return root, runtime, applied


def record(root: Path) -> dict:
    return json.loads((root / bundle_update.COLD_UPDATE_RECORD).read_text(encoding="utf-8"))


def test_ready_version_survives_next_download_overwriting_state(bundle):
    """5.146 已解包就绪，下一版 5.147 开始下载把 state 改成 downloading 后，冷启动仍切到 5.146。"""
    root, runtime, applied = bundle
    make_version(root, "5.146.0")
    (root / "updates/state.json").write_text(json.dumps(
        {"status": "downloading", "to": "5.147.0", "version": "5.147.0", "bytes": 1}))

    assert bundle_update.apply_downloaded(root, runtime) is True
    assert applied == ["5.146.0"]
    assert record(root) | {"checked_at": 0} == {
        "checked_at": 0, "result": "applied", "from": "5.138.0", "to": "5.146.0", "reason": ""}


def test_picks_newest_unblocked_complete_version(bundle):
    root, runtime, applied = bundle
    for version in ("5.142.0", "5.145.0", "5.146.0"):
        make_version(root, version)
    (root / "updates/blocked.json").write_text(json.dumps({"5.146.0": "新版未能启动"}))
    (root / "versions/5.147.0").mkdir()  # 没有解包完整

    assert bundle_update.apply_downloaded(root, runtime) is True
    assert applied == ["5.145.0"]


def test_nothing_newer_is_recorded_as_none(bundle):
    root, runtime, applied = bundle

    assert bundle_update.apply_downloaded(root, runtime) is False
    assert applied == []
    assert record(root)["result"] == "none"


def test_running_server_skip_has_reason(bundle, monkeypatch, capsys):
    root, runtime, applied = bundle
    make_version(root, "5.146.0")
    monkeypatch.setattr(bundle_update, "read_pid", lambda _runtime: os.getpid())

    assert bundle_update.apply_downloaded(root, runtime) is False
    assert applied == []
    saved = record(root)
    assert (saved["result"], saved["to"]) == ("skipped", "5.146.0")
    assert "仍在运行" in saved["reason"]
    assert "5.146.0 未切换" in capsys.readouterr().err


def test_failed_switch_records_transaction_reason(bundle, monkeypatch):
    root, runtime, _applied = bundle
    make_version(root, "5.146.0")

    def failing_apply(root_, runtime_, to, update_id):
        (runtime_ / "update-result.json").write_text(json.dumps(
            {"update_id": update_id, "status": "failed", "reason": "新版初始化失败或超时"}))
        (root_ / "updates/pending.json").unlink()
        return 1

    monkeypatch.setattr(bundle_update, "apply_update", failing_apply)

    assert bundle_update.apply_downloaded(root, runtime) is True
    saved = record(root)
    assert (saved["result"], saved["reason"]) == ("failed", "新版初始化失败或超时")


def test_unreadable_blocklist_skips_instead_of_trusting_disk(bundle):
    root, runtime, applied = bundle
    make_version(root, "5.146.0")
    (root / "updates/blocked.json").write_text("{broken")

    assert bundle_update.apply_downloaded(root, runtime) is False
    assert applied == []
    saved = record(root)
    assert saved["result"] == "skipped" and "blocked.json" in saved["reason"]


def test_committed_but_unfinished_transaction_keeps_pending(bundle, monkeypatch):
    """last-good 已写成新版、结果没写成：pending 留给 recover_pending，不当成没拿到锁。"""
    root, runtime, _applied = bundle
    make_version(root, "5.146.0")

    def committed(root_, runtime_, to, update_id):
        (root_ / "last-good").write_text(to + "\n")
        return 0

    monkeypatch.setattr(bundle_update, "apply_update", committed)

    assert bundle_update.apply_downloaded(root, runtime) is True
    assert (root / "updates/pending.json").exists()
    assert record(root)["result"] == "applied"


def test_unwritable_transaction_falls_back_to_normal_start(bundle, monkeypatch):
    root, runtime, applied = bundle
    make_version(root, "5.146.0")
    real_write = bundle_update.atomic_write_json

    def deny_pending(path, *args, **kwargs):
        if Path(path).name == "pending.json":
            raise PermissionError("read-only")
        return real_write(path, *args, **kwargs)

    monkeypatch.setattr(bundle_update, "atomic_write_json", deny_pending)

    assert bundle_update.apply_downloaded(root, runtime) is False
    assert applied == []
    assert record(root)["result"] == "skipped"
