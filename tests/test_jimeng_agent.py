import json

from character_workflow.lib import jobs, job_runner
from tests.test_jimeng_generation import matching, scenario

pytest_plugins = ("tests.fakes.jimeng_fixtures", "tests.fakes.jimeng_provider")


def test_canvas_agent_auto_and_confirmed_receipt(fake, supplier, monkeypatch):
    from character_workflow.lib import canvas_agent_runtime as runtime, canvas_runs
    from character_workflow.lib.canvas_agent_sessions import create_canvas_agent_session
    from tests.canvas_agent_approval_helpers import confirmation_required

    resources = [{"state": "succeeded", "resourceId": rid} for rid in ("image-a", "image-b")]
    calls = fake(**scenario(**{"operation wait": [{"data": {"state": "succeeded", "resources": resources}}]}))
    from tests.fakes.jimeng_provider import canvas_draft
    pid = canvas_draft(supplier)
    session = create_canvas_agent_session(pid, "积分")
    workspace = runtime.CanvasWorkspace(pid, session.session_id)
    args = {"surface_node_id": "cat", "count": 2}
    assert confirmation_required(pid, "run_generation", args, "auto")
    quote = workspace.save_approval_quote(session, "call1", args, [])
    credits = {"0": quote["rows"][0]["credit_quote"]}
    assert runtime._credit_summary(credits) == "将消耗 4 积分"
    assert not matching(calls, "node", "run")
    assert len(matching(calls, "node", "create")) == 1
    approval = runtime.CanvasAgentApproval(call_id="call1", tool="run_generation",
        arguments=json.dumps({**args, "_cobrush_credit_quotes": credits}), summary=runtime._credit_summary(credits))
    submitted = []
    monkeypatch.setattr(runtime, "_schedule_canvas_job", submitted.append)
    workspace.execute_approved(session, approval, set(), frozenset())
    assert len(submitted) == 1
    assert jobs.read_job(submitted[0]).params.jimeng_quote_id == credits["0"]["quote_id"]
    assert canvas_runs.run_canvas_job(submitted[0]).status == "done"
    workspace.execute_approved(session, approval, set(), frozenset())
    assert len(submitted) == len(matching(calls, "node", "run")) == len(matching(calls, "node", "create")) == 1


def test_studio_agent_auto_and_confirmed_receipt(fake, supplier):
    import asyncio
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_runtime as runtime, studio_agent as studio
    from character_workflow.lib import studio_agent_sessions as sessions
    from character_workflow.lib.schemas import StudioAgentTurn

    calls = fake(**scenario())
    session = sessions.create({"permission_mode": "auto"})
    submitted = []
    workspace = studio.StudioWorkspace(session.session_id, submitted.append)
    turn = StudioAgentTurn(turn_id="turn-1", client_message_id="message-1")
    sessions.mutate(session.session_id, lambda current, now: {"status": "running", "turns": [turn]})
    workspace.active_turn = turn.turn_id
    args = {"kind": "image", "alias": supplier.alias, "model": "model-i", "prompt": "猫", "count": 1}
    context = SimpleNamespace(context=runtime.TurnContext("", "auto"))
    hook = next(t.needs_approval for t in workspace.tools() if t.name == "run_generation")
    assert asyncio.run(hook(context, args, "call1"))
    credits = workspace.credit_quotes("run_generation", args, session)
    assert runtime._credit_summary(credits) == "将消耗 4 积分"
    assert not matching(calls, "node", "run")
    approval = runtime.CanvasAgentApproval(call_id="call1", tool="run_generation",
        arguments=json.dumps({**args, "_cobrush_credit_quotes": credits}), summary=runtime._credit_summary(credits))
    for _ in range(2):
        text, _, _ = workspace.execute_approved(session, approval, set(), frozenset())
        assert json.loads(text)["status"] == "submitted"
    job_id, = submitted
    assert jobs.read_job(job_id).params.jimeng_quote_id == credits["0"]["quote_id"]
    assert job_runner.run_job(job_id).status == "done"
    assert len(matching(calls, "node", "run")) == len(matching(calls, "node", "create")) == 1


