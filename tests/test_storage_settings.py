"""设置 → 存储：不复制的数据目录切换、占用统计、缓存清理（只在临时目录里）。"""
import os
import time

import pytest
from tests.local_client import LocalTestClient as TestClient

from character_workflow.lib import data_root, data_root_move
from viewer_server.server_app import build_app


@pytest.fixture
def client(isolated_data_root, monkeypatch):
    # 切换会改 os.environ 里的数据目录：交给 monkeypatch 还原。
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", os.environ["GAME_ATELIER_DATA_ROOT"])
    return TestClient(base_url="http://127.0.0.1", app=build_app())


def _write(path, data=b"x"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def test_switch_to_an_empty_folder_starts_blank_and_switching_back_restores(client, isolated_data_root, tmp_path):
    original = isolated_data_root.resolve()
    _write(original / "canvases" / "p1" / "canvas.json", b"{}")
    fresh = tmp_path / "elsewhere" / "Cobrush"

    resp = client.post("/api/data-root", json={"path": str(fresh), "copy_data": False})
    assert resp.status_code == 200, resp.text
    move = resp.json()["move"]
    assert (move["phase"], move["mode"]) == ("done", "fresh")
    assert data_root.resolve_data_root() == fresh.resolve()
    assert (fresh / ".config").is_dir()
    # 空白目录不弹全屏首启引导：刷新后回到设置，能直接切回原目录。
    status = TestClient(base_url="http://127.0.0.1", app=build_app()).get("/api/onboarding/status").json()
    assert status["onboarding_skipped"] is True
    assert not (fresh / "canvases").exists()  # 不复制
    assert (original / "canvases" / "p1" / "canvas.json").is_file()  # 原目录不动

    # 本机会话凭据跟着数据目录走：切换后页面会整页刷新、重建会话，这里换一个新客户端。
    fresh_client = TestClient(base_url="http://127.0.0.1", app=build_app())
    back = fresh_client.post("/api/data-root", json={"path": str(original), "copy_data": False})
    assert back.status_code == 200, back.text
    assert back.json()["move"]["mode"] == "switch"
    assert data_root.resolve_data_root() == original


def test_non_empty_folder_that_is_not_cobrush_data_is_refused(client, tmp_path):
    busy = tmp_path / "photos"
    _write(busy / "a.jpg")
    resp = client.post("/api/data-root", json={"path": str(busy), "copy_data": False})
    assert resp.status_code == 409
    assert "不是空的" in resp.json()["detail"]


def test_onboarding_still_copies_by_default(client, isolated_data_root, tmp_path):
    _write(isolated_data_root / "canvases" / "p1" / "canvas.json", b"{}")
    resp = client.post("/api/data-root", json={"path": str(tmp_path / "copied")})
    assert resp.status_code == 200, resp.text
    assert resp.json()["move"]["mode"] == "copy"
    # 复制在后台线程里跑：等它结束（conftest 拆除时也会兜底等待）。
    for _ in range(200):
        if data_root_move.snapshot()["phase"] in ("done", "failed"):
            break
        time.sleep(0.05)
    assert data_root_move.snapshot()["phase"] == "done"


def _seed_cache(root):
    thumbs = root / ".runtime" / "canvas-thumbnails" / "canvas-1"
    team = root / ".runtime" / "team-libraries" / "lib-1"
    files = {
        "thumb": _write(thumbs / "v1-256.webp", b"a" * 100),
        "pending": _write(thumbs / "sha-pending.webp", b"p" * 7),
        "history": _write(root / ".runtime" / "history-thumbnails" / "job" / "0" / "v-256.webp", b"h" * 20),
        "library": _write(root / ".runtime" / "library-thumbnails" / "sha-512.webp", b"l" * 30),
        "team_thumb": _write(team / "thumbs" / "e-256-v.webp", b"t" * 5),
        "team_index": _write(team / "index.json", b"{}"),
        "upload": _write(root / ".runtime" / "uploads" / "ref.png", b"u" * 50),
        "canvas": _write(root / "canvases" / "p1" / "media" / "a.png", b"c" * 40),
        "model": _write(root / ".config" / "models" / "matting.onnx", b"m" * 60),
    }
    old = time.time() - 60  # 清理跳过 10 秒内刚写的文件
    for path in files.values():
        os.utime(path, (old, old))
    return files


def test_usage_splits_the_data_root_into_categories_that_add_up(client, isolated_data_root):
    _seed_cache(isolated_data_root)
    body = client.get("/api/storage").json()
    sizes = {item["id"]: item["bytes"] for item in body["categories"]}
    assert sizes["cache"] == 155  # pending 预览不算可清理缓存；团队库缩略图算
    assert sizes["models"] == 60
    assert sizes["uploads"] == 50
    assert sizes["canvases"] == 40
    assert sum(sizes.values()) == body["total_bytes"]
    assert body["data_root"] == str(isolated_data_root.resolve())


def test_clear_cache_removes_only_the_whitelisted_thumbnails(client, isolated_data_root):
    files = _seed_cache(isolated_data_root)
    resp = client.post("/api/storage/clear-cache")
    assert resp.status_code == 200, resp.text
    assert resp.json()["freed_bytes"] == 155
    for name in ("thumb", "history", "library", "team_thumb"):
        assert not files[name].exists()
    for name in ("pending", "team_index", "upload", "canvas", "model"):
        assert files[name].exists()
    assert files["thumb"].parent.is_dir()  # 只删文件不删目录：并发生成不会撞上目录消失
    sizes = {item["id"]: item["bytes"] for item in resp.json()["categories"]}
    assert sizes["cache"] == 0


def test_clear_cache_skips_files_written_moments_ago(client, isolated_data_root):
    fresh = _write(isolated_data_root / ".runtime" / "canvas-thumbnails" / "c" / "v-512.webp", b"n" * 9)
    assert client.post("/api/storage/clear-cache").json()["freed_bytes"] == 0
    assert fresh.exists()


def test_clear_cache_waits_for_a_data_root_change(client, isolated_data_root, monkeypatch):
    files = _seed_cache(isolated_data_root)
    monkeypatch.setattr(data_root_move, "enter_write", lambda: False)
    resp = client.post("/api/storage/clear-cache")
    assert resp.status_code == 503
    assert files["thumb"].exists()


def test_check_tells_the_page_which_choices_a_folder_allows(client, isolated_data_root, tmp_path):
    existing = tmp_path / "other-root"
    (existing / "canvases").mkdir(parents=True)
    busy = tmp_path / "photos"
    _write(busy / "a.jpg")

    def check(path):
        return client.post("/api/data-root/check", json={"path": str(path)})

    assert check(tmp_path / "new" / "Cobrush").json()["kind"] == "empty"
    assert check(existing).json()["kind"] == "existing"
    assert check(isolated_data_root).json()["kind"] == "same"
    refused = check(busy)
    assert refused.status_code == 409 and "不是空的" in refused.json()["detail"]
    assert not (tmp_path / "new").exists()  # 预检不建目录


def test_clear_cache_never_follows_links_out_of_the_data_root(client, isolated_data_root, tmp_path):
    outside = tmp_path / "artwork"
    keep = _write(outside / "final-256.webp", b"k" * 10)
    old = time.time() - 60
    os.utime(keep, (old, old))
    thumbs = isolated_data_root / ".runtime" / "history-thumbnails"
    thumbs.parent.mkdir(parents=True, exist_ok=True)
    thumbs.symlink_to(outside, target_is_directory=True)  # 缓存目录本身被换成链接
    canvas = isolated_data_root / ".runtime" / "canvas-thumbnails" / "c"
    canvas.mkdir(parents=True)
    (canvas / "linked").symlink_to(outside, target_is_directory=True)  # 子目录是链接
    assert client.post("/api/storage/clear-cache").json()["freed_bytes"] == 0
    assert keep.exists()


def test_clear_cache_only_takes_thumbnail_files(client, isolated_data_root):
    other = _write(isolated_data_root / ".runtime" / "canvas-thumbnails" / "c" / "download.png", b"d" * 8)
    old = time.time() - 60
    os.utime(other, (old, old))
    assert client.post("/api/storage/clear-cache").json()["freed_bytes"] == 0
    assert other.exists()


def test_fresh_switch_failure_keeps_files_that_appeared_in_the_target(client, isolated_data_root, tmp_path, monkeypatch):
    target = tmp_path / "empty"
    target.mkdir()

    def broken_watchers():
        (target / "synced.txt").write_text("from another app", encoding="utf-8")
        raise OSError("watcher failed")

    monkeypatch.setattr("viewer_server.watcher.restart_watchers", broken_watchers)
    resp = client.post("/api/data-root", json={"path": str(target), "copy_data": False})
    assert resp.status_code == 200, resp.text
    assert resp.json()["move"]["phase"] == "failed"
    assert (target / "synced.txt").exists()
    assert not (target / ".config").exists() and not (target / ".runtime").exists()
    assert data_root.resolve_data_root() == isolated_data_root.resolve()
