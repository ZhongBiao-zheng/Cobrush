"""画布内置 Agent 的对话入口：发消息、裁决待确认操作、停止、改会话设置、列对话模型。

会话的增删查沿用 routes.py 里的 /agent/sessions 端点。一轮对话在服务端事件循环里作为任务运行，
进度经 SSE `canvas-agent` 事件推给页面（kind=delta 是流式文字，kind=session 表示会话已落盘）。
"""
from __future__ import annotations

import asyncio
import io
import logging
import secrets
import threading
from datetime import datetime
from pathlib import Path
from weakref import WeakValueDictionary

from fastapi import APIRouter, FastAPI, File, Form, HTTPException, Response, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field

from character_workflow.lib import agent_usage, agent_waits
from character_workflow.lib import canvas_agent_cost as cost
from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.lib import canvas_agent_skills as skills
from character_workflow.lib.agent_skill_catalog import SkillCatalog
from character_workflow.lib.canvas_agent_models import list_chat_models
from character_workflow.lib.canvas_agent_sessions import (
    canvas_agent_upload_path, mutate_canvas_agent_session, public_session,
    read_canvas_agent_session, save_canvas_agent_upload,
)
from character_workflow.lib.image_metadata_unpack import extract_image_metadata
from character_workflow.lib.schemas import (
    CanvasAgentApprovalsSubmit, CanvasAgentBatchItems, CanvasAgentPlan, CanvasAgentSession,
    CanvasAgentSessionUpdate, CanvasAgentTurnCreate,
)
from character_workflow.lib.canvas_tool_common import CanvasToolError
from viewer_server.sse import hub

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/canvas")
SESSION = "/projects/{project_id}/agent/sessions/{session_id}"

_tasks: dict[tuple[str, str], asyncio.Task] = {}
_send_locks: WeakValueDictionary[tuple[str, str], asyncio.Lock] = WeakValueDictionary()


# 正在执行确认的会话：resolve_approvals 认领后状态已是 running，但这一轮的任务要等执行完才调度，
# 这段时间里刷新面板不能被 recover_if_stale 当成「服务中途退出」标成中断。
_resolving: set[tuple[str, str]] = set()


def is_running(project_id: str, session_id: str) -> bool:
    if (project_id, session_id) in _resolving:
        return True
    task = _tasks.get((project_id, session_id))
    return task is not None and not task.done()


def recover_if_stale(session: CanvasAgentSession) -> CanvasAgentSession:
    """running 但本进程没有对应任务 = 上次服务在这一轮中途退出；改成 interrupted 才能继续对话。"""
    if session.status == "running" and not is_running(session.project_id, session.session_id):
        return runtime.mark_interrupted(session.project_id, session.session_id)
    return session


def cancel(project_id: str, session_id: str) -> None:
    task = _tasks.get((project_id, session_id))
    if task is not None and not task.done():
        task.cancel()


def _schedule(project_id: str, session_id: str) -> None:
    async def turn() -> None:
        try:
            await runtime.run_turn(project_id, session_id, hub.broadcast)
        except asyncio.CancelledError:
            pass
        except Exception:  # noqa: BLE001 — 会话文件被删等；模型侧失败 run_turn 已落盘
            logger.warning("canvas agent task crashed: %s/%s", project_id, session_id,
                           exc_info=True)
        finally:
            # 只摘自己：收尾期间新一轮可能已经登记，按 key 直接 pop 会把新任务摘掉。
            if _tasks.get((project_id, session_id)) is task:
                del _tasks[(project_id, session_id)]

    task = asyncio.get_running_loop().create_task(turn())
    _tasks[(project_id, session_id)] = task


# 一轮把终态写进会话后，还要广播、退出任务；这段收尾通常只有几毫秒。
_SETTLE_SECONDS = 2.0


async def _previous_turn_done(project_id: str, session_id: str) -> bool:
    """上一轮已经结束：没有任务，或任务已把非 running 状态落盘、只差收尾（此时等它退出）。

    页面收到「会话已落盘」的广播就允许再发，这一刻任务往往还没退出；只看任务会误报 409。"""
    task = _tasks.get((project_id, session_id))
    if task is None or task.done():
        return True
    session = await _call(read_canvas_agent_session, project_id, session_id)
    if session.status == "running":
        return False
    await asyncio.wait({task}, timeout=_SETTLE_SECONDS)
    return task.done()


