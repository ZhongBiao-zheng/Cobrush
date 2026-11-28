"""画布多选「下载 N 个文件」：把同一项目里选中的媒体版本打成一个 zip。

只读该项目 `content_versions` 里登记过的媒体版本，路径校验与单文件下载同一条
（`_resolve_canvas_media_version`）。未知或不可下载的 id 整批拒绝，不静默跳过。
"""

from __future__ import annotations

import re
import tempfile
from pathlib import Path
from typing import IO

from character_workflow.lib.canvas_projects import (
    _resolve_canvas_media_version,
    canvas_media_response_metadata,
    read_canvas_document,
    read_canvas_project,
)
from character_workflow.lib.schemas import CanvasMediaVersion
from character_workflow.lib.team_library_share import _media_filename

MAX_ARCHIVE_VERSIONS = 200
_TITLE_MAX_CHARS = 60
_UNSAFE_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


class CanvasArchiveRequestError(ValueError):
    """请求里的版本不能打包（未知 id、文本版本、超出上限）。"""


class CanvasArchiveMissingFile(FileNotFoundError):
    """登记过的版本在磁盘上找不到文件。"""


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


def build_canvas_media_archive(project_id: str, version_ids: list[str]) -> tuple[IO[bytes], str]:
    """返回 (已写好并回到开头的临时 zip, 下载文件名)。调用方负责关闭文件。"""
    ordered = list(dict.fromkeys(version_ids))
    if not ordered:
        raise CanvasArchiveRequestError("没有要下载的文件")
    if len(ordered) > MAX_ARCHIVE_VERSIONS:
        raise CanvasArchiveRequestError(f"一次最多下载 {MAX_ARCHIVE_VERSIONS} 个文件")
    project = read_canvas_project(project_id)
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

    from zipfile import ZipFile

    archive = tempfile.TemporaryFile()
    try:
        with ZipFile(archive, "w") as zipped:
            for path, name in entries:
                zipped.write(path, name)
        archive.seek(0)
    except BaseException:
        archive.close()
        raise
    return archive, _media_filename(f"{_stem(project.name) or 'canvas'}-{len(entries)}项.zip")
