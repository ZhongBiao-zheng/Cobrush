"""End-of-turn reconciliation and choice cards, through both SDK workspaces."""
import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest
from openai import AsyncOpenAI

from character_workflow.lib import agent_output as output
from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.lib import canvas_agent_sessions as canvas
from character_workflow.lib import keys, studio_agent as studio
from character_workflow.lib.canvas_projects import create_canvas_project
from character_workflow.lib.schemas import JobStatus
from tests.test_llm_protocols_gemini_agent import _chat, _chat_text
from viewer_server import studio_agent_routes as studio_routes


CHOICES = {"question": "想画什么？", "options": [{"label": "角色", "detail": "半身像"}, {"label": "场景"}],
           "recommended": 0}
ITEM = {"kind": "image", "model": "fixture", "prompt": "画猫"}


def calls(*entries):
    frame = {"id": "c", "object": "chat.completion.chunk", "created": 1, "model": "gpt-test"}
    tools = [{"index": i, "id": cid, "type": "function",
              "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}
             for i, (cid, name, args) in enumerate(entries)]
    return _chat({**frame, "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": tools},
                                        "finish_reason": None}]},
                 {**frame, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]})


def begin(kind, prompt, mode="auto"):
    settings = {"model_alias": "test", "model": "gpt-test", "permission_mode": mode}
    if kind == "studio":
        session = studio.sessions.create(settings)
        studio_routes.begin(session.session_id, studio_routes.Message(text=prompt, client_message_id="first"))
        return studio.StudioWorkspace(session.session_id, None)
    pid = create_canvas_project("产出核对").project_id
    sid = canvas.create_canvas_agent_session(pid, "产出").session_id
    ws = runtime.CanvasWorkspace(pid, sid)
    ws.mutate(lambda *_: settings)
    runtime.begin_user_turn(pid, sid, prompt, [])
    return ws


async def replay(ws, monkeypatch, frames, protocol="openai-chat"):
    requests = []

    def respond(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, content=frames[len(requests) - 1],
                              headers={"content-type": "text/event-stream"})

    key = keys.KeySpec(alias="test", provider="custom", access_key="fixture", created_at="test",
                       base_url="http://offline.invalid/v1", models=[keys.ModelSpec(
                           id="gpt-test", name="Test", modality="text", protocol=protocol)])
    monkeypatch.setattr(keys, "find_by_alias", lambda *_: key)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as transport:
        client = AsyncOpenAI(api_key="fixture", base_url=key.base_url, http_client=transport)
        monkeypatch.setattr(runtime, "_agent_client", lambda *a: client)
        await runtime.run_workspace_turn(ws, lambda *_: None)
    return ws.read(), [r.get("messages", r.get("input")) for r in requests]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["canvas", "studio"])
async def test_choice_ends_the_sdk_run_and_blocks_parallel_paid_calls(monkeypatch, kind):
    ws = begin(kind, "画个东西", "review")
    args = {"surface_node_id": "hero"} if kind == "canvas" else ITEM
    frame = calls(("pay", "run_generation", args), ("ask", "ask_user_choice", CHOICES))
    session, sent = await replay(ws, monkeypatch, [frame])
    assert len(sent) == 1 and session.status == "idle" and not session.pending_approvals
    receipts = {i["call_id"]: i["output"] for i in session.history if i.get("type") == "function_call_output"}
    assert receipts == {"ask": output.CHOICE_RECEIPT, "pay": output.CHOICE_BLOCK}
    last = session.messages[-1]
    assert last.role == "assistant" and last.choices.model_dump(exclude_none=True) == CHOICES
    assert last.turn_result.status == "no_generation" and last.turn_result.cost_cny == 0
    path = (canvas._session_path(ws.project_id, ws.session_id) if ws.project_id
            else studio.sessions.session_path(ws.session_id))
    raw = json.loads(path.read_text())
    assert all("turn_result" not in m and "choices" not in m for m in raw["messages"])


def receipt(cid, name, args, value):
    return [{"type": "function_call", "name": name, "call_id": cid, "arguments": json.dumps(args)},
            {"type": "function_call_output", "call_id": cid,
             "output": value if isinstance(value, str) else json.dumps(value)}]


