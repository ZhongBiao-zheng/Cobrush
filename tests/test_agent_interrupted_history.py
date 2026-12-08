"""Drive both workspaces through the real SDK without opening a socket."""
import asyncio
import json

import httpx2
import pytest
from openai import AsyncOpenAI

from character_workflow.lib import canvas_agent_runtime as runtime, keys, studio_agent_sessions
from character_workflow.lib.canvas_agent_sessions import create_canvas_agent_session
from character_workflow.lib import canvas_agent_cost as cost
from character_workflow.lib.canvas_projects import create_canvas_project
from character_workflow.lib.studio_agent import StudioWorkspace
from tests.test_canvas_agent_batch import IMAGE_KEY
from tests.test_llm_protocols_gemini_agent import _chat_text, _chat_tool
from viewer_server import studio_agent_routes


@pytest.fixture
def harness(monkeypatch):
    monkeypatch.setattr(cost, "_estimate", lambda *args: 1.0)
    chat = keys.KeySpec(alias="chat", provider="custom", base_url="http://fixture.invalid/v1",
                        access_key="fixture", created_at="test", models=[keys.ModelSpec(
                            id="gpt-test", name="Chat", modality="text", protocol="openai-chat")])
    keys.write_keys_db(keys.KeysDB(keys=[chat, IMAGE_KEY]))
    submitted = []
    monkeypatch.setattr(runtime, "_schedule_canvas_job", submitted.append)
    model = {"model_alias": "chat", "model": "gpt-test", "permission_mode": "auto"}
    requests, replies = [], []

    async def upstream(request):
        requests.append(json.loads(request.content))
        result = replies.pop(0)
        if isinstance(result, asyncio.Event):
            result.set()
            await asyncio.Future()
        if isinstance(result, Exception):
            raise result
        return httpx2.Response(200, headers={"content-type": "text/event-stream"}, content=result)

    def client(*args):
        return AsyncOpenAI(base_url=chat.base_url, api_key="fixture", max_retries=0,
                           http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)))

    monkeypatch.setattr(runtime, "_agent_client", client)

    def setup(surface):
        if surface == "studio":
            sid = studio_agent_sessions.create(model).session_id
            ws = StudioWorkspace(sid, submitted.append)
            def begin(text, skill=None):
                studio_agent_routes.begin(sid, studio_agent_routes.Message(
                    client_message_id=text.encode().hex(), text=text, skill=skill))
        else:
            pid = create_canvas_project("画布").project_id
            sid = create_canvas_agent_session(pid, "对话").session_id
            ws = runtime.CanvasWorkspace(pid, sid)
            ws.mutate(lambda *_: model)
            def begin(text, skill=None):
                runtime.begin_user_turn(pid, sid, text, [], skill)
        return ws, begin
    return setup, submitted, requests, replies


