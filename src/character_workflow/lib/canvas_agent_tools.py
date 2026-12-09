"""canvas_* tool business layer: typed change sets over the same canvas library the Web uses.

ADR-0017 决定 4：画布是 server 持有、带修订号的活文档，Agent 只能经这里改，不能改文件。
授权覆盖全部画布，按 canvas_* 能力分级（canvas_generate 才能发起生成）。
"""
from __future__ import annotations

import base64
import hashlib
import logging
import mimetypes
import os
import re
import stat
import threading
import uuid
from contextvars import ContextVar
from datetime import datetime, timezone
from pathlib import Path
from collections.abc import Callable
from typing import Any

from pydantic import ValidationError

from character_workflow.lib import agent_permissions, data_root, plugin_server
from character_workflow.lib.canvas_locks import (
    _read_document_with_locks_unlocked, effective_locked_node_ids,
    read_document_with_locks,
)
from character_workflow.lib.canvas_projects import (
    AUDIO_UPLOAD_EXTS, IMAGE_UPLOAD_EXTS, VIDEO_UPLOAD_EXTS, CanvasDocumentError,
    list_canvas_project_options, read_canvas_document, read_canvas_project, resolve_canvas_media,
    _save_canvas_document_unlocked, canvas_project_lock_path, save_canvas_upload, upload_max_bytes,
)
from character_workflow.lib.canvas_agent_schema import (
    MAX_BATCH_GENERATIONS, RunBatchInput, ApplyChangesInput, CanvasListModelsInput, CanvasListProjectsInput, CanvasProjectInput,
    CanvasReadSpecInput, CanvasSearchLibraryInput, CanvasSearchTeamInput,
    RequestPathInput, RequestHostInput,
    CanvasReadMediaInput, CanvasReadVideoFramesInput, CurrentRevisionRunInput, GetRunInput, ImportMediaInput, RunInput,
)
from character_workflow.lib.canvas_agent_vision import TERMINAL_STATUSES
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.jobs import list_jobs
from character_workflow.lib.schemas import (
    CanvasAudioNode, CanvasConnection, CanvasContentNodeData, CanvasDocument,
    CanvasGenerationDraft, CanvasImageNode, CanvasInputConnection, CanvasMediaNodeData, CanvasNode,
    CanvasPoint, CanvasTextNode, CanvasTextNodeData, CanvasTextVersion, CanvasUserEditOrigin, Job,
    JobParams, canvas_allowed_draft_params,
)
from character_workflow.lib.canvas_tool_common import CanvasToolError, actor_id

CANVAS_CAPABILITIES = frozenset({"canvas_read", "canvas_edit", "canvas_generate"})


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def authorize(principal: Any, project_id: str, capability: str) -> None:
    actor_id(principal)
    if principal.kind != "local" and capability not in principal.capabilities:
        raise CanvasToolError("TARGET_NOT_AUTHORIZED", "当前授权不允许操作这个画布", 403)
    try:
        read_canvas_project(project_id)
    except (KeyError, ValueError, OSError):
        raise CanvasToolError("TARGET_NOT_AUTHORIZED", "画布不存在或不在当前授权中", 404) from None


def search_library(principal: Any, payload: CanvasSearchLibraryInput) -> dict:
    from character_workflow.lib import canvas_agent_library
    authorize(principal, payload.project_id, "canvas_read")
    return canvas_agent_library.search_library(payload.project_id, payload.category, payload.limit)


def search_team(principal: Any, payload: CanvasSearchTeamInput) -> dict:
    from character_workflow.lib import canvas_agent_library
    authorize(principal, payload.project_id, "canvas_read")
    return canvas_agent_library.search_team(payload.project_id, payload.query, payload.category, payload.limit)


def read_spec(principal: Any, payload: CanvasReadSpecInput) -> dict:
    from character_workflow.lib import team_library_specs
    authorize(principal, payload.project_id, "canvas_read")
    return {"text": team_library_specs.agent_category_spec(payload.project_id, payload.category)}


def list_projects(principal: Any, payload: CanvasListProjectsInput) -> dict:
    actor_id(principal)
    rows = [
        {"project_id": p.project_id, "name": p.name, "updated_at": p.updated_at}
        for p in list_canvas_project_options()
    ]
    return {"projects": rows}


def _text_of(document: CanvasDocument, node: CanvasNode, limit: int = 4000) -> dict:
    version = document.content_versions.get(node.data.current_version_id or "")
    if version is None or version.kind != "text":
        return {"text": None, "text_truncated": False}
    return {"text": version.text[:limit], "text_truncated": len(version.text) > limit}


def _with_size_mode(mode: str, params: dict) -> dict:
    """Agent 只写了尺寸时补上它表达的尺寸模式：缺模式的草稿在界面按默认比例显示，
    服务端却按 size 原样提交，两边对不上。"""
    if mode != "image" or "size_mode" in params:
        return params
    size = str(params.get("size") or "").strip()
    if size == "auto":
        return {**params, "size_mode": "auto"}
    if re.fullmatch(r"[1-9]\d*x[1-9]\d*", size):
        return {**params, "size_mode": "custom"}
    if params.get("ratio") or ":" in size:
        return {**params, "size_mode": "ratio"}
    return params


def _draft_view(draft: CanvasGenerationDraft | None) -> dict | None:
    if draft is None:
        return None
    return {"mode": draft.mode, "prompt": draft.prompt, "model": draft.model, "alias": draft.alias,
            "input_policy": draft.input_policy,
            "params": canvas_allowed_draft_params(draft.mode, draft.params)}