def fake_job(ws, rid, status, amount=0.75):
    return SimpleNamespace(
        job_id=rid, canvas_project_id=ws.project_id, studio_agent_session_id=ws.session_id,
        studio_agent_turn_id=getattr(ws, "active_turn", None), status=JobStatus(status), error=None,
        params=SimpleNamespace(actual_cost_cny=amount, estimated_cost_cny=20),
        canvas_run=SimpleNamespace(run_id=rid, result_node_id="hero", candidates=[]))


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["canvas", "studio"])
async def test_failed_job_repairs_false_completion_once_and_preserves_prefix(monkeypatch, kind):
    ws = begin(kind, "画猫")
    ws.read()
    args = {"surface_node_id": "hero"} if ws.project_id else ITEM
    field = "run_id" if ws.project_id else "job_id"
    items = receipt("pay", "run_generation", args, {field: "paid", "status": "submitted"})
    ws.mutate(lambda s, _: {"history": [*s.history, *items]})
    monkeypatch.setattr(output, "list_jobs", lambda: [fake_job(ws, "paid", "failed")])
    monkeypatch.setattr(output, "read_canvas_document", lambda _: SimpleNamespace(nodes=[SimpleNamespace(id="hero")]))
    session, sent = await replay(ws, monkeypatch, [_chat_text("画好了"), _chat_text("生成失败。")])
    assert session.status == "idle" and len(sent) == 2
    assert sent[1][:len(sent[0])] == sent[0]
    assert [m["role"] for m in sent[1][-2:]] == ["assistant", "user"]
    assert sent[1][-2]["content"] == "画好了" and "paid" in sent[1][-1]["content"]
    assert sum(output.is_repair(i) for i in session.history) == 1
    assert not any(m.text == "画好了" for m in session.messages)
    assert session.messages[-1].turn_result.model_dump() == {
        "submitted": 1, "succeeded": 0, "failed": 1, "running": 0, "cost_cny": 0.75, "status": "error"}


@pytest.mark.parametrize("kind", ["canvas", "studio"])
def test_later_submission_covers_only_the_same_item(monkeypatch, kind):
    ws = begin(kind, "画猫")
    ws.read()
    monkeypatch.setattr(output, "list_jobs", lambda: [fake_job(ws, "a", "failed"), fake_job(ws, "b", "done")])
    monkeypatch.setattr(output, "read_canvas_document", lambda _: SimpleNamespace(nodes=[SimpleNamespace(id="hero")]))
    args = {"surface_node_id": "hero"} if ws.project_id else ITEM
    key = "run_id" if ws.project_id else "job_id"
    first = receipt("one", "run_generation", args, {key: "a"})
    batch = {"items": [{"index": 0, key: "b", "status": "submitted"}]}
    second = receipt("two", "run_generations", {"items": [args]}, batch)
    result, reasons = output.reconcile(ws, first + second)
    assert not reasons and (result.status, result.submitted, result.failed, result.succeeded) == ("verified", 2, 1, 1)
    other = {"surface_node_id": "other"} if ws.project_id else {**ITEM, "prompt": "画狗"}
    items = first + receipt("two", "run_generations", {"items": [other]}, batch)
    assert output.reconcile(ws, items)[0].status == "error"


