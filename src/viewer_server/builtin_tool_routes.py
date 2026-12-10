"""FastAPI routes serving built-in embedded web tools (PhotoCraft) and their status API."""
from __future__ import annotations

import mimetypes
from pathlib import Path
import re

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse, RedirectResponse

from viewer_server import builtin_tools

api_router = APIRouter(prefix="/api/tools")
static_router = APIRouter()

_HASHED_ASSET_RE = re.compile(r"-[0-9a-f]{12,}(?:_[a-z0-9]+)?(?:\.[a-z0-9-]+)?$", re.IGNORECASE)
_BRIDGE_TAG = '<script src="./cobrush-bridge.js"></script>'
_THEME_CSS_TAG = '<link rel="stylesheet" href="./cobrush-theme.css">'
_COMMON_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "frame-ancestors 'self'",
}


@api_router.get("/status")
def get_builtin_tools_status() -> dict[str, object]:
    return builtin_tools.all_tools_status()


def _photocraft_root() -> Path:
    root = builtin_tools.resolve_tool_dir("photocraft")
    if not (root / "index.html").is_file():
        raise HTTPException(404, detail="内置 PhotoCraft 资源尚未就绪")
    return root


def _inject_bridge(html: str) -> str:
    out = html
    if _BRIDGE_TAG not in out:
        if "<head>" in out:
            out = out.replace("<head>", f"<head>\n  {_BRIDGE_TAG}", 1)
        else:
            out = _BRIDGE_TAG + "\n" + out
    if _THEME_CSS_TAG not in out:
        if "</head>" in out:
            out = out.replace("</head>", f"  {_THEME_CSS_TAG}\n</head>", 1)
        else:
            out = out + "\n" + _THEME_CSS_TAG
    return out


@static_router.get("/builtin-tools/photocraft")
def redirect_photocraft_slash() -> RedirectResponse:
    return RedirectResponse("/builtin-tools/photocraft/", status_code=307)


@static_router.get("/builtin-tools/photocraft/")
@static_router.get("/builtin-tools/photocraft/index.html")
def serve_photocraft_index() -> HTMLResponse:
    root = _photocraft_root()
    html = (root / "index.html").read_text(encoding="utf-8")
    return HTMLResponse(
        _inject_bridge(html),
        headers={**_COMMON_HEADERS, "Cache-Control": "no-cache"},
    )


@static_router.get("/builtin-tools/photocraft/cobrush-bridge.js")
def serve_photocraft_bridge() -> FileResponse:
    bridge = builtin_tools.BRIDGE_DIR / "photocraft_bridge.js"
    if not bridge.is_file():
        raise HTTPException(404, detail="缺少 PhotoCraft 桥接脚本")
    return FileResponse(
        bridge,
        media_type="text/javascript; charset=utf-8",
        headers={**_COMMON_HEADERS, "Cache-Control": "no-cache"},
    )


@static_router.get("/builtin-tools/photocraft/cobrush-theme.css")
def serve_photocraft_theme_css() -> FileResponse:
    css = builtin_tools.BRIDGE_DIR / "photocraft_theme.css"
    if not css.is_file():
        raise HTTPException(404, detail="缺少 PhotoCraft 主题样式")
    return FileResponse(
        css,
        media_type="text/css; charset=utf-8",
        headers={**_COMMON_HEADERS, "Cache-Control": "no-cache"},
    )


@static_router.get("/builtin-tools/photocraft/fonts/manifest.txt")
def serve_photocraft_font_manifest() -> PlainTextResponse:
    _photocraft_root()
    return PlainTextResponse(
        builtin_tools.build_photocraft_font_manifest(),
        headers={**_COMMON_HEADERS, "Cache-Control": "no-cache"},
    )


@static_router.get("/builtin-tools/photocraft/fonts/system/{font_id}")
def serve_system_font(font_id: str) -> FileResponse:
    entry = builtin_tools.discover_system_cjk_fonts().get(font_id)
    if entry is None or not entry.path.is_file():
        raise HTTPException(404, detail="找不到该系统字体")
    return FileResponse(
        entry.path,
        media_type=entry.media_type,
        headers={**_COMMON_HEADERS, "Cache-Control": "public, max-age=86400"},
    )


def _media_type_for(path: Path) -> str:
    name = path.name.lower()
    if name.endswith(".wasm"):
        return "application/wasm"
    if name.endswith(".js"):
        return "text/javascript; charset=utf-8"
    if ".part-" in name:
        return "application/octet-stream"
    if name.endswith(".otf"):
        return "font/otf"
    if name.endswith(".ttf"):
        return "font/ttf"
    if name.endswith(".ttc"):
        return "font/collection"
    return mimetypes.guess_type(name)[0] or "application/octet-stream"


def _cache_control_for(relative: str, name: str) -> str:
    if relative in ("index.html", "app/photocraft-web.js", "app/parts.txt", "fonts/manifest.txt"):
        return "no-cache"
    if ".part-" in name or _HASHED_ASSET_RE.search(name):
        return "public, max-age=31536000, immutable"
    return "no-cache"


@static_router.get("/builtin-tools/photocraft/{file_path:path}")
def serve_photocraft_asset(file_path: str) -> FileResponse:
    root = _photocraft_root().resolve()
    if not file_path or "\\" in file_path or "\x00" in file_path:
        raise HTTPException(404)
    candidate = (root / file_path).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        raise HTTPException(404) from None
    if not candidate.is_file():
        # Defensive fallback in case a dev checkout unpacked upstream zip without running mirror.
        if file_path.startswith("app/snippets/"):
            fallback = (root / file_path.removeprefix("app/")).resolve()
            if fallback.is_relative_to(root) and fallback.is_file():
                candidate = fallback
            else:
                raise HTTPException(404)
        else:
            raise HTTPException(404)
    return FileResponse(
        candidate,
        media_type=_media_type_for(candidate),
        headers={**_COMMON_HEADERS, "Cache-Control": _cache_control_for(file_path, candidate.name)},
    )
