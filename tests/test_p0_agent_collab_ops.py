"""P0-1: Agent 增量协同广播、节点级防覆盖、局部别名 `as` 与 Auto 删除确认测试。"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.lib import canvas_agent_tools as tools
from character_workflow.lib import collab_ops
from character_workflow.lib.canvas_agent_schema import ApplyChangesInput
from character_workflow.lib.canvas_projects import (
    create_canvas_project,
    read_canvas_document,
)
from character_workflow.lib.canvas_tool_common import CanvasToolError
from viewer_server import collab_room

LOCAL = SimpleNamespace(kind="local")


def _new_project_with_text(title="测试画布"):
    project = create_canvas_project(title)
    doc = read_canvas_document(project.project_id)
    tools.apply_changes(LOCAL, ApplyChangesInput.model_validate({
        "project_id": project.project_id,
        "expected_revision": doc.revision,
        "changes": [{
            "op": "add_text",
            "node_id": "txt-1",
            "title": "文案",
            "text": "初始内容",
            "position": {"x": 0, "y": 0},
        }],
    }))
    return project.project_id, read_canvas_document(project.project_id)


def test_apply_changes_supports_as_alias_and_dollar_ref():
    project_id, doc = _new_project_with_text()
    payload = ApplyChangesInput.model_validate({
        "project_id": project_id,
        "expected_revision": doc.revision,
        "changes": [
            {"op": "add_text", "as": "brief", "title": "需求", "text": "主角设定", "position": {"x": 100, "y": 0}},
            {"op": "add_surface", "as": "hero", "kind": "image", "title": "主角图", "position": {"x": 360, "y": 0}},
            {"op": "connect", "source_node_id": "$brief", "target_node_id": "hero"},
            {"op": "set_text", "node_id": "$brief", "text": "主角设定（已更新）"},
        ],
    })
    res = tools.apply_changes(LOCAL, payload)
    assert "brief" in res["aliases"]
    assert "hero" in res["aliases"]
    brief_id = res["aliases"]["brief"]
    hero_id = res["aliases"]["hero"]
    updated = read_canvas_document(project_id)
    assert any(e.source_node_id == brief_id and e.target_node_id == hero_id for e in updated.connections)
    brief_node = next(n for n in updated.nodes if n.id == brief_id)
    assert updated.content_versions[brief_node.data.current_version_id].text == "主角设定（已更新）"


def test_agent_apply_changes_pushes_incremental_op_applied_to_active_collab_room():
    project_id, doc = _new_project_with_text()
    loop = asyncio.new_event_loop()
    member = collab_room.Member(client_id="guest-1", display_name="访客A", owner=False, loop=loop)
    room = collab_room.join(project_id, member)
    try:
        room.refresh(notify=False)
        # 清空 join 时的 presence
        member.pending_presence = None
        payload = ApplyChangesInput.model_validate({
            "project_id": project_id,
            "expected_revision": doc.revision,
            "changes": [{"op": "set_text", "node_id": "txt-1", "text": "Agent 改写"}],
        })
        res = tools.apply_changes(
            LOCAL, payload, actor_client_id="agent:s1", actor_name="Agent", base_revision=doc.revision,
        )
        # 触发事件循环里的 call_soon_threadsafe 回调
        loop.run_until_complete(asyncio.sleep(0))
        event = member.queue.get_nowait()
        assert event["type"] == "op_applied"
        assert event["client_id"] == "agent:s1"
        assert event["revision"] == res["revision"]
        assert event["touched_node_ids"] == ["txt-1"]
        assert "delta" in event
        assert any(n["id"] == "txt-1" for n in event["delta"]["nodes"])
        # 后续轮询 refresh 不应再广播全量 document_sync
        room.refresh(notify=True)
        loop.run_until_complete(asyncio.sleep(0))
        assert member.queue.empty()
    finally:
        collab_room.release(room, member)
        loop.close()


def test_agent_blocks_silent_overwrite_when_collab_guest_touched_same_node():
    project_id, doc = _new_project_with_text()
    base_rev = doc.revision
    # 访客通过 collab_ops 修改 txt-1
    collab_ops.apply_op(
        project_id,
        {
            "op_id": "guest-op-1",
            "base_revision": base_rev,
            "kind": "node_update",
            "node_id": "txt-1",
            "patch": {"title": "访客刚改的标题"},
        },
        client_id="guest-1",
        actor_name="访客A",
        authorize=lambda: None,
    )
    with pytest.raises(CanvasToolError) as exc:
        runtime.execute_tool(
            project_id,
            "apply_changes",
            {"changes": [{"op": "set_text", "node_id": "txt-1", "text": "Agent 覆写"}]},
            last_read_revision=base_rev,
            session_id="sess-1",
        )
    assert exc.value.code == "DOCUMENT_CONFLICT"
    # 但若 Agent 改的是互不重叠的新节点，则允许合并落盘
    res, created = runtime.execute_tool(
        project_id,
        "apply_changes",
        {"changes": [{"op": "add_text", "title": "新节点", "text": "互不重叠", "position": {"x": 400, "y": 0}}]},
        last_read_revision=base_rev,
        session_id="sess-1",
    )
    assert len(created) == 1
    assert res["revision"] == base_rev + 2


def test_auto_mode_requires_confirmation_for_remove_node_but_not_disconnect():
    project_id, doc = _new_project_with_text()
    tools_list = runtime.build_tools()
    apply_tool = next(t for t in tools_list if t.name == "apply_changes")
    turn = runtime.TurnContext(project_id=project_id, permission_mode="auto", session_id="s-auto")
    ctx = SimpleNamespace(context=turn)

    async def check():
        remove_needs = await apply_tool.needs_approval(
            ctx,
            {"changes": [{"op": "remove_node", "node_id": "txt-1"}]},
            "call-del",
        )
        disconnect_needs = await apply_tool.needs_approval(
            ctx,
            {"changes": [{"op": "disconnect", "connection_id": "edge-missing"}]},
            "call-disc",
        )
        normal_needs = await apply_tool.needs_approval(
            ctx,
            {"changes": [{"op": "set_text", "node_id": "txt-1", "text": "普通修改"}]},
            "call-set",
        )
        return remove_needs, disconnect_needs, normal_needs

    remove_needs, disconnect_needs, normal_needs = asyncio.run(check())
    assert remove_needs is True
    assert disconnect_needs is False
    assert normal_needs is False