def test_changed_quote_keeps_auto_approval_pending(fake, supplier):
    from character_workflow.lib import canvas_agent_runtime as runtime, studio_agent as studio
    from character_workflow.lib import studio_agent_sessions as sessions

    calls = fake(**scenario(**{"node quote": [{"data": {"totalMaxCredits": n}} for n in (4, 7)]}))
    session = sessions.create({"permission_mode": "auto"})
    workspace = studio.StudioWorkspace(session.session_id, lambda jid: None)
    args = {"kind": "image", "alias": supplier.alias, "model": "model-i", "prompt": "猫"}
    credits = workspace.credit_quotes("run_generation", args, session)
    from character_workflow.lib import jimeng_quotes
    path = jimeng_quotes._path(credits["0"]["quote_id"])
    record = jimeng_quotes._read(path)
    record["quoted_at"] -= 601
    path.write_text(json.dumps(record))
    credits["0"]["quoted_at"] = record["quoted_at"]
    approval = runtime.CanvasAgentApproval(call_id="c", tool="run_generation",
        arguments=json.dumps({**args, "_cobrush_credit_quotes": credits}), summary="将消耗 4 积分\n猫")
    sessions.mutate(session.session_id, lambda *_: {"status": "awaiting_approval", "pending_approvals": [approval]})
    result = runtime.resolve_workspace_approvals(workspace, {"c": True})
    assert result.status == "awaiting_approval" and result.pending_approvals[0].summary == "将消耗 7 积分\n猫"
    assert not matching(calls, "node", "run") and len(matching(calls, "node", "create")) == 1


def test_agent_group_confirmed_before_long_first_step(fake, supplier, monkeypatch):
    from character_workflow.lib import canvas_agent_runtime as agent, canvas_agent_sessions as sessions
    from character_workflow.lib import canvas_group_runs as groups, canvas_projects, canvas_runs, jimeng_quotes
    from tests.canvas_agent_approval_helpers import confirmation_required
    from tests.test_canvas_group_plan import group_document

    calls = fake(**scenario())
    pid = canvas_projects.create_canvas_project("群组").project_id
    doc = group_document(pid, drafts=["a", "b"])
    for node in doc.nodes[:2]:
        draft = node.data.generation_draft
        draft.alias, draft.model = supplier.alias, supplier.models[0].id
    (canvas_projects.canvas_project_dir(pid) / "canvas.json").write_text(doc.model_dump_json())
    args = {"group_id": "group"}
    plan, _ = agent.execute_tool(pid, "run_group", args)
    args["quote_id"] = plan["quote_id"]
    assert confirmation_required(pid, "run_group", args, "auto")
    session = sessions.create_canvas_agent_session(pid, "群组")
    workspace = agent.CanvasWorkspace(pid, session.session_id)
    credits = workspace.credit_quotes("run_group", args, session)
    assert agent._credit_summary(credits) == "2 条，共 8 积分"
    approval = agent.CanvasAgentApproval(call_id="group", tool="run_group", summary=agent._credit_summary(credits),
        arguments=json.dumps({**args, "_cobrush_credit_quotes": credits}))
    monkeypatch.setattr(groups, "_launch", lambda *_: None)
    submitted = []
    monkeypatch.setattr(groups.canvas_run_queue, "submit", submitted.append)
    result, _, _ = workspace.execute_approved(session, approval, set(), frozenset())
    rid = json.loads(result)["group_run_id"]
    for i in range(2):
        row = jimeng_quotes._read(jimeng_quotes._path(credits[str(i)]["quote_id"]))
        assert row["confirmed_at"] >= row["quoted_at"] and row["group_run_id"] == rid
        if i == 1:
            from types import SimpleNamespace
            monkeypatch.setattr(jimeng_quotes, "time", SimpleNamespace(time=lambda: row["quoted_at"] + 601))
        assert groups._advance(pid, rid) == "wait"
        assert canvas_runs.run_canvas_job(submitted[i]).status == "done"
        assert groups._advance(pid, rid) == "advance"
    assert groups._advance(pid, rid) == "stop" and groups._load(pid, rid)["status"] == "done"
    runs = matching(calls, "node", "run")
    assert len(runs) == len(submitted) == len(matching(calls, "node", "quote")) == 2
    assert len({cmd[cmd.index("--submit-id") + 1] for cmd in runs}) == 2