def _referenced_versions(data):
    """Version slots in live node data, including draft inputs, annotation and layer materials."""
    if isinstance(data, list):
        for item in data:
            yield from _referenced_versions(item)
    elif isinstance(data, dict):
        for key, value in data.items():
            if (key == "version_id" or key.endswith("_version_id")) and isinstance(value, str):
                yield value
            elif isinstance(value, (dict, list)):
                yield from _referenced_versions(value)


def document_view(document: CanvasDocument, direct_ids: list[str], *, include_versions=False, node_ids=None) -> dict:
    locked = effective_locked_node_ids(document, direct_ids)
    selected = set(node_ids or ())
    if missing := selected.difference(node.id for node in document.nodes):
        raise CanvasToolError("INVALID_TARGET", f"画布里没有节点 {'、'.join(sorted(missing))}", 422)
    current_ids = set()
    selected_ids = set()
    nodes = []
    for node in document.nodes:
        if not include_versions:
            refs = set(_referenced_versions(node.data.model_dump(exclude_none=True)))
            current_ids.update(refs)
            if not selected or node.id in selected:
                selected_ids.update(refs)
        if selected and node.id not in selected:
            continue
        row: dict[str, Any] = {
            "id": node.id, "type": node.type, "title": node.title,
            "position": node.position.model_dump(),
            "locked": node.id in locked,
            "size": node.size.model_dump() if node.size else None,
        }
        if node.type in {"text", "image", "video", "audio"}:
            row["version_id"] = node.data.current_version_id
            row["draft"] = _draft_view(node.data.generation_draft)
            row["active_run_id"] = node.data.active_run_id
            if node.type == "text":
                row.update(_text_of(document, node))
        elif node.type == "group":
            row["member_node_ids"] = node.data.member_node_ids
        elif node.type == "plugin":
            # 宿主插件登记过的只读摘要（分镜的镜头）；插件未启用时没有。
            row.update(plugin_server.node_agent_view(document, node))
        nodes.append(row)
    media = [
        {"version_id": vid, "kind": v.kind, "mime_type": v.mime_type,
         "width": v.width, "height": v.height, "duration_ms": v.duration_ms, "origin": v.origin.kind}
        for vid, v in document.content_versions.items() if v.kind != "text" and (include_versions or vid in selected_ids)
    ]
    connections = [
        {"id": edge.id, "role": edge.role, "source_node_id": edge.source_node_id,
         "target_node_id": edge.target_node_id,
         "slot": edge.slot if edge.role == "input" else None,
         "annotated": edge.annotated if edge.role == "input" else False}
        for edge in document.connections if not selected or selected.intersection((edge.source_node_id, edge.target_node_id))
    ]
    detail = {}
    if not include_versions:
        detail["other_versions"] = sum(v.kind != "text" and vid not in current_ids for vid, v in document.content_versions.items())
        detail["versions_hint"] = "用 include_versions: true 查看全部媒体版本。"
    return {**detail, "project_id": document.project_id, "revision": document.revision, "nodes": nodes,
            "connections": connections, "media_versions": media,
            "locked_node_ids": [nid for nid in direct_ids if not selected or nid in selected]}


def get_document(principal: Any, payload: CanvasProjectInput, *, node_ids=None) -> dict:
    authorize(principal, payload.project_id, "canvas_read")
    document, locks = read_document_with_locks(payload.project_id)
    return document_view(document, locks.node_ids, include_versions=getattr(payload, "include_versions", False), node_ids=node_ids)


def list_models(principal: Any, payload: CanvasListModelsInput) -> dict:
    from character_workflow.lib.canvas_model_catalog import model_rows
    authorize(principal, payload.project_id, "canvas_read")
    return {"models": model_rows(payload.mode, external=True)}


def _find_node(document: CanvasDocument, node_id: str) -> CanvasNode:
    node = next((n for n in document.nodes if n.id == node_id), None)
    if node is None:
        raise CanvasToolError("INVALID_TARGET", f"画布里没有节点 {node_id}", 422)
    return node


def _text_version(text: str, timestamp: str) -> CanvasTextVersion:
    return CanvasTextVersion(
        version_id=f"txt-{uuid.uuid4().hex[:16]}", created_at=timestamp,
        sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
        origin=CanvasUserEditOrigin(kind="user_edit"), kind="text", text=text,
    )


def _media_node(kind: str, node_id: str, title: str, position: CanvasPoint,
                version_id: str | None):
    if kind == "image":
        return CanvasImageNode(id=node_id, title=title, position=position, type="image",
                               data=CanvasMediaNodeData(current_version_id=version_id))
    if kind == "video":
        from character_workflow.lib.schemas import CanvasVideoNode
        return CanvasVideoNode(id=node_id, title=title, position=position, type="video",
                               data=CanvasMediaNodeData(current_version_id=version_id))
    return CanvasAudioNode(id=node_id, title=title, position=position, type="audio",
                           data=CanvasContentNodeData(current_version_id=version_id))


def _node_locked_error() -> CanvasToolError:
    return CanvasToolError("NODE_LOCKED", "节点已锁定，请用户先在画布上解锁", 422)


