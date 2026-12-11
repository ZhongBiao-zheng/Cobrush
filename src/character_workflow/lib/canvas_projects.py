"""User-created canvas projects: filesystem truth, validation, and media ownership."""
from __future__ import annotations

import json
import hashlib
import os
import re
import secrets
import threading
from collections.abc import Callable, Collection, Iterable
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path

from pydantic import ValidationError

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_bytes, atomic_write_json, read_text_with_retry
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.jobs import canvas_output_job_signature, list_jobs, read_canvas_output_job
from character_workflow.lib.media_probe import mp4_duration_ms, mp4_track_dimensions
from character_workflow.lib.schemas import (
    CanvasNode,
    CanvasAudioNode,
    CanvasDocument,
    CanvasImageNode,
    CanvasImageEditNode,
    CanvasMediaVersion,
    CanvasProject,
    CanvasProjectCover,
    CanvasProjectSummary,
    CanvasUploadOrigin,
    CanvasVideoNode,
    JobParams,
    JobStatus,
    canvas_allowed_draft_params,
)


_PROJECT_ID = re.compile(r"^canvas-[a-z0-9-]{8,64}$")
_MEDIA_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
    ".opus": "audio/ogg",
    ".pcm": "audio/pcm",
}


class CanvasMediaReplaceError(Exception):
    """Expected, user-facing rejection from the media replacement command."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class CanvasDocumentError(ValueError):
    """预期内的、给画师看的拒绝：提交上来的画布内容不合规。

    继承 `ValueError` 是刻意的：库里和路由里已有多处 `except ValueError`（项目列表扫描靠它跳过
    坏项目），继承下来行为一律不变，只是 detail 从英文断言变成中文 `{code, message}`——
    与同批路径的 `CanvasRunCommandError` / `CanvasMediaReplaceError` 一个形状。
    """

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class CanvasStorageError(CanvasDocumentError):
    """画布存档文件本身不见了或坏了 —— 服务端数据完整性故障。

    单独分出来只为一件事：它**不能**被翻成 409。409 的含义是「资源被别处改过了，刷新后重试」，
    而对着一个不存在的 canvas.json 重试永远不会成功；前端的 409 文案正好写着「刷新后重试」，
    画师会照着刷一整天。这类一律 500，让人去看服务端日志和数据目录。
    """


# 上传 / 导入的媒体类型与大小上限：Web 路由与 canvas_* 工具共用同一份。
IMAGE_UPLOAD_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp"})
VIDEO_UPLOAD_EXTS = frozenset({".mp4", ".webm", ".mov"})
AUDIO_UPLOAD_EXTS = frozenset({".mp3", ".wav", ".m4a", ".aac"})
IMAGE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024  # 50 MiB — stills
MEDIA_UPLOAD_MAX_BYTES = 100 * 1024 * 1024  # 100MB — video/audio reference assets


def upload_max_bytes(ext: str) -> int:
    return IMAGE_UPLOAD_MAX_BYTES if ext in IMAGE_UPLOAD_EXTS else MEDIA_UPLOAD_MAX_BYTES


_ISO_BMFF_TOP_BOXES = {b"ftyp", b"styp", b"moov", b"mdat", b"free", b"skip", b"wide", b"pnot", b"uuid"}


def _iso_bmff_major_brand(body: bytes) -> bytes | None:
    """走顶层 box 找 ftyp；找不到 ftyp 但开头就是合法顶层 box 也算 ISO BMFF（返回空品牌）。

    有些导出（飞书 / 微信转存、部分剪辑软件）在 ftyp 前放 free / wide / mdat，
    只看偏移 4 会把真 mp4 判成「内容与扩展名不一致」。"""
    if len(body) < 8 or body[4:8] not in _ISO_BMFF_TOP_BOXES:
        return None
    offset = 0
    for _ in range(16):
        if offset + 8 > len(body):
            break
        size = int.from_bytes(body[offset:offset + 4], "big")
        box = body[offset + 4:offset + 8]
        if box == b"ftyp":
            return body[offset + 8:offset + 12]
        if size == 1 and offset + 16 <= len(body):
            size = int.from_bytes(body[offset + 8:offset + 16], "big")
        if size < 8:
            break
        offset += size
    return b""


def _sniff_media_mime(body: bytes) -> str | None:
    if body.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if body.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if body.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(body) >= 12 and body.startswith(b"RIFF") and body[8:12] == b"WEBP":
        return "image/webp"
    if len(body) >= 12 and body.startswith(b"RIFF") and body[8:12] == b"WAVE":
        return "audio/wav"
    if body.startswith(b"\x1aE\xdf\xa3") and b"webm" in body[:4096].lower():
        return "video/webm"
    if body.startswith(b"ID3") or (
        len(body) >= 2 and body[0] == 0xFF and body[1] & 0xE0 == 0xE0 and body[1] & 0x06
    ):
        return "audio/mpeg"
    if len(body) >= 2 and body[0] == 0xFF and body[1] & 0xF6 == 0xF0:
        return "audio/aac"
    if body.startswith(b"OggS"):
        return "audio/ogg"
    if body.startswith(b"fLaC"):
        return "audio/flac"
    major_brand = _iso_bmff_major_brand(body)
    if major_brand is not None:
        has_video_track = b"vide" in body
        has_audio_track = b"soun" in body
        if has_video_track or not has_audio_track:
            # 没有任何 hdlr（如 moov 缺失的残片）按容器默认当视频，交给播放器判。
            return "video/quicktime" if major_brand == b"qt  " else "video/mp4"
        return "audio/mp4"
    return None


# 同一个 ISO BMFF 容器既可能叫 .mp4 也可能叫 .mov（品牌 qt 与 isom/mp42 互换很常见），
# 两个扩展名互相认；其余扩展名只认自己的 MIME。
_ACCEPTED_MIMES = {
    ext: {mime} for ext, mime in _MEDIA_MIME.items()
} | {
    ".mp4": {"video/mp4", "video/quicktime"},
    ".mov": {"video/mp4", "video/quicktime"},
}
_IMAGE_EXT_BY_MIME = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def canvas_projects_root() -> Path:
    return data_root.canvases_dir()


def _project_dir_unchecked(project_id: str) -> Path:
    if not _PROJECT_ID.fullmatch(project_id):
        raise KeyError(project_id)
    if re.fullmatch(r"canvas-collab-[a-f0-9]{24}", project_id):
        root = (data_root.runtime_dir() / "collab-staging").resolve()
    else:
        root = canvas_projects_root().resolve()
    target = (root / project_id).resolve()
    if target.parent != root:
        raise KeyError(project_id)
    return target


def canvas_project_dir(project_id: str) -> Path:
    target = _project_dir_unchecked(project_id)
    if not (target / "project.json").is_file():
        raise KeyError(project_id)
    return target


def _project_path(project_id: str) -> Path:
    return canvas_project_dir(project_id) / "project.json"


def _document_path(project_id: str) -> Path:
    return canvas_project_dir(project_id) / "canvas.json"


def canvas_project_lock_path(project_id: str) -> Path:
    """画布项目的自动保存锁。**不能放进项目目录里。**

    `file_lock` 在整个临界区里一直持着这个文件的句柄，而 `delete_canvas_project` 要在同一个
    临界区里把项目目录整体 rename 到删除事务目录下。Windows 不允许 rename 一个内部还有打开
    句柄的目录：锁文件放在项目目录里，删项目就是 PermissionError WinError 5。POSIX 上 rename
    带着打开的文件一起走，没事——所以这个 bug 只有 Windows 会犯，而删项目路由在此之前没有
    任何测试覆盖。放 `.runtime/locks/` 下，与 `canvas_agent_sessions_lock_path` 一致。

    这个路径原来在四个模块里各写了一份（canvas_projects / canvas_packages /
    canvas_media_operations / canvas_runs），跨进程互斥全靠四份拷贝恰好一致；现在只有这一处。
    """
    canvas_project_dir(project_id)  # 只为校验 project_id 与项目存在，与 agent sessions 锁同款
    return data_root.runtime_dir() / "locks" / f"canvas-project-{project_id}.lock"


def create_canvas_project(name: str) -> CanvasProject:
    root = canvas_projects_root()
    root.mkdir(parents=True, exist_ok=True)
    for _attempt in range(10):
        project_id = f"canvas-{secrets.token_hex(6)}"
        target = root / project_id
        try:
            target.mkdir()
            break
        except FileExistsError:
            continue
    else:  # pragma: no cover - cryptographic collision guard
        raise RuntimeError("failed to allocate a unique canvas project id")

    timestamp = _now()
    project = CanvasProject(
        schema_version=2,
        project_id=project_id,
        name=name,
        created_at=timestamp,
        updated_at=timestamp,
    )
    document = CanvasDocument(project_id=project_id, revision=0, updated_at=timestamp)
    # project.json 是项目存在标记，最后写；中途失败的半成品目录不会被列表或读取识别。
    atomic_write_json(target / "canvas.json", document.model_dump(mode="json"))
    (target / "uploads").mkdir()
    (target / "outputs").mkdir()
    (target / "derived").mkdir()
    (target / "agent" / "sessions").mkdir(parents=True)
    atomic_write_json(target / "project.json", project.model_dump(mode="json"))
    return project


def read_canvas_project(project_id: str) -> CanvasProject:
    return CanvasProject.model_validate_json(read_text_with_retry(_project_path(project_id)))


def rename_canvas_project(project_id: str, name: str) -> CanvasProject:
    with file_lock(canvas_project_lock_path(project_id)):
        project = read_canvas_project(project_id)
        updated = project.model_copy(update={"name": name, "updated_at": _now()})
        atomic_write_json(_project_path(project_id), updated.model_dump(mode="json"))
        return updated


def _read_canvas_document_unlocked(project_id: str) -> CanvasDocument:
    path = _document_path(project_id)
    if not path.exists():
        raise CanvasStorageError(
            "canvas_document_missing",
            "这个画布的存档文件（canvas.json）不见了，服务端读不出内容。"
            "请检查数据目录后再打开——反复刷新不会让它回来。",
        )
    document = CanvasDocument.model_validate_json(path.read_text(encoding="utf-8"))
    if document.project_id != project_id:
        raise CanvasStorageError(
            "canvas_document_project_mismatch",
            "这个画布的存档文件记着另一个项目的 ID，服务端拒绝按当前项目读取。请检查数据目录。",
        )
    return document


def _recover_canvas_transactions_unlocked(project_id: str) -> None:
    from character_workflow.lib.canvas_runs import recover_canvas_transactions_unlocked
    from character_workflow.lib.canvas_media_operations import (
        recover_canvas_media_operations_unlocked,
    )

    recover_canvas_transactions_unlocked(project_id)
    recover_canvas_media_operations_unlocked(project_id)


def read_canvas_document(project_id: str) -> CanvasDocument:
    with file_lock(canvas_project_lock_path(project_id)):
        _recover_canvas_transactions_unlocked(project_id)
        return _read_canvas_document_unlocked(project_id)


def _write_canvas_document_unlocked(
    project_id: str,
    document: CanvasDocument,
    *,
    timestamp: str | None = None,
    current: CanvasDocument | None = None,
    before_write: Callable[[], None] | None = None,
    replay: bool = False,
) -> None:
    """Caller holds the project lock. Check before publishing a journal, job or referenced bytes."""
    from character_workflow.lib.canvas_locks import _read_locks_unlocked, assert_locked_nodes_preserved

    if not replay:
        direct = _read_locks_unlocked(project_id).node_ids
        if direct:
            if current is None:
                current = _read_canvas_document_unlocked(project_id)
            assert_locked_nodes_preserved(current, document, direct)
    if before_write:
        before_write()
    if timestamp is not None:
        project = read_canvas_project(project_id).model_copy(update={"updated_at": timestamp})
        atomic_write_json(_project_path(project_id), project.model_dump(mode="json"))
    atomic_write_json(_document_path(project_id), document.model_dump(mode="json"))
    invalidate_canvas_media_cache(project_id)
    from character_workflow.lib import history_index
    history_index.mark_canvas_dirty(project_id)


def _draft_sanitized_nodes(nodes: list[CanvasNode]) -> list[CanvasNode]:
    """Strip params no browser may submit from every Draft on the submitted document.

    第二道闸。第一道在 canvas_runs._normalized_params（冻结 Snapshot 时）。两道都要：写入侧保证
    磁盘上不留服务端独占字段，冻结侧保证即使磁盘上有历史残留也进不了 job.params。
    """
    sanitized: list[CanvasNode] = []
    for node in nodes:
        data = node.data
        for field in ("generation_draft", "draft"):
            draft = getattr(data, field, None)
            if draft is None:
                continue
            fields = canvas_allowed_draft_params(draft.mode, draft.params)
            if draft.mode == "audio":
                from character_workflow.lib.audio_caps import AUDIO_CAPS
                valid_tasks = {t for caps in AUDIO_CAPS.values() for t in caps.tasks}
                valid_langs = {lang for caps in AUDIO_CAPS.values() for lang in caps.dub_languages}
                if fields.get("audio_task") not in valid_tasks:
                    fields.pop("audio_task", None)
                if fields.get("dub_language") not in valid_langs:
                    fields.pop("dub_language", None)
            allowed = JobParams(**fields)
            data = data.model_copy(update={field: draft.model_copy(update={"params": allowed})})
        sanitized.append(node if data is node.data else node.model_copy(update={"data": data}))
    return sanitized


def _normalized_web_document(
    current: CanvasDocument,
    submitted: CanvasDocument,
    timestamp: str,
    direct_ids: Collection[str] = (),
) -> CanvasDocument:
    if submitted.project_id != current.project_id:
        raise CanvasDocumentError(
            "canvas_document_project_mismatch",
            "提交的画布内容属于另一个项目，没有保存。",
        )
    if submitted.revision != current.revision:
        raise RuntimeError(f"revision_conflict:{current.revision}")

    if direct_ids:
        from character_workflow.lib.canvas_locks import assert_locked_nodes_preserved
        assert_locked_nodes_preserved(current, submitted, direct_ids)

    previous_nodes = {node.id: node for node in current.nodes}
    submitted_ids = {node.id for node in submitted.nodes}
    edit_node_ids = {node.id for node in [*current.nodes, *submitted.nodes]
                     if isinstance(node, CanvasImageEditNode)}
    edit_result_ids = {edge.target_node_id for edge in [*current.connections, *submitted.connections]
                       if edge.role == "material" and edge.source_node_id in edit_node_ids}
    edit_runs = None

    def runs_for(node_id):
        nonlocal edit_runs
        if edit_runs is None:
            edit_runs = {}
            for job in list_jobs():
                if (job.canvas_project_id != current.project_id or not job.canvas_run
                        or not job.params.image_edit):
                    continue
                context = job.canvas_run
                for owner_id in (context.snapshot.surface_node_id, context.result_node_id):
                    edit_runs.setdefault(owner_id, []).append(job)
        return edit_runs.get(node_id, [])

    ended_runs = None

    def run_ended_on(run_id, node_id):
        """这个 Run 确实以该节点为结果、且已经结束。查不到的 run id 交给下面的校验。"""
        nonlocal ended_runs
        if ended_runs is None:
            ended_runs = {
                (job.canvas_run.run_id, job.canvas_run.result_node_id)
                for job in list_jobs()
                if job.canvas_project_id == current.project_id and job.canvas_run
                and job.status not in {JobStatus.PENDING, JobStatus.PENDING_CONFIRM}
            }
        return (run_id, node_id) in ended_runs

    nodes = []
    for node in submitted.nodes:
        previous = previous_nodes.get(node.id)
        # 图片节点挂着已结束的 Run 是残留：前端合并漏掉终态时会把旧值存回来，结果组成员就一直
        # 被当成「重新生成中」收起。提交的和已存下的都在这里清掉。
        if (isinstance(node, CanvasImageNode) and node.data.active_run_id is not None
                and run_ended_on(node.data.active_run_id, node.id)):
            node = node.model_copy(update={"data": node.data.model_copy(update={"active_run_id": None})})
        submitted_run = getattr(node.data, "active_run_id", None)
        previous_run = getattr(previous.data, "active_run_id", None) if previous else None
        if (isinstance(previous, CanvasImageNode) and previous_run is not None
                and run_ended_on(previous_run, node.id)):
            previous_run = None
        # The Job is authoritative after a node was deleted and restored by undo. Restore
        # only its real pending Run; a stale terminal Run from undo never becomes active.
        related_runs = runs_for(node.id) if (
            previous is None or submitted_run != previous_run or previous.type != node.type
        ) else []
        if related_runs and any(job.canvas_run.result_node_id == node.id for job in related_runs):
            if not isinstance(node, CanvasImageNode):
                raise CanvasDocumentError("canvas_run_server_owned", "运行节点不能更换类型")
        if node.id in edit_result_ids and submitted_run != previous_run and not related_runs:
            raise CanvasDocumentError("canvas_run_server_owned", "运行状态只能由服务端更新")
        if related_runs and previous is None:
            known_runs = {job.canvas_run.run_id for job in related_runs}
            if submitted_run is not None and submitted_run not in known_runs:
                raise CanvasDocumentError("canvas_run_server_owned", "运行状态只能由服务端更新")
            pending = [job for job in related_runs if job.status == JobStatus.PENDING]
            restored_run = pending[-1].canvas_run.run_id if pending else None
            if not hasattr(node.data, "active_run_id"):
                raise CanvasDocumentError("canvas_run_server_owned", "运行节点不能更换类型")
            restored_data = {"active_run_id": restored_run}
            result_runs = [job for job in related_runs if job.canvas_run.result_node_id == node.id]
            if result_runs:
                if not isinstance(node, CanvasImageNode):
                    raise CanvasDocumentError("canvas_run_server_owned", "运行节点不能更换类型")
                if not node.data.current_version_id:
                    restored_versions = [candidate.version_id for job in result_runs
                                         for candidate in job.canvas_run.candidates
                                         if candidate.status == "succeeded"
                                         and candidate.version_id in current.content_versions]
                    if restored_versions:
                        restored_data["current_version_id"] = restored_versions[0]
            elif not isinstance(node, CanvasImageEditNode):
                raise CanvasDocumentError("canvas_run_server_owned", "运行节点不能更换类型")
            node = node.model_copy(update={"data": node.data.model_copy(update=restored_data)})
            submitted_run = restored_run
            if isinstance(node, CanvasImageEditNode) and any(
                job.canvas_run.snapshot.inputs
                and job.canvas_run.snapshot.inputs[0].version_id != node.data.source_version_id
                for job in related_runs
            ):
                raise CanvasDocumentError("canvas_edit_source_immutable", "编辑节点的源图版本不可更换")
        elif related_runs and submitted_run != previous_run:
            raise CanvasDocumentError("canvas_run_server_owned", "运行状态只能由服务端更新")
        if isinstance(node, CanvasImageEditNode):
            if (not related_runs or previous is not None) and submitted_run != previous_run:
                raise CanvasDocumentError("canvas_run_server_owned", "运行状态只能由服务端更新")
            if (isinstance(previous, CanvasImageEditNode)
                    and node.data.source_version_id != previous.data.source_version_id):
                raise CanvasDocumentError("canvas_edit_source_immutable", "编辑节点的源图版本不可更换")
            if isinstance(previous, CanvasImageEditNode) and node.data.source_node_id not in {
                None, previous.data.source_node_id,
            }:
                restored_source = next((n for n in submitted.nodes if n.id == node.data.source_node_id), None)
                # Restoring a deleted image node restores its identity, not its current
                # pixels: it may already show B while this edit still owns fixed version A.
                if (previous.data.source_node_id is not None
                        or not isinstance(restored_source, CanvasImageNode)):
                    raise CanvasDocumentError("canvas_edit_source_immutable", "编辑节点的源图关联不可更换")
            data = node.data.model_copy(update={
                "source_node_id": node.data.source_node_id if node.data.source_node_id in submitted_ids else None,
                "reference_node_id": node.data.reference_node_id if node.data.reference_node_id in submitted_ids else None,
            })
            node = node.model_copy(update={"data": data})
        elif isinstance(previous, CanvasImageEditNode):
            raise CanvasDocumentError("canvas_edit_type_immutable", "图片编辑节点不能更换类型")
        nodes.append(node)

    versions = dict(submitted.content_versions)
    for version_id, existing in current.content_versions.items():
        if versions.get(version_id) != existing:
            raise CanvasDocumentError(
                "canvas_version_immutable",
                "已存在的内容版本不可改动，这次保存动到了历史版本，没有保存。",
            )
    for version_id, candidate in list(versions.items()):
        if version_id in current.content_versions:
            continue
        if (candidate.kind != "text" or candidate.origin.kind != "user_edit"
                or candidate.frozen_generation is not None):
            raise CanvasDocumentError(
                "canvas_version_not_user_text",
                "保存只能新建手动编辑的文本版本；生成产物由服务端写入，没有保存。",
            )
        versions[version_id] = candidate.model_copy(
            update={
                "created_at": timestamp,
                "sha256": hashlib.sha256(candidate.text.encode("utf-8")).hexdigest(),
            }
        )

    normalized = submitted.model_copy(update={
        "revision": current.revision + 1,
        "updated_at": timestamp,
        "content_versions": versions,
        "nodes": _draft_sanitized_nodes(nodes),
    })
    # 只动了视口（滚轮 / 缩放 / fitView）不算改文档：revision 是并发版本号，浏览器空闲时
    # 每滚一下都 +1 会让 Agent 的 expected_revision 连续撞 DOCUMENT_CONFLICT。视口照样落盘。
    volatile = {"revision", "updated_at", "viewport"}
    if normalized.model_dump(exclude=volatile) == current.model_dump(exclude=volatile):
        return normalized.model_copy(update={
            "revision": current.revision, "updated_at": current.updated_at,
        })
    return normalized


def _check_new_plugin_connections(current: CanvasDocument, updated: CanvasDocument) -> None:
    # 延迟导入：插件规则依赖注册表，注册表不该在读文档的路径上被加载。
    from character_workflow.lib.canvas_plugin_rules import (
        PluginConnectionError, validate_new_plugin_connections,
    )
    try:
        validate_new_plugin_connections(current, updated)
    except PluginConnectionError as error:
        raise CanvasDocumentError(error.code, error.message) from None


def save_canvas_document(
    project_id: str,
    document: CanvasDocument,
    expected_revision: int,
) -> CanvasDocument:
    from character_workflow.lib.canvas_locks import _read_document_with_locks_unlocked
    with file_lock(canvas_project_lock_path(project_id)):
        current, locks = _read_document_with_locks_unlocked(project_id)
        return _save_canvas_document_unlocked(current, document, expected_revision, locks.node_ids)


def _save_canvas_document_unlocked(
    current: CanvasDocument, document: CanvasDocument, expected_revision: int, direct_ids: Collection[str],
) -> CanvasDocument:
    if expected_revision != document.revision:
        raise CanvasDocumentError(
            "canvas_if_match_mismatch",
            "If-Match 的 revision 和提交内容里的 revision 不一致，没有保存。",
        )
    timestamp = _now()
    updated = _normalized_web_document(current, document, timestamp, direct_ids)
    updated.sync_layer_materials()
    _check_new_plugin_connections(current, updated)
    _write_canvas_document_unlocked(current.project_id, updated, current=current, timestamp=timestamp)
    return updated


def canvas_output_dir(project_id: str, job_id: str) -> Path:
    target = canvas_project_dir(project_id) / "outputs" / job_id
    target.mkdir(parents=True, exist_ok=True)
    return target


def save_canvas_upload(
    project_id: str,
    raw_name: str,
    ext: str,
    body: bytes,
    media_kind: str,
    expected_revision: int,
    node_factory: Callable[[CanvasMediaVersion], CanvasNode] | None = None,
) -> tuple[CanvasMediaVersion, CanvasDocument, str]:
    """新建不可变 upload 版本；node_factory 给出时在同一把锁、同一次提交里顺带建引用节点。

    分两步（先存版本再另存节点）会在中间撞 revision 时留下孤儿版本且 version_id 传不回去，
    Agent 重读重试就重复导入同一文件。"""
    with file_lock(canvas_project_lock_path(project_id)):
        _recover_canvas_transactions_unlocked(project_id)
        current = _read_canvas_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        timestamp = _now()
        version, target = _new_upload_version(project_id, ext, body, media_kind, timestamp)
        nodes = current.nodes
        if node_factory is not None:
            nodes = [*nodes, node_factory(version)]
        updated = CanvasDocument.model_validate(current.model_copy(update={
            "revision": current.revision + 1,
            "updated_at": timestamp,
            "content_versions": {**current.content_versions, version.version_id: version},
            "nodes": nodes,
        }).model_dump(mode="json"))
        _commit_canvas_upload(project_id, updated, target, body, timestamp)
        return version, updated, _display_filename(raw_name)


def save_canvas_upload_batch(
    project_id: str,
    uploads: list[tuple[str, bytes, str]],
    expected_revision: int,
    nodes_factory: Callable[[list[CanvasMediaVersion]], list[CanvasNode]],
) -> tuple[list[CanvasMediaVersion], CanvasDocument]:
    """一次提交多份 upload 版本（ext, body, kind）和引用它们的节点：要么全部落盘，要么一份都不留。

    插件结果组用它：封面与成员分多次提交时，中间撞 revision 会留下半组。"""
    with file_lock(canvas_project_lock_path(project_id)):
        _recover_canvas_transactions_unlocked(project_id)
        current = _read_canvas_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        timestamp = _now()
        created = [_new_upload_version(project_id, ext, body, kind, timestamp) for ext, body, kind in uploads]
        versions = [version for version, _ in created]
        updated = CanvasDocument.model_validate(current.model_copy(update={
            "revision": current.revision + 1,
            "updated_at": timestamp,
            "content_versions": {**current.content_versions, **{version.version_id: version for version in versions}},
            "nodes": [*current.nodes, *nodes_factory(versions)],
        }).model_dump(mode="json"))
        updated.sync_layer_materials()
        targets = [target for _, target in created]

        def write_uploads() -> None:
            for target, (_, body, _) in zip(targets, uploads, strict=True):
                atomic_write_bytes(target, body)

        try:
            _write_canvas_document_unlocked(
                project_id, updated, current=current, timestamp=timestamp, before_write=write_uploads,
            )
        except BaseException:
            for target in targets:
                target.unlink(missing_ok=True)
            raise
        return versions, updated


def canvas_node_has_pending_run(document: CanvasDocument, node: CanvasNode) -> bool:
    run_id = node.data.active_run_id if node.type in {"image", "video", "audio", "text", "image_edit"} else None
    return bool(run_id) and any(
        job.canvas_project_id == document.project_id and job.canvas_run is not None
        and job.canvas_run.run_id == run_id
        and (job.status == JobStatus.PENDING
             or any(candidate.status == "pending" for candidate in job.canvas_run.candidates))
        for job in list_jobs()
    )


def replace_canvas_node_media(
    project_id: str,
    node_id: str,
    raw_name: str,
    ext: str,
    body: bytes,
    media_kind: str,
    expected_revision: int,
) -> tuple[CanvasMediaVersion, CanvasDocument, str]:
    """Create an immutable upload version and point one same-kind media node at it."""
    with file_lock(canvas_project_lock_path(project_id)):
        _recover_canvas_transactions_unlocked(project_id)
        current = _read_canvas_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")

        node = next((candidate for candidate in current.nodes if candidate.id == node_id), None)
        if not isinstance(node, (CanvasImageNode, CanvasVideoNode, CanvasAudioNode)):
            raise CanvasMediaReplaceError("canvas_media_node_missing", "找不到可替换的媒体节点。")
        version, updated = _replace_canvas_node_media_unlocked(current, node, ext, body, media_kind)
        return version, updated, _display_filename(raw_name)


def _replace_canvas_node_media_unlocked(
    current: CanvasDocument, node: CanvasImageNode | CanvasVideoNode | CanvasAudioNode,
    ext: str, body: bytes, media_kind: str,
    *, authorize: Callable[[], None] | None = None,
) -> tuple[CanvasMediaVersion, CanvasDocument]:
    project_id = current.project_id
    current_version_id = node.data.current_version_id
    if node.id in current.layer_material_node_ids() and canvas_node_has_pending_run(current, node):
        raise CanvasMediaReplaceError(
            "canvas_layer_material_busy", "这个图层素材正在生成，请稍后再试。",
        )
    current_version = (
        current.content_versions.get(current_version_id) if current_version_id else None
    )
    if current_version_id and not isinstance(current_version, CanvasMediaVersion):
        raise CanvasMediaReplaceError(
            "canvas_media_node_missing",
            "这个节点引用的媒体内容不存在。",
        )
    if (
        isinstance(current_version, CanvasMediaVersion)
        and current_version.kind != node.type
    ) or media_kind != node.type:
        raise CanvasMediaReplaceError(
            "canvas_media_replace_kind_mismatch",
            "上传文件必须与节点的媒体类型一致。",
        )

    timestamp = _now()
    try:
        version, target = _new_upload_version(
            project_id, ext, body, media_kind, timestamp
        )
    except ValueError as error:
        raise CanvasMediaReplaceError(
            "canvas_media_decode_failed",
            "文件内容与扩展名不匹配，或媒体格式无法识别。",
        ) from error

    data = node.data.model_copy(update={"current_version_id": version.version_id})
    if node.type == "image":
        data.annotation = None
    replaced_node = node.model_copy(update={"data": data})
    updated = current.model_copy(update={
        "revision": current.revision + 1,
        "updated_at": timestamp,
        "nodes": [replaced_node if candidate.id == node.id else candidate for candidate in current.nodes],
        "content_versions": {**current.content_versions, version.version_id: version},
    })
    if authorize is not None:
        authorize()
    _commit_canvas_upload(project_id, updated, target, body, timestamp)
    return version, updated


def _new_upload_version(
    project_id: str,
    ext: str,
    body: bytes,
    media_kind: str,
    timestamp: str,
    *, generated_pcm: bool = False, image_size: tuple[int, int] | None = None,
) -> tuple[CanvasMediaVersion, Path]:
    upload_id = secrets.token_hex(16)
    detected_mime = ("audio/pcm" if generated_pcm and media_kind == "audio" and ext == ".pcm" and body
                     else _sniff_media_mime(body))
    if media_kind == "image" and detected_mime in _IMAGE_EXT_BY_MIME:
        # 图片后缀和内容对不上很常见（微信下载的 .jpg 实际是 PNG / WebP），按内容落盘。
        ext = _IMAGE_EXT_BY_MIME[detected_mime]
    target = canvas_project_dir(project_id) / "uploads" / f"{upload_id}{ext}"
    if detected_mime is None or detected_mime not in _ACCEPTED_MIMES[ext]:
        detected = detected_mime or "未识别的格式"
        raise CanvasDocumentError(
            "canvas_upload_ext_mismatch",
            f"文件的实际内容（{detected}）和扩展名 {ext} 不一致，没有上传。",
        )
    width: int | None = None
    height: int | None = None
    duration_ms: int | None = None
    if media_kind == "image":
        width, height = image_size or _display_image_dimensions(body)
    elif media_kind == "video" and detected_mime in {"video/mp4", "video/quicktime"}:
        # 上传视频与出片视频同一条规则：有像素尺寸节点才能按真实比例占位，否则落默认横版。
        dimensions = mp4_track_dimensions(body)
        if dimensions:
            width, height = dimensions
        duration_ms = mp4_duration_ms(body)
    version = CanvasMediaVersion(
        version_id=f"version-{secrets.token_hex(12)}",
        created_at=timestamp,
        sha256=hashlib.sha256(body).hexdigest(),
        origin=CanvasUploadOrigin(kind="upload", upload_id=upload_id),
        kind=media_kind,
        path=target.relative_to(canvas_project_dir(project_id)).as_posix(),
        mime_type=detected_mime,
        bytes=len(body),
        width=width,
        height=height,
        duration_ms=duration_ms,
    )
    return version, target


def _commit_canvas_upload(
    project_id: str,
    document: CanvasDocument,
    target: Path,
    body: bytes,
    timestamp: str,
) -> None:
    """Commit upload bytes and metadata before the canvas document reference."""
    document.sync_layer_materials()
    try:
        _write_canvas_document_unlocked(
            project_id, document, timestamp=timestamp, before_write=lambda: atomic_write_bytes(target, body),
        )
    except BaseException:
        target.unlink(missing_ok=True)
        raise


def _display_image_dimensions(body: bytes) -> tuple[int, int]:
    """Read the browser-visible size, including EXIF rotations, without rewriting upload bytes."""
    from PIL import Image, UnidentifiedImageError
    try:
        with Image.open(BytesIO(body)) as image:
            width, height = image.size
            orientation = image.getexif().get(274, 1)
    except (OSError, UnidentifiedImageError, ValueError) as error:
        raise CanvasDocumentError(
            "canvas_image_decode_failed",
            "这个文件不是能识别的图片格式，或者图片已经损坏。",
        ) from error
    if orientation in {5, 6, 7, 8}:
        width, height = height, width
    if width <= 0 or height <= 0:
        raise CanvasDocumentError(
            "canvas_image_size_invalid",
            "读不出有效的图片尺寸（宽或高为 0）。",
        )
    return width, height


def _display_filename(raw_name: str) -> str:
    filename = raw_name.replace("\\", "/").rsplit("/", 1)[-1].strip() or "upload"
    if len(filename) <= 120:
        return filename
    suffix = Path(filename).suffix
    stem_limit = max(1, 120 - len(suffix))
    return f"{filename[:-len(suffix)][:stem_limit]}{suffix}" if suffix else filename[:120]


def _path_for_media(project_id: str, path: str) -> Path:
    raw = Path(path)
    project_dir = canvas_project_dir(project_id).resolve()
    if raw.is_absolute():
        raise PermissionError("canvas media path must be project-relative")
    target = (project_dir / raw).resolve()
    if not target.is_relative_to(project_dir):
        raise PermissionError("media path is outside this canvas project")
    return target


def _version_belongs_to_other_canvas(project_id: str, version_id: str) -> bool:
    root = canvas_projects_root()
    if not root.exists():
        return False
    for project_path in root.glob("*/project.json"):
        if project_path.parent.name == project_id:
            continue
        try:
            document = CanvasDocument.model_validate_json(
                (project_path.parent / "canvas.json").read_text(encoding="utf-8")
            )
        except (OSError, ValidationError, json.JSONDecodeError):
            continue
        if version_id in document.content_versions:
            return True
    return False


def _resolve_canvas_media_version(
    project_id: str,
    version: CanvasMediaVersion,
) -> tuple[Path, CanvasMediaVersion]:
    if version.kind == "text":
        raise FileNotFoundError(version.version_id)
    target = _path_for_media(project_id, version.path)
    project_dir = canvas_project_dir(project_id).resolve()
    uploads = (project_dir / "uploads").resolve()
    outputs = (project_dir / "outputs").resolve()
    derived = (project_dir / "derived").resolve()
    if target.is_relative_to(uploads):
        if not target.is_file():
            raise FileNotFoundError(version.version_id)
        return target, version
    if target.is_relative_to(derived) and version.origin.kind == "local_tool":
        if not target.is_file():
            raise FileNotFoundError(version.version_id)
        return target, version
    if not target.is_relative_to(outputs) or version.origin.kind not in {
        "job_output", "layer_decomposition",
    }:
        raise PermissionError("canvas media version has an invalid owned path")
    job = read_canvas_output_job(project_id, version.origin.job_id)
    normalized = [
        str((Path(item) if Path(item).is_absolute() else data_root.resolve_data_root() / item).resolve())
        for item in job.output_paths
    ]
    if version.origin.kind == "layer_decomposition":
        result = job.params.layer_decomposition_result
        index = version.origin.output_index
        metadata = None if result is None else next(
            (item for item in result.outputs if item.output_index == index), None,
        )
        if (
            metadata is None
            or metadata.z_index == 0
            or index >= len(normalized)
            or normalized[index] != str(target)
        ):
            raise PermissionError("layer media path does not match its decomposition output")
    elif str(target) not in normalized:
        raise PermissionError("media path is not registered on this canvas job")
    if not target.is_file():
        raise FileNotFoundError(version.version_id)
    return target, version


_MEDIA_RESOLVE_LOCK = threading.Lock()
# resolved project_dir -> (doc_mtime_ns, doc_size, doc_ino, {version_id: (path, version, job_sig)})
_MEDIA_RESOLVE_CACHE: dict[
    Path,
    tuple[int, int, int, dict[str, tuple[Path, CanvasMediaVersion, tuple[Path, int, int] | None]]],
] = {}
_MEDIA_RESOLVE_CACHE_MAX = 128


def invalidate_canvas_media_cache(project_id: str) -> None:
    """文档写盘或项目删除时立即清除该项目的媒体快查缓存。"""
    try:
        key = _project_dir_unchecked(project_id).resolve()
    except (ValueError, OSError):
        return
    with _MEDIA_RESOLVE_LOCK:
        _MEDIA_RESOLVE_CACHE.pop(key, None)


def _document_signature(path: Path) -> tuple[int, int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size, st.st_ino)


def resolve_canvas_media(project_id: str, version_id: str) -> tuple[Path, CanvasMediaVersion]:
    doc_path = _document_path(project_id)
    project_dir = doc_path.parent
    pre_sig = _document_signature(doc_path)
    if pre_sig is not None and not _has_pending_canvas_transactions(project_dir):
        with _MEDIA_RESOLVE_LOCK:
            entry = _MEDIA_RESOLVE_CACHE.get(project_dir)
            cached = entry[3].get(version_id) if entry is not None and entry[:3] == pre_sig else None
        if cached is not None:
            target, version, job_sig = cached
            job_valid = True
            if job_sig is not None:
                job_path, job_mtime_ns, job_size = job_sig
                try:
                    jst = job_path.stat()
                    job_valid = jst.st_mtime_ns == job_mtime_ns and jst.st_size == job_size
                except OSError:
                    job_valid = False
            if job_valid and target.is_file():
                return target, version

    document = read_canvas_document(project_id)
    version = document.content_versions.get(version_id)
    if version is None:
        if _version_belongs_to_other_canvas(project_id, version_id):
            raise PermissionError("canvas media version belongs to another project")
        raise FileNotFoundError(version_id)
    target, resolved_version = _resolve_canvas_media_version(project_id, version)

    post_sig = _document_signature(doc_path)
    if pre_sig is not None and post_sig == pre_sig:
        job_sig: tuple[Path, int, int] | None = None
        if resolved_version.origin.kind in {"job_output", "layer_decomposition"}:
            job_sig = canvas_output_job_signature(resolved_version.origin.job_id)
        if resolved_version.origin.kind not in {"job_output", "layer_decomposition"} or job_sig is not None:
            with _MEDIA_RESOLVE_LOCK:
                if len(_MEDIA_RESOLVE_CACHE) >= _MEDIA_RESOLVE_CACHE_MAX and project_dir not in _MEDIA_RESOLVE_CACHE:
                    _MEDIA_RESOLVE_CACHE.clear()
                existing = _MEDIA_RESOLVE_CACHE.get(project_dir)
                if existing is None or existing[:3] != post_sig:
                    _MEDIA_RESOLVE_CACHE[project_dir] = (*post_sig, {version_id: (target, resolved_version, job_sig)})
                else:
                    existing[3][version_id] = (target, resolved_version, job_sig)
    return target, resolved_version


def canvas_media_response_metadata(version: CanvasMediaVersion) -> tuple[str, str]:
    suffix = Path(version.path).suffix.lower()
    media_type = _MEDIA_MIME.get(suffix)
    if media_type is None or not media_type.startswith(f"{version.kind}/"):
        raise PermissionError("canvas media version has an invalid media type")
    stem = re.sub(r"[^a-zA-Z0-9._-]+", "-", version.version_id).strip(".-")[:96]
    return media_type, f"{stem or 'canvas-media'}{suffix}"


_CANVAS_LIST_CACHE_LOCK = threading.Lock()
# project_dir.resolve() -> (proj_mtime_ns, proj_size, CanvasProject)
_CANVAS_OPTION_CACHE: dict[Path, tuple[int, int, CanvasProject]] = {}
# project_dir.resolve() -> (proj_mtime_ns, proj_size, canvas_mtime_ns, canvas_size, cover_path, CanvasProjectSummary)
_CANVAS_SUMMARY_CACHE: dict[Path, tuple[int, int, int, int, Path | None, CanvasProjectSummary]] = {}
# project_dir.resolve() -> (canvas_mtime_ns, canvas_size, job_sigs, list[(project_id, job_id, node_id, target)])
_CANVAS_GALLERY_CACHE: dict[
    Path,
    tuple[int, int, tuple[tuple[Path, int, int], ...], list[tuple[str, str, str, Path]]],
] = {}


def _dir_has_entries(directory: Path) -> bool:
    try:
        with os.scandir(directory) as it:
            return next(it, None) is not None
    except OSError:
        return False


def _has_pending_canvas_transactions(project_dir: Path) -> bool:
    runtime = project_dir / ".runtime"
    if not runtime.is_dir():
        return False
    return (
        _dir_has_entries(runtime / "transactions")
        or _dir_has_entries(runtime / "media-operations")
    )


def _file_sig(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _cover_for_project_with_path(
    project_id: str,
    document: CanvasDocument,
) -> tuple[CanvasProjectCover | None, Path | None]:
    for node in reversed(document.nodes):
        # 打码的节点不当封面：封面是原图，不走节点上的模糊显示。
        if node.type != "image" or node.hidden or node.data.current_version_id is None:
            continue
        version = document.content_versions.get(node.data.current_version_id)
        if version is None or version.kind != "image":
            continue
        try:
            target, _version = _resolve_canvas_media_version(project_id, version)
        except (KeyError, OSError, PermissionError, ValueError):
            continue
        if target.is_file():
            return CanvasProjectCover(version_id=version.version_id), target
    return None, None


def _cover_for_project(
    project_id: str,
    document: CanvasDocument,
) -> CanvasProjectCover | None:
    cover, _ = _cover_for_project_with_path(project_id, document)
    return cover


def list_canvas_gallery_images() -> list[tuple[str, str, str, Path]]:
    """首页作品展示用：每张画布上「正在显示的生成图」，返回 (project_id, job_id, node_id, 文件)。
    node_id 给首页「打开所在位置」定位到节点。

    只取节点当前版本、来源是生成任务的图片：上传的参考图是素材不是作品，被换掉的候选和
    已删除的节点也不算。打码的节点不取，判据与项目封面一致。坏项目跳过，不拖垮首页。
    """
    root = canvas_projects_root()
    if not root.exists():
        return []
    jobs_dir = data_root.runtime_dir() / "jobs"
    images: list[tuple[str, str, str, Path]] = []
    for path in root.glob("*/project.json"):
        pdir = path.parent
        project_id = pdir.name
        canvas_path = pdir / "canvas.json"
        if not _has_pending_canvas_transactions(pdir):
            csig = _file_sig(canvas_path)
            if csig is not None:
                key = pdir.resolve()
                with _CANVAS_LIST_CACHE_LOCK:
                    cached = _CANVAS_GALLERY_CACHE.get(key)
                if cached is not None and cached[0] == csig[0] and cached[1] == csig[1]:
                    job_sigs, cached_rows = cached[2], cached[3]
                    if all(_file_sig(jp) == (jm, js) for jp, jm, js in job_sigs):
                        images.extend(row for row in cached_rows if row[3].is_file())
                        continue
        try:
            with file_lock(canvas_project_lock_path(project_id)):
                _recover_canvas_transactions_unlocked(project_id)
                document = _read_canvas_document_unlocked(project_id)
        except (OSError, RuntimeError, ValueError, ValidationError, json.JSONDecodeError, KeyError):
            continue
        seen: set[str] = set()
        proj_rows: list[tuple[str, str, str, Path]] = []
        job_sig_map: dict[Path, tuple[int, int]] = {}
        for node in document.nodes:
            version_id = node.data.current_version_id if node.type == "image" else None
            if node.hidden or version_id is None or version_id in seen:
                continue
            version = document.content_versions.get(version_id)
            if version is None or version.kind != "image" or version.origin.kind != "job_output":
                continue
            try:
                target, _version = _resolve_canvas_media_version(project_id, version)
            except (KeyError, OSError, PermissionError, ValueError):
                continue
            if target.is_file():
                seen.add(version_id)
                proj_rows.append((project_id, version.origin.job_id, node.id, target))
                jp = jobs_dir / f"{version.origin.job_id}.json"
                jsig = _file_sig(jp)
                if jsig is not None:
                    job_sig_map[jp] = jsig
        csig_after = _file_sig(canvas_path)
        if csig_after is not None:
            job_sigs_tuple = tuple((jp, sig[0], sig[1]) for jp, sig in job_sig_map.items())
            with _CANVAS_LIST_CACHE_LOCK:
                if len(_CANVAS_GALLERY_CACHE) > 256:
                    _CANVAS_GALLERY_CACHE.clear()
                _CANVAS_GALLERY_CACHE[pdir.resolve()] = (
                    csig_after[0], csig_after[1], job_sigs_tuple, proj_rows,
                )
        images.extend(proj_rows)
    return images


def canvas_hidden_media_paths(project_ids: Iterable[str] | None = None) -> set[str]:
    """返回画布里已遮盖内容（node.hidden）对应的媒体相对路径集合（相对 data_root）。

    覆盖单节点（图片 / 视频 / 音频）、图层栈与被遮盖的结果组封面及其成员，
    供 /api/history 列表、缩略图、下载与加入素材库统一过滤。
    """
    root = canvas_projects_root()
    if not root.exists():
        return set()
    base = data_root.resolve_data_root().resolve()
    if project_ids is None:
        targets = [p.parent.name for p in root.glob("*/project.json")]
    else:
        targets = [pid for pid in dict.fromkeys(project_ids) if pid]
    hidden_paths: set[str] = set()
    for project_id in targets:
        try:
            with file_lock(canvas_project_lock_path(project_id)):
                _recover_canvas_transactions_unlocked(project_id)
                document = _read_canvas_document_unlocked(project_id)
        except (OSError, RuntimeError, ValueError, ValidationError, json.JSONDecodeError, KeyError):
            continue
        nodes_by_id = {node.id: node for node in document.nodes}
        hidden_node_ids: set[str] = set()
        for node in document.nodes:
            if not node.hidden:
                continue
            hidden_node_ids.add(node.id)
            if node.type == "group":
                hidden_node_ids.update(node.data.member_node_ids)
            elif node.type == "image" and node.data.result_stack is not None:
                hidden_node_ids.update(node.data.result_stack.member_node_ids)
        if not hidden_node_ids:
            continue
        version_ids: set[str] = set()
        for node_id in hidden_node_ids:
            node = nodes_by_id.get(node_id)
            if node is None:
                continue
            if node.type in {"image", "video", "audio"} and node.data.current_version_id:
                version_ids.add(node.data.current_version_id)
            elif node.type == "layer_stack":
                if node.data.base_version_id:
                    version_ids.add(node.data.base_version_id)
                for layer in node.data.layers:
                    version_ids.add(layer.version_id)
        for version_id in version_ids:
            version = document.content_versions.get(version_id)
            if version is None or not isinstance(version, CanvasMediaVersion):
                continue
            try:
                target, _version = _resolve_canvas_media_version(project_id, version)
                rel = target.resolve().relative_to(base).as_posix()
            except (KeyError, OSError, PermissionError, ValueError):
                continue
            hidden_paths.add(rel)
    return hidden_paths


def list_canvas_projects() -> list[CanvasProjectSummary]:
    root = canvas_projects_root()
    if not root.exists():
        return []
    projects: list[CanvasProjectSummary] = []
    for path in root.glob("*/project.json"):
        pdir = path.parent
        project_id = pdir.name
        canvas_path = pdir / "canvas.json"
        if not _has_pending_canvas_transactions(pdir):
            psig = _file_sig(path)
            csig = _file_sig(canvas_path)
            if psig is not None and csig is not None:
                key = pdir.resolve()
                with _CANVAS_LIST_CACHE_LOCK:
                    cached = _CANVAS_SUMMARY_CACHE.get(key)
                if (
                    cached is not None
                    and cached[0] == psig[0]
                    and cached[1] == psig[1]
                    and cached[2] == csig[0]
                    and cached[3] == csig[1]
                    and (cached[4] is None or cached[4].is_file())
                ):
                    projects.append(cached[5])
                    continue
        try:
            with file_lock(canvas_project_lock_path(project_id)):
                _recover_canvas_transactions_unlocked(project_id)
                project = CanvasProject.model_validate_json(path.read_text(encoding="utf-8"))
                if project.project_id != project_id:
                    # 故意留英文裸 ValueError：这条不给用户看，它是下面那个 except 的
                    # 「跳过这个坏项目」信号，列表接口不能因为一个坏目录整体失败。
                    raise ValueError("canvas project_id does not match its directory")
                document = _read_canvas_document_unlocked(project_id)
                cover, cover_path = _cover_for_project_with_path(project_id, document)
                summary = CanvasProjectSummary(
                    **project.model_dump(),
                    cover=cover,
                    node_count=len(document.nodes),
                    connection_count=len(document.connections),
                )
                projects.append(summary)
                psig_after = _file_sig(path)
                csig_after = _file_sig(canvas_path)
                if psig_after is not None and csig_after is not None:
                    with _CANVAS_LIST_CACHE_LOCK:
                        if len(_CANVAS_SUMMARY_CACHE) > 256:
                            _CANVAS_SUMMARY_CACHE.clear()
                        _CANVAS_SUMMARY_CACHE[pdir.resolve()] = (
                            psig_after[0], psig_after[1], csig_after[0], csig_after[1],
                            cover_path, summary,
                        )
        except (OSError, RuntimeError, ValueError, ValidationError, json.JSONDecodeError, KeyError):
            continue
    return sorted(projects, key=lambda item: (item.updated_at, item.project_id), reverse=True)


def list_canvas_project_options() -> list[CanvasProject]:
    """List lightweight project switcher rows without parsing every canvas document."""
    root = canvas_projects_root()
    if not root.exists():
        return []
    projects: list[CanvasProject] = []
    for path in root.glob("*/project.json"):
        pdir = path.parent
        project_id = pdir.name
        if not _has_pending_canvas_transactions(pdir):
            psig = _file_sig(path)
            if psig is not None:
                key = pdir.resolve()
                with _CANVAS_LIST_CACHE_LOCK:
                    cached = _CANVAS_OPTION_CACHE.get(key)
                if cached is not None and cached[0] == psig[0] and cached[1] == psig[1]:
                    projects.append(cached[2])
                    continue
        try:
            with file_lock(canvas_project_lock_path(project_id)):
                _recover_canvas_transactions_unlocked(project_id)
                project = CanvasProject.model_validate_json(path.read_text(encoding="utf-8"))
                if project.project_id != project_id:
                    # 故意留英文裸 ValueError：这条不给用户看，它是下面那个 except 的
                    # 「跳过这个坏项目」信号，列表接口不能因为一个坏目录整体失败。
                    raise ValueError("canvas project_id does not match its directory")
                projects.append(project)
                psig_after = _file_sig(path)
                if psig_after is not None:
                    with _CANVAS_LIST_CACHE_LOCK:
                        if len(_CANVAS_OPTION_CACHE) > 256:
                            _CANVAS_OPTION_CACHE.clear()
                        _CANVAS_OPTION_CACHE[pdir.resolve()] = (psig_after[0], psig_after[1], project)
        except (OSError, RuntimeError, ValueError, ValidationError, json.JSONDecodeError, KeyError):
            continue
    return sorted(projects, key=lambda item: (item.updated_at, item.project_id), reverse=True)