@pytest.mark.asyncio
async def test_parallel_submissions_and_replay_share_one_node_limit(monkeypatch):
    ws = begin("canvas", "画三张")
    submitted = []
    monkeypatch.setattr(runtime, "_check_generation_allowed", lambda *a, **kw: None)
    monkeypatch.setattr(runtime, "_schedule_canvas_job", lambda _: None)
    monkeypatch.setattr(runtime, "_current_revision", lambda _: 0)

    def submit(_principal, payload, **kw):
        submitted.append(payload.requested_count)
        return {"run_id": kw["job_id"], "result_node_id": "hero"}, SimpleNamespace(job_id=kw["job_id"])
    monkeypatch.setattr(runtime.tools, "run", submit)
    args = {"surface_node_id": "hero", "count": 3}
    limits = output.NodeSubmissions()

    def invoke(cid, name, args):
        return runtime.run_canvas_call(ws.project_id, ws.session_id, cid, name, args, runtime.ALL_MODELS,
                                       frozenset(), frozenset(), [], turn=1, submissions=limits)[0]
    ids = ["one", "two", "three"]
    results = await asyncio.gather(*(asyncio.to_thread(invoke, cid, "run_generation", args) for cid in ids))
    assert submitted == [3, 3] and sum(output.RETRY_LIMIT in text for text in results) == 1
    history = []
    for cid, result in zip(ids, results):
        history.extend(receipt(cid, "run_generation", args, result))
    limits = output.NodeSubmissions(history)
    for cid, result in zip(ids, results):
        assert invoke(cid, "run_generation", args) == result
    batch = {"items": [args, {"surface_node_id": "second"}]}
    rows = json.loads(invoke("batch", "run_generations", batch))["items"]
    assert [r["status"] for r in rows] == ["failed", "submitted"]
    assert output.RETRY_LIMIT in rows[0]["error"] and submitted == [3, 3, 1]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["canvas", "studio"])
async def test_repair_respects_cost_confirmation_and_never_starts_another_repair(monkeypatch, kind):
    ws = begin(kind, "画猫")
    ws.read()
    args = {"surface_node_id": "hero"} if ws.project_id else ITEM
    failed = receipt("failed", "run_generation", args, "参数错误：提交失败")
    ws.mutate(lambda s, _: {"history": [*s.history, *failed]})
    row = {"index": 0, "node_id": "hero", "count": 1, "title": "猫", "model": "fixture", "estimate_cny": 100}
    monkeypatch.setattr(runtime, "generation_quote", lambda *a, **_k: {"rows": [row], "digests": {}})
    monkeypatch.setattr(studio, "estimate_rows", lambda *a: [row])
    paused, requests = await replay(ws, monkeypatch, [
        _chat_text("画好了"), calls(("expensive", "run_generation", args))])
    assert len(requests) == 2 and paused.status == "awaiting_approval"
    assert [a.call_id for a in paused.pending_approvals] == ["expensive"]
    assert not any(m.turn_result for m in paused.messages)
    runtime.resolve_workspace_approvals(ws, {"expensive": False})
    finished, requests = await replay(ws, monkeypatch, [_chat_text("生成失败，未重试。")])
    assert finished.status == "idle" and len(requests) == 1
    assert sum(output.is_repair(i) for i in finished.history) == 1
    assert finished.messages[-1].turn_result.status == "error"


@pytest.mark.parametrize("bad", [
    {"options": [{"label": "a"}]}, {"options": [{"label": "a"}] * 5},
    {"options": [{"label": ""}, {"label": "a"}]}, {"recommended": -1}, {"recommended": 2}, {"recommended": True},
])
def test_invalid_choice_does_not_end_a_turn(bad):
    turn = runtime.TurnContext(None, "auto")
    assert output.ask_choice(turn, {**CHOICES, **bad}).startswith("参数错误")
    assert turn.choices is None


def test_missing_batch_receipt_and_missing_result_node_require_correction(monkeypatch):
    ws = begin("canvas", "画猫和狗")
    args = {"items": [{"surface_node_id": "hero"}, {"surface_node_id": "other"}]}
    result = {"items": [{"index": 0, "status": "submitted", "run_id": "paid", "result_node_id": "gone"}]}
    monkeypatch.setattr(output, "list_jobs", lambda: [fake_job(ws, "paid", "pending", None)])
    monkeypatch.setattr(output, "read_canvas_document", lambda _: SimpleNamespace(nodes=[SimpleNamespace(id="hero")]))
    items = receipt("pay", "run_generations", args, result)
    counts, reasons = output.reconcile(ws, items)
    assert counts.status == "incomplete" and counts.submitted == counts.running == 1
    assert counts.cost_cny == 20
    assert any("other" in reason for reason in reasons) and any("gone" in reason for reason in reasons)
    result["items"] = [{"index": 0, "status": "submitted", "run_id": "paid"}, {"index": 1, "status": "rejected"}]
    items = receipt("pay", "run_generations", args, result)
    items.append({"role": "assistant", "content": "结果节点：phantom"})
    assert output.reconcile(ws, items)[1] == ["回复提到的结果节点 phantom 不存在"]


