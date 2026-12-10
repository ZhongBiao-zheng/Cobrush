"""Built-in web tool directory resolution, readiness status, and OS CJK font discovery."""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
import json
import os
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[2]
LOCK_PATH = REPO_ROOT / "tools" / "manifest.lock.json"
BRIDGE_DIR = Path(__file__).resolve().parent / "static_bridges"
SYNC_MARKER = ".synced.json"


@dataclass(frozen=True)
class SystemFontEntry:
    font_id: str
    family: str
    style: str
    scripts: str
    path: Path
    media_type: str


_MEDIA_BY_SUFFIX = {
    ".ttc": "font/collection",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
}

_OS_CJK_FONT_CANDIDATES: dict[str, tuple[tuple[str, str, str], ...]] = {
    "darwin": (
        ("Hiragino Sans GB", "Hans,Hant,Latn", "/System/Library/Fonts/Hiragino Sans GB.ttc"),
        ("STHeiti", "Hans,Hant,Latn", "/System/Library/Fonts/STHeiti Medium.ttc"),
        ("Songti SC", "Hans,Hant,Latn", "/System/Library/Fonts/Supplemental/Songti.ttc"),
        ("Kaiti SC", "Hans,Hant,Latn", "/System/Library/Fonts/Supplemental/Kaiti.ttc"),
    ),
    "win32": (
        ("Microsoft YaHei", "Hans,Hant,Latn", r"C:\Windows\Fonts\msyh.ttc"),
        ("SimHei", "Hans,Latn", r"C:\Windows\Fonts\simhei.ttf"),
        ("SimSun", "Hans,Latn", r"C:\Windows\Fonts\simsun.ttc"),
        ("KaiTi", "Hans,Latn", r"C:\Windows\Fonts\simkai.ttf"),
    ),
    "linux": (
        ("Noto Sans CJK SC", "Hans,Hant,Latn", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
        ("Noto Sans CJK SC", "Hans,Hant,Latn", "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc"),
        ("WenQuanYi Zen Hei", "Hans,Latn", "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
    ),
}


def resolve_tools_dir() -> Path:
    """Locate the built-in tools root: env override -> bundled version sibling -> dev cache."""
    override = os.environ.get("COBRUSH_BUILTIN_TOOLS_DIR", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    # Bundled runtime layout: versions/<ver>/app/src/viewer_server/builtin_tools.py -> versions/<ver>/tools
    bundled = REPO_ROOT.parent / "tools"
    if REPO_ROOT.name == "app" and bundled.is_dir():
        return bundled
    return REPO_ROOT / ".cache" / "builtin-tools"


def resolve_tool_dir(tool_id: str) -> Path:
    return resolve_tools_dir() / tool_id


def _locked_version(tool_id: str) -> str | None:
    if not LOCK_PATH.is_file():
        return None
    try:
        data = json.loads(LOCK_PATH.read_text(encoding="utf-8"))
        version = data.get("tools", {}).get(tool_id, {}).get("version")
        return str(version) if version else None
    except (OSError, ValueError):
        return None


def _synced_version(tools_dir: Path, tool_id: str) -> str | None:
    marker = tools_dir / SYNC_MARKER
    if not marker.is_file():
        return None
    try:
        data = json.loads(marker.read_text(encoding="utf-8"))
        version = data.get("tools", {}).get(tool_id, {}).get("version")
        return str(version) if version else None
    except (OSError, ValueError):
        return None


def photocraft_status() -> dict[str, object]:
    tools_dir = resolve_tools_dir()
    pc_dir = tools_dir / "photocraft"
    version = _synced_version(tools_dir, "photocraft") or _locked_version("photocraft") or "0.24.4"
    required = [
        pc_dir / "index.html",
        pc_dir / "app" / "photocraft-web.js",
        pc_dir / "app" / "parts.txt",
    ]
    missing = [str(p.relative_to(pc_dir)) for p in required if not p.is_file()]
    if (pc_dir / "snippets").is_dir() and not (pc_dir / "app" / "snippets").is_dir():
        missing.append("app/snippets")
    if missing:
        return {
            "ready": False,
            "version": version,
            "missing_reason": f"内置 PhotoCraft 资源未同步或缺失（{', '.join(missing)}）",
        }
    return {"ready": True, "version": version, "missing_reason": None}


def all_tools_status() -> dict[str, object]:
    return {"tools": {"photocraft": photocraft_status()}}


def _platform_key() -> str:
    if sys.platform == "darwin":
        return "darwin"
    if sys.platform == "win32":
        return "win32"
    return "linux"


@lru_cache(maxsize=1)
def discover_system_cjk_fonts() -> dict[str, SystemFontEntry]:
    """Probe a fixed OS font allowlist; keys are opaque IDs that never leak host paths."""
    found: dict[str, SystemFontEntry] = {}
    candidates = _OS_CJK_FONT_CANDIDATES.get(_platform_key(), ())
    index = 0
    for family, scripts, raw_path in candidates:
        path = Path(raw_path)
        suffix = path.suffix.lower()
        media_type = _MEDIA_BY_SUFFIX.get(suffix)
        if not media_type or not path.is_file():
            continue
        font_id = f"sys-{index}{suffix}"
        index += 1
        found[font_id] = SystemFontEntry(
            font_id=font_id,
            family=family,
            style="Regular",
            scripts=scripts,
            path=path,
            media_type=media_type,
        )
    return found


def build_photocraft_font_manifest() -> str:
    """Render PhotoCraft's `fonts/manifest.txt` combining OS CJK fonts and bundled fallback fonts."""
    lines: list[str] = [
        "# family | style | file (relative to /builtin-tools/photocraft/) | scripts",
    ]
    for entry in discover_system_cjk_fonts().values():
        lines.append(f"{entry.family} | {entry.style} | fonts/system/{entry.font_id} | {entry.scripts}")

    bundled_dir = resolve_tool_dir("photocraft") / "fonts" / "bundled"
    meta_path = bundled_dir / "manifest.json"
    if meta_path.is_file():
        try:
            items = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            items = []
        for item in items:
            filename = str(item.get("filename") or "")
            if not filename or "/" in filename or "\\" in filename or ".." in filename:
                continue
            if not (bundled_dir / filename).is_file():
                continue
            family = str(item.get("family") or "Noto Sans CJK SC")
            style = str(item.get("style") or "Regular")
            scripts = str(item.get("scripts") or "Hans,Latn")
            lines.append(f"{family} | {style} | fonts/bundled/{filename} | {scripts}")
    return "\n".join(lines) + "\n"
