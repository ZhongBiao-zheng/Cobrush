"""分层更新：python 层与本机已装版本相同时只下载代码层包，python 目录按清单从本机复制；
任何一步用不上（本机没有带清单的版本、这一版没有代码层包、python 层变了、本机那份被改过、组装出的版本
起不来）都退回整包。"""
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

from scripts import build_release
from viewer_server import bundle_download as download
from viewer_server import python_layer

OLD, NEW = "5.129.0", "5.129.1"
FULL = f"GameAtelier-{NEW}-linux-x64.tar.gz"
APP = f"GameAtelier-{NEW}-linux-x64-app.tar.gz"
EXECUTABLE = "python.exe" if os.name == "nt" else "bin/python3"
# 两个版本的 python 层内容相同（同一份随机字节），代码层不同。
BIG = os.urandom(200_000)
BOOKKEEPING = {"state.json", "download.lock", "blocked.lock", "blocked.json", "select.lock"}


def _payload(folder: Path, version: str, *, python_extra: bytes = b"") -> Path:
    payload = folder / "GameAtelier/versions" / version
    (payload / "app/scripts").mkdir(parents=True)
    (payload / "app/scripts/bootstrap.py").write_text(f"# {version}", encoding="utf-8")
    (payload / "VERSION").write_text(version, encoding="utf-8")
    python = payload / "python" / EXECUTABLE
    python.parent.mkdir(parents=True)
    python.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    python.chmod(0o755)
    (payload / "python/lib").mkdir(parents=True, exist_ok=True)
    (payload / "python/lib/site.py").write_bytes(b"# site\n" + python_extra)
    (payload / "python/lib/big.bin").write_bytes(BIG)
    (payload / "python/lib/__pycache__").mkdir()
    (payload / "python/lib/__pycache__/site.cpython-311.pyc").write_bytes(b"shipped cache")
    if os.name != "nt":
        os.symlink("site.py", payload / "python/lib/alias.py")
    (payload / python_layer.MANIFEST).write_bytes(python_layer.build_manifest(payload))
    return payload