def _apply(
    document: CanvasDocument, changes: list, timestamp: str, direct_ids: list[str],
) -> tuple[CanvasDocument, dict]:
    locked = effective_locked_node_ids(document, direct_ids)
    nodes: list[CanvasNode] = list(document.nodes)
    connections: list[CanvasConnection] = list(document.connections)
    versions = dict(document.content_versions)
    created: dict[str, Any] = {"node_ids": [], "connection_ids": [], "version_ids": []}
    existing_ids = {n.id for n in nodes}
    local_aliases: dict[str, str] = {}
    touched_drafts: set[str] = set()
    disconnected_by_target: dict[str, set[str]] = {}

    def resolve_id(raw: str) -> str:
        if raw in local_aliases:
            return local_aliases[raw]
        if raw.startswith("$") and raw[1:] in local_aliases:
            return local_aliases[raw[1:]]
        return raw

    def new_node_id(requested: str | None, alias: str | None = None) -> str:
        node_id = requested or f"mcp-{uuid.uuid4().hex[:12]}"
        if node_id in existing_ids:
            raise CanvasToolError("INVALID_TARGET", f"节点 {node_id} 已存在", 422)
        if alias:
            if alias in local_aliases:
                raise CanvasToolError("INVALID_PARAMETERS", f"局部别名 {alias} 重复", 422)
            local_aliases[alias] = node_id
            created.setdefault("aliases", {})[alias] = node_id
        existing_ids.add(node_id)
        created["node_ids"].append(node_id)
        return node_id

    def replace(node_id: str, updated: CanvasNode) -> None:
        nonlocal nodes
        nodes = [updated if n.id == node_id else n for n in nodes]

    def disconnected(edge: CanvasConnection) -> None:
        if edge.role == "input" and edge.slot is None:
            touched_drafts.add(edge.target_node_id)
            disconnected_by_target.setdefault(edge.target_node_id, set()).add(edge.source_node_id)

    for change in changes:
        if change.op == "add_text":
            version = _text_version(change.text, timestamp)
            versions[version.version_id] = version
            created["version_ids"].append(version.version_id)
            nodes.append(CanvasTextNode(
                id=new_node_id(change.node_id, change.as_ref), title=change.title,
                position=CanvasPoint(**change.position.model_dump()), type="text",
                data=CanvasTextNodeData(current_version_id=version.version_id),
            ))
        elif change.op == "add_media_node":
            version = versions.get(change.version_id)
            if version is None or version.kind == "text":
                raise CanvasToolError("REFERENCE_NOT_ALLOWED", "媒体版本不属于这个画布", 403)
            nodes.append(_media_node(version.kind, new_node_id(change.node_id, change.as_ref), change.title,
                                     CanvasPoint(**change.position.model_dump()), version.version_id))
        elif change.op == "add_surface":
            nodes.append(_media_node(change.kind, new_node_id(change.node_id, change.as_ref), change.title,
                                     CanvasPoint(**change.position.model_dump()), None))
        elif change.op == "set_text":
            target_id = resolve_id(change.node_id)
            node = _find_node(document.model_copy(update={"nodes": nodes}), target_id)
            if node.type != "text":
                raise CanvasToolError("INVALID_TARGET", "只能改写文本节点的内容", 422)
            version = _text_version(change.text, timestamp)
            versions[version.version_id] = version
            created["version_ids"].append(version.version_id)
            replace(node.id, node.model_copy(update={
                "data": node.data.model_copy(update={"current_version_id": version.version_id}),
            }))
            touched_drafts.add(node.id)
            touched_drafts.update(edge.target_node_id for edge in connections
                                  if edge.role == "input"
                                  and edge.source_node_id == node.id and edge.slot is None)
        elif change.op == "set_draft":
            target_id = resolve_id(change.node_id)
            node = _find_node(document.model_copy(update={"nodes": nodes}), target_id)
            if node.type not in {"text", "image", "video", "audio"}:
                raise CanvasToolError("INVALID_TARGET", "这个节点不能承载生成配置", 422)
            # 生成面的类型决定产物落点：文本节点只能生成文本，图片 / 视频 / 音频节点模式必须与
            # 节点类型一致，否则服务端只能另建一个结果节点，画布上就多出一个无用节点。
            if change.mode != node.type:
                raise CanvasToolError(
                    "INVALID_TARGET",
                    f"{node.type} 节点只能承载 {node.type} 模式的生成配置；要生成 {change.mode}"
                    f" 请先用 add_surface 建一个 {change.mode} 节点", 422,
                )
            field = "generation_draft"
            params = JobParams(**canvas_allowed_draft_params(
                change.mode, JobParams(**_with_size_mode(change.mode, change.params))))
            draft = CanvasGenerationDraft(mode=change.mode, prompt=change.prompt, model=change.model,
                                          alias=change.alias, input_policy="all_connected", params=params,
                                          updated_at=timestamp)
            replace(node.id, node.model_copy(update={"data": node.data.model_copy(update={field: draft})}))
            touched_drafts.add(node.id)
        elif change.op == "connect":
            source_id = resolve_id(change.source_node_id)
            target_id = resolve_id(change.target_node_id)
            scratch = document.model_copy(update={"nodes": nodes})
            _find_node(scratch, source_id)
            target = _find_node(scratch, target_id)
            slot = change.slot
            if target.type == "compare":
                # 与画布里拖线一致：未指定时先填 Before 再填 After；指定的一路已有图就替换它。
                occupied = {e.slot for e in connections if e.target_node_id == target.id}
                slot = slot or next((s for s in ("before", "after") if s not in occupied), None)
                if slot is None:
                    raise CanvasToolError("INVALID_TARGET", "对比节点两路都已接入，请指定 before 或 after 替换", 422)
                for old in [e for e in connections if e.target_node_id == target.id and e.slot == slot]:
                    disconnected(old)
                    connections = [e for e in connections if e.id != old.id]
            edge = CanvasInputConnection(id=f"edge-{uuid.uuid4().hex[:12]}", role="input",
                                         source_node_id=source_id,
                                         target_node_id=target_id, slot=slot)
            connections.append(edge)
            created["connection_ids"].append(edge.id)
            touched_drafts.add(target_id)
        elif change.op == "disconnect":
            edge = next((e for e in connections if e.id == change.connection_id), None)
            if edge is None or edge.role != "input":
                raise CanvasToolError("INVALID_TARGET", "只能断开输入连线", 422)
            disconnected(edge)
            connections = [e for e in connections if e.id != edge.id]
        elif change.op == "move":
            target_id = resolve_id(change.node_id)
            node = _find_node(document.model_copy(update={"nodes": nodes}), target_id)
            if node.id in locked:
                raise _node_locked_error()
            replace(node.id, node.model_copy(update={
                "position": CanvasPoint(**change.position.model_dump())}))
        elif change.op == "remove_node":
            target_id = resolve_id(change.node_id)
            if target_id in locked:
                raise _node_locked_error()
            _find_node(document.model_copy(update={"nodes": nodes}), target_id)
            nodes = [n for n in nodes if n.id != target_id]
            for edge in connections:
                if target_id in (edge.source_node_id, edge.target_node_id):
                    disconnected(edge)
            connections = [e for e in connections
                           if target_id not in (e.source_node_id, e.target_node_id)]
            existing_ids.discard(target_id)
    nodes = _sync_prompt_references(
        nodes, connections, touched_drafts, disconnected_by_target, timestamp,
    )
    updated = document.model_copy(update={
        "nodes": nodes, "connections": connections, "content_versions": versions,
    })
    # model_copy 不跑 validator；Web 路径靠 FastAPI 入参校验兜底，Agent 路径只有这一道。
    # 不在这里拦，坏文档落盘后下一次读取 model_validate_json 抛错，整张画布对双端永久 500。
    try:
        updated = CanvasDocument.model_validate(updated.model_dump(mode="json"))
    except ValidationError as error:
        first = error.errors()[0]
        location = ".".join(str(part) for part in first.get("loc", ()))
        raise CanvasToolError("INVALID_PARAMETERS",
                            f"改动后的画布不合法（{location}：{first.get('msg')}）", 422) from None
    return updated, created


