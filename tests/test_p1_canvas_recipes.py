import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from character_workflow.lib import canvas_agent_runtime as agent, canvas_agent_tools, canvas_projects
from character_workflow.lib import canvas_recipes as recipes, collab_ops
from character_workflow.lib.canvas_agent_schema import ApplyChangesInput
from character_workflow.lib.schemas import CanvasDocument
from tests.local_client import LocalTestClient
from viewer_server import collab_room
from viewer_server.connection_capabilities import local_capability
from viewer_server.server_app import build_app

API = "/api/library/recipes"


@pytest.fixture
def client(isolated_data_root):
    with LocalTestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=isolated_data_root / "dist")) as api:
        yield api


@pytest.fixture
def source():
    pid = canvas_projects.create_canvas_project("配方来源").project_id
    position = {"x": -20, "y": 12}
    changes = [
        {"op": "add_surface", "node_id": "second", "kind": "image", "title": "成图",
         "position": {"x": 280, "y": 212}},
        {"op": "add_text", "node_id": "brief", "title": "${subject}设定", "text": "蓝猫立绘", "position": position},
        {"op": "add_surface", "node_id": "first", "kind": "image", "title": "${style}草图",
         "position": {"x": 180, "y": 12}},
        {"op": "add_text", "node_id": "note", "title": "悬空备注", "text": "私有备注", "position": position},
        {"op": "set_draft", "node_id": "first", "mode": "image", "model": "", "prompt": "蓝猫 @[node:brief]"},
        {"op": "set_draft", "node_id": "second", "mode": "image", "model": "test-model", "alias": "image",
         "prompt": "@[node:first] 蓝猫@[node:outside]", "params": {"mj_no": "蓝猫"}},
        {"op": "connect", "source_node_id": "brief", "target_node_id": "first"},
        {"op": "connect", "source_node_id": "first", "target_node_id": "second"},
    ]
    canvas_agent_tools.apply_changes(agent.LOCAL, ApplyChangesInput(project_id=pid, expected_revision=0, changes=changes))
    doc = canvas_projects.read_canvas_document(pid)
    raw = doc.model_dump(mode="json")
    raw["nodes"].extend([
        {"id": "compare", "type": "compare", "title": "对比", "data": {}, "position": position},
        {"id": "group", "type": "group", "title": "包装", "position": position,
         "data": {"member_node_ids": ["first", "second", "brief", "compare", "note"]}},
    ])
    raw["connections"].append({"role": "input", "id": "compare-edge", "source_node_id": "first",
                               "target_node_id": "compare", "slot": "before"})
    first = next(n for n in raw["nodes"] if n["id"] == "first")
    first.update(created_by="私有作者")
    first["data"]["generation_draft"]["params"]["mask_image"] = "/private/path"
    first["data"]["active_run_id"] = "old-run"
    canvas_projects.save_canvas_document(pid, CanvasDocument.model_validate(raw), doc.revision)
    return pid


def capture_args(pid):
    return {"project_id": pid, "node_ids": ["group", "brief"], "name": "  三步立绘  ",
            "params": [{"name": "subject", "label": "主角"}, {"name": "style", "default": "铅笔"}],
            "replacements": [{"find": "蓝猫", "param": "subject"}]}


