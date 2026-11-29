"""画布 Agent 看图：结果图插在对应工具结果之后、本轮按顺序附图，等待在终态停下。"""
from __future__ import annotations

import json

from character_workflow.lib import canvas_agent_vision as vision


def _output(call_id: str, images: list[str] | None = None) -> dict:
    body = {"status": "done", **({vision.ATTACH_KEY: images} if images else {})}
    return {"type": "function_call_output", "call_id": call_id, "output": json.dumps(body)}


def test_images_follow_each_complete_tool_output_block():
    items = [
        {"role": "user", "content": "出图"},
        _output("a", ["v1"]),
        {"type": "message", "role": "assistant", "content": []},
        _output("b", ["v2"]),
        _output("c"),  # 同一批工具结果：图片插在整批之后，不能插进 tool 消息中间
        {"type": "message", "role": "assistant", "content": []},
        _output("d", ["v3", "v4", "v5", "v6", "v7"]),
    ]
    result = vision.with_attached_images(items, lambda vid: f"data:image/jpeg;base64,{vid}")
    injected = [(index, item) for index, item in enumerate(result)
                if isinstance(item, dict) and item.get("role") == "user" and index > 0]
    assert [index for index, _ in injected] == [2, 6, 9]
    assert result[5]["call_id"] == "c"
    assert [[part["text"] for part in item["content"][1:] if part["type"] == "input_text"]
            for _, item in injected] == [["v1"], ["v2"], ["v3", "v4", "v5", "v6"]]


def test_missing_media_and_plain_outputs_leave_input_unchanged():
    items = [{"role": "user", "content": "hi"}, _output("a")]
    assert vision.with_attached_images(items, lambda vid: None) is items
    gone = [_output("a", ["v1"])]
    assert vision.with_attached_images(gone, lambda vid: None) == gone


def test_paused_snapshots_evict_oldest_by_bytes(monkeypatch):
    from collections import OrderedDict
    from character_workflow.lib import canvas_agent_runtime as runtime

    media = vision.TurnMedia()
    media.batch("one", ["image"], False, lambda _: "a" * 8192)
    assert 8192 < media.snapshot_size() < 2 * 8192  # One shared URL in the batch and the pinned map.
    monkeypatch.setattr(runtime, "_paused_media", OrderedDict())
    monkeypatch.setattr(runtime, "MAX_PAUSED_MEDIA_BYTES", 2 * media.snapshot_size())
    for sid in ("first", "second", "first", "third"):
        runtime._save_paused_media(("project", sid), 1, media)
    assert list(runtime._paused_media) == [("project", "first"), ("project", "third")]
    oversized = vision.TurnMedia()
    oversized.pinned["large"] = "x" * runtime.MAX_PAUSED_MEDIA_BYTES
    runtime._save_paused_media(("project", "fourth"), 1, oversized)
    assert list(runtime._paused_media) == [("project", "first"), ("project", "third")]


async def test_wait_for_run_stops_at_terminal_status(monkeypatch):
    monkeypatch.setattr(vision, "POLL_SECONDS", 0)
    views = iter([
        {"status": "pending", "candidates": []},
        {"status": "done", "candidates": [
            {"status": "succeeded", "version_id": "img"},
            {"status": "succeeded", "version_id": "vid"},
            {"status": "failed", "version_id": None},
        ]},
    ])
    result = await vision.wait_for_run(lambda: next(views), lambda ids: [vid for vid in ids if vid == "img"])
    assert result["status"] == "done"
    assert result[vision.ATTACH_KEY] == ["img"]


def test_turn_image_budget_skips_whole_batches_without_shifting_older_previews():
    refs = [f"asset:{i}" for i in range(30)]
    items = [_output("a", refs[:12]), _output("b", refs[12:23]), _output("c", refs[23:26])]
    resolved = []
    def resolve(ref):
        resolved.append(ref)
        return "data:image/jpeg;base64,AAAA"
    result = vision.with_attached_images(items, resolve)
    assert resolved == refs[:25]
    assert result[-1]["content"][-1]["text"] == "未附图，需要时 read_media：" + "、".join(refs[23:26])
    resolved.clear()
    next_turn = [*items, {"role": "user", "content": "继续"}, _output("d", refs[23:])]
    result = vision.with_attached_images(next_turn, resolve)
    assert resolved == refs[23:]
    assert len([p for p in result[3]["content"] if p["type"] == "input_image"]) == 0


def test_two_full_searches_leave_room_for_result_and_explicit_read(monkeypatch):
    monkeypatch.setattr(vision, "SEARCH_IMAGE_BYTES", 24 * 8)
    monkeypatch.setattr(vision, "TOOL_IMAGE_BYTES", 30 * 8)
    media = vision.TurnMedia()
    history = [{"role": "user", "content": "find references, then generate"}]
    previous = []
    available = {f"{prefix}:{n}": "x" * 8 for prefix in ("asset", "team") for n in range(12)}
    available["result"] = "y" * 8
    for cid, name, refs, count in (
        ("missing", "search_library", ["gone"], 0),
        ("one", "search_library", [f"asset:{n}" for n in range(12)], 12),
        ("two", "search_team", [f"team:{n}" for n in range(12)], 24),
        ("gen", "run_generation", [], 24),
        ("wait", "wait_for_run", ["result"], 25),
        ("read", "read_media", ["result"], 26),
    ):
        history.extend([{"type": "function_call", "name": name, "call_id": cid}, _output(cid, refs)])
        current = vision.with_attached_images(history, available.get, media=media)
        assert current[:len(previous)] == previous
        assert sum(part["type"] == "input_image" for item in current if isinstance(item.get("content"), list)
                   for part in item["content"]) == count
        if cid == "one":
            available["gone"] = "restored"
            available.pop("asset:0")
        if cid == "wait":
            available.pop("result")
        previous = current
    assert media.pinned["gone"] is None
    assert media.bytes == {True: 192, False: 8}
    assert media.read_bytes == 8
    assert len(media.attached[False]) == 1