async def _call(function, *args, **kwargs):
    try:
        return await asyncio.to_thread(function, *args, **kwargs)
    except KeyError:
        raise CanvasToolError("INVALID_TARGET", "找不到这个画布项目或 Agent 会话", 404) from None


@router.get("/agent/models")
async def get_chat_models(wait: bool = False) -> dict:
    return await asyncio.to_thread(list_chat_models, wait=wait)


def _generation_models() -> dict:
    from character_workflow.lib import keys
    from character_workflow.lib.canvas_model_catalog import model_rows
    key_map = {k.alias: k for k in keys.read_keys_db().keys}
    items = []
    for kind in ("image", "video"):
        for row in model_rows(kind):
            key = key_map.get(row["alias"]) if row["alias"] else None
            items.append({
                "alias": row["alias"],
                "provider": row.get("provider") or (key.provider if key else None),
                "base_url": key.base_url if key else None,
                "icon": key.icon if key else None,
                **({"display_name": key.display_name} if key and key.display_name else {}),
                "model": row["model"],
                "name": row["name"],
                "kind": kind,
            })
    return {"models": items}


@router.get("/agent/generation-models")
async def get_generation_models() -> dict:
    """模型偏好可选的图片 / 视频模型（与 Agent 的 list_models 同源）。"""
    return await asyncio.to_thread(_generation_models)


class CanvasAgentSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Agent 发起的生成单次估价超过这个金额时，Auto 模式下也先确认；0 = 有价格的生成都确认。
    confirm_above_cny: float = Field(ge=0, le=cost.MAX_CONFIRM_ABOVE_CNY)


@router.get("/agent/settings", response_model=CanvasAgentSettings)
async def get_agent_settings() -> CanvasAgentSettings:
    return CanvasAgentSettings(confirm_above_cny=await asyncio.to_thread(cost.confirm_above_cny))


@router.put("/agent/settings", response_model=CanvasAgentSettings)
async def put_agent_settings(payload: CanvasAgentSettings) -> CanvasAgentSettings:
    value = await asyncio.to_thread(cost.write_confirm_above_cny, payload.confirm_above_cny)
    return CanvasAgentSettings(confirm_above_cny=value)


def _session_usage(project_id: str, session_id: str) -> dict:
    session = read_canvas_agent_session(project_id, session_id)
    # 经网关的会话：打开面板时在后台补查主机结算，这次先返回已有的数，下次读到补上的。
    threading.Thread(target=_settle_quietly, args=(project_id, session_id),
                     name="agent-host-settlement", daemon=True).start()
    return agent_usage.session_totals(project_id, session_id,
                                      datetime.fromisoformat(session.created_at),
                                      agent_usage.last_user_turn(session.messages),
                                      messages=session.messages)


def _settle_quietly(project_id: str, session_id: str) -> None:
    try:
        agent_usage.settle_pending(project_id, session_id)
    except Exception:  # noqa: BLE001 — 只是显示用，下次再补
        logger.warning("canvas agent host settlement failed", exc_info=True)


@router.get(f"{SESSION}/usage")
async def get_session_usage(project_id: str, session_id: str) -> dict:
    """本会话调对话模型的累计用量；经局域网网关的请求由主机结算，这里只有 token。"""
    return await _call(_session_usage, project_id, session_id)


@router.patch(SESSION, response_model=CanvasAgentSession)
async def patch_session(project_id: str, session_id: str,
                        payload: CanvasAgentSessionUpdate) -> CanvasAgentSession:
    fields = payload.model_dump(exclude_none=True)
    if fields.get("effort") == "off":
        fields["effort"] = None

    def update(current: CanvasAgentSession, _now: str) -> dict:
        if current.status == "running":
            raise CanvasToolError("SESSION_BUSY", "这一轮结束后才能修改设置", 409)
        return fields

    return public_session(await _call(mutate_canvas_agent_session, project_id, session_id, update))


_UPLOAD_FORMATS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".gif": "GIF", ".webp": "WEBP"}


def verify_attachment(body: bytes, formats=None) -> None:
    from PIL import Image

    try:
        with Image.open(io.BytesIO(body), formats=formats) as image:
            if image.width * image.height > 40_000_000:
                raise ValueError("图片像素超限")
            image.verify()
    except (OSError, ValueError, SyntaxError, EOFError, Image.DecompressionBombError):
        raise HTTPException(422, detail="图片无效或像素超限") from None