def test_studio_job_survives_missing_receipt_and_keeps_actual_charge(monkeypatch):
    ws = begin("studio", "画猫")
    ws.read()
    monkeypatch.setattr(output, "list_jobs", lambda: [fake_job(ws, "orphan", "done")])
    items = receipt("lost", "run_generation", ITEM, {})
    result, reasons = output.reconcile(ws, items)
    assert result.succeeded == result.submitted == 1 and result.cost_cny == 0.75
    assert result.status == "incomplete" and any("orphan" in r for r in reasons)


def test_canvas_committed_before_error_counts_towards_facts_and_limit(monkeypatch):
    ws = begin("canvas", "画猫")
    job = fake_job(ws, "paid", "pending")
    job.canvas_run.snapshot = SimpleNamespace(surface_node_id="hero")
    key = output.canvas_submission_key(ws.project_id, ws.session_id, 1, "lost")
    def read(jid):
        if jid == "canvas-agent-" + key:
            return job
        raise FileNotFoundError
    monkeypatch.setattr(output, "read_job", read)
    monkeypatch.setattr(output, "list_jobs", lambda: [job])
    monkeypatch.setattr(output, "read_canvas_document", lambda _: SimpleNamespace(nodes=[SimpleNamespace(id="hero")]))
    items = receipt("lost", "run_generation", {"surface_node_id": "hero"}, "错误：回执不完整")
    counts, reasons = output.reconcile(ws, items, turn=1)
    assert counts.running == counts.submitted == 1 and counts.cost_cny == 0.75
    assert counts.status == "incomplete" and reasons
    items.extend(receipt("retry", "run_generation", {"surface_node_id": "hero"}, {"run_id": "replacement"}))
    limits = output.NodeSubmissions(items, ws.project_id, ws.session_id, 1)
    assert limits.blocked() == {"hero"}


@pytest.mark.asyncio
async def test_choice_closes_unapproved_sibling_with_a_paired_receipt(monkeypatch):
    ws = begin("canvas", "来点图", "review")
    note = {"changes": [{"op": "add_text", "node_id": "note", "title": "笔记", "text": "x",
                         "position": {"x": 0, "y": 0}}]}
    session, requests = await replay(ws, monkeypatch, [calls(
        ("edit", "apply_changes", note), ("ask", "ask_user_choice", CHOICES))])
    assert session.status == "idle" and not session.pending_approvals and len(requests) == 1
    ids = [i["call_id"] for i in session.history if i.get("type") == "function_call"]
    outputs = [i for i in session.history if i.get("type") == "function_call_output"]
    assert sorted(ids) == sorted(i["call_id"] for i in outputs) == ["ask", "edit"]
    assert not any(n.id == "note" for n in runtime.read_canvas_document(ws.project_id).nodes)
    runtime.begin_user_turn(ws.project_id, ws.session_id, CHOICES["options"][0]["label"], [])
    next_turn, requests = await replay(ws, monkeypatch, [calls(("new-edit", "apply_changes", note))])
    assert next_turn.status == "awaiting_approval" and len(requests) == 1
    assert requests[0][-1]["role"] == "user" and "角色" in str(requests[0][-1]["content"])


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["canvas", "studio"])
async def test_rollback_session_and_restore_outcome_sidecar(monkeypatch, kind):
    from pydantic import ValidationError
    from character_workflow.lib import trash
    from character_workflow.lib.schemas import StoredAgentMessage

    ws = begin(kind, "来点图")
    session, _ = await replay(ws, monkeypatch, [calls(("ask", "ask_user_choice", CHOICES))])

    class LegacySession(type(session)):
        messages: list[StoredAgentMessage]

    path = (canvas._session_path(ws.project_id, ws.session_id) if ws.project_id
            else studio.sessions.session_path(ws.session_id))
    sidecar = path.parent.parent / "turn-outcomes" / path.name
    last = session.messages[-1]
    stored = LegacySession.model_validate_json(path.read_bytes())
    assert stored.messages[-1].message_id == last.message_id
    with pytest.raises(ValidationError):
        LegacySession.model_validate(session.model_dump())
    assert json.loads(sidecar.read_bytes()) == {last.message_id: {
        "choices": CHOICES, "turn_result": last.turn_result.model_dump()}}
    if ws.project_id:
        from character_workflow.lib.canvas_packages import export_canvas_projects
        import zipfile
        with zipfile.ZipFile(export_canvas_projects([ws.project_id])[0]) as archive:
            assert not any("turn-outcomes" in name for name in archive.namelist())
        tid = canvas.delete_canvas_agent_session(ws.project_id, ws.session_id, session.revision)
    else:
        with studio.sessions.delete(ws.session_id, session.revision):
            pass
        tid = trash.list_trash()[0].trash_id
    assert not sidecar.exists() and not path.exists()
    trash.restore(tid)
    assert ws.read().messages[-1] == last