def batch_script(surface, wait=False):
    names = ["猫 A", "猫 B"]
    if surface == "canvas":
        changes = []
        for i, name in enumerate(names):
            changes.extend([
                {"op": "add_surface", "node_id": f"cat-{i}", "kind": "image", "title": name,
                 "position": {"x": 0, "y": 0}},
                {"op": "set_draft", "node_id": f"cat-{i}", "alias": "img", "model": "gpt-image-2",
                 "mode": "image", "prompt": name}])
        first = _chat_tool("apply_changes", {"changes": changes})
        args = {"items": [{"surface_node_id": f"cat-{i}"} for i in range(2)]}
    else:
        first = _chat_tool("list_models", {})
        args = {"items": [{"kind": "image", "prompt": name, "alias": "img", "model": "gpt-image-2"}
                          for name in names], "wait": wait}
    second = _chat_tool("run_generations", args).replace(b"call_chat1", b"call_generate")
    first = first.replace(b'"tool_calls": [', b'"content": "Checking inputs.", "tool_calls": [', 1)
    return [first, second]


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", ["canvas", "studio"])
@pytest.mark.parametrize("end", ["stop", "error", "limit"])
async def test_completed_calls_reach_first_request_after_interruption(harness, monkeypatch, surface, end):
    setup, submitted, requests, replies = harness
    ws, begin = setup(surface)
    begin("两张猫")
    replies.extend(batch_script(surface))
    if end == "limit":
        monkeypatch.setattr(runtime, "MAX_TURNS", 2)
    elif end == "error":
        replies.append(ValueError("fixture failure"))
    else:
        waiting = asyncio.Event()
        replies.append(waiting)
    task = asyncio.create_task(runtime.run_workspace_turn(ws, lambda *_: None))
    if end == "stop":
        await asyncio.wait_for(waiting.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        await task
    session = ws.read()
    assert session.status == ("interrupted" if end == "stop" else "failed")
    assert len(submitted) == 2
    if end == "stop":
        assert session.messages[-1].text == "已停止，2 个生成仍在运行"
        assert len(session.messages[-1].references) == 2
    record = session.history[-1]["content"]
    assert "已提交生成" in record and "pending" in record
    assert all(record not in msg.text for msg in session.messages)
    if surface == "canvas":
        assert "cat-0「猫 A」" in record and "cat-1「猫 B」" in record
    else:
        assert all(jid in record for jid in submitted)
    replies.append(_chat_text("已收到"))
    begin("继续")
    await runtime.run_workspace_turn(ws, lambda *_: None)
    assert ws.read().status == "idle"
    messages = requests[-1]["messages"]
    assert any("Checking inputs." in str(m.get("content")) for m in messages if m["role"] == "assistant")
    calls = [c for m in messages for c in m.get("tool_calls", [])]
    assert [c["id"] for c in calls] == ["call_chat1", "call_generate"]
    outputs = [m for m in messages if m["role"] == "tool"]
    assert [m["tool_call_id"] for m in outputs] == [c["id"] for c in calls]
    batch = json.loads(outputs[-1]["content"])
    assert batch["submitted"] == len(submitted) == 2
    assert any(m["role"] == "assistant" and m["content"] == record for m in messages)


@pytest.mark.asyncio
@pytest.mark.parametrize("review", [False, True])
async def test_studio_wait_receipt_persists_and_is_replayed(harness, monkeypatch, review):
    setup, submitted, requests, replies = harness
    ws, begin = setup("studio")
    if review:
        ws.mutate(lambda *_: {"permission_mode": "review"})
    waits = []
    async def wait(ids):
        waits.append(ids)
        refs = [f"output:{jid}:0" for jid in ids]
        return {"runs": {jid: {"status": "done", "outputs": [{"media_ref": ref, "checks": ["尺寸"]}]}
                         for jid, ref in zip(ids, refs)}, "attach_images": refs}
    monkeypatch.setattr(ws, "wait", wait)
    replies.extend([batch_script("studio", wait=True)[1], _chat_text()])
    begin("生成")
    await runtime.run_workspace_turn(ws, lambda *_: None)
    if review:
        assert ws.read().status == "awaiting_approval" and not submitted and not waits
        runtime.resolve_workspace_approvals(ws, {"call_generate": True})
        await runtime.run_workspace_turn(ws, lambda *_: None)
    assert ws.read().status == "idle" and waits == [submitted]
    output, = [i["output"] for i in ws.read().history if i.get("type") == "function_call_output"]
    data = json.loads(output)
    assert data["attach_images"] == [f"output:{jid}:0" for jid in submitted]
    assert all(r["status"] == "done" and r["outputs"][0]["checks"] for r in data["runs"].values())
    replies.append(_chat_text())
    begin("回顾")
    await runtime.run_workspace_turn(ws, lambda *_: None)
    assert [m["content"] for m in requests[-1]["messages"] if m["role"] == "tool"] == [output]
    assert waits == [submitted]


@pytest.mark.parametrize("surface", ["studio", "canvas"])
def test_selected_skill_body_only_once_per_session(harness, surface):
    setup, *_ = harness
    ws, begin = setup(surface)
    name = runtime.skills.list_skills()[0].name
    begin("首次", name)
    ws.mutate(lambda *_: {"status": "idle"})
    begin("再次", name)
    first, second = ws.read().history
    assert runtime.skills.read_skill(name) in first["content"][-1]["text"]
    assert second["content"][-1]["text"] == f"已在本会话加载技能 {name}，按其中规则执行"


@pytest.mark.parametrize("surface", ["canvas", "studio"])
def test_unanswered_call_is_closed_before_later_assistant_text(harness, surface):
    setup, *_ = harness
    ws, begin = setup(surface)
    begin("停在确认前")
    call = {"type": "function_call", "name": "run_generation", "arguments": "{}", "call_id": "waiting"}
    approval = runtime.CanvasAgentApproval(call_id="waiting", tool="run_generation", arguments="{}", summary="生成")
    session = ws.mutate(lambda current, now: {
        "history": [*current.history, call, {"role": "assistant", "content": "等待确认"}],
        "status": "awaiting_approval", "pending_approvals": [approval],
    })
    ended = runtime.finish_failed(ws, ws.turn_id(session), "interrupted", "已停止")
    assert ended.history[-3] == {"type": "function_call_output", "call_id": "waiting",
                                 "output": runtime.STOPPED_OUTPUT}
    assert ended.history[-2]["content"] == "等待确认"
    assert "未执行：run_generation" in ended.history[-1]["content"]


@pytest.mark.parametrize("name", ["run_generation", "run_generations"])
def test_canvas_replay_uses_original_receipt_after_reload(harness, name):
    setup, submitted, _, _ = harness
    ws, begin = setup("canvas")
    begin("建猫")
    from tests.test_canvas_agent_batch import _surfaces
    _surfaces(ws.project_id, {"a": "gpt-image-2", "b": "gpt-image-2"})
    rows = [{"surface_node_id": node} for node in ["a", "b"]]
    args = rows[0] if name == "run_generation" else {"items": rows}
    approval = runtime.CanvasAgentApproval(call_id="replay", tool=name, arguments=json.dumps(args), summary="生成")

    ws.save_approval_quote(ws.read(), approval.call_id, args, [])

    def approved():
        reopened = runtime.CanvasWorkspace(ws.project_id, ws.session_id)
        return reopened.execute_approved(reopened.read(), approval, set(), frozenset())[0]

    old = approved()
    assert approved() == old
    expected_count = 1 if name == "run_generation" else 2
    assert len(submitted) == expected_count
    # Simulate process exit after the job transaction, before the call-level receipt was written.
    runtime._receipt_path(ws.project_id, ws.session_id, approval.call_id, 1).unlink()
    recovered = json.loads(approved())
    original = json.loads(old)
    if name == "run_generation":
        assert recovered["run_id"] == original["run_id"]
    else:
        assert recovered["items"] == original["items"]
    assert len(submitted) == expected_count


@pytest.mark.asyncio
async def test_stop_during_studio_wait_keeps_submitted_receipt(harness, monkeypatch):
    setup, submitted, _, replies = harness
    ws, begin = setup("studio")
    waiting = asyncio.Event()
    async def wait(ids):
        waiting.set()
        await asyncio.Future()
    monkeypatch.setattr(ws, "wait", wait)
    replies.append(batch_script("studio", wait=True)[1])
    begin("提交")
    task = asyncio.create_task(runtime.run_workspace_turn(ws, lambda *_: None))
    await asyncio.wait_for(waiting.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    session = ws.read()
    assert session.error == "已停止，2 个生成仍在运行"
    out, = [i for i in session.history if i.get("type") == "function_call_output"]
    assert [r["job_id"] for r in json.loads(out["output"])["items"]] == submitted


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", ["studio", "canvas"])
async def test_stop_before_first_response_does_not_add_history(harness, surface):
    setup, _, _, replies = harness
    ws, begin = setup(surface)
    begin("等待")
    history = ws.read().history
    waiting = asyncio.Event()
    replies.append(waiting)
    task = asyncio.create_task(runtime.run_workspace_turn(ws, lambda *_: None))
    await asyncio.wait_for(waiting.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert ws.read().history == history


@pytest.mark.asyncio
@pytest.mark.parametrize("details,reported", [(None, False), ({"cached_tokens": 0}, True),
                                             ({"cached_tokens": 9, "cache_write_tokens": 3}, True)])
async def test_sdk_raw_usage_distinguishes_missing_and_zero(harness, details, reported):
    from datetime import datetime
    from character_workflow.lib import agent_usage
    from tests.test_llm_protocols_gemini_agent import _chat
    setup, _, _, replies = harness
    ws, begin = setup("studio")
    usage = {"prompt_tokens": 20, "completion_tokens": 3, "total_tokens": 23}
    if details is not None:
        usage["prompt_tokens_details"] = details
    frame = {"id": "c", "object": "chat.completion.chunk", "created": 0, "model": "gpt-test"}
    replies.append(_chat({**frame, "choices": [{"index": 0, "delta": {
        "role": "assistant", "content": "好"}, "finish_reason": "stop"}]},
        {**frame, "choices": [], "usage": usage}))
    begin("计量")
    await runtime.run_workspace_turn(ws, lambda *_: None)
    session = ws.read()
    totals = agent_usage.session_totals(None, ws.session_id, datetime.fromisoformat(session.created_at))
    assert totals["requests"] == 1 and totals["cache_reported_requests"] == int(reported)
    assert totals["cached_tokens"] == (details or {}).get("cached_tokens", 0)
    assert totals["cache_write_tokens"] == (details or {}).get("cache_write_tokens", 0)


async def test_approval_resume_uses_same_user_image_bytes(harness, monkeypatch):
    setup, _, requests, replies = harness
    ws, begin = setup("canvas")
    ws.mutate(lambda *_: {"permission_mode": "review"})
    begin("先看图再修改")
    from character_workflow.lib import agent_context
    ws.mutate(lambda session, _: {"history": [*session.history[:-1], {"role": "user", "content": [
        {"type": "input_text", "text": "先看图再修改"},
        {"type": "input_image", "image_url": agent_context.MEDIA_SCHEME + "ref"}]}]})
    calls = []
    def resolve(ref):
        calls.append(ref)
        return "data:image/jpeg;base64,AAAA"
    monkeypatch.setattr(ws, "media", resolve)
    replies.extend([batch_script("canvas")[0], _chat_text()])
    await runtime.run_workspace_turn(ws, lambda *_: None)
    assert ws.read().status == "awaiting_approval"
    runtime.resolve_workspace_approvals(ws, {"call_chat1": False})
    reopened = runtime.CanvasWorkspace(ws.project_id, ws.session_id)
    monkeypatch.setattr(reopened, "media", lambda ref: None)
    await runtime.run_workspace_turn(reopened, lambda *_: None)
    assert ws.read().status == "idle" and calls == ["ref"]
    assert requests[1]["messages"][:len(requests[0]["messages"])] == requests[0]["messages"]


async def test_plugin_preview_can_be_reopened_only_by_owning_session(harness):
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_vision as vision
    setup, *_ = harness
    owner, begin = setup("canvas")
    begin("插件预览")
    ref = vision.store_preview({"mime_type": "image/jpeg", "data_base64": "AAAA"})
    args = json.dumps({"version_id": ref})
    owner.mutate(lambda current, _: {"history": [*current.history,
        {"type": "function_call", "name": "plugin_preview", "call_id": "p", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "p", "output": json.dumps({"attach_images": [ref]})}]})
    other = create_canvas_agent_session(owner.project_id, "另一个会话")
    tool = next(t for t in runtime.build_tools() if t.name == "read_media")
    def ctx(sid):
        return SimpleNamespace(context=runtime.TurnContext(owner.project_id, "auto", session_id=sid),
                               tool_call_id="read")
    assert json.loads(await tool.on_invoke_tool(ctx(owner.session_id), args))["attach_images"] == [ref]
    assert "不属于当前会话" in await tool.on_invoke_tool(ctx(other.session_id), args)


@pytest.mark.parametrize("surface", ["canvas", "studio"])
@pytest.mark.parametrize("compacted", [0, 1])
async def test_reselect_late_skill_restores_body_after_budget_eviction(harness, surface, compacted):
    from character_workflow.lib.atomic_io import atomic_write_json
    setup, _, requests, replies = harness
    ws, begin = setup(surface)
    body = "技" * 5500
    runtime.skills.install_skill({"SKILL.md": ("---\nname: late\ndescription: 说明\n---\n" + body).encode()})
    assert "late" not in ws.catalog.descriptions
    for prompt, selected in [("首次", "late"), ("第二轮", None), ("第三轮", None)]:
        begin(prompt, selected)
        ws.mutate(lambda *_: {"status": "idle"})
    if compacted:
        atomic_write_json(ws.budget_path(), {"compacted": compacted, "summarized": compacted})
    begin("再次", "late")
    assert body in ws.read().history[-1]["content"][-1]["text"]
    replies.append(_chat_text())
    await runtime.run_workspace_turn(ws, lambda *_: None)
    assert ws.read().status == "idle"
    wire = json.dumps(requests[-1]["messages"], ensure_ascii=False)
    assert wire.count(body) == 1