def _sync_prompt_references(
    nodes: list[CanvasNode], connections: list[CanvasConnection], touched: set[str],
    disconnected_by_target: dict[str, set[str]], timestamp: str,
) -> list[CanvasNode]:
    """Match Web reference edits without using mentions to select or reorder inputs."""
    by_id = {n.id: n for n in nodes}
    result = []
    for node in nodes:
        field = "generation_draft"
        draft = getattr(node.data, field, None) if node.id in touched else None
        if draft is None:
            result.append(node)
            continue
        sources = list(dict.fromkeys(
            edge.source_node_id for edge in connections
            if edge.role == "input" and edge.target_node_id == node.id and edge.slot is None
        ))
        removed = disconnected_by_target.get(node.id, set()).difference(sources)
        prompt = re.sub(r"@\[node:([^\]]+)\]",
                        lambda match: "" if match[1] in removed else match[0], draft.prompt)
        if draft.mode == "video" and draft.params.frame_mode == "auto":
            for source_id in sources:
                source = by_id.get(source_id)
                token = f"@[node:{source_id}]"
                if source and source.type == "text" and source.data.current_version_id \
                        and token not in prompt:
                    prompt = f"{prompt.rstrip()} {token}" if prompt.strip() else token
        prompt = prompt if prompt.strip() else ""
        if prompt == draft.prompt:
            result.append(node)
            continue
        updated = draft.model_copy(update={"prompt": prompt, "updated_at": timestamp})
        result.append(node.model_copy(update={"data": node.data.model_copy(update={field: updated})}))
    return result


def apply_changes(principal: Any, payload: ApplyChangesInput, *,
                  actor_client_id: str = "agent", actor_name: str = "Agent",
                  base_revision: int | None = None) -> dict:
    from character_workflow.lib import collab_ops

    authorize(principal, payload.project_id, "canvas_edit")
    if any(change.op == "add_asset_node" for change in payload.changes):
        from character_workflow.lib.canvas_agent_library import apply_asset_changes
        try:
            return apply_asset_changes(payload, actor_client_id=actor_client_id, actor_name=actor_name,
                                       base_revision=base_revision)
        except CanvasDocumentError as error:
            if error.code == "canvas_node_locked":
                raise _node_locked_error() from None
            raise
    op_id = f"agent-{uuid.uuid4().hex[:16]}"
    with file_lock(canvas_project_lock_path(payload.project_id)):
        document, locks = _read_document_with_locks_unlocked(payload.project_id)
        if document.revision != payload.expected_revision:
            raise CanvasToolError("DOCUMENT_CONFLICT", "画布已变化，请重新读取后再改")
        updated, created = _apply(document, payload.changes, _now(), locks.node_ids)
        try:
            saved = _save_canvas_document_unlocked(document, updated, payload.expected_revision, locks.node_ids)
        except CanvasDocumentError as error:
            if error.code == "canvas_node_locked":
                raise _node_locked_error() from None
            raise CanvasToolError("INVALID_PARAMETERS", error.message, 422) from None
        except ValueError as error:
            raise CanvasToolError("INVALID_PARAMETERS", str(error), 422) from None
        applied = (
            collab_ops.record_committed_change(
                payload.project_id, document, saved, op_id=op_id, client_id=actor_client_id,
                base_revision=base_revision,
            )
            if saved.revision > document.revision else None
        )
    if applied is not None:
        collab_ops.notify_committed_change(
            payload.project_id, document, saved, applied,
            op_id=op_id, client_id=actor_client_id, actor_name=actor_name,
        )
    return {"project_id": saved.project_id, "revision": saved.revision, **created}