@pytest.mark.parametrize("name", ["run_generation", "run_group"])
def test_queued_canvas_payment_checks_stop_after_lock_and_replays_paid(monkeypatch, name):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    ws = begin("canvas", "画猫")
    limits = output.NodeSubmissions()
    stop, waiting = threading.Event(), threading.Event()
    lock = threading.Lock()

    class ObservedLock:
        def __enter__(self):
            waiting.set()
            lock.acquire()

        def __exit__(self, *_):
            lock.release()

    limits.lock = ObservedLock()
    args = {"surface_node_id": "a"} if name == "run_generation" else {"group_id": "g", "quote_id": "q"}
    original = json.dumps({"run_id": "paid"} if name == "run_generation" else {"group_run_id": "paid", "order": []})
    submitted = []

    def pay(*args):
        submitted.append(True)
        return original, []

    monkeypatch.setattr(runtime, "run_tool_safely", pay)

    def invoke(cid):
        token = runtime.tools.TURN_STOP.set(stop)
        try:
            return runtime.run_canvas_call(ws.project_id, ws.session_id, cid, name, args, runtime.ALL_MODELS,
                                           set(), frozenset(), [], turn=1, submissions=limits)[0]
        finally:
            runtime.tools.TURN_STOP.reset(token)

    assert invoke("paid") == original
    waiting.clear()
    with ThreadPoolExecutor() as pool:
        with lock:
            queued = pool.submit(invoke, "queued")
            assert waiting.wait(2)
            stop.set()
        assert runtime.tools.STOPPED_SUBMISSION in queued.result(timeout=3)
    assert invoke("paid") == original and len(submitted) == 1


def test_stopped_studio_single_only_replays_existing_job(monkeypatch):
    import threading
    ws = begin("studio", "画猫")
    ws.read()
    monkeypatch.setattr(studio, "check_models", lambda *_: None)
    monkeypatch.setattr(studio, "item_estimate", lambda *_: 1)
    stop = threading.Event()
    stop.set()
    token = runtime.tools.TURN_STOP.set(stop)
    try:
        assert runtime.tools.STOPPED_SUBMISSION in ws.invoke_sync("run_generation", ITEM, runtime.ALL_MODELS, "x")
        monkeypatch.setattr(studio, "job_for", lambda sid, jid: SimpleNamespace(job_id=jid))
        result = json.loads(ws.invoke_sync("run_generation", ITEM, runtime.ALL_MODELS, "x"))
        assert result["job_id"].startswith("studio-")
    finally:
        runtime.tools.TURN_STOP.reset(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["canvas", "studio"])
