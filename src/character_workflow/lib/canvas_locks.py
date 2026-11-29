"""Project-scoped canvas locks. Only direct selections are persisted."""
from __future__ import annotations

from collections.abc import Iterable
from typing import Literal

from pydantic import BaseModel, Field

from character_workflow.lib.atomic_io import atomic_write_json
from character_workflow.lib.canvas_projects import (
    CanvasDocumentError, _now, _read_canvas_document_unlocked, _recover_canvas_transactions_unlocked,
    canvas_project_dir, canvas_project_lock_path,
)
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.schemas import CanvasDocument, CanvasNode


class CanvasLocks(BaseModel):
    node_ids: list[str] = Field(default_factory=list)
    revision: int = Field(default=0, ge=0)


class _StoredLocks(CanvasLocks):
    schema_version: Literal[1]
    updated_at: str


def _read_locks_unlocked(project_id: str) -> CanvasLocks:
    path = canvas_project_dir(project_id) / "locks.json"
    try:
        payload = path.read_bytes()
    except FileNotFoundError:
        return CanvasLocks()
    stored = _StoredLocks.model_validate_json(payload)
    return CanvasLocks(node_ids=stored.node_ids, revision=stored.revision)


def _existing_ids(document: CanvasDocument, ids: Iterable[str]) -> list[str]:
    return sorted(set(ids).intersection(node.id for node in document.nodes))


def read_document_with_locks(project_id: str) -> tuple[CanvasDocument, CanvasLocks]:
    with file_lock(canvas_project_lock_path(project_id)):
        return _read_document_with_locks_unlocked(project_id)


def _read_document_with_locks_unlocked(project_id: str) -> tuple[CanvasDocument, CanvasLocks]:
    _recover_canvas_transactions_unlocked(project_id)
    document = _read_canvas_document_unlocked(project_id)
    locks = _read_locks_unlocked(project_id)
    locks.node_ids = _existing_ids(document, locks.node_ids)
    return document, locks


def update_canvas_locks(
    project_id: str, action: Literal["lock", "unlock"], node_ids: list[str],
) -> CanvasLocks:
    from character_workflow.lib.canvas_media_operations import _operation_lock_path, _recover_transactions_owned
    from character_workflow.lib.canvas_runs import recover_canvas_transactions_unlocked

    with file_lock(_operation_lock_path(project_id)), file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        _recover_transactions_owned(project_id)
        document = _read_canvas_document_unlocked(project_id)
        existing = {node.id for node in document.nodes}
        requested = set(node_ids)
        if requested - existing:
            raise CanvasDocumentError("canvas_lock_unknown_node", "选中的节点已不存在，请刷新画布。")
        stored = _read_locks_unlocked(project_id)
        direct = existing.intersection(stored.node_ids)
        updated = sorted(direct | requested if action == "lock" else direct - requested)
        path = canvas_project_dir(project_id) / "locks.json"
        if not updated:
            path.unlink(missing_ok=True)
            return CanvasLocks()
        if set(updated) == set(stored.node_ids):
            return CanvasLocks(node_ids=updated, revision=stored.revision)
        locks = CanvasLocks(node_ids=updated, revision=stored.revision + 1)
        atomic_write_json(path, {**locks.model_dump(), "schema_version": 1, "updated_at": _now()})
        return locks


def _inherited_members(node: CanvasNode) -> list[str] | None:
    if node.type == "group":
        return node.data.member_node_ids
    if node.type == "image" and node.data.result_stack is not None:
        return node.data.result_stack.member_node_ids
    return None


def effective_locked_node_ids(document: CanvasDocument, direct_ids: Iterable[str]) -> set[str]:
    direct = set(direct_ids)
    if not direct:
        return set()
    nodes = {node.id: node for node in document.nodes}
    pending = list(nodes.keys() & direct)
    locked = set(pending)
    while pending:
        node = nodes[pending.pop()]
        for member in _inherited_members(node) or ():
            if member in nodes and member not in locked:
                locked.add(member)
                pending.append(member)
    return locked


def cover_has_locked_member(node: CanvasNode, locked: set[str]) -> bool:
    return (node.type == "image" and node.data.result_stack is not None
            and not locked.isdisjoint(node.data.result_stack.member_node_ids))


def assert_result_stack_regeneration_allowed(document: CanvasDocument, target: CanvasNode) -> None:
    """Called with the project lock when the new image batch will reuse this node."""
    if target.type != "image":
        return
    direct = _read_locks_unlocked(document.project_id).node_ids
    if target.id not in effective_locked_node_ids(document, direct):
        return
    if target.data.result_stack is not None or any(
        node.type == "image" and node.data.result_stack and target.id in node.data.result_stack.member_node_ids
        for node in document.nodes
    ):
        raise CanvasDocumentError("canvas_node_locked", f"节点已锁定：{target.title}。请先解锁再重新生成。")


def _same_geometry(before: CanvasNode, after: CanvasNode) -> bool:
    if (abs(before.position.x - after.position.x) > 1e-3
            or abs(before.position.y - after.position.y) > 1e-3):
        return False
    if before.size is None or after.size is None:
        return before.size is after.size
    return (abs(before.size.width - after.size.width) <= 1e-3
            and abs(before.size.height - after.size.height) <= 1e-3)


def assert_locked_nodes_preserved(
    current: CanvasDocument, submitted: CanvasDocument, direct_ids: Iterable[str],
) -> None:
    locked = effective_locked_node_ids(current, direct_ids)
    if not locked:
        return
    after = {node.id: node for node in submitted.nodes}
    violations = set()
    for node in current.nodes:
        other = after.get(node.id)
        if node.id in locked:
            members = _inherited_members(node)
            if (other is None or node.type != other.type or not _same_geometry(node, other)
                    or (members is not None and members != _inherited_members(other))):
                violations.add(node.id)
        elif other is not None and cover_has_locked_member(node, locked) and not _same_geometry(node, other):
            violations.update(locked.intersection(node.data.result_stack.member_node_ids))
    if violations:
        titles = "、".join([node.title for node in current.nodes if node.id in violations][:3])
        if len(violations) > 3:
            titles += f"等 {len(violations)} 个节点"
        raise CanvasDocumentError("canvas_node_locked", f"节点已锁定：{titles}。请先解锁再修改。")