def request_path(principal: Any, payload: RequestPathInput) -> dict:
    return agent_permissions.request_path(**payload.model_dump(), requested_by=actor_id(principal))


def request_host(principal: Any, payload: RequestHostInput) -> dict:
    return agent_permissions.request_host(**payload.model_dump(), requested_by=actor_id(principal))


def import_media(principal: Any, payload: ImportMediaInput) -> dict:
    authorize(principal, payload.project_id, "canvas_edit")
    try:
        source = Path(payload.path).expanduser()
    except RuntimeError:
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "请提供本机绝对路径", 422) from None
    if not source.is_absolute():
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "请提供本机绝对路径", 422)
    if code := agent_permissions.blacklist_reason_for_path(source):
        agent_permissions.record_security_event("access_denied", "check", code, "canvas_agent_tools.py")
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "此位置禁止导入", 403)
    real = source.resolve(strict=False)
    _check_import_boundary(real, payload.project_id)
    source = real
    try:
        info = source.lstat()
    except OSError:
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "文件不存在或不是普通文件", 404) from None
    if not stat.S_ISREG(info.st_mode):
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "文件不存在或不是普通文件", 404)
    ext = source.suffix.lower()
    if ext in IMAGE_UPLOAD_EXTS:
        kind = "image"
    elif ext in VIDEO_UPLOAD_EXTS:
        kind = "video"
    elif ext in AUDIO_UPLOAD_EXTS:
        kind = "audio"
    else:
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", f"不支持的文件类型 {ext or '(无后缀)'}", 422)
    limit = upload_max_bytes(ext)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        with os.fdopen(os.open(source, flags), "rb") as stream:
            opened = os.fstat(stream.fileno())
            if not os.path.samestat(info, opened) or source.resolve(strict=True) != source:
                raise CanvasToolError("REFERENCE_NOT_ALLOWED", "文件位置已变化", 403)
            if opened.st_size > limit:
                raise CanvasToolError("CONTENT_TOO_LARGE", "文件超过画布导入大小上限", 413)
            body = stream.read(opened.st_size + 1)
    except (OSError, RuntimeError):
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "文件不可读取", 403) from None
    if len(body) != opened.st_size:
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "文件内容已变化", 409)
    node_id = f"mcp-{uuid.uuid4().hex[:12]}"
    position = CanvasPoint(**(payload.position.model_dump() if payload.position else {"x": 0, "y": 0}))
    title = payload.title or source.stem[:120] or kind
    try:
        # 版本 + 节点在同一把锁、同一次提交里落盘：中途撞 revision 不会留下孤儿版本。
        version, saved, filename = save_canvas_upload(
            payload.project_id, source.name, ext, body, kind, payload.expected_revision,
            node_factory=lambda created: _media_node(kind, node_id, title, position, created.version_id),
        )
    except RuntimeError as error:
        if str(error).startswith("revision_conflict:"):
            raise CanvasToolError("DOCUMENT_CONFLICT", "画布已变化，请重新读取后再改") from None
        raise
    except (ValueError, CanvasDocumentError) as error:
        raise CanvasToolError("INVALID_PARAMETERS", str(error), 422) from None
    return {"project_id": saved.project_id, "revision": saved.revision, "node_id": node_id,
            "version_id": version.version_id, "kind": kind, "filename": filename}


def _check_import_boundary(real: Path, project_id: str) -> None:
    allowed, _ = agent_permissions.check_path_access(real)
    if not allowed:
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "请先在本机页面批准读取此位置", 403)
    canvases = data_root.canvases_dir().resolve()
    if real.is_relative_to(canvases) and real.relative_to(canvases).parts[:1] != (project_id,):
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "不能读取其他画布的文件", 403)


# Gateway admission emits a public quota/reset message. Other provider errors may contain local paths or keys.
_QUOTA_AMOUNT = r"[0-9]+(?:\.[0-9]+)?(?:e[+-][0-9]+)?"
_GATEWAY_QUOTA_ERROR = re.compile(
    rf"(?:部分候选没有生成成功：)?中转额度已用完：(今日|本周|本月|累计) ¥{_QUOTA_AMOUNT}（已用 ¥{_QUOTA_AMOUNT}），"
    r"(?:[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} 重置|不会自动重置，请联系主机管理员)")


def _job_view(job: Job, *, agent: bool) -> dict:
    run = job.canvas_run
    status = job.status.value
    # The runner can finish before finalize_canvas_run registers outputs or closes failed candidates.
    if status in TERMINAL_STATUSES and run and any(c.status == "pending" for c in run.candidates):
        status = "pending"

    def visible_error(error, fallback):
        if not error or not agent:
            return error
        if getattr(job, "provider", None) == "atelier" and _GATEWAY_QUOTA_ERROR.fullmatch(error):
            return error
        return fallback
    return {
        "job_id": job.job_id, "run_id": run.run_id if run else None, "status": status,
        "error": visible_error(job.error, "生成失败，请在画布查看详情；不要自动重试"),
        "result_node_id": run.result_node_id if run else None,
        "candidates": [
            {"index": c.index, "status": c.status, "version_id": c.version_id,
             "error": visible_error(c.error, "生成失败")}
            for c in (run.candidates if run else [])
        ],
    }


