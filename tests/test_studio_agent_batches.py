"""Generation batches through the real SDK, with an in-memory upstream and model catalog."""
import asyncio
import json

import httpx2
import pytest
from fastapi import Response
from openai import AsyncOpenAI
from PIL import Image

from character_workflow.lib import agent_waits, canvas_agent_sessions, canvas_agent_vision as vision
from character_workflow.lib import canvas_agent_runtime as runtime, jobs, keys, model_routes, studio_agent as studio
from character_workflow.lib import canvas_agent_cost as cost
from character_workflow.lib.canvas_projects import create_canvas_project
from character_workflow.lib.canvas_tool_common import CanvasToolError
from character_workflow.lib.schemas import (
    CanvasAgentApprovalDecision, CanvasAgentApprovalsSubmit, CanvasAgentTurnCreate, Job, JobStatus,
)
from tests.test_canvas_agent_batch import IMAGE_KEY
from tests.test_llm_protocols_gemini_agent import _chat_text, _chat_tool
from viewer_server import canvas_chat_routes, routes, studio_agent_routes as api


SETTINGS = {"model_alias": "chat", "model": "gpt-test"}
IMAGE = {"kind": "image", "model": "gpt-image-2", "alias": "img", "prompt": "猫"}


@pytest.fixture
def catalog(monkeypatch):
    monkeypatch.setattr(cost, "_estimate", lambda *args: 1.0)
    chat = keys.KeySpec(alias="chat", provider="custom", base_url="http://fixture.invalid/v1",
                        access_key="fixture", created_at="test", models=[keys.ModelSpec(
                            id="gpt-test", name="Chat", modality="text", protocol="openai-chat")])
    db = keys.KeysDB(keys=[chat, IMAGE_KEY])
    monkeypatch.setattr(keys, "read_keys_db", lambda: db)
    monkeypatch.setattr(model_routes, "read_keys_db", lambda: db)
    return chat


@pytest.mark.parametrize("provider,base_url,resolutions,extra", [
    ("openai", None, None, {}),
    ("custom", "https://fixture.tu-zi.com", ["1K", "2K"], {"resolution": "1K"}),
])
def test_ratio_job_matches_studio_and_errors_name_fields(catalog, monkeypatch, provider, base_url, resolutions, extra):
    db = keys.KeysDB(keys=[IMAGE_KEY.model_copy(update={"provider": provider, "base_url": base_url})])
    monkeypatch.setattr(keys, "read_keys_db", lambda: db)
    monkeypatch.setattr(model_routes, "read_keys_db", lambda: db)
    sid = studio.sessions.create(SETTINGS).session_id
    api.begin(sid, api.Message(client_message_id="first", text="竖版"))
    ws = studio.StudioWorkspace(sid, lambda _: None)
    ws.read()
    [row] = ws.execute("list_models", {"mode": "image"}, runtime.ALL_MODELS, "models", set())["models"]
    ratios = row["capabilities"]["ratio"]
    assert "9:16" in ratios and row["capabilities"]["resolution"] == resolutions

    def submit(params):
        return ws.invoke_sync("run_generation", {**IMAGE, "params": params}, runtime.ALL_MODELS, "gen")

    for field in ("count", "n", "unknown"):
        error = submit({field: 2})
        assert "未开放的字段：" + field in error
        if field != "unknown":
            assert "顶层 count" in error
    assert "、".join(ratios) in submit({"ratio": "1:11"})
    assert not jobs.list_jobs()
    receipt = json.loads(submit({"ratio": "9:16", **extra}))
    job = jobs.read_job(receipt["job_id"])
    size = "576x1024" if extra else "1152x2048"
    manual = routes._create_user_job(routes._StudioJobCreate(
        **IMAGE, params={"size_mode": "ratio", "size": size, "ratio": "9:16", "n": 1, **extra}),
        namespace="studio")
    assert job.params == manual.params
    assert job.params.size == manual.params.size and job.params.ratio == "9:16"


