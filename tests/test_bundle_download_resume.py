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


def _older_install(root: Path) -> None:
    """本机在 5.128.0；更新源最新版是 5.129.1。"""
    (root / "current").write_text("5.128.0", encoding="utf-8")
    (root / "last-good").write_text("5.128.0", encoding="utf-8")


def _ready_version(root: Path, version: str) -> Path:
    payload = root / "versions" / version
    python = payload / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    python.parent.mkdir(parents=True)
    python.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    (payload / "app/scripts").mkdir(parents=True)
    (payload / "app/scripts/bootstrap.py").write_text("# ready", encoding="utf-8")
    (payload / "VERSION").write_text(version, encoding="utf-8")
    return payload


def test_newer_release_replaces_the_download_in_progress(feed):
    """下载 5.128.5 的途中发布了 5.129.1：丢掉旧的半截（连同记录），改下最新版，并记下丢弃原因。"""
    root, _data, _options, _ranges = feed
    _older_install(root)
    old = root / "updates" / "GameAtelier-5.128.5-linux-x64.tar.gz.part"
    old.write_bytes(b"x" * 100)
    old.with_name(old.name + ".json").write_text(
        json.dumps({"version": "5.128.5", "sha256": "0" * 64}), encoding="utf-8")

    result = download.BundleDownloader(root, "5.128.0").check()

    assert (result["status"], result["to"], result["latest"]) == ("ready", "5.129.1", "5.129.1")
    assert not old.exists() and not old.with_name(old.name + ".json").exists()
    assert [(d["version"], d["what"]) for d in result["discarded"]] == [("5.128.5", "未下完的安装包")]
    assert "5.129.1" in result["discarded"][0]["reason"]


def test_ready_older_version_is_no_longer_offered_once_a_newer_one_is_out(feed):
    from viewer_server.bundle_update import downloaded_version
    root, _data, _options, _ranges = feed
    _older_install(root)
    _ready_version(root, "5.128.5")
    assert downloaded_version(root, "5.128.0") == "5.128.5"

    result = download.BundleDownloader(root, "5.128.0").check()

    assert (result["status"], result["to"]) == ("ready", "5.129.1")
    assert not (root / "versions/5.128.5").exists()
    assert downloaded_version(root, "5.128.0") == "5.129.1"
    assert [(d["version"], d["what"]) for d in result["discarded"]] == [("5.128.5", "已下好的版本")]
    assert not list((root / "updates").glob("*.discard"))


def test_older_ready_version_that_cannot_be_deleted_is_still_not_offered(feed, monkeypatch):
    from viewer_server.bundle_update import downloaded_version
    root, _data, _options, _ranges = feed
    _older_install(root)
    _ready_version(root, "5.128.5")
    # 正在切换到它（pending.json）：不动目录，但最新版确认后它不再作为更新提供。
    (root / "updates/pending.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(download.BundleDownloader, "_prepare",
                        lambda self, latest, retry: (self._confirm_latest(latest),
                                                     self._state("downloading", latest))[1])

    download.BundleDownloader(root, "5.128.0").check()

    assert (root / "versions/5.128.5").is_dir()
    assert downloaded_version(root, "5.128.0") is None


def test_ready_version_kept_while_the_newer_release_cannot_be_downloaded(feed):
    """最新版的安装包还没上传（或已下架）：不丢已就绪的旧版，照常提供它，并说明原因。"""
    from viewer_server.bundle_update import downloaded_version
    root, _data, _options, _ranges = feed
    _older_install(root)
    _ready_version(root, "5.128.5")
    for name in ("GameAtelier-5.129.1-linux-x64.tar.gz", "GameAtelier-5.129.1-linux-x64.tar.gz.sha256"):
        (root.parent / "feed/download/v5.129.1" / name).unlink()

    result = download.BundleDownloader(root, "5.128.0").check()

    assert result["status"] == "error" and "5.129.1" in result["reason"]
    assert (root / "versions/5.128.5").is_dir()
    assert downloaded_version(root, "5.128.0") == "5.128.5"