def run(principal: Any, payload: CurrentRevisionRunInput, *, job_id: str | None = None,
        expected_draft: str | None = None, check_price=None) -> tuple[dict, Job]:
    """Submit one run; the caller schedules execution (server BackgroundTasks)."""
    from character_workflow.lib.canvas_runs import CanvasRunCommandError, submit_canvas_run
    authorize(principal, payload.project_id, "canvas_generate")
    try:
        job, document = submit_canvas_run(payload.project_id, payload.surface_node_id,
                                          payload.expected_revision if isinstance(payload, RunInput) else None,
                                          payload.requested_count, **({"job_id": job_id} if job_id else {"external": True}),
                                          **({"expected_draft": expected_draft} if expected_draft is not None else {}),
                                          **({"check_price": check_price} if check_price else {}))
    except KeyError:
        raise CanvasToolError("INVALID_TARGET", "找不到这个生成节点", 404) from None
    except CanvasRunCommandError as error:
        raise CanvasToolError("INVALID_PARAMETERS", error.message, 422) from None
    except RuntimeError as error:
        if str(error).startswith("revision_conflict:"):
            raise CanvasToolError("DOCUMENT_CONFLICT", "画布已变化，请重新读取后再改") from None
        raise  # 锁 / IO / 事务恢复失败是服务端问题，不能翻成「参数错」让调用方改参数重试
    except ValueError as error:
        if isinstance(error, CanvasDocumentError) and error.code == "canvas_node_locked":
            raise CanvasToolError("NODE_LOCKED", error.message, 422) from None
        raise CanvasToolError("INVALID_PARAMETERS", str(error), 422) from None
    return {"revision": document.revision, **_job_view(job, agent=principal.kind == "agent")}, job


def repeated_nodes(items: list[dict]) -> list[str]:
    """同一节点在一批里出现多次：两次提交会落进同一个结果节点、并发写入，归属不直观，整批退回。"""
    ids = [item["surface_node_id"] for item in items]
    return sorted({node_id for node_id in ids if ids.count(node_id) > 1})


GENERATIONS_NOTE = ("部分成功不回滚：已提交的项照常运行并计费，不会因为别的项失败而撤销。"
                    "status=rejected 是用户在确认卡上拒绝的项，不要再发起；status=failed 是提交时出错，"
                    "不要自动重试，告诉用户原因。网关额度等限制在任务运行时逐项判定，"
                    "已提交的项也可能失败，用 {wait_tool} 查看每一项的最终结果。")


# 本轮的停止标记，随工具调用的上下文进线程（asyncio.to_thread 复制 contextvars）。
TURN_STOP: ContextVar[threading.Event | None] = ContextVar("agent_turn_stop", default=None)
STOPPED_SUBMISSION = "用户停止了这一轮，没有提交"
STOPPED_ITEM = "用户停止了这一轮，这一项没有提交"


def turn_stopped() -> bool:
    stop = TURN_STOP.get()
    return stop is not None and stop.is_set()


def submit_batch(items: list[dict], submit: Callable[[dict], tuple[dict, list[str]]], *,
                 wait_tool: str, document_tool: str, rejected: frozenset[int] = frozenset()) -> tuple[dict, list[str]]:
    """Each accepted item runs independently. Always return the IDs already submitted."""
    if not 1 <= len(items) <= MAX_BATCH_GENERATIONS:
        raise CanvasToolError("INVALID_PARAMETERS", f"一次最多 {MAX_BATCH_GENERATIONS} 项", 422)
    if repeated := repeated_nodes(items):
        raise CanvasToolError("INVALID_PARAMETERS", f"同一批里节点 {', '.join(repeated)} 出现了多次；"
                              "同一节点要多张用 count（最多 4），整批没有提交", 422)
    rows: list[dict] = []
    created: list[str] = []
    for index, item in enumerate(items):
        row = {"index": index, "surface_node_id": item["surface_node_id"], "count": item["count"]}
        if index in rejected:
            rows.append({**row, "status": "rejected", "reason": "用户在确认卡上拒绝了这一项"})
            continue
        if turn_stopped():
            rows.append({**row, "status": "stopped", "reason": STOPPED_ITEM})
            continue
        try:
            result, new_nodes = submit(item)
        except CanvasToolError as error:
            rows.append({**row, "status": "failed", "error": f"{error.code}：{error.message}"})
            continue
        except (KeyError, TypeError, ValueError) as error:
            rows.append({**row, "status": "failed", "error": f"参数错误：{error}"})
            continue
        except Exception as error:  # noqa: BLE001 — 前面已提交的项必须把 run_id 带回给模型，不能让异常把整批结果丢掉
            logging.getLogger(__name__).exception("canvas agent batch item %s failed", index)
            rows.append({**row, "status": "failed", "error": (
                f"未预期错误（{type(error).__name__}）：这一项可能已经建了任务，"
                f"先用 {document_tool} 看这个节点，不要重试")})
            continue
        rows.append({**row, "status": "submitted", "run_id": result.get("run_id"),
                     "result_node_id": result.get("result_node_id")})
        created.extend(new_nodes)
    counts = {status: sum(1 for row in rows if row["status"] == status)
              for status in ("submitted", "rejected", "failed", "stopped") if status != "stopped"
              or any(row["status"] == "stopped" for row in rows)}
    return {"items": rows, **counts, "note": GENERATIONS_NOTE.format(wait_tool=wait_tool)}, created


