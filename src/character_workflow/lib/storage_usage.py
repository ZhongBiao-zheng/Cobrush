"""设置 → 存储：数据目录的磁盘占用，以及清理能按需重新生成的缓存。

可清理的只有白名单（`CACHE_DIRS` 与各团队库的 `thumbs/`）：这几类缩略图读时先查文件是否存在、
缺了就重新生成。`*-pending.webp` 是协作暂存原件的预览（collab_pending_media.py），删了不会重建，排除。
服务运行中清理：只删文件、不删目录（并发生成在 mkdir 之后写临时文件），跳过最近 10 秒内写过的文件
（正在生成的临时文件、刚交给响应还没打开的缩略图）。
"""
from __future__ import annotations

import os
import shutil
import time
from pathlib import Path

from character_workflow.lib import data_root

CACHE_DIRS = (
    (".runtime", "canvas-thumbnails"),
    (".runtime", "history-thumbnails"),
    (".runtime", "library-thumbnails"),
)
_TEAM_THUMBS = (".runtime", "team-libraries")  # <library_id>/thumbs/
_KEEP_SUFFIX = "-pending.webp"
_RECENT_SECONDS = 10

# 分类按路径前缀认；没认出来的都算「其他」。
CATEGORIES: tuple[tuple[str, tuple[tuple[str, ...], ...]], ...] = (
    ("canvases", (("canvases",),)),
    ("studio", (("studio",), ("studio-agent",))),
    ("library", (("library",), ("creation-assets",), ("project-references",))),
    ("uploads", ((".runtime", "uploads"),)),
    ("trash", ((".runtime", "trash"),)),
    ("models", ((".config", "models"),)),
)


def _size(path: Path) -> int:
    """目录树的字节数；不跟随链接，读不到的条目跳过（统计是参考，不报错）。"""
    total = 0
    stack = [path]
    while stack:
        current = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_dir(follow_symlinks=False):
                    stack.append(Path(entry.path))
                elif entry.is_file(follow_symlinks=False):
                    total += entry.stat(follow_symlinks=False).st_size
            except OSError:
                continue
    return total


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _cache_dirs(root: Path) -> list[Path]:
    dirs = [root.joinpath(*parts) for parts in CACHE_DIRS]
    try:
        libraries = sorted(root.joinpath(*_TEAM_THUMBS).iterdir())
    except OSError:
        libraries = []
    return dirs + [library / "thumbs" for library in libraries if library.is_dir()]


def _cache_files(root: Path):
    for base in _cache_dirs(root):
        for current, _dirs, files in os.walk(base):
            for name in files:
                if not name.endswith(_KEEP_SUFFIX):
                    yield Path(current) / name


def usage() -> dict:
    root = data_root.resolve_data_root()
    total = _size(root)
    categories = [{"id": category, "bytes": sum(_size(root.joinpath(*parts)) for parts in prefixes)}
                  for category, prefixes in CATEGORIES]
    categories.append({"id": "cache", "bytes": sum(_file_size(path) for path in _cache_files(root))})
    # 剩下的（任务记录、配置、运行环境、缓存目录里不清的 pending 预览……）算「其他」，各项相加等于总量。
    categories.append({"id": "other", "bytes": max(0, total - sum(item["bytes"] for item in categories))})
    try:
        free = shutil.disk_usage(root).free
    except OSError:
        free = None
    return {"data_root": str(root), "total_bytes": total, "categories": categories, "free_bytes": free}


def clear_cache() -> int:
    """删白名单里的缓存文件，返回释放的字节数。删不掉的（Windows 上正被读取）跳过。"""
    root = data_root.resolve_data_root()
    recent = time.time() - _RECENT_SECONDS
    freed = 0
    for path in list(_cache_files(root)):
        try:
            stat = path.stat()
            if stat.st_mtime > recent:
                continue
            path.unlink()
        except OSError:
            continue
        freed += stat.st_size
    return freed