def test_search_history_includes_manual_and_agent_outputs_and_one_contact_sheet(tmp_path):
    sid = studio.sessions.DEFAULT_SESSION_ID
    ws = studio.StudioWorkspace(sid, None)
    path = tmp_path / "ref.png"
    Image.new("RGB", (20, 30), "red").save(path)
    common = dict(character_id="img", model="fixture", prompt="HD2D " + "画" * 205,
                  output_paths=[str(path)], status="done", error=None, submitted_at="2026-11-01",
                  params={"ratio": "9:16"})
    def save(jid, **changes):
        jobs.save_job(Job(job_id=jid, **(common | changes)))
    save("manual", params={"_removed_outputs": [0], "size": "32x64"})
    save("generated", studio_agent_session_id=sid, studio_agent_turn_id="turn-1", submitted_at="2026-11-02")
    save("unrelated", prompt="UI")
    save("failed", status="failed")
    save("empty", output_paths=[])
    save("missing", output_paths=[str(tmp_path / "missing.png")])
    save("other", studio_agent_session_id="session-aaaaaaaa")
    save("video", kind="video")

    def search(**args):
        return ws.execute("search_history", args, runtime.ALL_MODELS, "history", set())

    result = search(query="hd2d", kind="image")
    assert [r["job_id"] for r in result["jobs"]] == ["generated", "manual"]
    first, second = result["jobs"]
    assert first["from_agent"] and not second["from_agent"] and len(first["prompt"]) == 200
    assert first["ratio"] == "9:16" and second["size"] == "32x64"
    refs = ["output:generated:0", "output:manual:1"]
    assert result["attach_images"] == refs
    assert second["outputs"] == [{"media_ref": refs[1]}]
    assert search(kind="video", limit=1)["jobs"][0]["job_id"] == "video"
    assert search(query="missing") == {"jobs": [], "attach_images": []}
    items = [{"type": "function_call", "name": "search_history", "call_id": "history"},
             {"type": "function_call_output", "call_id": "history", "output": json.dumps(result)}]
    parts = vision.with_attached_images(items, ws.media)[-1]["content"]
    [image] = [p for p in parts if p["type"] == "input_image"]
    assert image["image_url"].startswith("data:image/jpeg;base64,")
    assert any("编号" in p.get("text", "") for p in parts)


@pytest.mark.parametrize("tool,review", [("run_generation", False), ("run_generations", True)])
async def test_message_detaches_only_wait_and_preserves_original_batch(catalog, monkeypatch, tool, review):
    sid = studio.sessions.create(SETTINGS | {"permission_mode": "review" if review else "auto"}).session_id
    waiting, thinking, finish_reply, finish_job = (asyncio.Event() for _ in range(4))
    events, requests, runners = [], [], []
    args = {"items": [IMAGE], "wait": True} if tool == "run_generations" else IMAGE | {"wait": True}

    def notify(_event, data):
        events.append(data)
        if data.get("detachable"):
            waiting.set()

    async def upstream(request):
        requests.append(json.loads(request.content)["messages"])
        if len(requests) == 1:
            reply = _chat_tool(tool, args)
        else:
            thinking.set()
            await finish_reply.wait()
            reply = _chat_text("已收到第二轮")
        return httpx2.Response(200, content=reply, headers={"content-type": "text/event-stream"})

    async def schedule(jid):
        async def run():
            await finish_job.wait()
            jobs.update_job_status(jid, status=JobStatus.DONE, output_paths=["result.png"])
        task = asyncio.create_task(run())
        runners.append(task)
        return task

    monkeypatch.setattr(api.hub, "broadcast", notify)
    monkeypatch.setattr(api, "_start_studio_job_task", schedule)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as transport:
        chat = AsyncOpenAI(base_url=catalog.base_url, api_key="fixture", http_client=transport)
        monkeypatch.setattr(runtime, "_agent_client", lambda *_: chat)
        first = api.Message(client_message_id="first", text="第一批")
        await api.send(sid, first)
        if review:
            await asyncio.wait_for(api._tasks[sid], 5)
            [approval] = studio.sessions.read(sid).pending_approvals
            await api.approve(sid, CanvasAgentApprovalsSubmit(decisions=[
                CanvasAgentApprovalDecision(call_id=approval.call_id, approve=True)]))
        try:
            await asyncio.wait_for(waiting.wait(), 5)
            assert (await api.get_session(sid))["detachable"]
            assert "detachable" not in json.loads(studio.sessions.session_path(sid).read_text())
            assert (await api.send(sid, first))["detachable"]  # Idempotent retry.
            with pytest.raises(CanvasToolError) as bad:
                await api.send(sid, api.Message(client_message_id="bad", text=""))
            assert bad.value.status == 422 and agent_waits.detachable(None, sid)
            row = await asyncio.wait_for(api.send(sid, api.Message(client_message_id="next", text="第二批")), 5)
            old, new = row["turns"]
            assert (old["status"], new["status"]) == ("idle", "running")
            await asyncio.wait_for(thinking.wait(), 5)
            with pytest.raises(CanvasToolError) as busy:
                await api.send(sid, api.Message(client_message_id="third", text="第三批"))
            assert busy.value.status == 409
            assert [e["detachable"] for e in events if "detachable" in e] == [True, False]
            [job] = jobs.list_jobs()
            assert job.status == "pending" and not job.cancel_requested_at
            [tool_output] = [m for m in requests[-1] if m["role"] == "tool"]
            receipt = json.loads(tool_output["content"])
            assert receipt["detached"] and receipt["runs"] == {job.job_id: {"status": "running"}}
            assert requests[-1][:len(requests[0])] == requests[0]
            [result] = [m["turn_result"] for m in row["messages"] if m.get("turn_result")]
            assert (result["submitted"], result["running"], result["status"]) == (1, 1, "incomplete")
            assert len(requests) == 2
        finally:
            finish_job.set()
            finish_reply.set()
            await asyncio.gather(*runners)
            if task := api._tasks.get(sid):
                await asyncio.wait_for(task, 5)
        [job] = jobs.list_jobs()
        assert job.status == "done" and job.studio_agent_turn_id == old["turn_id"]
        assert studio.sessions.read(sid).turns[-1].status == "idle"


