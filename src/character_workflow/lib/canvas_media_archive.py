"""画布多选「下载 N 个文件」：把同一项目里选中的媒体版本打成一个 zip。

只读该项目 `content_versions` 里登记过的媒体版本，路径校验与单文件下载同一条
（`_resolve_canvas_media_version`）。未知或不可下载的 id 整批拒绝，不静默跳过。

两步下载：POST 建包拿一次性 token，浏览器再用 a[href] GET 原生下载，整包不进页面内存。
token 只在本进程内存里，短时有效、取一次即作废，文件发完即删。
"""

from __future__ import annotations

import os
import re
import secrets
import shutil
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from character_workflow.lib.canvas_projects import (
    _resolve_canvas_media_version,
    canvas_media_response_metadata,
    read_canvas_document,
    read_canvas_project,
)
from character_workflow.lib.schemas import CanvasMediaVersion
from character_workflow.lib.team_library_share import _media_filename

MAX_ARCHIVE_VERSIONS = 200
MAX_ARCHIVE_BYTES = 4 * 1024 ** 3
# 临时目录在打包后至少还要剩这么多，不把系统盘写满。
TEMP_FREE_MARGIN_BYTES = 1024 ** 3
ARCHIVE_TOKEN_TTL_SECONDS = 10 * 60
_TITLE_MAX_CHARS = 60
_UNSAFE_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_TEMP_PREFIX = "cobrush-canvas-archive-"


class CanvasArchiveRequestError(ValueError):
    """请求里的版本不能打包（未知 id、文本版本、超出上限）。"""


class CanvasArchiveTooLarge(ValueError):
    """源文件合计超过上限，或临时目录空间不够。"""


class CanvasArchiveMissingFile(FileNotFoundError):
    """登记过的版本在磁盘上找不到文件。"""


@dataclass(frozen=True)
class _PreparedArchive:
    project_id: str
    path: Path
    filename: str
    expires_at: float


_archives: dict[str, _PreparedArchive] = {}
_archives_lock = threading.Lock()


def _stem(title: str) -> str:
    cleaned = _UNSAFE_CHARS.sub("-", title).strip(" .")
    return cleaned[:_TITLE_MAX_CHARS].rstrip(" .")


def _unique(name: str, used: set[str]) -> str:
    candidate = name
    suffix = Path(name).suffix
    stem = name[: len(name) - len(suffix)] if suffix else name
    number = 1
    while candidate.casefold() in used:
        number += 1
        candidate = _media_filename(f"{stem} ({number}){suffix}")
    used.add(candidate.casefold())
    return candidate


def _archive_entries(project_id: str, version_ids: list[str]) -> list[tuple[Path, str]]:
    ordered = list(dict.fromkeys(version_ids))
    if not ordered:
        raise CanvasArchiveRequestError("没有要下载的文件")
    if len(ordered) > MAX_ARCHIVE_VERSIONS:
        raise CanvasArchiveRequestError(f"一次最多下载 {MAX_ARCHIVE_VERSIONS} 个文件")
    document = read_canvas_document(project_id)
    unknown = [
        version_id for version_id in ordered
        if not isinstance(document.content_versions.get(version_id), CanvasMediaVersion)
    ]
    if unknown:
        raise CanvasArchiveRequestError(f"这些版本不在本项目里或不可下载：{', '.join(unknown[:5])}")

    titles: dict[str, str] = {}
    for node in document.nodes:
        version_id = getattr(node.data, "current_version_id", None)
        if isinstance(version_id, str):
            titles.setdefault(version_id, node.title)

    entries: list[tuple[Path, str]] = []
    used: set[str] = set()
    for version_id in ordered:
        version = document.content_versions[version_id]
        assert isinstance(version, CanvasMediaVersion)
        title = titles.get(version_id, version_id)
        canvas_media_response_metadata(version)
        try:
            path, _version = _resolve_canvas_media_version(project_id, version)
        except FileNotFoundError as error:
            raise CanvasArchiveMissingFile(f"找不到「{title}」的原文件") from error
        suffix = Path(version.path).suffix.lower()
        entries.append((path, _unique(_media_filename(f"{_stem(title) or 'media'}{suffix}"), used)))
    return entries


def _check_space(entries: list[tuple[Path, str]]) -> None:
    total = sum(path.stat().st_size for path, _name in entries)
    if total > MAX_ARCHIVE_BYTES:
        raise CanvasArchiveTooLarge(
            f"选中的文件合计 {total / 1024 ** 3:.1f} GB，超过单次打包上限 "
            f"{MAX_ARCHIVE_BYTES // 1024 ** 3} GB，请分批下载"
        )
    if shutil.disk_usage(tempfile.gettempdir()).free < total + TEMP_FREE_MARGIN_BYTES:
        raise CanvasArchiveTooLarge("磁盘剩余空间不足，无法打包，请清理后重试或分批下载")


def _discard(prepared: _PreparedArchive) -> None:
    prepared.path.unlink(missing_ok=True)


def _sweep_expired(now: float) -> None:
    with _archives_lock:
        expired = [token for token, item in _archives.items() if item.expires_at <= now]
        stale = [_archives.pop(token) for token in expired]
    for item in stale:
        _discard(item)


def prepare_canvas_media_archive(project_id: str, version_ids: list[str]) -> str:
    """校验、打包，返回一次性下载 token。"""
    _sweep_expired(time.time())
    project = read_canvas_project(project_id)
    entries = _archive_entries(project_id, version_ids)
    _check_space(entries)

    from zipfile import ZipFile

    descriptor, raw_path = tempfile.mkstemp(prefix=_TEMP_PREFIX, suffix=".zip")
    path = Path(raw_path)
    try:
        with os.fdopen(descriptor, "wb") as archive, ZipFile(archive, "w") as zipped:
            for source, name in entries:
                zipped.write(source, name)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    token = secrets.token_urlsafe(24)
    filename = _media_filename(f"{_stem(project.name) or 'canvas'}-{len(entries)}项.zip")
    with _archives_lock:
        _archives[token] = _PreparedArchive(
            project_id, path, filename, time.time() + ARCHIVE_TOKEN_TTL_SECONDS,
        )
    return token


def take_canvas_media_archive(project_id: str, token: str) -> tuple[Path, str]:
    """取走 token 对应的 zip（单次有效）；调用方发完后删除文件。过期 / 不存在 / 项目不符抛 LookupError。"""
    now = time.time()
    _sweep_expired(now)
    with _archives_lock:
        prepared = _archives.get(token)
        if prepared is None or prepared.project_id != project_id:
            raise LookupError(token)
        del _archives[token]
    if not prepared.path.is_file():
        raise LookupError(token)
    return prepared.path, prepared.filename