@router.post(f"{SESSION}/attachments", status_code=201)
async def upload_attachment(project_id: str, session_id: str, file: UploadFile = File(...)):
    await _call(read_canvas_agent_session, project_id, session_id)
    title = (file.filename or "").replace("\\", "/").split("/")[-1]
    ext = Path(title).suffix.lower()
    limit = 25 * 1024 * 1024
    if ext not in _UPLOAD_FORMATS:
        raise CanvasToolError("INVALID_PARAMETERS", "附件需要 PNG、JPEG、WebP 或 GIF 图片", 422)
    body = await file.read(limit + 1)
    if len(body) > limit:
        raise CanvasToolError("INVALID_PARAMETERS", "附件需要 25 MiB 以内的图片", 422)
    await _call(verify_attachment, body, (_UPLOAD_FORMATS[ext],))
    aid = secrets.token_hex(16) + ext
    await _call(save_canvas_agent_upload, project_id, session_id, aid, body)
    return {"attachment_id": aid, "title": title[:120], "kind": "image",
            "metadata": await _call(extract_image_metadata, body)}


@router.get(f"{SESSION}/attachments/{{attachment_id}}")
async def get_attachment(project_id: str, session_id: str, attachment_id: str):
    await _call(read_canvas_agent_session, project_id, session_id)
    path = await _call(canvas_agent_upload_path, project_id, session_id, attachment_id)
    if not path.is_file():
        raise CanvasToolError("INVALID_TARGET", "附件不存在", 404)
    return FileResponse(path, headers={"Cache-Control": "private, max-age=31536000, immutable"})


@router.post(f"{SESSION}/messages", response_model=CanvasAgentSession, status_code=202)
async def post_message(project_id: str, session_id: str,
                       payload: CanvasAgentTurnCreate) -> CanvasAgentSession:
    key = (project_id, session_id)
    async with _send_locks.setdefault(key, asyncio.Lock()):
        task = _tasks.get(key)
        if task and payload.skill and agent_waits.detachable(*key):
            await _call(skills.read_skill, payload.skill)
        if task and agent_waits.request_detach(*key):
            await asyncio.shield(task)
        if not await _previous_turn_done(*key):
            raise CanvasToolError("SESSION_BUSY", "上一轮还没结束", 409)
        await _call(recover_if_stale, await _call(read_canvas_agent_session, *key))
        session = await _call(
            runtime.begin_user_turn, *key, payload.text, payload.node_ids, payload.skill,
            referenced_project_ids=payload.referenced_project_ids,
            attachment_ids=payload.attachment_ids, recipe_contexts=payload.recipe_contexts,
        )
        _schedule(*key)
        return public_session(session)


@router.post(f"{SESSION}/approvals", response_model=CanvasAgentSession, status_code=202)
async def post_approvals(project_id: str, session_id: str,
                         payload: CanvasAgentApprovalsSubmit) -> CanvasAgentSession:
    if not await _previous_turn_done(project_id, session_id):
        raise CanvasToolError("SESSION_BUSY", "上一轮还没结束", 409)
    decisions = {decision.call_id: decision.approve for decision in payload.decisions}
    items = {decision.call_id: decision.items for decision in payload.decisions
             if decision.approve and decision.items is not None}
    key = (project_id, session_id)
    if key in _resolving:
        raise CanvasToolError("SESSION_BUSY", "没有待确认的操作", 409)
    _resolving.add(key)
    try:
        session = await _call(runtime.resolve_approvals, project_id, session_id, decisions, items)
        if session.status == "running":
            _schedule(project_id, session_id)
    finally:
        _resolving.discard(key)
    return public_session(session)


@router.get(f"{SESSION}/approvals/{{call_id}}/items", response_model=CanvasAgentBatchItems, response_model_exclude_unset=True)
async def get_batch_items(project_id: str, session_id: str, call_id: str) -> CanvasAgentBatchItems:
    """批量生成确认卡的逐项数据；只有本机页面能访问（Agent 连接只能用 /api/canvas-agent/ 下的工具）。"""
    return CanvasAgentBatchItems(**await _call(runtime.batch_items, project_id, session_id, call_id))