@pytest.mark.parametrize("mode", ["auto", "review"])
async def test_repair_batch_buys_only_missing_item_across_approval(monkeypatch, kind, mode):
    ws = begin(kind, "画两张", mode)
    ws.read()
    a, b = ({"surface_node_id": "a"}, {"surface_node_id": "b"}) if ws.project_id else (ITEM, {**ITEM, "prompt": "画狗"})
    key = "run_id" if ws.project_id else "job_id"
    args = {"items": [a, b]}
    initial = receipt("first", "run_generations", args, {"items": [
        {"index": 0, key: "paid", "status": "submitted", "submitted_estimate_cny": 1},
        {"index": 1, "status": "failed", "error": "提交失败"}], "submitted_estimate_cny": 1})
    ws.mutate(lambda s, _: {"history": [*s.history, *initial]})
    jobs = [fake_job(ws, "paid", "pending")]
    bought = []
    monkeypatch.setattr(output, "list_jobs", lambda: jobs)
    monkeypatch.setattr(output, "read_canvas_document", lambda _: SimpleNamespace(nodes=[SimpleNamespace(id="hero")]))
    rows = [{"index": i, "node_id": node, "count": 1, "title": node, "model": "fixture",
             "estimate_cny": price} for i, (node, price) in enumerate([("a", 100), ("b", 1)])]
    monkeypatch.setattr(runtime, "generation_quote", lambda *a, **_k: {"rows": rows, "digests": {}})
    monkeypatch.setattr(studio, "estimate_rows", lambda *a: rows)
    monkeypatch.setattr(studio, "check_models", lambda *_: None)
    monkeypatch.setattr(studio, "item_estimate", lambda *_: 1)
    monkeypatch.setattr(runtime, "_check_generation_allowed", lambda *a, **kw: None)
    monkeypatch.setattr(runtime, "_schedule_canvas_job", lambda *_: None)
    monkeypatch.setattr(runtime.cost, "prepared_estimate", lambda *_: 1)

    def buy(index):
        bought.append(index)
        jobs.append(fake_job(ws, "new", "done"))
        return "new"

    def canvas_buy(_principal, payload, **kw):
        return {"run_id": buy(payload.surface_node_id), "result_node_id": "hero"}, SimpleNamespace(job_id="new")

    monkeypatch.setattr(runtime.tools, "run", canvas_buy)
    monkeypatch.setattr(studio, "submit", lambda ws, item, params, cid, i: buy(i))
    frames = [_chat_text("都画好了"), calls(("retry", "run_generations", args))]
    if mode == "review":
        paused, _ = await replay(ws, monkeypatch, frames)
        assert [ap.call_id for ap in paused.pending_approvals] == ["retry"]
        if ws.project_id:
            card = runtime.batch_items(ws.project_id, ws.session_id, "retry")
        else:
            monkeypatch.setattr(studio_routes, "estimate_rows", lambda *_: rows)
            card = studio_routes.batch(ws.session_id, "retry")
        assert [r["estimate_cny"] for r in card["items"]] == [0, 1]
        if not ws.project_id:
            ws = studio.StudioWorkspace(ws.session_id, None)
            ws.read()
        runtime.resolve_workspace_approvals(ws, {"retry": True})
        frames = []
    session, _ = await replay(ws, monkeypatch, [*frames, _chat_text("一项运行中，一项已完成")])
    assert bought == (["b"] if ws.project_id else [1])
    assert session.status == "idle"
    raw = next(i["output"] for i in session.history if i.get("call_id") == "retry" and "output" in i)
    result = json.loads(raw)
    assert [(row[key], row["index"]) for row in result["items"]] == [("paid", 0), ("new", 1)]
    assert result["items"][0]["note"] == output.REUSED
    facts = session.messages[-1].turn_result
    assert (facts.submitted, facts.succeeded, facts.running, facts.status) == (2, 1, 1, "verified")
    marker = next(i for i in session.history if output.is_repair(i))
    inventory = json.loads(marker["content"][len(output.REPAIR_PREFIX):])
    assert inventory["运行中"][0]["id"] == "paid" and inventory["失败"] and not inventory["已成功"]
    assert runtime._turn_index(session.history) == 1 and runtime.cost.TurnSpend(session.history).submitted == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["studio", "canvas"])
