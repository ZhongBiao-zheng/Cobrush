import json
from copy import deepcopy
from types import SimpleNamespace

import pytest

from character_workflow.lib import agent_context_budget as budget
from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.lib.agent_context import MEDIA_SCHEME
from tests.test_agent_interrupted_history import harness as harness


def _user(text):
    return {"role": "user", "content": text}


def _tool(name, args, output, cid):
    return [{"type": "function_call", "call_id": cid, "name": name, "arguments": json.dumps(args)},
            {"type": "function_call_output", "call_id": cid, "output": json.dumps(output, ensure_ascii=False)}]


def test_references_and_summary_come_from_canonical_history():
    old = _user([{"type": "input_text", "text": "换材质。保留明暗。"},
                 {"type": "input_text", "text": "[引用节点 n1「原图」类型 image]"},
                 {"type": "input_image", "image_url": MEDIA_SCHEME + "v1"}])
    history = [old, *_tool("apply_changes", {"changes": [{"node_id": "modified"}]},
                            {"revision": 2, "node_ids": ["created"], "nodes": [{"id": "inserted"}], "extra": "large" * 200}, "a"),
               *_tool("wait_for_runs", {}, {"runs": {
                   "job-1": {"status": "done", "outputs": [{"media_ref": "output:job-1:0"}]},
                   "job-2": {"status": "failed"}}}, "b"),
               {"role": "assistant", "content": "完成。"}, _user("上一轮"), _user("本轮")]
    original = deepcopy(history)
    weak, offset, _ = budget.compact_prefix(history, 1, 0)
    assert not any("large" in str(item) for item in weak)
    assert [item["call_id"] for item in weak if "call_id" in item] == ["a", "a", "b", "b"]
    assert weak[-1]["content"] == "完成。"
    assert "read_media" in str(weak[0]) and "v1" in str(weak[0])
    strong, same_offset, _ = budget.compact_prefix(history, 1, 1)
    assert offset == same_offset == len(history) - 2
    [turn] = json.loads(strong[0]["content"])["早期轮次"]
    assert turn["request"] == "换材质" and turn["media_refs"] == ["v1"] and turn["node_ids"] == ["n1"]
    assert turn["results"][0]["node_ids"] == ["created", "inserted", "modified"]
    assert turn["results"][1]["runs"] == [
        {"status": ["done"], "media_refs": ["output:job-1:0"], "job_ids": ["job-1"]},
        {"status": ["failed"], "job_ids": ["job-2"]}]
    assert history == original


def test_skill_body_limits_and_protected_turns(monkeypatch):
    monkeypatch.setattr(budget, "SKILL_LIMIT", 8)
    monkeypatch.setattr(budget, "SKILLS_TOTAL", 16)
    history = [_user([{"type": "input_text", "text": "[本轮按 Skill「selected」的说明来做；其中提到的脚本不能执行]\n精选"}])]
    def load(name, size):
        return _tool("load_skill", {"names": [name]}, {"skills": [{"name": name, "content": "技" * size}]}, name)
    history.extend([*load("older", 7), *load("big", 9), *load("new", 8),
                    _user("previous"), *load("protected", 7), _user("current")])
    prefix, offset, sizes = budget.compact_prefix(history, 1, 1)
    skills = json.loads(prefix[0]["content"])["会话技能"]
    assert skills["new"] == "技" * 8 and sizes == [8]
    for name in ("selected", "older", "big"):
        assert skills[name] == f"已加载技能 {name}，需要时 load_skill"
    assert history[offset]["content"] == "previous"
    assert budget.skill_overflow([], history[:offset], history[offset:])


async def test_resume_cannot_replan_in_the_middle_of_a_turn(tmp_path):
    from character_workflow.lib.atomic_io import atomic_write_json
    history = [_user("old"), *_tool("read_spec", {}, {"body": "字" * 300}, "a"),
               _user("previous"), _user("current"), *_tool("read_spec", {}, {"body": "字" * 300}, "b")]
    checkpoint = tmp_path / "budget.json"
    atomic_write_json(checkpoint, {"compacted": 0, "summarized": 0, "pending_turn": 2})
    ws = SimpleNamespace(media=lambda _: None, missing_image="missing", context_window=1600)
    config = runtime._run_config(ws, replay_budget=budget.ReplayBudget.load(checkpoint))
    data = SimpleNamespace(model_data=SimpleNamespace(input=history, instructions=""))
    sent = await config.call_model_input_filter(data)
    assert sent.input == history
    history.extend(_tool("read_spec", {}, {"body": "字" * 1000}, "c"))
    with pytest.raises(runtime.CanvasToolError, match=budget.TOO_LONG):
        await config.call_model_input_filter(data)