def test_user_replay_pins_each_occurrence_and_tool_byte_limit(monkeypatch):
    from character_workflow.lib import agent_context

    monkeypatch.setattr(vision, "USER_IMAGE_BYTES", 6)
    monkeypatch.setattr(vision, "TOOL_IMAGE_BYTES", 6)
    media = vision.TurnMedia()
    items = [{"role": "user", "content": [
        {"type": "input_image", "image_url": agent_context.MEDIA_SCHEME + ref}
        for ref in ("photo", "photo", "missing")]}]
    values = {"photo": "1234"}
    first = media.hydrate(items, values.get, "missing")
    assert [p["type"] for p in first[0]["content"]] == ["input_image", "input_text", "input_text"]
    values.update(photo="new", missing="now exists")
    assert media.hydrate(items, values.get, "missing") == first
    assert media.batch(1, ["photo"], False, values.get)[-1]["image_url"] == "1234"
    assert media.batch(2, ["photo"], False, values.get)[-1]["type"] == "input_text"
    assert media.bytes[False] == 4


def test_frames_placeholder_replays_exact_studio_tool_arguments():
    args = {"media_ref": "job:source", "count": 4, "start_ms": 25}
    items = [_output("frames", ["frames:" + json.dumps(args)]), {"role": "user", "content": "again"}]
    result = vision.with_attached_images(items, lambda ref: None)
    text = result[1]["content"][-1]["text"]
    assert json.loads(text.split("read_video_frames ")[1]) == args


def test_encoded_plugin_previews_fit_gateway_envelope():
    from viewer_server.gateway_openai import MAX_BODY_BYTES
    url = "data:image/png;base64," + "A" * (((vision.MAX_PREVIEW_BYTES + 2) // 3) * 4)
    media = vision.TurnMedia()
    history = [{"role": "user", "content": "review the previews"}]
    for index in range(4):
        history.extend([{"type": "function_call", "name": "plugin_preview", "call_id": str(index)},
                        _output(str(index), [f"agent-image:{index}-{i}" for i in range(4)])])
    sent = vision.with_attached_images(history, lambda _: url, media=media)
    assert 0 < media.bytes[False] <= vision.TOOL_IMAGE_BYTES
    assert sum(p["type"] == "input_image" for msg in sent if isinstance(msg.get("content"), list)
               for p in msg["content"]) == 4
    envelope = {"messages": sent, "tools": [{"description": "x" * 100_000}]}
    assert len(json.dumps(envelope).encode()) + vision.USER_IMAGE_BYTES < MAX_BODY_BYTES


def test_user_budget_starts_with_current_then_newest_prior_turn(monkeypatch):
    from character_workflow.lib import agent_context
    monkeypatch.setattr(vision, "USER_IMAGE_BYTES", 8)
    items = [{"role": "user", "content": [{"type": "input_image", "image_url": agent_context.MEDIA_SCHEME + ref}]}
             for ref in ("old", "recent", "current")]
    result = vision.TurnMedia().hydrate(items, lambda ref: "AAAA", "missing")
    assert result[0]["content"][0]["text"] == "未附图，需要时 read_media：old"
    assert [m["content"][0]["image_url"] for m in result[1:]] == ["AAAA", "AAAA"]


def test_read_media_can_recover_image_omitted_after_ordinary_tool_budget(monkeypatch):
    monkeypatch.setattr(vision, "TOOL_IMAGE_BYTES", 4)
    media = vision.TurnMedia()
    history = []
    for cid, name, ref in (("1", "plugin_preview", "a"), ("2", "plugin_preview", "b"), ("3", "read_media", "b")):
        history.extend([{"type": "function_call", "call_id": cid, "name": name}, _output(cid, [ref])])
    result = vision.with_attached_images(history, lambda ref: ref * 4, media=media)
    assert result[-4]["content"][-1]["text"] == "未附图，需要时 read_media：b"
    assert result[-1]["content"][-1]["image_url"] == "bbbb"
    assert media.bytes[False] == media.read_bytes == 4


async def test_wire_budget_accounts_for_history_instructions_and_tool_schema(monkeypatch):
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_runtime as runtime
    from agents import FunctionTool
    monkeypatch.setattr(vision, "WIRE_LIMIT", 12_000)
    monkeypatch.setattr(vision, "WIRE_HEADROOM", 1_000)
    monkeypatch.setattr(vision, "SINGLE_READ_BYTES", 1_000)
    tool = FunctionTool(name="f", description="a" * 3000, params_json_schema={"description": "b" * 1000},
                        on_invoke_tool=None)
    data = SimpleNamespace(agent=SimpleNamespace(tools=[tool]), model_data=SimpleNamespace(
        input=[{"role": "user", "content": "c" * 2000}, _output("a", ["ref"])], instructions="i" * 2000))
    media = vision.TurnMedia()
    config = runtime._run_config(SimpleNamespace(media=lambda _: "x" * 4096, missing_image="missing"), media)
    sent = await config.call_model_input_filter(data)
    assert sent.input[-1]["content"][-1]["text"] == "未附图，需要时 read_media：ref"
    assert media.bytes[False] == 0
