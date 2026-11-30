"""Studio 对话及其附件。会话锁位于目录外，可在 Windows 上持锁删除附件。"""

from __future__ import annotations

import secrets
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from pathlib import Path

from character_workflow.lib import agent_waits, data_root, jobs, trash
from character_workflow.lib.agent_skill_catalog import SkillCatalog
from character_workflow.lib.canvas_agent_sessions import _validate_session_id, output_path, read_session_output, save_session_output
from character_workflow.lib.canvas_tool_common import CanvasToolError
from character_workflow.lib.file_lock import file_lock, try_file_lock
from character_workflow.lib.schemas import StudioAgentSession


DEFAULT_SESSION_ID = "session-default-studio"
DEFAULT_SESSION_TITLE = "默认对话"


def root() -> Path:
    return data_root.resolve_data_root() / "studio-agent"


def _lock_path(sid):
    return data_root.runtime_dir() / "locks" / f"studio-agent-{_validate_session_id(sid)}.lock"


@contextmanager
def _delete_lock(path):
    with try_file_lock(path.with_suffix(".delete.lock")) as acquired:
        if not acquired:
            raise CanvasToolError("SESSION_DELETING", "对话正在删除", 409)
        yield


@contextmanager
def _lock(sid):
    path = _lock_path(sid)
    with file_lock(path), _delete_lock(path):
        yield


def session_path(sid):
    return root() / "sessions" / f"{_validate_session_id(sid)}.json"


def plan_path(sid):
    return root() / "plans" / f"{_validate_session_id(sid)}.json"


def context_budget_path(sid):
    return root() / "context-budget" / f"{_validate_session_id(sid)}.json"


def _catalog_path(sid):
    return root() / "skill-catalogs" / f"{_validate_session_id(sid)}.json"


def skill_catalog(sid):
    with _lock(sid):
        if not session_path(sid).is_file():
            raise CanvasToolError("NOT_FOUND", "找不到这个对话", 404)
        return SkillCatalog.for_session(_catalog_path(sid),
                                     created_at=lambda: _read(sid).created_at)


def upload_dir(sid):
    return root() / "uploads" / _validate_session_id(sid)


def now():
    return datetime.now(timezone.utc).isoformat()


def create(settings):
    sid = "session-" + secrets.token_hex(12)
    with _lock(sid):
        return _create_locked(sid, settings)


def _create_locked(sid, settings):
    timestamp = now()
    session = StudioAgentSession(
        session_id=sid,
        created_at=timestamp,
        updated_at=timestamp,
        **({"title": "新对话"} | settings),
    )
    SkillCatalog.for_session(_catalog_path(sid))
    _save(session)
    return session