@pytest.fixture
def layered(tmp_path, monkeypatch):
    """本机装着 OLD（带清单），更新源发布 NEW 的整包与代码层包。"""
    root = tmp_path / "installation"
    (root / "versions").mkdir(parents=True)
    (root / "updates").mkdir()
    shutil.copytree(_payload(tmp_path / "installed", OLD), root / "versions" / OLD, symlinks=True)
    for pointer in ("current", "last-good"):
        (root / pointer).write_text(OLD, encoding="utf-8")
    files = tmp_path / "feed/download" / f"v{NEW}"
    files.mkdir(parents=True)

    def publish(*, app: bool = True, python_extra: bytes = b"") -> Path:
        payload = _payload(tmp_path / "release", NEW, python_extra=python_extra)
        archive = Path(shutil.make_archive(str(files / FULL.removesuffix(".tar.gz")), "gztar",
                                          root_dir=tmp_path / "release", base_dir="GameAtelier"))
        archive.with_name(archive.name + ".sha256").write_text(
            hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + archive.name, encoding="ascii")
        if app:
            build_release.write_app_layer(tmp_path / "release/GameAtelier", NEW, files / APP)
        return payload

    hits: list[str] = []

    class Handler(http.server.SimpleHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            if self.path == "/latest":
                self.send_response(307)
                self.send_header("Location", f"/tag/v{NEW}")
                self.end_headers()
                return
            super().do_GET()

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
        yield root, publish, hits, files
    finally:
        server.shutdown()
        worker.join(timeout=5)
        server.server_close()


def _archives(hits: list[str]) -> list[str]:
    return [hit.rsplit("/", 1)[-1] for hit in hits if hit.endswith(".tar.gz")]


def _tree(folder: Path) -> dict:
    found = {}
    for path in sorted(folder.rglob("*")):
        key = path.relative_to(folder).as_posix()
        if path.is_symlink():
            found[key] = ("link", os.readlink(path))
        elif path.is_file():
            found[key] = ("file", path.read_bytes())
    return found


def _leftovers(root: Path) -> list[str]:
    return [p.name for p in (root / "updates").iterdir() if p.name not in BOOKKEEPING]


def test_same_python_layer_downloads_only_the_app_layer(layered):
    root, publish, hits, files = layered
    released = publish()
    # 旧版本启动过：随包的字节码被重写、还多出新的。字节码不在清单里，不影响复用，也不跟着复制。
    cache = root / "versions" / OLD / "python/lib/__pycache__"
    (cache / "site.cpython-311.pyc").write_bytes(b"rewritten at runtime")
    (cache / "other.cpython-311.pyc").write_bytes(b"runtime cache")

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["to"] == NEW and result["layer"] == "app"
    assert _archives(hits) == [APP]
    assert result["bytes"] == (files / APP).stat().st_size
    assembled = _tree(root / "versions" / NEW)
    assert not [name for name in assembled if "__pycache__" in name]
    assert assembled == {k: v for k, v in _tree(released).items() if "__pycache__" not in k}
    if os.name != "nt":
        assert (root / "versions" / NEW / "python" / EXECUTABLE).stat().st_mode & 0o111
    assert _leftovers(root) == []


def test_changed_python_layer_falls_back_to_the_full_bundle(layered):
    root, publish, hits, _ = layered
    released = publish(python_extra=b"# new dependency\n")

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [APP, FULL]
    assert _tree(root / "versions" / NEW) == _tree(released)
    assert _leftovers(root) == []


def test_tampered_local_python_falls_back_to_the_full_bundle(layered):
    root, publish, hits, _ = layered
    released = publish()
    (root / "versions" / OLD / "python/lib/site.py").write_bytes(b"# edited by hand\n")

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [APP, FULL]
    assert _tree(root / "versions" / NEW) == _tree(released)


def test_release_without_app_layer_uses_the_full_bundle(layered):
    root, publish, hits, _ = layered
    publish(app=False)

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [FULL]


def test_installation_without_any_manifest_skips_the_app_layer(layered):
    """分层更新之前装的版本没有清单：代码层包用不上，直接下整包。"""
    root, publish, hits, _ = layered
    publish()
    (root / "versions" / OLD / python_layer.MANIFEST).unlink()

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [FULL]
    assert not any(APP in hit for hit in hits)


def test_assembled_version_that_fails_to_start_is_retried_from_the_full_bundle(layered, monkeypatch):
    root, publish, hits, _ = layered
    publish()
    probes = []

    def probe(payload, version):
        probes.append(version)
        if len(probes) == 1:
            raise ValueError("新版无法启动")
    monkeypatch.setattr(download, "probe_version", probe)

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [APP, FULL]
    assert result["bytes"] > 0
    assert json.loads((root / "updates/blocked.json").read_text(encoding="utf-8")) == {}


def test_version_blocked_only_after_the_full_bundle_also_fails(layered, monkeypatch):
    root, publish, hits, _ = layered
    publish()

    def fail(*args):
        raise ValueError("新版无法启动")
    monkeypatch.setattr(download, "probe_version", fail)

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "blocked"
    assert _archives(hits) == [APP, FULL]
    assert NEW in json.loads((root / "updates/blocked.json").read_text(encoding="utf-8"))
    assert not (root / "versions" / NEW).exists()
    assert _leftovers(root) == []


def test_interrupted_app_layer_download_resumes(layered):
    root, publish, hits, files = layered
    publish()
    data = (files / APP).read_bytes()
    part = root / "updates" / (APP + ".part")
    part.write_bytes(data[: len(data) // 2])

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "app"
    assert not part.exists()


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
@pytest.mark.parametrize("link", ["../../outside", "/etc/passwd"])
def test_manifest_links_outside_python_are_rejected(tmp_path, link):
    manifest = json.dumps({"format": 1, "files": [], "links": [["python/lib/x", link]]}).encode()
    with pytest.raises(python_layer.LayerMismatch):
        python_layer.copy_layer(manifest, tmp_path / "donor", tmp_path / "target")


@pytest.mark.parametrize("name", ["python/../app/x", "app/x", "/python/x", "python\\x", "python"])
def test_manifest_paths_outside_python_are_rejected(tmp_path, name):
    manifest = json.dumps({"format": 1, "files": [[name, "0" * 64, 0, False]], "links": []}).encode()
    with pytest.raises(python_layer.LayerMismatch):
        python_layer.copy_layer(manifest, tmp_path / "donor", tmp_path / "target")


def test_manifest_is_independent_of_location_and_mtime(tmp_path):
    """同样的内容在不同目录、不同时间生成，清单字节相同：它是 python 层的身份。"""
    first = _payload(tmp_path / "a", OLD)
    second = tmp_path / "b/GameAtelier/versions" / NEW
    shutil.copytree(first, second, symlinks=True)
    os.utime(second / "python/lib/site.py", (0, 0))
    assert python_layer.build_manifest(first) == python_layer.build_manifest(second)


def test_app_layer_that_cannot_be_unpacked_falls_back_to_the_full_bundle(layered):
    root, publish, hits, files = layered
    released = publish()
    broken = files / APP
    broken.write_bytes(b"not an archive")
    broken.with_name(APP + ".sha256").write_text(
        hashlib.sha256(b"not an archive").hexdigest(), encoding="ascii")

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [APP, FULL]
    assert _tree(root / "versions" / NEW) == _tree(released)
    assert _leftovers(root) == []


def test_full_bundle_already_started_is_resumed_without_the_app_layer_again(layered):
    """python 层变了、改下整包时中断：下一轮直接续传整包，不再先下一遍代码层。"""
    root, publish, hits, files = layered
    publish(python_extra=b"# new dependency\n")
    data = (files / FULL).read_bytes()
    (root / "updates" / (FULL + ".part")).write_bytes(data[:1000])

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [FULL]


def test_cancel_while_copying_python_keeps_the_app_layer(layered, monkeypatch):
    root, publish, hits, files = layered
    publish()
    updater = download.BundleDownloader(root, OLD)
    original = python_layer.copy_layer

    def cancel_midway(manifest, donor, target, cancelled):
        updater.cancel.set()
        return original(manifest, donor, target, cancelled)
    monkeypatch.setattr(python_layer, "copy_layer", cancel_midway)

    updater.check()

    assert not (root / "versions" / NEW).exists()
    assert (root / "updates" / APP).is_file()
    assert not list((root / "updates").glob("*.staging"))


def test_ready_older_version_still_serves_as_python_donor_before_it_is_removed(layered):
    """当前版本的 python 层不同，只有已就绪的旧版与最新版相同：先从它复制，再把它删掉。"""
    root, publish, hits, _ = layered
    shutil.copytree(_payload(root.parent / "current", "5.128.0", python_extra=b"# older\n"),
                    root / "versions/5.128.0", symlinks=True)
    for pointer in ("current", "last-good"):
        (root / pointer).write_text("5.128.0", encoding="utf-8")
    publish()

    result = download.BundleDownloader(root, "5.128.0").check()

    assert result["status"] == "ready" and result["layer"] == "app"
    assert _archives(hits) == [APP]
    assert not (root / "versions" / OLD).exists()
    assert [d["version"] for d in result["discarded"]] == [OLD]


def _attach_tools_layer(payload: Path, content: bytes = b"wasm-v1") -> bytes:
    tool_file = payload / "tools" / "photocraft" / "index.html"
    tool_file.parent.mkdir(parents=True, exist_ok=True)
    tool_file.write_bytes(content)
    manifest = python_layer.build_manifest(payload, layer_name="tools")
    (payload / python_layer.TOOLS_MANIFEST).write_bytes(manifest)
    return manifest


def test_same_tools_layer_reuses_local_tools_with_app_only_download(layered):
    root, publish, hits, files = layered
    _attach_tools_layer(root / "versions" / OLD, b"photocraft-v1")
    payload = _payload(root.parent / "release_tools", NEW)
    _attach_tools_layer(payload, b"photocraft-v1")
    archive = Path(shutil.make_archive(
        str(files / FULL.removesuffix(".tar.gz")), "gztar",
        root_dir=root.parent / "release_tools", base_dir="GameAtelier",
    ))
    archive.with_name(archive.name + ".sha256").write_text(
        hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + archive.name, encoding="ascii",
    )
    build_release.write_app_layer(root.parent / "release_tools/GameAtelier", NEW, files / APP)

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "app"
    assert _archives(hits) == [APP]
    assert (root / "versions" / NEW / "tools" / "photocraft" / "index.html").read_bytes() == b"photocraft-v1"


def test_changed_tools_layer_falls_back_to_full_bundle(layered):
    root, publish, hits, files = layered
    _attach_tools_layer(root / "versions" / OLD, b"photocraft-v1")
    payload = _payload(root.parent / "release_tools2", NEW)
    _attach_tools_layer(payload, b"photocraft-v2")
    archive = Path(shutil.make_archive(
        str(files / FULL.removesuffix(".tar.gz")), "gztar",
        root_dir=root.parent / "release_tools2", base_dir="GameAtelier",
    ))
    archive.with_name(archive.name + ".sha256").write_text(
        hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + archive.name, encoding="ascii",
    )
    build_release.write_app_layer(root.parent / "release_tools2/GameAtelier", NEW, files / APP)

    result = download.BundleDownloader(root, OLD).check()

    assert result["status"] == "ready" and result["layer"] == "full"
    assert _archives(hits) == [APP, FULL]
    assert (root / "versions" / NEW / "tools" / "photocraft" / "index.html").read_bytes() == b"photocraft-v2"
