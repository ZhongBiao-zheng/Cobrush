from __future__ import annotations

import hashlib
import http.server
import json
from pathlib import Path
import socketserver
import threading
import zipfile

import pytest

from scripts import sync_builtin_tools


def _make_zip(path: Path, entries: dict[str, bytes]) -> str:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _serve_dir(directory: Path):
    class QuietHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(directory), **kwargs)

        def log_message(self, fmt, *args):
            pass

    server = socketserver.TCPServer(("127.0.0.1", 0), QuietHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


def test_sync_downloads_verifies_mirrors_snippets_and_is_idempotent(tmp_path):
    upstream = tmp_path / "upstream"
    upstream.mkdir()
    zip_path = upstream / "photocraft-web-0.24.4.zip"
    zip_sha = _make_zip(
        zip_path,
        {
            "photocraft-web-0.24.4/index.html": b"<!doctype html><html><head></head><body></body></html>",
            "photocraft-web-0.24.4/app/photocraft-web.js": b"import './snippets/eframe/inline0.js';",
            "photocraft-web-0.24.4/app/parts.txt": b"part-aa\n",
            "photocraft-web-0.24.4/snippets/eframe/inline0.js": b"export const ok = true;",
        },
    )
    font_bytes = b"OTTO-fake-cjk-font-data"
    (upstream / "NotoSansCJKsc-Regular.otf").write_bytes(font_bytes)
    font_sha = hashlib.sha256(font_bytes).hexdigest()
    (upstream / "OFL.txt").write_text("SIL OFL 1.1", encoding="utf-8")

    server, base = _serve_dir(upstream)
    try:
        lock = {
            "format": 1,
            "tools": {
                "photocraft": {
                    "version": "0.24.4",
                    "archive": {
                        "filename": "photocraft-web-0.24.4.zip",
                        "urls": [f"{base}/photocraft-web-0.24.4.zip"],
                        "sha256": zip_sha,
                        "strip_prefix": "photocraft-web-0.24.4",
                        "mirror_snippets_to_app": True,
                    },
                    "fonts": [
                        {
                            "family": "Noto Sans CJK SC",
                            "style": "Regular",
                            "scripts": "Hans,Latn",
                            "filename": "NotoSansCJKsc-Regular.otf",
                            "urls": [f"{base}/NotoSansCJKsc-Regular.otf"],
                            "sha256": font_sha,
                            "license_filename": "OFL.txt",
                            "license_urls": [f"{base}/OFL.txt"],
                        }
                    ],
                }
            },
        }
        lock_path = tmp_path / "manifest.lock.json"
        lock_path.write_text(json.dumps(lock), encoding="utf-8")
        target = tmp_path / "tools"
        cache = tmp_path / "cache"

        result = sync_builtin_tools.sync(target, lock_path=lock_path, cache_dir=cache)
        assert result == target.resolve()
        assert (target / "photocraft" / "index.html").is_file()
        assert (target / "photocraft" / "app" / "snippets" / "eframe" / "inline0.js").read_text() == "export const ok = true;"
        assert (target / "photocraft" / "fonts" / "bundled" / "NotoSansCJKsc-Regular.otf").read_bytes() == font_bytes
        assert (target / "photocraft" / "fonts" / "bundled" / "OFL.txt").read_text() == "SIL OFL 1.1"
        manifest = json.loads((target / "photocraft" / "fonts" / "bundled" / "manifest.json").read_text())
        assert manifest[0]["family"] == "Noto Sans CJK SC"
        assert (target / ".synced.json").is_file()
    finally:
        server.shutdown()
        server.server_close()

    # Second call succeeds offline because target is already synced for this lock digest.
    assert sync_builtin_tools.sync(target, lock_path=lock_path, cache_dir=cache) == target.resolve()


def test_sync_rejects_sha256_mismatch(tmp_path):
    upstream = tmp_path / "upstream"
    upstream.mkdir()
    _make_zip(upstream / "bad.zip", {"index.html": b"ok"})

    server, base = _serve_dir(upstream)
    try:
        lock = {
            "format": 1,
            "tools": {
                "photocraft": {
                    "version": "0.24.4",
                    "archive": {
                        "filename": "bad.zip",
                        "urls": [f"{base}/bad.zip"],
                        "sha256": "0" * 64,
                    },
                    "fonts": [],
                }
            },
        }
        lock_path = tmp_path / "manifest.lock.json"
        lock_path.write_text(json.dumps(lock), encoding="utf-8")
        target = tmp_path / "tools"
        with pytest.raises(sync_builtin_tools.ToolSyncError, match="SHA-256"):
            sync_builtin_tools.sync(target, lock_path=lock_path, cache_dir=tmp_path / "cache")
        assert not target.exists()
    finally:
        server.shutdown()
        server.server_close()


def test_safe_extract_rejects_traversal(tmp_path):
    bad_zip = tmp_path / "evil.zip"
    _make_zip(bad_zip, {"../escape.txt": b"nope"})
    with pytest.raises(sync_builtin_tools.ToolSyncError, match="越界"):
        sync_builtin_tools._safe_extract_zip(bad_zip, tmp_path / "out")