def test_capture_expands_group_strips_notes_and_keeps_only_workflow(source, isolated_data_root):
    recipe = recipes.capture_recipe(**capture_args(source))
    assert recipe["name"] == "三步立绘"
    assert recipe["stripped_count"] == 3 and set(recipe["stripped_titles"]) == {"包装", "对比", "悬空备注"}
    assert (recipe["node_count"], recipe["connection_count"]) == (3, 2)
    ops = recipe["ops"]
    assert {op["op"] for op in ops} == {"add_text", "add_surface", "set_draft", "connect"}
    adds = [op for op in ops if "as" in op]
    assert [(op["as"], op["offset"]) for op in adds] == [
        ("n0", {"x": 0, "y": 0}), ("n1", {"x": 200, "y": 0}), ("n2", {"x": 300, "y": 200})]
    assert adds[0]["text"] == "${subject}立绘"
    drafts = [op for op in ops if op["op"] == "set_draft"]
    assert drafts[0]["prompt"] == "${subject} @[node:$n0]"
    assert drafts[1]["params"]["mj_no"] == "${subject}"
    assert recipe["params"][0] == {"name": "subject", "type": "string", "label": "主角",
                                   "default": "蓝猫", "description": ""}
    directory = isolated_data_root / "library/recipes" / recipe["id"]
    assert [p.name for p in directory.iterdir()] == ["recipe.json"]
    stored = (directory / "recipe.json").read_text()
    assert json.loads(stored) == recipe
    for private in ("annotation", "error", "active_run_id", "result_stack", "created_by", "collab_run",
                    "old-run", "mask_image", "私有作者", "/private/path", "outside", "私有备注"):
        assert private not in stored


def test_apply_resolves_typed_parameters_mentions_and_broadcasts_delta(source, monkeypatch):
    recipe = recipes.capture_recipe(**capture_args(source))
    draft = next(op for op in recipe["ops"] if op.get("node_id") == "$n2")
    draft["params"].update(mj_seed="${seed}", mj_tile="${tile}")
    specs = [*recipe["params"], {"name": "seed", "type": "number", "default": None},
             {"name": "tile", "type": "boolean", "default": False}]
    recipes.update_recipe(recipe["id"], ops=recipe["ops"], params=specs)
    target = canvas_projects.create_canvas_project("复现").project_id
    notify = Mock(wraps=collab_ops.notify_committed_change)
    monkeypatch.setattr(collab_ops, "notify_committed_change", notify)
    loop = asyncio.new_event_loop()
    guest = collab_room.Member("guest", "访客", False, loop)
    room = collab_room.join(target, guest)
    try:
        room.refresh(notify=False)
        result = recipes.apply_recipe(target, recipe["id"], {"subject": "狐狸", "seed": "42", "tile": True})
        loop.run_until_complete(asyncio.sleep(0))
        event = guest.queue.get_nowait()
    finally:
        collab_room.release(room, guest)
        loop.close()
    notify.assert_called_once()
    ids = result["aliases"]
    assert event["type"] == "op_applied" and event["client_id"] == "host" and event["base_revision"] == 0
    assert event["revision"] == result["revision"] == 1
    assert set(collab_ops.conflicting_nodes_since(target, 0, set(ids.values()))) == set(ids.values())
    assert {n["id"] for n in event["delta"]["nodes"]} == set(result["node_ids"]) == set(ids.values())
    assert {c["id"] for c in event["delta"]["connections"]} == set(result["connection_ids"])
    doc = result["document"]
    nodes = {n["id"]: n for n in doc["nodes"]}
    assert len(nodes) == 3 and len(doc["connections"]) == 2
    brief = nodes[ids["n0"]]
    assert brief["position"] == {"x": 120, "y": 120} and brief["title"] == "狐狸设定"
    assert doc["content_versions"][brief["data"]["current_version_id"]]["text"] == "狐狸立绘"
    assert nodes[ids["n1"]]["title"] == "铅笔草图"
    assert nodes[ids["n1"]]["data"]["generation_draft"]["prompt"] == f"狐狸 @[node:{ids['n0']}]"
    draft = nodes[ids["n2"]]["data"]["generation_draft"]
    assert draft["prompt"] == f"@[node:{ids['n1']}] 狐狸" and draft["alias"] == "image"
    assert draft["params"]["mj_seed"] == 42 and draft["params"]["mj_tile"] is True
    assert draft["params"]["mj_no"] == "狐狸"
    assert {(e["source_node_id"], e["target_node_id"]) for e in doc["connections"]} == {
        (ids["n0"], ids["n1"]), (ids["n1"], ids["n2"])}
    second = recipes.apply_recipe(target, recipe["id"], {"seed": 0})
    assert set(second["node_ids"]).isdisjoint(ids.values())
    assert second["document"]["nodes"][3]["position"] == {"x": 840, "y": 120}