@pytest.mark.parametrize("action", ["message", "cancel"])
async def test_canvas_wait_detaches_only_for_a_new_message(catalog, monkeypatch, action):
    pid = create_canvas_project("多批次").project_id
    sid = canvas_agent_sessions.create_canvas_agent_session(pid, "会话").session_id
    runtime.CanvasWorkspace(pid, sid).mutate(lambda *_: SETTINGS)
    waiting = asyncio.Event()
    replies = [_chat_tool("wait_for_run", {"run_id": "run-pending"}), _chat_text()]
    monkeypatch.setattr(canvas_chat_routes.hub, "broadcast",
                        lambda _, data: waiting.set() if data.get("detachable") else None)
    monkeypatch.setattr(runtime.tools, "get_run", lambda *_: {"run_id": "run-pending", "status": "running"})

    def respond(_):
        return httpx2.Response(200, content=replies.pop(0), headers={"content-type": "text/event-stream"})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as transport:
        client = AsyncOpenAI(base_url=catalog.base_url, api_key="fixture", http_client=transport)
        monkeypatch.setattr(runtime, "_agent_client", lambda *_: client)
        await canvas_chat_routes.post_message(pid, sid, CanvasAgentTurnCreate(text="等结果"))
        await asyncio.wait_for(waiting.wait(), 5)
        assert routes.get_canvas_agent_session(pid, sid, Response()).detachable
        if action == "cancel":
            row = await canvas_chat_routes.post_cancel(pid, sid)
            assert row.status == "interrupted" and not agent_waits.detachable(pid, sid)
            assert not any('"detached"' in str(i.get("output")) for i in row.history)
            return
        row = await canvas_chat_routes.post_message(pid, sid, CanvasAgentTurnCreate(text="下一批"))
        assert row.status == "running"
        await asyncio.wait_for(canvas_chat_routes._tasks[pid, sid], 5)
    session = canvas_agent_sessions.read_canvas_agent_session(pid, sid)
    assert session.status == "idle"
    [receipt] = [json.loads(i["output"]) for i in session.history if i.get("type") == "function_call_output"]
    assert receipt["detached"] and receipt["runs"] == {"run-pending": {"status": "running"}}


async def test_parallel_wait_reports_terminal_and_running_jobs_after_sibling_finishes():
    ws = studio.StudioWorkspace("session-parallel", None)
    events = []
    waits = agent_waits.TurnWaits(ws, lambda _, data: events.append(data["detachable"]))
    waits.pending.update(["wait", "other"])
    async def wait():
        with agent_waits.tool(waits, "wait"):
            return await vision.wait_for_runs({
                "pending": lambda: {"status": "pending"}, "finished": lambda: {"status": "done"},
            }, id_field="job_id")

    task = asyncio.create_task(wait())
    try:
        async with asyncio.timeout(3):
            while not waits.waiting:
                await asyncio.sleep(0.01)
        assert not agent_waits.request_detach(None, ws.session_id)
        waits.answered("other")
        assert agent_waits.request_detach(None, ws.session_id)
        with pytest.raises(agent_waits.WaitDetached) as detached:
            await asyncio.wait_for(task, 3)
        assert detached.value.receipt["runs"] == {
            "pending": {"status": "running"}, "finished": {"status": "done"}}
        assert events == [True, False]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