@pytest.mark.parametrize("protocol", ["openai-chat", "openai-responses"])
async def test_empty_reply_after_failed_generation_has_facts_without_repair(monkeypatch, kind, protocol):
    from tests.test_canvas_agent_empty_reply import responses
    ws = begin(kind, "画猫")
    args = ITEM if kind == "studio" else {"surface_node_id": "a"}
    failed = receipt("bad", "run_generation", args, "错误：没能提交")
    ws.mutate(lambda s, _: {"history": [*s.history, *failed]})
    frame = responses("", reasoning_tokens=40) if protocol == "openai-responses" else _chat_text("")
    session, requests = await replay(ws, monkeypatch, [frame], protocol)
    assert len(requests) == 1 and session.status == "idle"
    assert [m.text for m in session.messages if m.role == "system"] == [runtime.NO_SUMMARY_NOTE]
    assert session.messages[-1].turn_result.status == "error"
    assert not any(output.is_repair(i) for i in session.history)


def test_native_adapters_replay_repair_as_user_and_keep_next_turn_system_stable():
    from character_workflow.lib.llm_protocols import anthropic, gemini
    marker = output.repair_item(output.AgentTurnResult(), ["缺少回执"], {"已成功": [], "运行中": [], "失败": []})
    messages = [{"role": "system", "content": "规则"}, {"role": "user", "content": "画猫"},
                {"role": "assistant", "content": "完成"}, marker, {"role": "assistant", "content": "失败"},
                {"role": "user", "content": "画狗"}]
    for adapter, system, history in [(anthropic, "system", "messages"), (gemini, "systemInstruction", "contents")]:
        body = adapter.to_upstream({"model": "test", "messages": messages})
        assert "执行核对" not in str(body[system])
        user_marker = body[history][-3]
        assert user_marker["role"] == "user" and marker["content"] in [part["text"] for part in
                user_marker.get("content", user_marker.get("parts"))]
    assert runtime.agent_context.user_turn_starts(messages) == [1, 5]


def test_group_reservations_settle_only_built_jobs(monkeypatch):
    pid = "p"
    history = receipt("a", "run_generation", {"surface_node_id": "a"}, {"run_id": "one"})
    history += receipt("b", "run_generation", {"surface_node_id": "b"}, {"run_id": "two"})
    history += receipt("g", "run_group", {"group_id": "g", "quote_id": "q"}, {"group_run_id": "gr", "order": ["a", "b"]})
    group = {"status": "running", "steps": [{"node_id": "a", "job_id": "built"}, {"node_id": "b", "job_id": "reserved"}]}
    monkeypatch.setattr(output.canvas_group_runs, "_load", lambda *_: group)

    def lookup(jid):
        if jid == "reserved":
            raise FileNotFoundError
        return SimpleNamespace(canvas_project_id=pid, canvas_run=SimpleNamespace(snapshot=SimpleNamespace(surface_node_id="a")))
    monkeypatch.setattr(output, "read_job", lookup)
    ledger = output.NodeSubmissions(history, pid)
    assert ledger.blocked() == {"a", "b"}
    group["status"] = "failed"
    assert ledger.blocked() == ledger.blocked() == {"a"}
    assert output.NodeSubmissions(history, pid).blocked() == {"a"}


def test_studio_identical_items_clear_one_earlier_failure_per_new_success(monkeypatch):
    ws = begin("studio", "画两张")
    ws.read()
    jobs = []
    monkeypatch.setattr(output, "list_jobs", lambda: jobs)
    batch = {"items": [ITEM, ITEM, ITEM]}
    jobs.append(fake_job(ws, "sibling", "done"))
    items = receipt("first", "run_generations", batch, {"items": [
        {"status": "failed"}, {"status": "submitted", "job_id": "sibling"}, {"status": "failed"}]})
    assert len(output.reconcile(ws, items)[1]) == 2
    for cid, remaining in [("retry1", 1), ("retry2", 0)]:
        jobs.append(fake_job(ws, cid, "done"))
        items += receipt(cid, "run_generation", {**ITEM, "count": 1, "wait": True}, {"job_id": cid})
        assert len(output.reconcile(ws, items)[1]) == remaining


@pytest.mark.parametrize("actual,estimate,quote,expected", [(3, 2, 1, 3), (None, 2, 1, 2),
                          (None, None, 1, 1), (None, None, 0, 0), (None, None, None, None)])
