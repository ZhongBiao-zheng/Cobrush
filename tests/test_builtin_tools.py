from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from viewer_server import builtin_tools
from viewer_server.connection_capabilities import local_capability
from viewer_server.server_app import build_app


def _make_photocraft_tree(root: Path) -> Path:
    pc = root / "photocraft"
    (pc / "app" / "snippets" / "eframe-123").mkdir(parents=True)
    (pc / "fonts" / "bundled").mkdir(parents=True)
    (pc / "index.html").write_text(
        "<!doctype html><html><head><title>PhotoCraft</title></head><body><canvas id='photocraft_canvas'></canvas></body></html>",
        encoding="utf-8",
    )
    (pc / "photocraft-web-boot-abcdef123456.js").write_text("console.log('boot');", encoding="utf-8")
    (pc / "photocraft-web-boot-abcdef123456_bg.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")
    (pc / "app" / "photocraft-web.js").write_text("export default 1;", encoding="utf-8")
    (pc / "app" / "parts.txt").write_text("photocraft-web-abcdef123456.part-aa\n", encoding="utf-8")
    (pc / "app" / "photocraft-web-abcdef123456.part-aa").write_bytes(b"\x1f\x8bpart")
    (pc / "app" / "snippets" / "eframe-123" / "inline0.js").write_text("export const x = 1;", encoding="utf-8")
    (pc / "fonts" / "bundled" / "NotoSansCJKsc-Regular.otf").write_bytes(b"OTTOfont")
    (pc / "fonts" / "bundled" / "manifest.json").write_text(
        json.dumps([
            {
                "family": "Noto Sans CJK SC",
                "style": "Regular",
                "scripts": "Hans,Latn",
                "filename": "NotoSansCJKsc-Regular.otf",
            }
        ]),
        encoding="utf-8",
    )
    (root / ".synced.json").write_text(
        json.dumps({"format": 1, "lock_sha256": "abc", "tools": {"photocraft": {"version": "0.24.4"}}}),
        encoding="utf-8",
    )
    return root


def _client_with_dist(tmp_path: Path) -> TestClient:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><title>Cobrush</title>", encoding="utf-8")
    return TestClient(app=build_app(dist_dir=dist), base_url="http://127.0.0.1")


def test_tools_status_capability_registered():
    assert local_capability("GET", "/api/tools/status") == "read"


def test_tools_status_reports_missing_when_not_synced(tmp_path, monkeypatch):
    monkeypatch.setenv("COBRUSH_BUILTIN_TOOLS_DIR", str(tmp_path / "empty-tools"))
    status = builtin_tools.photocraft_status()
    assert status["ready"] is False
    assert "index.html" in str(status["missing_reason"])


def test_builtin_photocraft_routes_serve_bridge_mime_fonts_and_404(tmp_path, monkeypatch):
    tools_root = _make_photocraft_tree(tmp_path / "tools")
    monkeypatch.setenv("COBRUSH_BUILTIN_TOOLS_DIR", str(tools_root))

    fake_sys_font = tmp_path / "FakeCJK.ttc"
    fake_sys_font.write_bytes(b"ttcf-fake")
    monkeypatch.setattr(
        builtin_tools,
        "discover_system_cjk_fonts",
        lambda: {
            "sys-0.ttc": builtin_tools.SystemFontEntry(
                font_id="sys-0.ttc",
                family="Fake System CJK",
                style="Regular",
                scripts="Hans,Hant,Latn",
                path=fake_sys_font,
                media_type="font/collection",
            )
        },
    )

    client = _client_with_dist(tmp_path)

    # Trailing slash redirect
    redir = client.get("/builtin-tools/photocraft", follow_redirects=False)
    assert redir.status_code == 307
    assert redir.headers["location"] == "/builtin-tools/photocraft/"

    # HTML injects cobrush-bridge.js before boot scripts and cobrush-theme.css before </head>
    index = client.get("/builtin-tools/photocraft/")
    assert index.status_code == 200
    assert '<script src="./cobrush-bridge.js"></script>' in index.text
    assert '<link rel="stylesheet" href="./cobrush-theme.css">' in index.text
    assert index.text.index("./cobrush-bridge.js") < index.text.index("./cobrush-theme.css")
    assert index.headers["cache-control"] == "no-cache"
    assert index.headers["content-security-policy"] == "frame-ancestors 'self'"

    # Bridge script & theme CSS served with proper MIME and Cobrush theme protocol hooks
    bridge = client.get("/builtin-tools/photocraft/cobrush-bridge.js")
    assert bridge.status_code == 200
    assert "javascript" in bridge.headers["content-type"]
    assert "photocraft:export" in bridge.text
    assert "cobrush:set-theme" in bridge.text
    assert "cobrush:focus-canvas" in bridge.text
    assert "__cobrushInitialTheme" in bridge.text
    assert "autoShowHomeScreen" in bridge.text

    theme_css = client.get("/builtin-tools/photocraft/cobrush-theme.css")
    assert theme_css.status_code == 200
    assert "text/css" in theme_css.headers["content-type"]
    assert theme_css.headers["cache-control"] == "no-cache"
    assert "--cobrush-bg" in theme_css.text

    # WASM and part MIME & caching
    wasm = client.get("/builtin-tools/photocraft/photocraft-web-boot-abcdef123456_bg.wasm")
    assert wasm.status_code == 200
    assert wasm.headers["content-type"] == "application/wasm"
    assert "immutable" in wasm.headers["cache-control"]

    part = client.get("/builtin-tools/photocraft/app/photocraft-web-abcdef123456.part-aa")
    assert part.status_code == 200
    assert part.headers["content-type"] == "application/octet-stream"
    assert "content-encoding" not in part.headers
    assert "immutable" in part.headers["cache-control"]

    # Mutable loader gets no-cache
    loader = client.get("/builtin-tools/photocraft/app/photocraft-web.js")
    assert loader.status_code == 200
    assert loader.headers["cache-control"] == "no-cache"

    # Font manifest includes both system CJK and bundled fallback without leaking host paths
    manifest = client.get("/builtin-tools/photocraft/fonts/manifest.txt")
    assert manifest.status_code == 200
    assert "Fake System CJK | Regular | fonts/system/sys-0.ttc | Hans,Hant,Latn" in manifest.text
    assert "Noto Sans CJK SC | Regular | fonts/bundled/NotoSansCJKsc-Regular.otf | Hans,Latn" in manifest.text
    assert str(tmp_path) not in manifest.text

    sys_font = client.get("/builtin-tools/photocraft/fonts/system/sys-0.ttc")
    assert sys_font.status_code == 200
    assert sys_font.content == b"ttcf-fake"
    assert sys_font.headers["content-type"] == "font/collection"

    bundled_font = client.get("/builtin-tools/photocraft/fonts/bundled/NotoSansCJKsc-Regular.otf")
    assert bundled_font.status_code == 200
    assert bundled_font.content == b"OTTOfont"
    assert bundled_font.headers["content-type"] == "font/otf"

    # Unknown font ID or missing file returns 404 (never SPA HTML!)
    assert client.get("/builtin-tools/photocraft/fonts/system/unknown.ttc").status_code == 404
    missing = client.get("/builtin-tools/photocraft/does-not-exist.js")
    assert missing.status_code == 404
    assert "<title>Cobrush</title>" not in missing.text