def test_snapshot_and_terminal_receipts_survive_both_compaction_stages():
    errors = ["用户拒绝了这个操作。", runtime.STOPPED_OUTPUT, runtime.INTERRUPTED_OUTPUT,
              "参数错误：缺少任务", '{"error":"不可重试"}']
    history = [_user("检查")]
    for idx, text in enumerate(errors):
        call, receipt = _tool("run_generation", {"node_id": "paint"}, {}, str(idx))
        history += [call, {**receipt, "output": text}]
    for overview in (True, False):
        nodes = [["old-node", "image"]] if overview else [{"id": "old-node"}]
        history += _tool("get_canvas", {}, {"revision": 1, "nodes": nodes * 150}, str(overview))
    history += [_user("上一轮"), _user("本轮")]
    weak, _, _ = budget.compact_prefix(history, 1, 0)
    outputs = [i["output"] for i in weak if "output" in i]
    assert outputs == [*errors, *(["早期画布快照，需要时重新 get_canvas"] * 2)]
    strong, _, _ = budget.compact_prefix(history, 1, 1)
    results = json.loads(strong[0]["content"])["早期轮次"][0]["results"]
    assert [r["output"] for r in results if "output" in r] == errors
    assert "old-node" not in strong[0]["content"]


async def test_oversize_candidate_does_not_save_or_mutate_checkpoint():
    checkpoint = budget.ReplayBudget(pending_turn=2)
    saved = []
    history = [_user("旧"), *_tool("get_canvas", {}, {"revision": 1, "nodes": ["n"] * 150}, "a"),
               _user("上一轮"), _user("长" * 5000)]
    ws = SimpleNamespace(media=lambda _: None, missing_image="missing", context_window=3000)
    config = runtime._run_config(ws, replay_budget=checkpoint, save_budget=saved.append)
    with pytest.raises(runtime.CanvasToolError, match=budget.TOO_LONG):
        await config.call_model_input_filter(SimpleNamespace(model_data=SimpleNamespace(input=history, instructions="")))
    assert not saved and checkpoint == budget.ReplayBudget(pending_turn=2)


@pytest.mark.parametrize(("protocol", "model", "keeps"), [
    ("openai-chat", "gpt-test", False), ("openai-responses", "gemini-other", False),
    ("anthropic-messages", "claude-test", False), ("gemini-generate-content", "gemini-test", True),
    ("openai-chat", "gemini-test", True), ("gemini-generate-content", "custom-alias", False),
])
async def test_signature_estimate_matches_target_without_changing_history(protocol, model, keeps):
    call, result = _tool("read_spec", {}, {"text": "ok"}, "gs1")
    call["provider_data"] = {"thought_signature": "s" * 160_000, "unused": "x" * 160_000}
    history = [_user("first"), call, result, _user("continue")]
    original = deepcopy(history)
    ws = SimpleNamespace(media=lambda _: None, missing_image="missing", context_window=32_768,
                         budget_protocol=protocol, budget_model=model)
    data = SimpleNamespace(model_data=SimpleNamespace(input=history, instructions=""))
    config = runtime._run_config(ws)
    if keeps:
        with pytest.raises(runtime.CanvasToolError, match=budget.TOO_LONG):
            await config.call_model_input_filter(data)
    else:
        assert (await config.call_model_input_filter(data)).input == original
    assert history == original


def test_studio_attachments_and_text_version_receipts_remain_readable():
    attachments = [["upload:image", "asset:video", "asset:image", "asset:audio"], [], []]
    old = _user([{"type": "input_text", "text": "沿用素材。"}, {"type": "input_image", "image_url": MEDIA_SCHEME + "asset:image"}])
    history = [old, *_tool("apply_changes", {"changes": [{"op": "set_text", "node_id": "draft"}]},
                           {"version_ids": ["text-v1"], "revision": 1}, "edit"),
               *_tool("read_media", {"version_id": "text-v1"}, {"kind": "text", "version_id": "text-v1", "text": "稿"}, "read"),
               _user("上一轮"), _user("本轮")]
    weak, _, _ = budget.compact_prefix(history, 1, 0, attachments)
    assert weak[0]["content"][-1]["text"].endswith("、".join(attachments[0]))
    strong, _, _ = budget.compact_prefix(history, 1, 1, attachments)
    turn = json.loads(strong[0]["content"])["早期轮次"][0]
    assert turn["media_refs"] == attachments[0]
    for receipt in turn["results"]:
        assert receipt["text_version_ids"] == ["text-v1"] and "media_refs" not in receipt


