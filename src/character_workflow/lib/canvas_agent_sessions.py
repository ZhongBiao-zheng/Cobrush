"""Project-scoped Canvas Agent session files.

The session directory is a cold sidecar domain: it never participates in Canvas
Document autosave and each session owns its own revision and lock.
"""
from __future__ import annotations

import json
import logging
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from pydantic import ValidationError

from character_workflow.lib import data_root
from character_workflow.lib.agent_skill_catalog import SkillCatalog
from character_workflow.lib.atomic_io import (
    atomic_write_bytes, atomic_write_json, read_text_with_retry,
)
from character_workflow.lib.canvas_projects import (
    canvas_project_dir,
)
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.schemas import (
    CanvasAgentMessage,
    CanvasAgentMessageCreate,
    CanvasAgentSession,
    CanvasAgentSessionList,
    CanvasAgentSessionSummary,
    StoredAgentMessage,
)


logger = logging.getLogger(__name__)

_SESSION_ID = re.compile(r"^session-[a-z0-9-]{8,64}$")


class CanvasAgentSessionStateError(ValueError):
    """A single session file exists but cannot be trusted."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _sessions_dir(project_id: str) -> Path:
    return canvas_project_dir(project_id) / "agent" / "sessions"


def _validate_session_id(session_id: str) -> str:
    if _SESSION_ID.fullmatch(session_id) is None:
        raise KeyError(session_id)
    return session_id


def canvas_agent_plan_path(project_id: str, session_id: str) -> Path:
    """会话的待办 sidecar（canvas_agent_plans）；删会话时一起删。"""
    _validate_session_id(session_id)
    return canvas_project_dir(project_id) / "agent" / "plans" / f"{session_id}.json"


def context_budget_path(project_id, session_id):
    return _sessions_dir(project_id).parent / "context-budget" / f"{_validate_session_id(session_id)}.json"


def _catalog_path(project_id, session_id):
    return _sessions_dir(project_id).parent / "skill-catalogs" / f"{_validate_session_id(session_id)}.json"


def skill_catalog(project_id, session_id):
    with file_lock(_session_lock_path(project_id, session_id)):
        if not _session_path(project_id, session_id).is_file():
            return SkillCatalog.capture()
        return SkillCatalog.for_session(_catalog_path(project_id, session_id),
                                     created_at=lambda: _read_session_unlocked(project_id, session_id).created_at)


def canvas_agent_submissions_dir(project_id: str, session_id: str) -> Path:
    """会话里生成类调用的回执（canvas_agent_runtime.run_canvas_call）；删会话时一起删。"""
    _validate_session_id(session_id)
    return canvas_project_dir(project_id) / "agent" / "submissions" / session_id


def canvas_agent_uploads_dir(project_id: str, session_id: str) -> Path:
    return canvas_project_dir(project_id) / "agent" / "uploads" / _validate_session_id(session_id)


def canvas_agent_upload_path(project_id: str, session_id: str, attachment_id: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{32}\.[a-z0-9]+", attachment_id):
        raise KeyError(attachment_id)
    return canvas_agent_uploads_dir(project_id, session_id) / attachment_id


def save_canvas_agent_upload(project_id: str, session_id: str, aid: str, body: bytes) -> None:
    # Hold the same project lock as delete so a late upload cannot recreate a trashed sidecar.
    with file_lock(canvas_agent_sessions_lock_path(project_id)):
        if not _session_path(project_id, session_id).is_file():
            raise KeyError(session_id)
        atomic_write_bytes(canvas_agent_upload_path(project_id, session_id, aid), body)


def _session_path(project_id: str, session_id: str) -> Path:
    _validate_session_id(session_id)
    return _sessions_dir(project_id) / f"{session_id}.json"


def _session_lock_path(project_id: str, session_id: str) -> Path:
    _validate_session_id(session_id)
    return (
        data_root.runtime_dir()
        / "locks"
        / f"canvas-agent-{project_id}-{session_id}.lock"
    )


def canvas_agent_sessions_lock_path(project_id: str) -> Path:
    """Return the cold-sidecar domain lock, separate from Canvas autosave."""
    canvas_project_dir(project_id)
    return data_root.runtime_dir() / "locks" / f"canvas-agent-{project_id}.lock"


# Older releases strictly validate session messages. Keep optional output fields beside
# the session. Publish metadata first: a failed session write leaves only unreachable IDs.
def output_path(session_path):
    return session_path.parent.parent / "turn-outcomes" / session_path.name


def save_session_output(path, session, previous_sequence):
    data = session.model_dump(mode="json")
    stored_fields = StoredAgentMessage.model_fields
    metadata = {}
    new_results = False
    for message in data["messages"]:
        fields = {k: message.pop(k) for k in message.keys() - stored_fields.keys()}
        if fields:
            metadata[message["message_id"]] = fields
            new_results |= message["sequence"] > previous_sequence
    if new_results:
        sidecar = output_path(path)
        sidecar.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(sidecar, metadata)
    atomic_write_json(path, data)


def read_session_output(path, model):
    data = json.loads(read_text_with_retry(path))
    try:
        metadata = json.loads(read_text_with_retry(output_path(path)))
    except FileNotFoundError:
        metadata = {}
    if metadata and isinstance(data, dict):
        for message in data.get("messages") or []:
            if isinstance(message, dict):
                message.update(metadata.get(message.get("message_id"), {}))
    return model.model_validate(data)


def _read_session_unlocked(project_id: str, session_id: str) -> CanvasAgentSession:
    path = _session_path(project_id, session_id)
    if not path.is_file():
        raise KeyError(session_id)
    try:
        session = read_session_output(path, CanvasAgentSession)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValidationError) as error:
        raise CanvasAgentSessionStateError(session_id) from error
    if session.session_id != session_id or session.project_id != project_id:
        raise CanvasAgentSessionStateError(session_id)
    return session


def read_canvas_agent_session(project_id: str, session_id: str) -> CanvasAgentSession:
    _validate_session_id(session_id)
    with file_lock(canvas_agent_sessions_lock_path(project_id)):
        with file_lock(_session_lock_path(project_id, session_id)):
            return _read_session_unlocked(project_id, session_id)


def list_canvas_agent_sessions(project_id: str) -> CanvasAgentSessionList:
    from character_workflow.lib.agent_waits import detachable
    with file_lock(canvas_agent_sessions_lock_path(project_id)):
        directory = _sessions_dir(project_id)
        if not directory.exists():
            return CanvasAgentSessionList(sessions=[], corrupt_session_ids=[])
        sessions: list[CanvasAgentSession] = []
        corrupt_ids: list[str] = []
        for path in sorted(directory.glob("session-*.json")):
            session_id = path.stem
            if _SESSION_ID.fullmatch(session_id) is None:
                logger.warning("skipping invalid Canvas Agent session filename: %s", path.name)
                continue
            try:
                with file_lock(_session_lock_path(project_id, session_id)):
                    sessions.append(_read_session_unlocked(project_id, session_id))
            except CanvasAgentSessionStateError:
                logger.warning("isolating corrupt Canvas Agent session: %s", session_id)
                corrupt_ids.append(session_id)
    summaries = [
        CanvasAgentSessionSummary(
            session_id=session.session_id,
            project_id=session.project_id,
            title=session.title,
            status=session.status,
            detachable=session.status == "running" and detachable(project_id, session.session_id),
            revision=session.revision,
            sequence=session.sequence,
            message_count=len(session.messages),
            created_at=session.created_at,
            updated_at=session.updated_at,
        )
        for session in sorted(sessions, key=lambda item: item.updated_at, reverse=True)
    ]
    return CanvasAgentSessionList(sessions=summaries, corrupt_session_ids=sorted(corrupt_ids))


def public_session(session: CanvasAgentSession) -> CanvasAgentSession:
    """会话接口返回给页面的样子：去掉历史里的 Gemini thought signature（可能很大，页面也不用）。

    只用于输出，不落盘；落盘的会话文件保留签名，下一轮要发回 Gemini（ADR-0044 第 5 批）。"""
    from character_workflow.lib.llm_protocols.gemini import drop_signatures
    return session.model_copy(update={"history": drop_signatures(session.history)})


def create_canvas_agent_session(project_id: str, title: str) -> CanvasAgentSession:
    with file_lock(canvas_agent_sessions_lock_path(project_id)):
        directory = _sessions_dir(project_id)
        directory.mkdir(parents=True, exist_ok=True)
        for _attempt in range(20):
            session_id = f"session-{secrets.token_hex(8)}"
            path = _session_path(project_id, session_id)
            if not path.exists():
                break
        else:  # pragma: no cover - cryptographic collision guard
            raise RuntimeError("failed to allocate a unique Canvas Agent session id")
        timestamp = _now()
        session = CanvasAgentSession(
            session_id=session_id,
            project_id=project_id,
            title=title,
            created_at=timestamp,
            updated_at=timestamp,
        )
        with file_lock(_session_lock_path(project_id, session_id)):
            if path.exists():  # pragma: no cover - collision after allocation
                raise RuntimeError("Canvas Agent session id was claimed concurrently")
            SkillCatalog.for_session(_catalog_path(project_id, session_id))
            atomic_write_json(path, session.model_dump(mode="json"))
        return session


def append_canvas_agent_message(
    project_id: str,
    session_id: str,
    payload: CanvasAgentMessageCreate,
    expected_revision: int,
) -> CanvasAgentSession:
    _validate_session_id(session_id)
    timestamp = _now()
    with file_lock(canvas_agent_sessions_lock_path(project_id)):
        with file_lock(_session_lock_path(project_id, session_id)):
            current = _read_session_unlocked(project_id, session_id)
            if current.revision != expected_revision:
                raise RuntimeError(f"revision_conflict:{current.revision}")
            message = CanvasAgentMessage(
                **payload.model_dump(mode="python"),
                message_id=f"message-{secrets.token_hex(8)}",
                sequence=current.sequence + 1,
                created_at=timestamp,
            )
            updated = current.model_copy(update={
                "revision": current.revision + 1,
                "sequence": message.sequence,
                "messages": [*current.messages, message],
                "updated_at": timestamp,
            })
            # model_copy does not revalidate nested invariants; validate before writing.
            updated = CanvasAgentSession.model_validate(updated.model_dump(mode="python"))
            save_session_output(_session_path(project_id, session_id), updated, current.sequence)
        return updated


def with_appended_messages(
    session: CanvasAgentSession,
    payloads: list[CanvasAgentMessageCreate],
    timestamp: str,
) -> dict:
    """Return the `messages` / `sequence` update that appends payloads in order."""
    messages = list(session.messages)
    sequence = session.sequence
    for payload in payloads:
        sequence += 1
        messages.append(CanvasAgentMessage(
            **payload.model_dump(mode="python"),
            message_id=f"message-{secrets.token_hex(8)}",
            sequence=sequence,
            created_at=timestamp,
        ))
    return {"messages": messages, "sequence": sequence}


def mutate_canvas_agent_session(
    project_id: str,
    session_id: str,
    update: Callable[[CanvasAgentSession, str], dict],
    expected_revision: int | None = None,
) -> CanvasAgentSession:
    """Locked read → update(session, now) field dict → validate → write.

    The runtime passes no expected_revision: it is the session's only writer while a turn runs,
    and the routes refuse settings changes during that time."""
    _validate_session_id(session_id)
    timestamp = _now()
    with file_lock(canvas_agent_sessions_lock_path(project_id)):
        with file_lock(_session_lock_path(project_id, session_id)):
            current = _read_session_unlocked(project_id, session_id)
            if expected_revision is not None and current.revision != expected_revision:
                raise RuntimeError(f"revision_conflict:{current.revision}")
            fields = update(current, timestamp)
            updated = CanvasAgentSession.model_validate({
                **current.model_dump(mode="python"),
                **fields,
                "revision": current.revision + 1,
                "updated_at": timestamp,
            })
            save_session_output(_session_path(project_id, session_id), updated, current.sequence)
        return updated


def delete_canvas_agent_session(
    project_id: str,
    session_id: str,
    expected_revision: int,
) -> str:
    """会话文件、待办与生成回执一起移进回收站（规格 2.1：对话进回收站、不弹确认、可撤销），返回 trash_id。
    还原就是原样移回：会话目录按文件列出，不需要另外重建索引。"""
    from character_workflow.lib import trash

    _validate_session_id(session_id)
    with file_lock(canvas_agent_sessions_lock_path(project_id)):
        with file_lock(_session_lock_path(project_id, session_id)):
            current = _read_session_unlocked(project_id, session_id)
            if current.revision != expected_revision:
                raise RuntimeError(f"revision_conflict:{current.revision}")
            sidecars = [path for path in (output_path(_session_path(project_id, session_id)),
                                          canvas_agent_plan_path(project_id, session_id),
                                          canvas_agent_uploads_dir(project_id, session_id),
                                          _catalog_path(project_id, session_id),
                                          context_budget_path(project_id, session_id),
                                          canvas_agent_submissions_dir(project_id, session_id))
                        if path.exists()]
            from character_workflow.lib.canvas_agent_runtime import discard_paused_media
            trash_id = trash.move_to_trash(
                "conversation",
                current.title,
                [_session_path(project_id, session_id), *sidecars],
                {"workspace": "canvas", "project_id": project_id, "session_id": session_id},
            )
            discard_paused_media(project_id, session_id)
            return trash_id