def test_source_reporting_an_older_latest_keeps_the_newer_download(feed, monkeypatch):
    """镜像暂时回退、报了更旧的最新版：已经开始的更新版本断点和记录都不动。"""
    root, _data, _options, _ranges = feed
    newer = root / "updates" / "GameAtelier-5.130.0-linux-x64.tar.gz.part"
    newer.write_bytes(b"x" * 100)
    newer.with_name(newer.name + ".json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(download, "latest_version", lambda: "5.129.0")

    result = download.BundleDownloader(root, "5.129.0").check()

    assert result["status"] == "idle"
    assert newer.exists() and newer.with_name(newer.name + ".json").exists()


def test_latest_temporarily_missing_keeps_its_partial(feed):
    root, data, _options, _ranges = feed
    part = root / "updates" / (ASSET + ".part")
    part.write_bytes(data[:1000])
    (root.parent / "feed/download/v5.129.1" / (ASSET + ".sha256")).unlink()

    result = download.BundleDownloader(root, "5.129.0").check()

    assert result["status"] == "error" and "5.129.1" in result["reason"]
    assert part.stat().st_size == 1000


def test_orphan_part_record_of_an_old_version_is_cleaned(feed):
    root, _data, _options, _ranges = feed
    _older_install(root)
    record = root / "updates" / "GameAtelier-5.128.5-linux-x64.tar.gz.part.json"
    record.write_text("{}", encoding="utf-8")

    result = download.BundleDownloader(root, "5.128.0").check()

    assert result["status"] == "ready" and not record.exists()
    assert [d["version"] for d in result["discarded"]] == ["5.128.5"]


def test_newer_release_during_a_download_is_chased_in_the_same_check(tmp_path, monkeypatch):
    monkeypatch.setattr(download, "_platform_name", lambda: "linux-x64")
    (tmp_path / "updates").mkdir()
    releases = iter(["5.129.1", "5.129.2", "5.129.2"])
    monkeypatch.setattr(download, "latest_version", lambda: next(releases))
    prepared = []

    def prepare(self, latest, retry):
        prepared.append(latest)
        self._confirmed = latest
        return self._state("ready", latest)
    monkeypatch.setattr(download.BundleDownloader, "_prepare", prepare)

    result = download.BundleDownloader(tmp_path, "5.129.0").check()

    assert prepared == ["5.129.1", "5.129.2"]
    assert result["to"] == "5.129.2"


def test_unreadable_state_offers_no_version(feed):
    """state.json 读不出时不知道最新版是哪个：宁可不提供，也不把可能过时的版本当成可切换。"""
    from viewer_server.bundle_update import downloaded_version
    root, _data, _options, _ranges = feed
    _older_install(root)
    _ready_version(root, "5.128.5")
    (root / "updates/state.json").write_text("{not json", encoding="utf-8")
    with pytest.raises(ValueError):
        downloaded_version(root, "5.128.0")


def test_blocking_a_failed_switch_keeps_the_confirmed_latest(tmp_path):
    from viewer_server import bundle_update
    (tmp_path / "updates").mkdir()
    (tmp_path / "updates/state.json").write_text(json.dumps(
        {"status": "ready", "latest": "5.129.1", "discarded": [{"version": "5.128.5"}]}), encoding="utf-8")
    bundle_update._block(tmp_path, "5.129.1", "新版未能启动")
    state = json.loads((tmp_path / "updates/state.json").read_text(encoding="utf-8"))
    assert state["status"] == "blocked" and state["latest"] == "5.129.1"
    assert state["discarded"] == [{"version": "5.128.5"}]


def test_source_rolling_back_below_the_confirmed_latest_changes_nothing(feed, monkeypatch):
    """已确认并下载了一部分 5.130.0，镜像回退成报 5.129.1：断点不动、旧版不删，等下次检查。"""
    root, _data, _options, _ranges = feed
    confirmed = root / "updates" / "GameAtelier-5.130.0-linux-x64.tar.gz.part"
    confirmed.write_bytes(b"x" * 100)
    (root / "updates/state.json").write_text(json.dumps({"status": "downloading", "latest": "5.130.0"}),
                                             encoding="utf-8")

    result = download.BundleDownloader(root, "5.129.0").check()

    assert result["status"] == "error" and "5.129.1" in result["reason"]
    assert result["latest"] == "5.130.0" and confirmed.exists()


def test_failed_download_of_the_latest_keeps_the_older_ready_version_on_disk(feed):
    """最新版确认了但没下成：旧版不再提供，目录先留着（下次分层更新可能要从它复制）。"""
    from viewer_server.bundle_update import downloaded_version
    root, _data, options, _ranges = feed
    _older_install(root)
    _ready_version(root, "5.128.5")
    options["cut"] = 1000  # 只发 1000 字节就断开

    result = download.BundleDownloader(root, "5.128.0").check()

    assert result["status"] == "error"
    assert (root / "versions/5.128.5").is_dir()
    assert downloaded_version(root, "5.128.0") is None


def test_download_reports_preparing_sliding_window_rate_and_verifying(feed, monkeypatch):
    """下载全流程依次经历 preparing → downloading（滑动窗口速率）→ verifying → ready。"""
    root, _data, _options, _ranges = feed
    updater = download.BundleDownloader(root, "5.129.0")
    original = updater._state
    statuses: list[str] = []
    rates: list[float] = []

    def spy(status, version=None, **kwargs):
        statuses.append(status)
        if status == "downloading" and kwargs.get("rate"):
            rates.append(float(kwargs["rate"]))
        return original(status, version, **kwargs)

    # 模拟 6 块写入：前两块 1s 内下完 200KB，后四块慢速（每 1s 仅 10KB）；
    # 2.5s 滑动窗口后段速率应收敛到 ~10 KB/s，而非被前段突发拉高。
    real_monotonic = download.time.monotonic
    clock = iter([0.0, 0.5, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0])
    monkeypatch.setattr(download.time, "monotonic", lambda: next(clock, 6.0))
    monkeypatch.setattr(download, "STATE_INTERVAL", 0.5)
    monkeypatch.setattr(download, "RATE_WINDOW", 2.5)
    monkeypatch.setattr(updater, "_state", spy)

    # 驱动一次真实 _receive（带 6 块数据）验证滑动窗口收敛
    chunks = [b"a" * (100 * 1024), b"a" * (100 * 1024)] + [b"a" * (10 * 1024)] * 4
    payload = b"".join(chunks)
    checksum = hashlib.sha256(payload).hexdigest()

    class _FakeResponse:
        status = 200
        headers = {"Content-Length": str(len(payload))}

        def __init__(self):
            self._it = iter(chunks)

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def read1(self, _n):
            return next(self._it, b"")

    class _FakeOpener:
        def open(self, _req, timeout=15):
            return _FakeResponse()

    part = root / "updates/sliding.part"
    updater._receive(_FakeOpener(), "http://127.0.0.1/test", part, checksum, "5.129.1", 0)
    assert rates and rates[0] > 100 * 1024
    assert rates[-1] < 20 * 1024

    # 再走一次完整 check() 验证 preparing → downloading → verifying → ready 阶段顺序
    statuses.clear()
    monkeypatch.setattr(download.time, "monotonic", real_monotonic)
    result = updater.check()
    assert result["status"] == "ready"
    assert "preparing" in statuses
    assert "downloading" in statuses
    assert "verifying" in statuses
    assert statuses.index("preparing") < statuses.index("downloading") < statuses.index("verifying") < statuses.index("ready")