def run_batch(principal: Any, payload: RunBatchInput, schedule: Callable[[str], None]) -> dict:
    authorize(principal, payload.project_id, "canvas_generate")
    if read_canvas_document(payload.project_id).revision != payload.expected_revision:
        raise CanvasToolError("DOCUMENT_CONFLICT", "画布已变化，请重新读取后再改")

    def submit(item: dict) -> tuple[dict, list[str]]:
        result, job = run(principal, CurrentRevisionRunInput(
            project_id=payload.project_id, surface_node_id=item["surface_node_id"],
            requested_count=item["count"]))
        schedule(job.job_id)
        return result, []

    result, _ = submit_batch([item.model_dump() for item in payload.items], submit,
                             wait_tool="canvas_wait_for_run", document_tool="canvas_get_document")
    from character_workflow.lib.schemas import redact_canvas_agent_private_text

    for row in result["items"]:
        if "error" in row:
            row["error"] = redact_canvas_agent_private_text(row["error"])
    return result


def get_run(principal: Any, payload: GetRunInput) -> dict:
    authorize(principal, payload.project_id, "canvas_read")
    job = next((j for j in list_jobs() if j.namespace == "canvas"
                and j.canvas_project_id == payload.project_id
                and j.canvas_run and j.canvas_run.run_id == payload.run_id), None)
    if job is None:
        raise CanvasToolError("INVALID_TARGET", "找不到这次生成", 404)
    return _job_view(job, agent=principal.kind == "agent")


def read_media(principal: Any, payload: CanvasReadMediaInput) -> dict:
    authorize(principal, payload.project_id, "canvas_read")
    if payload.version_id.startswith(("asset:", "team:")):
        from character_workflow.lib.canvas_agent_library import reference_preview
        url = reference_preview(payload.project_id, payload.version_id)
        if not url:
            raise CanvasToolError("REFERENCE_NOT_ALLOWED", "参考图不可用或不属于本项目", 403)
        return {"kind": "image", "preview": {"mime_type": "image/jpeg", "data_base64": url.partition(",")[2]}}
    try:
        path, version = resolve_canvas_media(payload.project_id, payload.version_id)
    except FileNotFoundError:
        # The media resolver rejects text versions. Look up the immutable text only
        # in the already authorized project, including versions no node points to.
        text_version = read_canvas_document(payload.project_id).content_versions.get(payload.version_id)
        if isinstance(text_version, CanvasTextVersion):
            return {"version_id": payload.version_id, "kind": "text", "text": text_version.text}
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "媒体版本不属于这个画布", 403) from None
    except (PermissionError, KeyError):
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "媒体版本不属于这个画布", 403) from None
    result: dict[str, Any] = {
        "version_id": version.version_id, "kind": version.kind, "mime_type": version.mime_type,
        "width": version.width, "height": version.height, "duration_ms": version.duration_ms,
        "bytes": version.bytes,
    }
    if version.kind == "image":
        from character_workflow.lib.agent_thumbnails import PreviewTooLarge, image_preview
        if version.bytes > 25 * 1024 * 1024:
            raise CanvasToolError("CONTENT_TOO_LARGE", "图片超过安全预览大小", 413)
        try:
            url, _, _ = image_preview(path)
        except PreviewTooLarge as error:
            raise CanvasToolError("CONTENT_TOO_LARGE", str(error), 413) from error
        result["preview"] = {"mime_type": "image/jpeg", "data_base64": url.partition(",")[2]}
    elif version.kind == "audio":
        from character_workflow.lib import canvas_agent_audio as audio
        try:
            metrics = audio.inspect_audio(path)
        except audio.AudioReadError as error:
            result["audio_error"] = str(error)
        else:
            result["audio_metrics"] = metrics
            if result.get("duration_ms") is None:
                result["duration_ms"] = metrics["duration_ms"]
    result.setdefault("mime_type", mimetypes.guess_type(path.name)[0] or "application/octet-stream")
    return result


def read_video_frames(principal: Any, payload: CanvasReadVideoFramesInput) -> dict:
    """视频等间隔取帧拼成一张联系表（只读）。preview 与 read_media 同一形状，由调用方决定怎么给模型看。"""
    from character_workflow.lib import canvas_agent_video as video

    authorize(principal, payload.project_id, "canvas_read")
    try:
        path, version = resolve_canvas_media(payload.project_id, payload.version_id)
    except (FileNotFoundError, PermissionError, KeyError):
        raise CanvasToolError("REFERENCE_NOT_ALLOWED", "媒体版本不属于这个画布", 403) from None
    if version.kind != "video":
        raise CanvasToolError("INVALID_TARGET", "这个版本不是视频，看图请用 read_media", 422)
    try:
        info, picks, sheet = video.contact_sheet_for(path, payload.count, payload.start_ms, payload.end_ms)
    except video.VideoReadError as error:
        raise CanvasToolError("MEDIA_UNREADABLE", f"视频无法解码：{error}", 422) from None
    except ValueError as error:
        raise CanvasToolError("INVALID_PARAMETERS", str(error), 422) from None
    return {
        "version_id": version.version_id, "duration_ms": info["duration_ms"], "fps": info["fps"],
        "width": info["width"], "height": info["height"],
        "frames": [{"index": index, "t_ms": t_ms} for index, t_ms in picks],
        "preview": {"mime_type": "image/jpeg", "data_base64": base64.b64encode(sheet).decode()},
    }


RATIO_TOLERANCE = 0.02
DURATION_TOLERANCE_S = 1.0


def _size_checks(params: Any, width: int | None, height: int | None) -> list[dict]:
    if not width or not height:
        return []
    actual = f"{width}x{height}"
    if params.size and params.size_mode in (None, "custom") and "x" in params.size:
        return [{"name": "size", "expected": params.size, "actual": actual, "ok": params.size == actual}]
    if params.ratio and ":" in params.ratio:
        try:
            a, b = (float(part) for part in params.ratio.split(":", 1))
            ok = abs(width / height - a / b) <= RATIO_TOLERANCE * (a / b)
        except (ValueError, ZeroDivisionError):
            return []
        return [{"name": "ratio", "expected": params.ratio, "actual": actual, "ok": ok}]
    return []