def test_canvas_agent_stale_refresh_without_session_lock(fake, supplier, monkeypatch):
    from character_workflow.lib import canvas_agent_runtime as agent, canvas_agent_sessions as sessions
    from character_workflow.lib import jimeng_cli, jimeng_quotes
    from character_workflow.lib.file_lock import try_file_lock
    from tests.fakes.jimeng_provider import canvas_draft

    calls = fake(**scenario(**{"node quote": [{"data": {"totalMaxCredits": n}} for n in (4, 9)]}))
    pid = canvas_draft(supplier)
    session = sessions.create_canvas_agent_session(pid, "确认")
    workspace = agent.CanvasWorkspace(pid, session.session_id)
    args = {"surface_node_id": "cat"}
    quote = workspace.save_approval_quote(session, "refresh", args, [])["rows"][0]["credit_quote"]
    path = jimeng_quotes._path(quote["quote_id"])
    record = jimeng_quotes._read(path)
    record["quoted_at"] -= 601
    quote["quoted_at"] = record["quoted_at"]
    path.write_text(json.dumps(record))
    approval = agent.CanvasAgentApproval(call_id="refresh", tool="run_generation",
        arguments=json.dumps({**args, "_cobrush_credit_quotes": {"0": quote}}), summary="将消耗 4 积分\n猫")
    workspace.mutate(lambda *_: {"status": "awaiting_approval", "pending_approvals": [approval]})
    original = jimeng_cli.run

    def observe(args, **kw):
        with try_file_lock(sessions._session_lock_path(pid, session.session_id)) as acquired:
            assert acquired
        return original(args, **kw)

    monkeypatch.setattr(jimeng_cli, "run", observe)
    result = agent.resolve_workspace_approvals(workspace, {"refresh": True})
    assert result.status == "awaiting_approval" and result.pending_approvals[0].summary.startswith("将消耗 9 积分")
    assert len(matching(calls, "node", "quote")) == 2 and not matching(calls, "node", "run")


def test_studio_batch_approval_and_job_count(fake, supplier):
    import asyncio
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_runtime as agent, studio_agent as studio
    from character_workflow.lib.schemas import StudioAgentTurn

    calls = fake(**scenario())
    session = studio.sessions.create({"permission_mode": "auto"})
    turn = StudioAgentTurn(turn_id="turn-1", client_message_id="message-1")
    studio.sessions.mutate(session.session_id, lambda *_: {"turns": [turn], "status": "running"})
    submitted = []
    workspace = studio.StudioWorkspace(session.session_id, submitted.append)
    session = workspace.read()
    args = {"items": [{"kind": "image", "alias": supplier.alias, "model": "model-i", "prompt": prompt}
                      for prompt in ("猫", "狗")]}
    tool = next(t for t in workspace.tools() if t.name == "run_generations")
    context = agent.TurnContext("", "auto")
    assert asyncio.run(tool.needs_approval(SimpleNamespace(context=context), args, "batch"))
    call = SimpleNamespace(name=tool.name, call_id="batch", arguments=json.dumps(args))
    result = SimpleNamespace(
        interruptions=[SimpleNamespace(raw_item=call)], context_wrapper=SimpleNamespace(usage=None),
        to_input_list=lambda: [*session.history, {"type": "function_call", "call_id": call.call_id,
                                                  "name": call.name, "arguments": call.arguments}],
    )
    asyncio.run(agent._finish_model_result(workspace, session, turn.turn_id, session.history, result, context))
    card, = workspace.read().pending_approvals
    assert card.summary.splitlines()[0] == "2 条，共 8 积分" and not submitted
    assert not matching(calls, "node", "run")
    agent.resolve_workspace_approvals(workspace, {"batch": True})
    assert len(submitted) == 2
    for jid in submitted:
        assert job_runner.run_job(jid).status == "done"
    assert len(matching(calls, "node", "run")) == len(matching(calls, "node", "quote")) == 2
