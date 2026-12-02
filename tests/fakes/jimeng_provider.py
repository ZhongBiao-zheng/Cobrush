import pytest

from character_workflow.lib import keys


@pytest.fixture
def supplier():
    key = keys.KeySpec(alias="local", provider="jimeng_cli", auth_source="dreamina-cli",
                       created_at="today", models=[
                           keys.ModelSpec(id="model-i", name="Seedream 5.5", modality="image", protocol="jimeng_cli"),
                           keys.ModelSpec(id="model-v", name="即梦 Seedance 2.5", modality="video", protocol="jimeng_cli"),
                       ])
    keys.add_key(key)
    return key


def canvas_draft(supplier):
    from character_workflow.lib import canvas_agent_runtime as runtime, canvas_agent_tools as tools
    from character_workflow.lib.canvas_projects import create_canvas_project, read_canvas_document
    from character_workflow.lib.canvas_agent_schema import ApplyChangesInput
    pid = create_canvas_project("测试画布").project_id
    changes = [{"op": "add_surface", "kind": "image", "title": "猫", "node_id": "cat",
                "position": {"x": 0, "y": 0}},
               {"op": "set_draft", "node_id": "cat", "mode": "image", "model": supplier.models[0].id,
                "alias": supplier.alias, "prompt": "猫", "params": {"ratio": "1:1", "resolution": "2K"}}]
    tools.apply_changes(runtime.LOCAL, ApplyChangesInput(
        project_id=pid, expected_revision=read_canvas_document(pid).revision, changes=changes))
    return pid