def _transparency(path: Path) -> dict:
    from PIL import Image

    with Image.open(path) as image:
        if "A" not in image.getbands():
            return {
                "name": "transparency",
                "actual": "无透明通道（仅带 background transparent 能力的模型可原生出透明底，不支持该能力的模型勿重出）",
                "ok": None,
            }
        alpha = image.getchannel("A")
        histogram = alpha.histogram()
        opaque = 1 - histogram[0] / max(1, alpha.width * alpha.height)
    return {"name": "transparency", "actual": f"有透明通道，不透明区域占 {opaque:.0%}", "ok": None}


def _candidate_checks(project_id: str, version: Any, params: Any) -> list[dict]:
    """确定性检查：尺寸 / 比例、视频时长、透明通道、格式。ok=None 表示只报事实，由模型结合需求判断。"""
    checks = _size_checks(params, version.width, version.height)
    duration_ms = version.duration_ms
    if version.kind == "video" and params.duration and not duration_ms:
        # 导入的视频版本不一定记了时长：读文件探测一次。
        from character_workflow.lib import canvas_agent_video as video
        try:
            path, _ = resolve_canvas_media(project_id, version.version_id)
            duration_ms = video.probe(path)["duration_ms"]
        except (OSError, KeyError, PermissionError, ValueError):
            duration_ms = None
    if version.kind == "video" and params.duration and duration_ms:
        seconds = round(duration_ms / 1000, 1)
        checks.append({"name": "duration", "expected": f"{params.duration}s", "actual": f"{seconds}s",
                       "ok": abs(seconds - params.duration) <= DURATION_TOLERANCE_S})
    if version.kind == "image":
        try:
            path, _ = resolve_canvas_media(project_id, version.version_id)
            checks.append(_transparency(path))
        except (OSError, KeyError, PermissionError, ValueError):
            checks.append({"name": "transparency", "actual": "读不出图片", "ok": False})
    if version.kind == "audio":
        from character_workflow.lib import canvas_agent_audio as audio
        try:
            path, _ = resolve_canvas_media(project_id, version.version_id)
            metrics = audio.inspect_audio(path)
        except (OSError, KeyError, PermissionError, ValueError):
            checks.append({"name": "audio_metrics", "actual": "读不出音频", "ok": False})
        else:
            checks.append({
                "name": "duration",
                "actual": f"{round(metrics['duration_ms'] / 1000, 1)}s",
                "ok": metrics["duration_ms"] > 0,
            })
            loudness = f"{metrics['lufs']} LUFS" if metrics["lufs"] is not None else "静音"
            peak = f"{metrics['peak_dbfs']} dBFS" if metrics["peak_dbfs"] is not None else "静音"
            checks.append({
                "name": "loudness",
                "actual": f"{loudness} / 峰值 {peak}",
                "ok": not metrics["silent"] and not metrics["issues"],
            })
            if metrics["issues"]:
                checks.append({"name": "audio_issues", "actual": "；".join(metrics["issues"]), "ok": False})
    checks.append({"name": "format", "actual": version.mime_type, "ok": None})
    return checks


def _run_job(project_id: str, run_id: str) -> Job:
    job = next((j for j in list_jobs() if j.namespace == "canvas"
                and j.canvas_project_id == project_id
                and j.canvas_run and j.canvas_run.run_id == run_id), None)
    if job is None:
        raise CanvasToolError("INVALID_TARGET", "找不到这次生成", 404)
    return job


def check_run(principal: Any, payload: GetRunInput) -> dict:
    """核对一次生成的结果：每个成功候选给确定性检查，失败的给原因（Agent 看到的是不带细节的「生成失败」）。"""
    from character_workflow.lib.canvas_projects import read_canvas_document

    authorize(principal, payload.project_id, "canvas_read")
    job = _run_job(payload.project_id, payload.run_id)
    view = _job_view(job, agent=principal.kind == "agent")
    versions = read_canvas_document(payload.project_id).content_versions
    for candidate in view["candidates"]:
        version = versions.get(candidate["version_id"] or "")
        if candidate["status"] == "succeeded" and version is not None:
            candidate["checks"] = _candidate_checks(payload.project_id, version, job.params)
    return view


def image_versions(project_id: str, version_ids: list[str]) -> list[str]:
    versions = read_canvas_document(project_id).content_versions
    return [vid for vid in version_ids if getattr(versions.get(vid), "kind", None) == "image"]


def with_run_checks(principal, payload: GetRunInput, result: dict, *, sheet: bool = True):
    """Enrich a terminal run. Preview failures do not discard its status or output IDs."""
    try:
        checked = check_run(principal, payload)
    except CanvasToolError:
        return result, None
    result = {**result, "candidates": checked["candidates"]}
    if sheet:
        versions = read_canvas_document(payload.project_id).content_versions
        for candidate in checked["candidates"]:
            version_id = candidate.get("version_id")
            if candidate["status"] == "succeeded" and getattr(versions.get(version_id), "kind", None) == "video":
                try:
                    video = read_video_frames(principal, CanvasReadVideoFramesInput(
                        project_id=payload.project_id, version_id=version_id))
                    return result, video
                except CanvasToolError:
                    break
    return result, None


async def wait_for_run(principal, payload: GetRunInput):
    from character_workflow.lib import canvas_agent_vision as vision

    return await vision.wait_for_run(lambda: get_run(principal, payload),
                                     lambda ids: image_versions(payload.project_id, ids), run_id=payload.run_id)
