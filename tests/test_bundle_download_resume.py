"""程序包下载可续传：中断留下 .part，下次用 Range 接着下；已开始的版本先下完再追最新版。"""
from __future__ import annotations

import functools
import hashlib
import http.server
import json
import os
import shutil
import threading
from pathlib import Path

import pytest

from viewer_server import bundle_download as download

ASSET = "GameAtelier-5.129.1-linux-x64.tar.gz"


@pytest.fixture
def feed(tmp_path, monkeypatch):
    root = tmp_path / "installation"
    (root / "updates").mkdir(parents=True)
    (root / "current").write_text("5.129.0", encoding="utf-8")
    (root / "last-good").write_text("5.129.0", encoding="utf-8")
    files = tmp_path / "feed/download/v5.129.1"
    files.mkdir(parents=True)
    payload = tmp_path / "archive/GameAtelier/versions/5.129.1"
    (payload / "app/scripts").mkdir(parents=True)
    (payload / "app/scripts/bootstrap.py").write_text("# ready", encoding="utf-8")
    (payload / "VERSION").write_text("5.129.1", encoding="utf-8")
    python = payload / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    python.parent.mkdir(parents=True)
    python.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    # 随机内容撑大安装包，续传前后能切出有意义的前缀。
    (payload / "app/blob.bin").write_bytes(os.urandom(600_000))
    archive = Path(shutil.make_archive(str(files / "GameAtelier-5.129.1-linux-x64"), "gztar",
                                      root_dir=tmp_path / "archive", base_dir="GameAtelier"))
    data = archive.read_bytes()
    archive.with_name(ASSET + ".sha256").write_text(hashlib.sha256(data).hexdigest(), encoding="ascii")
    options = {"range": True, "cut": None, "bad_start": False}
    ranges = []

    class Handler(http.server.SimpleHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/latest":
                self.send_response(307)
                self.send_header("Location", "/tag/v5.129.1")
                self.end_headers()
                return
            if not self.path.endswith(".tar.gz"):
                return super().do_GET()
            ranges.append(self.headers.get("Range"))
            start = 0
            if options["range"] and self.headers.get("Range"):
                start = int(self.headers["Range"].removeprefix("bytes=").rstrip("-"))
                if start >= len(data):
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{len(data)}")
                    self.end_headers()
                    return
                if options["bad_start"]:
                    start = max(0, start - 10)
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
            else:
                self.send_response(200)
            body = data[start:]
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            cut = options["cut"]
            options["cut"] = None
            # 模拟断网：只发一部分就断开连接。
            self.wfile.write(body[:cut] if cut is not None else body)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(Handler, directory=str(tmp_path / "feed")))
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    monkeypatch.setenv("GAME_ATELIER_TESTING", "1")
    monkeypatch.setenv("GAME_ATELIER_TEST_UPDATE_FEED", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setattr(download, "_platform_name", lambda: "linux-x64")
    monkeypatch.setattr(download, "probe_version", lambda *args: None)
    try:
        yield root, data, options, ranges
    finally:
        server.shutdown()
        worker.join(timeout=5)
        server.server_close()


def test_interrupted_download_keeps_part_and_resumes_with_range(feed):
    root, _data, options, ranges = feed
    options["cut"] = 200_000
    updater = download.BundleDownloader(root, "5.129.0")

    assert updater.check()["status"] == "error"
    part = root / "updates" / (ASSET + ".part")
    assert part.stat().st_size == 200_000

    result = updater.check()
    assert result["status"] == "ready" and result["to"] == "5.129.1"
    assert ranges[-1] == "bytes=200000-"
    assert (root / "versions/5.129.1/VERSION").read_text() == "5.129.1"
    assert not part.exists() and not part.with_name(part.name + ".json").exists()


def test_part_left_by_old_downloader_is_resumed(feed):
    """旧版下载器没写 .json 记录：按前缀续上，整包校验兜底。"""
    root, data, _options, ranges = feed
    (root / "updates" / (ASSET + ".part")).write_bytes(data[:300_000])

    assert download.BundleDownloader(root, "5.129.0").check()["status"] == "ready"
    assert ranges == ["bytes=300000-"]


def test_source_without_range_starts_over(feed):
    root, data, options, ranges = feed
    options["range"] = False
    (root / "updates" / (ASSET + ".part")).write_bytes(data[:300_000])

    assert download.BundleDownloader(root, "5.129.0").check()["status"] == "ready"
    assert ranges == ["bytes=300000-"]
    assert (root / "versions/5.129.1/VERSION").read_text() == "5.129.1"


def test_part_for_a_different_package_is_discarded(feed):
    root, _data, _options, ranges = feed
    part = root / "updates" / (ASSET + ".part")
    part.write_bytes(b"x" * 1000)
    part.with_name(part.name + ".json").write_text(
        json.dumps({"version": "5.129.1", "sha256": "0" * 64}), encoding="utf-8")

    assert download.BundleDownloader(root, "5.129.0").check()["status"] == "ready"
    assert ranges == [None]


def test_cancel_stops_at_current_bytes(feed, monkeypatch):
    root, _data, _options, _ranges = feed
    updater = download.BundleDownloader(root, "5.129.0")
    original = updater._state

    def stop_after_first_progress(status, *args, **kwargs):
        value = original(status, *args, **kwargs)
        if status == "downloading" and kwargs.get("size"):
            updater.cancel.set()
        return value

    monkeypatch.setattr(download, "CHUNK", 64 * 1024)
    monkeypatch.setattr(download, "STATE_INTERVAL", 0)
    monkeypatch.setattr(updater, "_state", stop_after_first_progress)
    assert updater.check()["status"] == "downloading"
    assert (root / "updates" / (ASSET + ".part")).stat().st_size > 0
    assert not (root / "versions/5.129.1").exists()


def test_progress_reports_total_size(feed, monkeypatch):
    root, data, _options, _ranges = feed
    updater = download.BundleDownloader(root, "5.129.0")
    seen = []
    original = updater._state

    def record(status, *args, **kwargs):
        seen.append((status, kwargs.get("size", 0), kwargs.get("total", 0)))
        return original(status, *args, **kwargs)

    monkeypatch.setattr(updater, "_state", record)
    updater.check()
    assert ("downloading", 0, len(data)) in seen


def _partial(root: Path, version: str) -> Path:
    part = root / "updates" / f"GameAtelier-{version}-linux-x64.tar.gz.part"
    part.write_bytes(b"x")
    return part


def test_started_download_is_finished_before_chasing_latest(tmp_path, monkeypatch):
    monkeypatch.setattr(download, "_platform_name", lambda: "linux-x64")
    root = tmp_path / "GameAtelier"
    (root / "updates").mkdir(parents=True)
    old = _partial(root, "5.139.0")
    started = _partial(root, "5.147.0")
    _partial(root, "5.148.0")
    updater = download.BundleDownloader(root, "5.138.0")

    # 5.146 已就绪：比它旧的 5.139 半截用不上，删掉；5.148 已开始，先下完它再追 5.149。
    assert updater._target("5.149.0", "5.146.0", set()) == "5.148.0"
    assert not old.exists() and started.exists()
    # 拉黑的半截不续，退到下一个。
    assert updater._target("5.149.0", "5.146.0", {"5.148.0"}) == "5.147.0"
    assert updater._target("5.146.0", "5.146.0", set()) is None


def test_without_partial_downloads_latest(tmp_path, monkeypatch):
    monkeypatch.setattr(download, "_platform_name", lambda: "linux-x64")
    (tmp_path / "updates").mkdir()
    assert download.BundleDownloader(tmp_path, "5.138.0")._target("5.149.0", None, set()) == "5.149.0"


def test_complete_part_is_used_without_another_request(feed):
    """上次下完、没来得及改名：整包对得上就不再请求（Range 会收到 416）。"""
    root, data, _options, ranges = feed
    (root / "updates" / (ASSET + ".part")).write_bytes(data)

    assert download.BundleDownloader(root, "5.129.0").check()["status"] == "ready"
    assert ranges == []


def test_range_416_restarts_from_zero(feed):
    root, data, _options, ranges = feed
    (root / "updates" / (ASSET + ".part")).write_bytes(data + b"extra")

    assert download.BundleDownloader(root, "5.129.0").check()["status"] == "ready"
    assert ranges == [f"bytes={len(data) + 5}-", None]


def test_partial_response_with_wrong_start_restarts_from_zero(feed):
    root, data, options, ranges = feed
    options["bad_start"] = True
    (root / "updates" / (ASSET + ".part")).write_bytes(data[:300_000])

    assert download.BundleDownloader(root, "5.129.0").check()["status"] == "ready"
    assert ranges == ["bytes=300000-", None]


def test_downloaded_archive_is_unpacked_without_downloading_again(feed):
    root, data, _options, ranges = feed
    (root / "updates" / ASSET).write_bytes(data)

    assert download.BundleDownloader(root, "5.129.0").check()["status"] == "ready"
    assert ranges == []


def test_withdrawn_partial_version_falls_through_to_latest(feed):
    """断点对应的版本在所有源都已下架（404）：丢掉断点，这次检查接着下最新版。"""
    root, _data, _options, _ranges = feed
    (root / "current").write_text("5.128.0", encoding="utf-8")
    (root / "last-good").write_text("5.128.0", encoding="utf-8")
    withdrawn = root / "updates" / "GameAtelier-5.128.5-linux-x64.tar.gz.part"
    withdrawn.write_bytes(b"x" * 100)

    result = download.BundleDownloader(root, "5.128.0").check()
    assert (result["status"], result["to"]) == ("ready", "5.129.1")
    assert not withdrawn.exists()