def test_running_job_cost_falls_back_to_accepted_receipt(monkeypatch, actual, estimate, quote, expected):
    ws = begin("studio", "画猫")
    ws.read()
    job = fake_job(ws, "paid", "pending", actual)
    job.params.estimated_cost_cny = estimate
    monkeypatch.setattr(output, "list_jobs", lambda: [job])
    items = receipt("first", "run_generation", ITEM, {"job_id": "paid", "submitted_estimate_cny": quote})
    assert output.reconcile(ws, items)[0].cost_cny == expected


@pytest.mark.parametrize("quote", [None, 0, 6.5])
def test_running_group_without_jobs_uses_confirmed_quote(monkeypatch, quote):
    ws = begin("canvas", "运行组")
    items = receipt("grp", "run_group", {"group_id": "g", "quote_id": "q"}, {"group_run_id": "gr"})
    group = {"status": "running", "steps": [{"node_id": "a", "job_id": None}],
             "estimate_cny": quote or 0, "unpriced": int(quote is None)}
    monkeypatch.setattr(output.canvas_group_runs, "_load", lambda *_: group)
    monkeypatch.setattr(output, "list_jobs", lambda: [])
    result, _ = output.reconcile(ws, items)
    assert result.running == 1 and result.cost_cny == quote


def test_repair_recovers_studio_signature_for_committed_job_without_receipt(monkeypatch):
    ws = begin("studio", "画猫")
    ws.read()
    item = studio.Submission.model_validate(ITEM)
    jid = studio.submission_job_id(ws, "lost", 0, item, item.parameters(ws.session_id))
    items = receipt("lost", "run_generation", ITEM, "错误：提交后中断")
    monkeypatch.setattr(output, "list_jobs", lambda: [fake_job(ws, jid, "done")])
    facts, marker = output.finish(ws, items, turn=1, allow_repair=True)
    assert facts.submitted == facts.succeeded == 1 and marker
    ws.repair = output.RepairReceipts([*items, marker])
    monkeypatch.setattr(ws, "execute", lambda *a: pytest.fail("duplicate purchase"))
    reused = json.loads(ws.invoke_sync("run_generation", {**ITEM, "wait": False}, runtime.ALL_MODELS, "new"))
    assert reused["job_id"] == jid and reused["note"] == output.REUSED


def test_repair_overlapping_group_preserves_old_receipts_without_starting(monkeypatch):
    ws = begin("canvas", "画两张")
    args = {"surface_node_id": "a"}
    history = receipt("first", "run_generation", args, {"run_id": "paid"})
    history += receipt("second", "run_generation", {"surface_node_id": "b"}, "错误：没能提交")
    monkeypatch.setattr(output, "list_jobs", lambda: [fake_job(ws, "paid", "done")])
    monkeypatch.setattr(output, "read_canvas_document", lambda _: SimpleNamespace(nodes=[SimpleNamespace(id="hero")]))
    facts, marker = output.finish(ws, history, turn=1, allow_repair=True)
    assert facts.succeeded == 1
    limits = output.NodeSubmissions([*history, marker], ws.project_id)
    monkeypatch.setattr(runtime, "agent_group_quote", lambda *_: ({"order": ["a", "b"]}, "q", {}))
    monkeypatch.setattr(runtime, "run_tool_safely", lambda *a: pytest.fail("overlapping group started"))
    raw, _ = runtime.run_canvas_call(ws.project_id, ws.session_id, "repair", "run_group",
                                     {"group_id": "g", "quote_id": "q"}, runtime.ALL_MODELS,
                                     set(), frozenset(), [], turn=1, submissions=limits)
    reused = json.loads(raw)
    assert reused["note"] == output.REUSED and not reused["group_started"]
    assert reused["receipts"]["a"]["run_id"] == "paid" and reused["remaining"] == ["b"]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["canvas", "studio"])
async def test_empty_first_response_preserves_error_message_and_turn_facts(monkeypatch, kind):
    ws = begin(kind, "画猫")
    session, requests = await replay(ws, monkeypatch, [_chat_text("")])
    assert len(requests) == 1 and session.status == "failed"
    assert [m.role for m in session.messages] == ["user", "error"]
    assert session.messages[-1].turn_result.status == "no_generation"