@router.get(f"{SESSION}/plan", response_model=CanvasAgentPlan | None)
async def get_plan(project_id: str, session_id: str) -> CanvasAgentPlan | None:
    """Agent 用 update_plan 写的待办；没写过或文件读不出时为 null。"""
    from character_workflow.lib import canvas_agent_plans as plans

    await _call(read_canvas_agent_session, project_id, session_id)  # 会话不存在 → 404
    return await _call(plans.read_plan, project_id, session_id)


@router.post(f"{SESSION}/cancel", response_model=CanvasAgentSession)
async def post_cancel(project_id: str, session_id: str) -> CanvasAgentSession:
    task = _tasks.get((project_id, session_id))
    if task is not None and not task.done():
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
    session = await _call(read_canvas_agent_session, project_id, session_id)
    if session.status == "awaiting_approval" or (
        session.status == "running" and not is_running(project_id, session_id)
    ):
        ws = runtime.CanvasWorkspace(project_id, session_id)
        # 只收尾看到的那个状态：期间用户点了确认（已认领、正在执行），交给确认流程。
        session = await _call(runtime.finish_failed, ws, ws.turn_id(session), "interrupted", "已停止",
                              None, frozenset({session.status}))
        runtime.notify_session(hub.broadcast, project_id, session_id)
    return public_session(await _call(recover_if_stale, session))


class _SaveSkillBody(BaseModel):
    description: str
    body: str


@router.get("/agent/skills")
async def get_skills() -> dict:
    def listing():
        rows = skills.list_skills()
        _, omitted = SkillCatalog.capture(rows).directory()
        return {
            "skills": [row.as_dict() for row in rows],
            "omitted_count": omitted,
            "personal_bytes": skills.personal_text_bytes(rows),
            "personal_bytes_limit": skills.MAX_PERSONAL_TEXT_BYTES,
        }
    return await asyncio.to_thread(listing)


@router.get("/agent/skills/{name}")
async def get_skill_detail(name: str) -> dict:
    return await asyncio.to_thread(skills.get_skill_detail, name)


@router.put("/agent/skills/{name}")
async def put_skill(name: str, payload: _SaveSkillBody) -> dict:
    info = await asyncio.to_thread(skills.save_personal_skill, name, payload.description, payload.body)
    return info.as_dict()


async def _read_upload(upload: UploadFile, budget: int) -> bytes:
    data = await upload.read(budget + 1)
    if len(data) > budget:
        raise CanvasToolError("CONTENT_TOO_LARGE", skills.TOO_LARGE, 413)
    return data


@router.post("/agent/skills/import")
async def import_skill(
    files: list[UploadFile] = File(...),
    paths: list[str] = Form(default=[]),
    replace: bool = Form(default=False),
) -> dict:
    """zip（单个 .zip 文件）、文件夹（paths 与 files 一一对应的相对路径）或单个 SKILL.md。"""
    if len(files) > skills.MAX_SCANNED_ENTRIES:
        raise CanvasToolError("CONTENT_TOO_LARGE", "Skill 包条目过多", 413)
    if len(files) == 1 and (files[0].filename or "").lower().endswith(".zip"):
        payload = await _read_upload(files[0], skills.MAX_TOTAL_BYTES)
        contents = await asyncio.to_thread(skills.files_from_zip, payload)
    else:
        if paths and len(paths) != len(files):
            raise CanvasToolError("INVALID_PARAMETERS", "文件与路径数量不一致", 422)
        contents, budget = {}, skills.MAX_TOTAL_BYTES
        for index, upload in enumerate(files):
            data = await _read_upload(upload, budget)
            budget -= len(data)
            path = paths[index] if paths else (upload.filename or "SKILL.md")
            if path in contents:
                raise CanvasToolError("INVALID_PARAMETERS", f"重复的文件路径 {path}", 422)
            contents[path] = data
    info = await asyncio.to_thread(lambda: skills.install_skill(contents, replace=replace))
    return info.as_dict()


@router.delete("/agent/skills/{name}", status_code=204)
async def remove_skill(name: str) -> Response:
    await asyncio.to_thread(skills.delete_skill, name)
    return Response(status_code=204)


def register_canvas_chat_routes(app: FastAPI) -> None:
    app.include_router(router)