def _save(session, previous_sequence=0):
    path = session_path(session.session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    save_session_output(path, session, previous_sequence)


def _read(sid):
    try:
        session = read_session_output(session_path(sid), StudioAgentSession)
    except FileNotFoundError:
        raise CanvasToolError("NOT_FOUND", "找不到这个对话", 404) from None
    if session.session_id != sid:
        raise ValueError("会话文件与标识不符")
    return session


@contextmanager
def locked_session(sid):
    with _lock(sid):
        if sid == DEFAULT_SESSION_ID and not session_path(sid).exists():
            session = _create_locked(sid, {"title": DEFAULT_SESSION_TITLE})
        else:
            session = _read(sid)
        yield session


def read(sid):
    if sid == DEFAULT_SESSION_ID and not session_path(sid).exists():
        with locked_session(sid) as session:
            return session
    return _read(sid)


def owns_job(sid, job):
    return job.namespace == "studio" and (job.studio_agent_session_id or DEFAULT_SESSION_ID) == sid


def summaries():
    fields = {"session_id", "title", "updated_at", "status", "revision"}
    if not session_path(DEFAULT_SESSION_ID).exists():
        read(DEFAULT_SESSION_ID)
    sessions = []
    for path in (root() / "sessions").glob("session-*.json"):
        try:
            row = read(path.stem)
        except (ValueError, OSError, CanvasToolError):
            continue
        sessions.append({**row.model_dump(include=fields), **_wait_fields(row)})
    return sorted(sessions, key=lambda row: (row["session_id"] == DEFAULT_SESSION_ID, row["updated_at"]),
                  reverse=True)


def mutate(sid, update):
    with locked_session(sid) as current:
        timestamp = now()
        fields = update(current, timestamp)
        if not fields:
            return current
        updated = StudioAgentSession.model_validate(
            current.model_dump()
            | fields
            | {
                "revision": current.revision + 1,
                "updated_at": timestamp,
            }
        )
        _save(updated, current.sequence)
        return updated


def _return_jobs_to_default(sid):
    """把这段对话的任务退回默认对话，返回 {job_id: turn_id}，还原时按它把任务认领回来。"""
    # 删除要求完整枚举，避免读取失败被普通列表跳过，留下指向已删除会话的任务。
    returned = {}
    for job in jobs.list_jobs(strict=True):
        if job.studio_agent_session_id != sid:
            continue
        with jobs.job_lock(job.job_id):
            try:
                current = jobs.read_job(job.job_id)
            except FileNotFoundError:
                continue
            if current.studio_agent_session_id == sid:
                returned[current.job_id] = current.studio_agent_turn_id
                jobs.write_job_under_lock(current.model_copy(update={
                    "studio_agent_session_id": None, "studio_agent_turn_id": None,
                }))
    return returned


def _reclaim_jobs(sid, returned):
    for job_id, turn_id in returned.items():
        with jobs.job_lock(job_id):
            try:
                current = jobs.read_job(job_id)
            except FileNotFoundError:
                continue
            if current.studio_agent_session_id is None:
                jobs.write_job_under_lock(current.model_copy(update={
                    "studio_agent_session_id": sid, "studio_agent_turn_id": turn_id,
                }))


def _restore_conversation(entry, restore_files):
    """还原创作台对话：持会话锁移回文件，再把删除时退回默认对话、之后没被别处认领的任务认领回来。"""
    sid = entry.meta.get("session_id")
    if entry.meta.get("workspace") != "studio" or not isinstance(sid, str):
        restore_files()
        return
    with _lock(sid):
        restore_files()
    returned = entry.meta.get("jobs")
    _reclaim_jobs(sid, returned if isinstance(returned, dict) else {})


trash.register_restore_handler("conversation", _restore_conversation)


@contextmanager
def delete(sid, revision):
    # 先等已持写锁的操作退出，同时核对版本、认领删除；停任务期间新写入立即返回。
    # 普通写锁此时必须放开，否则后台任务的取消清理会与等待它退出的 DELETE 互锁。
    path = _lock_path(sid)
    with ExitStack() as deleting:
        with file_lock(path):
            if read(sid).revision != revision:
                raise CanvasToolError("REVISION_CONFLICT", "对话已更新", 409)
            deleting.enter_context(_delete_lock(path))
        yield
        title = read(sid).title
        try:
            returned = _return_jobs_to_default(sid)
        except (OSError, ValueError) as error:
            raise CanvasToolError("JOB_REASSIGN_FAILED", "任务退回默认对话失败，请重试", 500) from error
        # 对话移进回收站（30 天内可还原），作品已留在默认对话里。
        paths = [path for path in (session_path(sid), output_path(session_path(sid)), plan_path(sid), context_budget_path(sid), _catalog_path(sid), upload_dir(sid)) if path.exists()]
        try:
            trash.move_to_trash("conversation", title, paths,
                                {"workspace": "studio", "session_id": sid, "jobs": returned})
            from character_workflow.lib.canvas_agent_runtime import discard_paused_media
            discard_paused_media(None, sid)
        except PermissionError:
            # Windows 可能仍有附件正在读取：整条移回原处，保留会话入口让用户能重试。
            _reclaim_jobs(sid, returned)
            raise CanvasToolError("SESSION_BUSY", "附件正在使用，请稍后重试", 409) from None


def _wait_fields(session):
    return ({"detachable": True} if session.status == "running"
            and agent_waits.detachable(None, session.session_id) else {})


def public(session):
    return session.model_dump(
        exclude={"history": True, "uploads": True, "pending_approvals": {"__all__": {"arguments"}}}
    ) | _wait_fields(session)
