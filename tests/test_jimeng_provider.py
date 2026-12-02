import json

import pytest
from fastapi import HTTPException

from character_workflow.lib import data_root, jimeng_cli_errors as errors, jobs, keys
from viewer_server import routes

pytest_plugins = ("tests.fakes.jimeng_fixtures", "tests.fakes.jimeng_provider")


def test_models_and_write_boundary(fake, supplier):
    bad = routes._KeyCreatePayload(alias="secret", provider="jimeng_cli", auth_source="dreamina-cli", access_key="dummy")
    with pytest.raises(HTTPException):
        routes.create_key(bad)
    with pytest.raises(HTTPException):
        routes.patch_key_endpoint("local", routes._KeyPatchPayload(base_url="https://example.test"))
    with pytest.raises(HTTPException):
        routes.create_key(bad.model_copy(update={"access_key": ""}))
    path = keys.jimeng_cli_provider_file()
    db = json.loads(path.read_text())
    db["provider"].update(access_key=123, auth_source="obsolete", base_url={})
    path.write_text(json.dumps(db))
    assert keys.read_keys_db().keys[0].access_key == ""
    fake(**{"model ls": [{"data": {"items": [{"type": "image", "model": "actual-image-id", "displayName": "Seedream 5.5", "modes": []}]}},
                          {"data": {"items": [{"type": "video", "model": "actual-video-id", "displayName": "视频", "modes": []},
                                              {"type": "video", "model": "seedance_2.5_draft", "displayName": "样片", "modes": []}]}}]})
    assert [m.id for m in routes.get_jimeng_models(True)["models"]] == ["actual-image-id", "actual-video-id"]
    from character_workflow.lib.canvas_model_catalog import model_rows
    assert [row["model"] for row in model_rows("image")] == ["actual-image-id"]
    assert not model_rows("image", external=True)


def test_external_channels(supplier, monkeypatch):
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_runtime as runtime, canvas_agent_tools as tools
    from character_workflow.lib import collab_borrow, gateway_tasks
    from character_workflow.lib.canvas_agent_schema import CurrentRevisionRunInput
    from character_workflow.lib.canvas_model_catalog import model_rows
    from character_workflow.lib.canvas_tool_common import CanvasToolError

    assert model_rows("image", external=True) == []
    from tests.fakes.jimeng_provider import canvas_draft
    pid = canvas_draft(supplier)
    with pytest.raises(CanvasToolError) as mcp:
        tools.run(runtime.LOCAL, CurrentRevisionRunInput(project_id=pid, surface_node_id="cat"))
    assert mcp.value.message == errors.LOCAL_ONLY
    with pytest.raises(errors.LocalConfirmationRequired, match=errors.LOCAL_ONLY):
        collab_borrow.resolve_channel(collab_borrow.channel_id(supplier), supplier.models[0].id)
    monkeypatch.setattr(gateway_tasks.gateway_access, "check_route", lambda *a: None)
    monkeypatch.setattr(gateway_tasks, "_pick_member", lambda *a, **kw: (supplier, supplier.models[0]))
    with pytest.raises(gateway_tasks.GatewayRequestError, match=errors.LOCAL_ONLY):
        gateway_tasks.submit(SimpleNamespace(id="test"), idempotency_key="one", model="model-i",
                             prompt="猫", n=1, size=None, params={}, files={})
    assert not jobs.list_jobs()


def test_invalid_cli_record_keeps_other_providers(supplier):
    other = keys.KeySpec(alias="normal", provider="openai", created_at="now")
    keys.add_key(other)
    path = keys.jimeng_cli_provider_file()
    db = json.loads(path.read_text())
    db["provider"]["alias"] = {"invalid": True}
    path.write_text(json.dumps(db))
    assert [key.alias for key in keys.read_keys_db().keys] == ["normal"]


def test_routes_only_offer_direct_cli_selection(supplier):
    from character_workflow.lib import model_routes
    keys.add_key(keys.KeySpec(alias="regular", provider="openai", created_at="now",
                              models=[keys.ModelSpec(id="model-i", name="ordinary")]))
    route, = model_routes.list_routes()
    assert [m.alias for m in route.members] == ["regular"]
    with pytest.raises(model_routes.InvalidRouteOrderError):
        model_routes.set_route_order("image", route.id, ["local", "regular"])
    assert model_routes.resolve_auto("image", route.id)[0].alias == "regular"


def test_keys_json_stays_readable_by_previous_version(supplier):
    """5.150.2 的 Provider 枚举不认 jimeng_cli：keys.json 里不能出现它，记录单独存放。"""
    other = keys.KeySpec(alias="other", provider="openai", access_key="dummy", created_at="2026-12-02T00:00:00Z",
                         models=[keys.ModelSpec(id="gpt-image-2", name="GPT Image", modality="image")])
    with keys.keys_lock():
        db = keys.read_keys_db()
        db.keys.insert(0, other)
        keys.write_keys_db(db)
    stored = json.loads(data_root.keys_file().read_text())
    assert "jimeng_cli" not in json.dumps(stored) and "dreamina-cli" not in json.dumps(stored)
    assert [row["alias"] for row in stored["keys"]] == ["other"]
    assert [k.alias for k in keys.read_keys_db().keys] == ["other", supplier.alias]
    with keys.keys_lock():
        db = keys.read_keys_db()
        db.keys = [k for k in db.keys if k.provider != "jimeng_cli"]
        keys.write_keys_db(db)
    assert not keys.jimeng_cli_provider_file().exists()
    assert [k.alias for k in keys.read_keys_db().keys] == ["other"]


def test_broken_side_file_does_not_hide_other_providers(supplier):
    keys.jimeng_cli_provider_file().write_text("{not json")
    assert all(k.provider != "jimeng_cli" for k in keys.read_keys_db().keys)
