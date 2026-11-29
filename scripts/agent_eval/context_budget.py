"""Offline 20-turn replay benchmark. Run with an existing venv and PYTHONPATH=src:."""
import asyncio
import json
import os
import re
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path
from statistics import mean
from unittest.mock import patch

from .fake import RequestTrace, illustration


def _guard(event, args):
    if event in {"socket.connect", "socket.bind", "socket.getaddrinfo"}:
        raise RuntimeError("offline evaluation attempted a network operation")
    if event == "open" and isinstance(args[0], str) and Path(args[0]).name == "keys.json":
        raise RuntimeError("offline evaluation attempted to open keys.json")


async def evaluate(kind, temp):
    import httpx
    from agents.models.chatcmpl_converter import Converter
    from openai import AsyncOpenAI
    from character_workflow.lib import agent_context, agent_context_budget as budget
    from character_workflow.lib import canvas_agent_runtime as runtime, studio_agent as studio
    from character_workflow.lib import canvas_agent_sessions as sessions, keys
    from character_workflow.lib.canvas_projects import create_canvas_project
    from character_workflow.lib.canvas_agent_schema import ImportMediaInput
    from viewer_server import studio_agent_routes as routes

    settings = {"model_alias": "test", "model": "gpt-test"}
    key = keys.KeySpec(alias="test", provider="custom", access_key="fixture", created_at="test",
                       base_url="http://fixture.invalid/v1", models=[keys.ModelSpec(
                           id=settings["model"], name="Test", modality="text", protocol="openai-chat")])
    fixtures = [illustration(512, 512, red) for red in (False, True)]
    if kind == "canvas":
        pid = create_canvas_project("回读").project_id
        sid = sessions.create_canvas_agent_session(pid, "预算").session_id
        ws = runtime.CanvasWorkspace(pid, sid)
        ws.mutate(lambda *_: settings)
        nodes = []
        for revision, data in enumerate(fixtures):
            path = temp / f"ref{revision}.png"
            path.write_bytes(data)
            node = runtime.tools.import_media(runtime.LOCAL, ImportMediaInput(
                project_id=pid, expected_revision=revision, path=str(path), title=f"参考{revision}"))
            nodes.append(node)
        def begin(n, prompt):
            runtime.begin_user_turn(pid, sid, prompt, [nodes[int(n > 1)]["node_id"]])
        first_ref = nodes[0]["version_id"]
    else:
        sid = studio.sessions.create(settings).session_id
        ws = studio.StudioWorkspace(sid, None)
        folder = studio.sessions.upload_dir(sid)
        folder.mkdir(parents=True)
        uploads = {}
        for i, data in enumerate(fixtures):
            aid = f"{i:032x}.png"
            (folder / aid).write_bytes(data)
            uploads[aid] = f"ref{i}.png"
        ws.mutate(lambda *_: {"uploads": uploads})
        def begin(n, prompt):
            routes.begin(sid, routes.Message(client_message_id=str(n), text=prompt,
                                             attachment_ids=[list(uploads)[int(n > 1)]]))
        first_ref = "upload:" + next(iter(uploads))

    trace = RequestTrace()
    estimates, transitions, summaries, checks = [], [], [], []
    previous = (0, 0)
    last_messages = []
    message_prefixes = []
    filter_factory = runtime._run_config
    def instrument(*args, **kwargs):
        config = filter_factory(*args, **kwargs)
        prepare = config.call_model_input_filter
        async def measure(data):
            sent = await prepare(data)
            defs = [Converter.tool_to_openai(t) for t in data.agent.tools]
            estimates.append(budget.estimate_input(sent.instructions, defs, sent.input))
            return sent
        config.call_model_input_filter = measure
        return config

    def upstream(request):
        body = json.loads(request.content)
        messages = body["messages"]
        text = json.dumps(messages, ensure_ascii=False)
        turn = trace.turn
        step = sum(row["turn_index"] == turn for row in trace.rows)
        if step:
            message_prefixes.append(messages[:len(last_messages)] == last_messages)
        last_messages[:] = messages
        call = None
        if step == 0:
            call = "list_models", {"mode": "image"}
        elif turn == 20 and step == 1 and kind == "canvas":
            match = re.search(r"(mcp-[a-f0-9]+)", text)
            assert match and match[1] == nodes[0]["node_id"]
            call = "get_canvas", {"node_ids": [match[1]]}
        elif turn == 20 and step == (2 if kind == "canvas" else 1):
            if kind == "canvas":
                result = json.loads(messages[-1]["content"])
                checks.append(result["nodes"][0]["title"] == "参考0")
                ref = result["nodes"][0]["version_id"]
            else:
                ref = re.search(r"upload:[0-9a-f]{32}\.png", text)[0]
            assert ref == first_ref
            call = "read_media", {"version_id" if kind == "canvas" else "media_ref": ref}
        elif turn == 20:
            checks.append(any(p.get("type") == "image_url" and p["image_url"]["url"] == ws.media(first_ref)
                              for p in messages[-1]["content"]))
        if call:
            delta = {"tool_calls": [{"index": 0, "id": f"call-{turn}-{step}", "type": "function",
                                     "function": {"name": call[0], "arguments": json.dumps(call[1])}}]}
        else:
            delta = {"content": "本轮已核对。"}
        trace.record(body, {}, delta)
        frame = {"id": f"chat-{turn}-{step}", "object": "chat.completion.chunk", "created": 1,
                 "model": "gpt-test"}
        chunks = [{**frame, "choices": [{"index": 0, "delta": {"role": "assistant", **delta},
                                         "finish_reason": None}]},
                  {**frame, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if call else "stop"}]}]
        raw = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        return httpx.Response(200, text=raw, headers={"content-type": "text/event-stream"})

    rows = [{"model": "fixture", "description": "模型能力说明" * 550}]
    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as transport:
        client = AsyncOpenAI(api_key="fixture", base_url="http://fixture.invalid/v1", http_client=transport)
        with ExitStack() as stack:
            for obj, name, replacement in [
                (keys, "find_by_alias", lambda *_: key), (runtime, "_agent_client", lambda *a: client),
                (runtime.ModelScope, "models", lambda *_: rows), (studio, "studio_models", lambda *_: rows),
                (runtime, "_run_config", instrument),
            ]:
                stack.enter_context(patch.object(obj, name, replacement))
            for turn in range(1, 21):
                trace.turn = turn
                prompt = f"第{turn}轮，核对参考图和模型。" + "材质细节和构图请保持一致。" * 18
                if turn == 20:
                    prompt += "。".join(f"第{i}项保留第一版的参考图" for i in range(600))
                begin(turn, prompt)
                await runtime.run_workspace_turn(ws, lambda *_: None)
                session = ws.read()
                assert session.status == "idle", (kind, turn, session.error, estimates[-5:], previous, transitions)
                checkpoint = budget.ReplayBudget.load(ws.budget_path()) if hasattr(ws, "budget_path") else budget.ReplayBudget()
                state = checkpoint.compacted, checkpoint.summarized
                if state != previous:
                    transitions.append(turn)
                if state[1] != previous[1]:
                    summaries.append(turn)
                previous = state
                checks.append("data:image/" not in json.dumps(session.history)
                              and any(m.role == "assistant" and "本轮已核对" in m.text for m in session.messages[-2:]))
            if hasattr(ws, "budget_path"):
                requests = len(trace.rows)
                begin(21, "图" * 30_000)
                with patch.object(runtime.logger, "warning"):
                    await runtime.run_workspace_turn(ws, lambda *_: None)
                failed = ws.read()
                assert failed.status == "failed" and failed.messages[-1].text == budget.TOO_LONG
                assert len(trace.rows) == requests
    metrics = trace.metrics()
    ordinary = [r["retention_rate"] for prev, r in zip(trace.rows, trace.rows[1:])
                if r["turn_index"] == prev["turn_index"] or (
                    r["turn_index"] not in transitions and not r["fold_boundary"])]
    assert len(estimates) == len(trace.rows) and all(checks) and all(message_prefixes)
    if hasattr(ws, "budget_path"):
        assert max(estimates) * 5 <= budget.DEFAULT_WINDOW * 4 and min(ordinary) >= .99
        assert 0 < len(transitions) < 10 and summaries
    return {"workspace": kind, "requests": len(estimates), "max_tokens": max(estimates),
            "mean_tokens": mean(estimates), "retention_mean": metrics["retention_mean"],
            "normal_min": min(ordinary), "prefix_mean": metrics["prefix_mean"],
            "budget_turns": transitions, "summary_turns": summaries, "same_turn_prefixes": len(message_prefixes),
            "fold_turns": [i for i in range(2, 21) if agent_context.fold_boundary(i) != agent_context.fold_boundary(i-1)],
            "checks_passed": sum(checks), "checks_total": len(checks),
            "request_tokens": estimates}


EVAL_WINDOW = 32_768


def main():
    from character_workflow.lib import agent_context_budget as budget

    sys.addaudithook(_guard)
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        # 缩小预算窗口，让 20 轮假会话就能触发压缩（真实默认 128k 需要几百轮）。
        with patch.dict(os.environ, {"HOME": directory, "GAME_ATELIER_DATA_ROOT": str(root / "data"),
                                     "OPENAI_AGENTS_DISABLE_TRACING": "1"}), \
                patch.object(budget, "DEFAULT_WINDOW", EVAL_WINDOW):
            for kind in ("canvas", "studio"):
                print(json.dumps(asyncio.run(evaluate(kind, root)), ensure_ascii=False))


if __name__ == "__main__":
    main()