async def test_repeated_read_only_snapshots_fit_after_skill_triggers_compaction():
    snapshot = {"revision": 1, "nodes": [[f"old-node-{i}", "image"] for i in range(150)]}
    history = []
    for index in range(60):
        history.extend([_user("核对画布"), *_tool("get_canvas", {}, snapshot, str(index))])
    history.extend([*_tool("load_skill", {"names": ["long"]},
                           {"skills": [{"name": "long", "content": "字" * 5100}]}, "skill"),
                    _user("上一轮"), _user("继续")])
    ws = SimpleNamespace(media=lambda _: None, missing_image="missing")
    saved = []
    sent = await runtime._run_config(ws, save_budget=saved.append).call_model_input_filter(
        SimpleNamespace(model_data=SimpleNamespace(input=history, instructions="")))
    assert saved[-1]["compacted"] == 60
    assert "old-node-" not in str(sent.input)
    assert budget.estimate_input("", [], sent.input) <= budget.DEFAULT_WINDOW * .8


async def test_studio_summary_uses_saved_audio_and_video_attachment_order(harness, monkeypatch):
    from character_workflow.lib.atomic_io import atomic_write_json
    from tests.test_llm_protocols_gemini_agent import _chat_text
    from viewer_server import studio_agent_routes as routes

    setup, _, requests, replies = harness
    ws, begin = setup("studio")
    monkeypatch.setattr(routes, "get_creation_asset", lambda aid: SimpleNamespace(
        title=aid, content=SimpleNamespace(kind="media"), mime_type={"v": "video/mp4", "a": "audio/wav"}[aid]))
    monkeypatch.setattr(routes, "asset_media_content", lambda asset: asset)
    routes.begin(ws.session_id, routes.Message(client_message_id="first", text="用这两个素材", asset_ids=["v", "a"]))
    for index in range(3):
        if index:
            begin(str(index))
        if index == 2:
            atomic_write_json(ws.budget_path(), {"compacted": 1, "summarized": 1, "pending_turn": 0})
        replies.append(_chat_text("收到"))
        await runtime.run_workspace_turn(ws, lambda *_: None)
        assert ws.read().status == "idle"
    assert ws.read().turns[0].asset_ids == ["v", "a"]
    summary = next(m for m in requests[-1]["messages"] if m["role"] == "user")
    assert json.loads(summary["content"])["早期轮次"][0]["media_refs"] == ["asset:v", "asset:a"]


@pytest.mark.parametrize("summarized", [0, 1])
def test_mixed_receipts_keep_only_failed_rows_and_budget_successful_bodies(summarized):
    large = "技" * 55_000
    failed_skill = {"name": "unavailable", "error": "文件不可读", "note": "不要重试"}
    failed_job = {"status": "failed", "error": "执行结果未知", "note": "先核对，不要重试"}
    history = [_user("检查")]
    for name in ("long-a", "long-b"):
        history += _tool("load_skill", {"names": [name, "unavailable"]}, {"skills": [
            {"name": name, "content": large}, failed_skill]}, name)
    history += _tool("wait_for_runs", {}, {"runs": {
        "job-a": {"status": "done", "media_ref": "output:job-a:0", "detail": large},
        "job-b": failed_job}, "note": "不要重复提交"}, "wait")
    history += [_user("上一轮"), _user("继续")]
    original = deepcopy(history)
    prefix, _, _ = budget.compact_prefix(history, 1, summarized)
    assert history == original and budget.estimate_input("", [], prefix) < 1000
    memory = json.loads(prefix[0]["content"])
    assert memory["会话技能"] == {name: f"已加载技能 {name}，需要时 load_skill" for name in ("long-a", "long-b")}
    receipts = (memory["早期轮次"][0]["results"] if summarized else
                [json.loads(item["output"]) for item in prefix if "output" in item])
    for row in receipts[:2]:
        assert row["failed_items"] == {"skills": [failed_skill]}
    assert receipts[-1]["failed_items"] == {"runs": {"job-b": failed_job}, "note": "不要重复提交"}
    assert receipts[-1]["runs"][0]["media_refs"] == ["output:job-a:0"]


def test_skill_reselection_checks_total_resident_budget_and_replaced_body(monkeypatch):
    from character_workflow.lib import agent_context_budget as budget
    body = "技能正文" * 20
    def user(name):
        return {"role": "user", "content": [{"type": "input_text", "text":
                f"[本轮按 Skill「{name}」的说明来做；其中提到的脚本不能执行]\n{body}"}]}
    history = [user("first"), user("second"), {"role": "user", "content": "继续"}]
    monkeypatch.setattr(budget, "SKILLS_TOTAL", budget.text_tokens(body))
    assert not budget.selected_body_resident(history, "first", body, 0)
    assert budget.selected_body_resident(history, "second", body, 1)
    assert not budget.selected_body_resident(history, "second", body + "更新", 1)