def test_http_crud_conflict_restore_and_capabilities(client, source):
    response = client.post(API + "/capture", json=capture_args(source))
    assert response.status_code == 201, response.text
    recipe = response.json()
    path = f"{API}/{recipe['id']}"
    assert client.get(API).json() == {"items": [recipe]} and client.get(path).json() == recipe
    assert client.patch(path, json={"name": "  "}).status_code == 422
    ops = [{"op": "add_text", "as": "n0", "title": "文本", "text": "${topic}", "offset": {"x": 0, "y": 0}}]
    patch = {"name": "另一个名字", "description": "文字流程", "ops": ops,
             "params": [{"name": "topic", "default": None}, {"name": "flag", "type": "boolean", "default": True},
                        {"name": "seed", "type": "number", "default": 1}]}
    response = client.patch(path, json=patch)
    assert response.status_code == 200, response.text
    updated = response.json()
    assert updated["node_count"] == 1 and updated["connection_count"] == 0
    target = canvas_projects.create_canvas_project("新画布").project_id
    apply = f"/api/canvas/projects/{target}/recipes/{recipe['id']}/apply"
    for method, url, capability in [("GET", API, "read"), ("POST", API + "/capture", "edit"),
                                    ("GET", path, "read"), ("PATCH", path, "edit"), ("DELETE", path, "edit"),
                                    ("POST", apply, "edit")]:
        assert local_capability(method, url) == capability
    for values in ({}, {"topic": "主题", "flag": "true"}, {"topic": "主题", "seed": "NaN"},
                   {"topic": "主题", "seed": True}):
        assert client.post(apply, json={"param_values": values}).status_code == 422
    args = {"param_values": {"topic": "月亮"}, "center": {"x": 10, "y": 20}, "expected_revision": 0}
    response = client.post(apply, json=args)
    assert response.status_code == 200, response.text
    assert response.json()["document"]["nodes"][0]["position"] == {"x": -150, "y": -100}
    assert client.post(apply, json=args).status_code == 409
    assert client.post(apply, headers={"If-Match": '"0"'}, json={"param_values": {"topic": "雪"}}).status_code == 409
    assert canvas_projects.read_canvas_document(target).revision == 1
    receipt = client.delete(path).json()
    assert receipt["deleted"] == recipe["id"]
    assert client.get(path).status_code == 404 and client.get(API).json() == {"items": []}
    restored = client.post(f"/api/trash/{receipt['trash_id']}/restore")
    assert restored.status_code == 200 and restored.json()["kind"] == "recipe"
    assert client.get(path).json() == updated


def test_agent_lists_and_applies_recipes_with_compact_receipts(source, monkeypatch):
    saved = recipes.capture_recipe(**capture_args(source))
    target = canvas_projects.create_canvas_project("Agent").project_id
    listing, _ = agent.execute_tool(target, "list_recipes", {})
    assert listing["recipes"] == [{key: saved[key] for key in ("id", "name", "description", "node_count", "params")}]
    args = {"recipe_id": saved["id"], "param_values": {"subject": "小鸟"}}
    notify = Mock(wraps=collab_ops.notify_committed_change)
    monkeypatch.setattr(collab_ops, "notify_committed_change", notify)
    result, created = agent.execute_tool(target, "apply_recipe", args, session_id="test", last_read_revision=0)
    assert set(result) == {"project_id", "revision", "recipe_id", "node_ids", "connection_ids", "aliases"}
    assert created == result["node_ids"] and len(created) == 3
    assert notify.call_args.kwargs["client_id"] == "agent:test" and notify.call_args.kwargs["actor_name"] == "Agent"
    assert agent.summarize_call("apply_recipe", args) == "应用配方「三步立绘」"
    assert not agent.arguments_valid(target, "apply_recipe", {**args, "recipe_id": "../bad"})
    assert not agent.arguments_valid(target, "apply_recipe", {**args, "param_values": []})
    tools = {t.name: t for t in agent.build_tools()}
    assert tools["list_recipes"].needs_approval is False
    tool = tools["apply_recipe"]
    ctx = SimpleNamespace(context=agent.TurnContext(target, "review"), tool_call_id="recipe")
    assert asyncio.run(tool.needs_approval(ctx, args, "recipe"))
    output = json.loads(asyncio.run(tool.on_invoke_tool(ctx, json.dumps(args))))
    assert "document" not in output and ctx.context.created_node_ids == set(output["node_ids"])
    assert ctx.context.last_read_revision == 2


def test_capture_errors_pure_text_and_loose_reads(source, isolated_data_root, caplog):
    with pytest.raises(ValueError, match="选择"):
        recipes.capture_recipe(source, [], "空")
    with pytest.raises(KeyError):
        recipes.capture_recipe(source, ["missing"], "丢失")
    with pytest.raises(ValueError, match="没有可捕获"):
        recipes.capture_recipe(source, ["compare"], "辅助")
    pure = recipes.capture_recipe(source, ["note", "brief"], "文字")
    assert pure["stripped_count"] == 0 and pure["node_count"] == 2
    assert pure["params"] == [{"name": "subject", "label": "", "type": "string", "default": "", "description": ""}]
    with pytest.raises(ValueError, match="50"):
        recipes.update_recipe(pure["id"], ops=pure["ops"] * 26)
    with pytest.raises(ValueError, match="引用配方内"):
        recipes.update_recipe(pure["id"], ops=[*pure["ops"], {"op": "connect", "source_node_id": "$n0",
                                                               "target_node_id": "existing-canvas-node"}])
    with pytest.raises(ValueError):
        recipes.update_recipe(pure["id"], ops=[{**pure["ops"][0], "active_run_id": "leak"}])
    root = isolated_data_root / "library/recipes"
    raw = {**pure, "future_metadata": 1, "ops": [{**op, "future_op_key": 1} for op in pure["ops"]]}
    (root / pure["id"] / "recipe.json").write_text(json.dumps(raw))
    (root / ("rcp_" + "1" * 24)).mkdir()
    assert recipes.list_recipes() == [pure]
    assert "跳过无法读取的配方" in caplog.text


def test_updated_order_and_explicit_parameter_defaults(source, monkeypatch):
    stamps = iter(f"2026-12-07T00:00:0{i}+00:00" for i in range(3))
    monkeypatch.setattr(recipes, "_now", lambda: next(stamps))
    args = capture_args(source)
    args["params"][0].update(default="狐狸", description="画面的主角")
    first = recipes.capture_recipe(**args)
    second = recipes.capture_recipe(source, ["note"], "便签")
    assert [r["id"] for r in recipes.list_recipes()] == [second["id"], first["id"]]
    updated = recipes.update_recipe(first["id"], description="先画设定")
    assert [r["id"] for r in recipes.list_recipes()] == [first["id"], second["id"]]
    assert updated["created_at"] == first["created_at"] and updated["updated_at"] > first["updated_at"]
    spec = updated["params"][0]
    assert spec["default"] == "狐狸" and spec["description"] == "画面的主角"


def test_capture_op_limit_is_atomic():
    project_id = canvas_projects.create_canvas_project("长工作流").project_id
    doc = canvas_projects.read_canvas_document(project_id)
    raw = doc.model_dump(mode="json")
    raw["nodes"] = [{"id": f"text-{i}", "type": "text", "title": f"文本{i}",
                     "position": {"x": i, "y": 0}, "data": {}} for i in range(51)]
    canvas_projects.save_canvas_document(project_id, CanvasDocument.model_validate(raw), doc.revision)
    selected = [n["id"] for n in raw["nodes"]]
    with pytest.raises(ValueError, match="50"):
        recipes.capture_recipe(project_id, selected, "超限")
    assert recipes.list_recipes() == []
    valid = recipes.capture_recipe(project_id, selected[:50], "50 步")
    assert len(recipes.apply_recipe(project_id, valid["id"])["node_ids"]) == 50
