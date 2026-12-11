from __future__ import annotations

import base64
from io import BytesIO
from zipfile import ZipFile

import pytest
from tests.local_client import LocalTestClient as TestClient

from character_workflow.lib.canvas_projects import (
    canvas_output_dir,
    create_canvas_project,
    read_canvas_document,
    replace_canvas_node_media,
    resolve_canvas_media,
    save_canvas_document,
)
from character_workflow.lib.canvas_packages import (
    commit_canvas_package,
    export_canvas_projects,
    inspect_canvas_package,
)
from character_workflow.lib.canvas_runs import (
    CanvasRunCommandError,
    finalize_canvas_run,
    submit_layer_decomposition_run,
)
from character_workflow.lib.jobs import save_job
from character_workflow.lib.keys import KeySpec, KeysDB, ModelSpec, write_keys_db
from character_workflow.lib.schemas import (
    CanvasImageNode,
    CanvasGroupNode,
    CanvasGroupNodeData,
    CanvasInputConnection,
    CanvasLayerStackData,
    CanvasLayerStackNode,
    JobParams,
    LayerDecompositionResult,
    CanvasMediaDisplay,
    CanvasMediaNodeData,
    CanvasPoint,
    CanvasSize,
    JobStatus,
)
from viewer_server.server_app import build_app


PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


def _project_with_source_image():
    project = create_canvas_project("图层拆分")
    current = read_canvas_document(project.project_id)
    source = CanvasImageNode(
        id="source-image",
        title="源图",
        type="image",
        position=CanvasPoint(x=20, y=40),
        z_index=0,
        data=CanvasMediaNodeData(
            current_version_id=None,
            generation_draft=None,
            active_run_id=None,
            display=CanvasMediaDisplay(),
        ),
    )
    saved = save_canvas_document(
        project.project_id,
        current.model_copy(update={"nodes": [source]}),
        current.revision,
    )
    version, saved, _name = replace_canvas_node_media(
        project.project_id,
        source.id,
        "source.png",
        ".png",
        PNG,
        "image",
        saved.revision,
    )
    return project, saved, version


def _configure_seedream() -> None:
    write_keys_db(KeysDB(default_alias="ark", keys=[KeySpec(
        alias="ark",
        provider="seedream",
        base_url="https://ark.cn-beijing.volces.com/api/v3",
        access_key="secret",
        created_at="2026-09-03T00:00:00Z",
        models=[ModelSpec(
            name="Seedream 5.0 Pro",
            id="doubao-seedream-5-0-pro-260628",
            modality="image",
        )],
    )]))


def _project_with_decomposition_node(
    *,
    alias: str = "ark",
    model: str = "doubao-seedream-5-0-pro-260628",
    prompt: str = "",
    resolution: str = "auto",
    ratio: str | None = None,
    thinking_level: str | None = None,
):
    project, current, version = _project_with_source_image()
    stack = CanvasLayerStackNode(
        id="layer-stack",
        title="拆分图层",
        type="layer_stack",
        position=CanvasPoint(x=420, y=40),
        size=CanvasSize(width=760, height=480),
        z_index=0,
        data=CanvasLayerStackData(
            source_version_id=version.version_id,
            alias=alias,
            model=model,
            prompt=prompt,
            resolution=resolution,
            ratio=ratio,
            thinking_level=thinking_level,
        ),
    )
    edge = CanvasInputConnection(
        id="source-to-layer-stack",
        role="input",
        source_node_id="source-image",
        target_node_id=stack.id,
    )
    saved = save_canvas_document(
        project.project_id,
        current.model_copy(update={
            "nodes": [*current.nodes, stack],
            "connections": [*current.connections, edge],
        }),
        current.revision,
    )
    return project, saved, version


def test_layer_decomposition_runs_existing_stack_and_registers_every_output(isolated_data_root):
    _configure_seedream()
    project, current, source_version = _project_with_decomposition_node(
        prompt="拆出主体",
        resolution="1.5K",
    )

    job, submitted = submit_layer_decomposition_run(
        project.project_id,
        "layer-stack",
        current.revision,
        "ark",
        "doubao-seedream-5-0-pro-260628",
    )

    result_node = next(node for node in submitted.nodes if node.id == job.canvas_run.result_node_id)
    assert result_node.type == "layer_stack"
    assert result_node.data.source_version_id == source_version.version_id
    assert result_node.data.active_run_id == job.canvas_run.run_id
    assert result_node.data.error is None
    assert len(submitted.nodes) == len(current.nodes)
    assert job.prompt == "拆出主体"
    assert job.canvas_run.snapshot.final_prompt == "拆出主体"
    assert job.provider == "seedream"
    assert job.params.layer_decomposition is True
    assert job.params.size == "1.5K"
    assert job.canvas_run.snapshot.normalized_params["size"] == "1.5K"
    assert job.params.reference_images and len(job.params.reference_images) == 1

    output_dir = canvas_output_dir(project.project_id, job.job_id)
    base_path = output_dir / "v1.png"
    layer_path = output_dir / "v2.png"
    base_path.write_bytes(PNG)
    layer_path.write_bytes(PNG)
    finished = job.model_copy(update={
        "status": JobStatus.DONE,
        "output_paths": [str(base_path), str(layer_path)],
        "params": JobParams.model_validate({
            **job.params.model_dump(mode="json"),
            "layer_decomposition_result": {
                "outputs": [
                    {
                        "output_index": 0,
                        "z_index": 0,
                        "size": "1x1",
                        "output_format": "png",
                        "name": "",
                        "description": "",
                        "bounding_box": None,
                    },
                    {
                        "output_index": 1,
                        "z_index": 1,
                        "size": "1x1",
                        "output_format": "png",
                        "name": "主体",
                        "description": "透明主体图层",
                        "bounding_box": {
                            "absolute": [0, 0, 1, 1],
                            "normalized": [0, 0, 1000, 1000],
                        },
                    },
                ],
                "usage": {
                    "input_images": 1,
                    "generated_images": 2,
                    "output_tokens": 2,
                    "total_tokens": 2,
                },
            },
        }),
    })
    save_job(finished)

    finalized, document = finalize_canvas_run(project.project_id, job.job_id)

    assert finalized.status == JobStatus.DONE
    assert finalized.canvas_run.candidates[0].status == "succeeded"
    assert document is not None
    result_node = next(node for node in document.nodes if node.id == job.canvas_run.result_node_id)
    assert result_node.type == "layer_stack"
    assert result_node.data.active_run_id is None
    assert result_node.data.base_version_id in document.content_versions
    assert result_node.data.base_z_index == 0
    assert len(result_node.data.layers) == 1
    assert result_node.data.layers[0].name == "主体"
    assert result_node.data.layers[0].bounding_box.absolute == (0, 0, 1, 1)
    assert result_node.data.layers[0].version_id in document.content_versions
    assert len(document.content_versions) == 3  # source + base + transparent layer

    resolved_path, resolved = resolve_canvas_media(
        project.project_id,
        result_node.data.layers[0].version_id,
    )
    assert resolved_path == layer_path
    assert resolved.origin.kind == "layer_decomposition"
    assert resolved.origin.output_index == 1

    client = TestClient(build_app(), base_url="http://127.0.0.1")
    response = client.get(
        f"/api/canvas/projects/{project.project_id}/nodes/{result_node.id}/layers/download",
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    with ZipFile(BytesIO(response.content)) as archive:
        assert archive.namelist() == ["001-背景.png", "002-主体.png"]
        assert all(archive.read(name) == PNG for name in archive.namelist())

    # Expanded nodes point at the same immutable versions, but replacement only changes that node.
    expanded = CanvasImageNode(
        id="expanded-layer", title="主体", type="image", position=CanvasPoint(x=1300, y=40),
        z_index=0, data=CanvasMediaNodeData(
            current_version_id=result_node.data.layers[0].version_id,
            display=CanvasMediaDisplay(),
        ),
    )
    group = CanvasGroupNode(
        id="expanded-group", title="图层", type="group", position=CanvasPoint(x=1276, y=0),
        z_index=0, data=CanvasGroupNodeData(member_node_ids=[expanded.id]),
    )
    document = save_canvas_document(project.project_id, document.model_copy(update={
        "nodes": [*document.nodes, expanded, group],
    }), document.revision)
    replacement, document, _ = replace_canvas_node_media(
        project.project_id, expanded.id, "replacement.png", ".png", PNG, "image", document.revision,
    )
    assert next(node for node in document.nodes if node.id == expanded.id).data.current_version_id == replacement.version_id
    assert next(node for node in document.nodes if node.id == result_node.id).data.layers[0].version_id == resolved.version_id
    assert resolve_canvas_media(project.project_id, resolved.version_id)[0] == layer_path

    package_path, _filename = export_canvas_projects([project.project_id])
    try:
        inspection = inspect_canvas_package(package_path)
    finally:
        package_path.unlink(missing_ok=True)
    imported_project = commit_canvas_package(inspection.token)[0]
    imported_document = read_canvas_document(imported_project.project_id)
    imported_stack = next(node for node in imported_document.nodes if node.type == "layer_stack")
    imported_layer_path, imported_layer = resolve_canvas_media(
        imported_project.project_id,
        imported_stack.data.layers[0].version_id,
    )
    assert imported_layer_path.is_file()
    assert imported_layer.origin.kind == "layer_decomposition"
    assert imported_layer.origin.output_index == 1


def test_layer_stack_rejects_dangling_image_versions(isolated_data_root):
    _configure_seedream()
    project, current, _source_version = _project_with_source_image()
    payload = current.model_dump(mode="json")
    payload["nodes"].append({
        "id": "broken-stack",
        "title": "坏图层",
        "type": "layer_stack",
        "position": {"x": 400, "y": 40},
        "z_index": 0,
        "data": {
            "source_version_id": next(iter(current.content_versions)),
            "base_version_id": "missing",
            "base_visible": True,
            "layers": [],
            "active_run_id": None,
        },
    })

    with pytest.raises(ValueError, match="base image version"):
        type(current).model_validate(payload)


def test_failed_layer_decomposition_releases_node_and_persists_error(isolated_data_root):
    _configure_seedream()
    project, current, _source_version = _project_with_decomposition_node()
    job, _submitted = submit_layer_decomposition_run(
        project.project_id,
        "layer-stack",
        current.revision,
        "ark",
        "doubao-seedream-5-0-pro-260628",
    )
    save_job(job.model_copy(update={
        "status": JobStatus.FAILED,
        "error": "upstream failed",
    }))

    finalized, document = finalize_canvas_run(project.project_id, job.job_id)

    assert finalized.status == JobStatus.FAILED
    assert finalized.canvas_run.candidates[0].status == "failed"
    assert document is not None
    node = next(item for item in document.nodes if item.id == job.canvas_run.result_node_id)
    assert node.data.active_run_id is None
    assert node.data.error == "upstream failed"


def test_layer_decomposition_uses_the_explicitly_selected_ark_model(isolated_data_root):
    write_keys_db(KeysDB(default_alias="ark", keys=[
        KeySpec(
            alias="ark",
            provider="seedream",
            base_url="https://ark.cn-beijing.volces.com/api/v3",
            access_key="secret",
            created_at="2026-09-03T00:00:00Z",
            models=[ModelSpec(
                name="Seedream 5.0 Pro",
                id="doubao-seedream-5-0-pro-260628",
                modality="image",
            )],
        ),
        KeySpec(
            alias="tokendance",
            provider="tokendance",
            base_url="https://tokendance.space/gateway/v1",
            access_key="secret",
            created_at="2026-09-03T00:00:00Z",
            models=[ModelSpec(
                name="Seedream 5.0 Pro",
                id="seedream-5.0-pro",
                modality="image",
                protocol="ark",
            )],
        ),
    ]))
    invalid_project, invalid_current, _source_version = _project_with_decomposition_node(
        alias="missing",
        model="seedream-5.0-pro",
    )

    with pytest.raises(CanvasRunCommandError, match="重新选择"):
        submit_layer_decomposition_run(
            invalid_project.project_id,
            "layer-stack",
            invalid_current.revision,
            "missing",
            "seedream-5.0-pro",
        )

    project, current, _source_version = _project_with_decomposition_node(
        alias="tokendance",
        model="seedream-5.0-pro",
    )
    job, _submitted = submit_layer_decomposition_run(
        project.project_id,
        "layer-stack",
        current.revision,
        "tokendance",
        "seedream-5.0-pro",
    )

    assert job.alias == "tokendance"
    assert job.provider == "tokendance"
    assert job.model == "seedream-5.0-pro"


def test_layer_decomposition_endpoint_schedules_the_canvas_job(
    isolated_data_root,
    monkeypatch,
):
    _configure_seedream()
    project, current, _source_version = _project_with_decomposition_node()
    scheduled: list[str] = []
    from viewer_server import routes as routes_module

    monkeypatch.setattr(
        routes_module,
        "_run_canvas_job_safely",
        lambda job_id: scheduled.append(job_id),
    )
    client = TestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=isolated_data_root / "dist"))

    response = client.post(
        f"/api/canvas/projects/{project.project_id}/runs/layer-decomposition",
        json={
            "surface_node_id": "layer-stack",
            "expected_revision": current.revision,
            "alias": "ark",
            "model": "doubao-seedream-5-0-pro-260628",
        },
    )

    assert response.status_code == 201, response.json()
    payload = response.json()
    assert scheduled == [payload["job"]["job_id"]]
    assert payload["job"]["params"]["size"] == "auto"
    assert payload["job"]["canvas_run"]["snapshot"]["normalized_params"]["size"] == "auto"
    stack = next(node for node in payload["document"]["nodes"] if node["id"] == "layer-stack")
    assert stack["data"]["active_run_id"] == payload["job"]["canvas_run"]["run_id"]


def _configure_seedream_55() -> None:
    write_keys_db(KeysDB(default_alias="ark", keys=[KeySpec(
        alias="ark", provider="seedream", base_url="https://ark.cn-beijing.volces.com/api/v3",
        access_key="secret", created_at="2026-11-13T00:00:00Z",
        models=[
            ModelSpec(name="Seedream 5.5", id="doubao-seedream-5-5-261028", modality="image"),
            ModelSpec(name="Seedream 5.0 Pro", id="doubao-seedream-5-0-pro-260628", modality="image"),
        ],
    )]))


@pytest.mark.parametrize(("model", "frozen"), [
    ("doubao-seedream-5-5-261028", 10),
    # 5.0 Pro 不支持 max_images：节点上残留的值（切模型前选的）不得发出去。
    ("doubao-seedream-5-0-pro-260628", None),
])
def test_layer_decomposition_freezes_max_images_only_for_seedream_55(isolated_data_root, model, frozen):
    _configure_seedream_55()
    project, current, _version = _project_with_decomposition_node(model=model)
    stack = next(node for node in current.nodes if node.id == "layer-stack")
    current = save_canvas_document(project.project_id, current.model_copy(update={"nodes": [
        node.model_copy(update={"data": stack.data.model_copy(update={"max_images": 10})})
        if node.id == "layer-stack" else node
        for node in current.nodes
    ]}), current.revision)

    job, _submitted = submit_layer_decomposition_run(
        project.project_id, "layer-stack", current.revision, "ark", model,
    )

    assert job.params.layer_max_images == frozen
    assert job.canvas_run.snapshot.normalized_params.get("layer_max_images") == frozen


def test_layer_decomposition_result_accepts_seedream_55_layer_count():
    outputs = [{
        "output_index": index, "z_index": index, "size": "1x1", "output_format": "png",
        "bounding_box": None if index == 0 else {"absolute": [0, 0, 1, 1], "normalized": [0, 0, 1000, 1000]},
    } for index in range(100)]
    assert len(LayerDecompositionResult.model_validate({"outputs": outputs}).outputs) == 100
    with pytest.raises(ValueError):
        LayerDecompositionResult.model_validate({"outputs": [*outputs, {**outputs[-1], "output_index": 100}]})


def test_canvas_keeps_background_only_for_supported_models():
    from types import SimpleNamespace

    from character_workflow.lib.canvas_runs import _image_control_params

    params = {"background": "transparent", "thinking_level": "high", "complexity": "low"}
    tokendance = SimpleNamespace(provider="tokendance", base_url=None)
    openrouter = SimpleNamespace(provider="openrouter", base_url="https://openrouter.ai/api/v1")
    gemini = SimpleNamespace(provider="custom", base_url="https://generativelanguage.googleapis.com")
    evolink = SimpleNamespace(provider="evolink", base_url="https://api.evolink.ai/v1")
    def model(mid, protocol=None):
        return SimpleNamespace(id=mid, protocol=protocol)

    assert _image_control_params(tokendance, model("seedream-5.5"), params) == {
        "background": "transparent",
    }
    assert _image_control_params(openrouter, model("bytedance-seed/seedream-5-5"), params) == {}
    assert _image_control_params(tokendance, model("seedream-5.0-pro"), params) == {}
    assert _image_control_params(gemini, model("gemini-nano-banana-3", "gemini-interactions"), params) == {
        "background": "transparent", "thinking_level": "high",
    }
    assert _image_control_params(evolink, model("gemini-nano-banana-3", "evolink"), params) == {
        "background": "transparent", "thinking_level": "high",
    }
    assert _image_control_params(openrouter, model("google/gemini-nano-banana-3"), params) == {
        "background": "transparent",
    }


@pytest.mark.parametrize("provider,host,model,protocol,allowed", [
    ("custom", "generativelanguage.googleapis.com", "gemini-nano-banana-3", None, True),
    ("custom", "relay.example", "gemini-nano-banana-3", "gemini-interactions", True),
    ("custom", "api.tu-zi.com", "gemini-nano-banana-3", None, True),
    ("custom", "api.tu-zi.com", "nano-banana-3", None, True),
    ("custom", "relay.example", "gemini-nano-banana-3", None, True),
    ("custom", "relay.example", "gemini-nano-banana-3", "gemini-generate-content", True),
    ("custom", "relay.example", "gemini-nano-banana-3", "ark", False),
    ("custom", "", "gemini-nano-banana-3", None, False),
    ("custom", "api-inference.modelscope.cn", "gemini-nano-banana-3", None, False),
    ("evolink", "api.evolink.ai", "gemini-nano-banana-3", None, True),
    ("evolink", "api.evolink.ai", "gemini-nano-banana-3", "evolink", True),
    ("evolink", "api.evolink.ai", "gemini-nano-banana-3", "ark", False),
    ("openrouter", "openrouter.ai/api/v1", "google/gemini-nano-banana-3", None, True),
    ("openrouter", "openrouter.ai/api/v1", "google/gemini-nano-banana-3", "openrouter", True),
    ("openrouter", "generativelanguage.googleapis.com", "gemini-nano-banana-3", "gemini-interactions", False),
    ("openrouter", "openrouter.ai/api/v1", "bytedance-seed/seedream-5-5", None, False),
    ("jimeng_cli", "", "gemini-nano-banana-3", None, False),
])
def test_nb3_layer_model_channels(provider, host, model, protocol, allowed):
    from character_workflow.lib.callers.openai_image import supports_layer_decomposition, supports_layer_max_images

    base_url = f"https://{host}" if host else None
    key = KeySpec(alias="test", provider=provider, base_url=base_url, created_at="today",
                  models=[ModelSpec(id=model, name=model, modality="image", protocol=protocol)])
    assert supports_layer_decomposition(key, model) is allowed
    if "nano-banana" in model:
        assert not supports_layer_max_images(model)


def test_nb3_layer_model_allowed_through_atelier_gateway_with_tuzi_and_openrouter():
    from character_workflow.lib.callers.openai_image import supports_layer_decomposition
    from character_workflow.lib.keys import ViaMember

    hub = KeySpec(
        alias="团队网关", provider="atelier", base_url="http://192.168.0.11:5180", created_at="today",
        models=[ModelSpec(
            id="route-nb3", name="Nano Banana 3", modality="image",
            via=[
                ViaMember(alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
                          model_id="gemini-nano-banana-3", name="Nano Banana 3"),
                ViaMember(alias="OpenRouter", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                          model_id="google/gemini-nano-banana-3", name="Nano Banana 3"),
            ],
        )],
    )
    assert supports_layer_decomposition(hub, "route-nb3") is True


@pytest.mark.parametrize("provider,host,model", [
    ("custom", "generativelanguage.googleapis.com", "gemini-nano-banana-3"),
    ("custom", "api.tu-zi.com", "gemini-nano-banana-3"),
    ("evolink", "api.evolink.ai", "gemini-nano-banana-3"),
    ("openrouter", "openrouter.ai/api/v1", "google/gemini-nano-banana-3"),
])
def test_nb3_layer_canvas_run_registers_returned_layers(monkeypatch, provider, host, model):
    import base64
    from character_workflow.lib.canvas_runs import run_canvas_job
    from character_workflow.lib.callers import gemini_interactions, openrouter_image
    from tests.test_evolink import wire, Response, success
    from tests.test_gemini_interactions import mock_interaction

    write_keys_db(KeysDB(keys=[KeySpec(
        alias="test", provider=provider, base_url=f"https://{host}", access_key="test", created_at="today",
        models=[ModelSpec(id=model, name=model, modality="image")],
    )]))
    if provider == "custom" and host == "generativelanguage.googleapis.com":
        monkeypatch.setattr(gemini_interactions, "_results", lambda *a, **kw: iter([PNG, PNG]))
    elif provider == "custom":
        b64 = base64.b64encode(PNG).decode("ascii")
        mock_interaction(monkeypatch, {
            "candidates": [{"content": {"parts": [
                {"thoughtSignature": "abc"},
                {"inlineData": {"mimeType": "image/png", "data": b64}},
                {"inlineData": {"mimeType": "image/png", "data": b64}},
            ]}}],
        })
    elif provider == "openrouter":
        b64_url = "data:image/png;base64," + base64.b64encode(PNG).decode("ascii")
        monkeypatch.setattr(openrouter_image, "_post_json", lambda *a, **kw: {
            "choices": [{"message": {"images": [
                {"type": "image_url", "image_url": {"url": b64_url}},
                {"type": "image_url", "image_url": {"url": b64_url}},
            ]}}],
            "usage": {"cost": 0.12},
        })
    else:
        wire(monkeypatch, polls=[Response(success(2))], downloads=[Response(content=PNG)] * 2)
    project, current, _ = _project_with_decomposition_node(alias="test", model=model, resolution="1.5K")
    job, _ = submit_layer_decomposition_run(project.project_id, "layer-stack", current.revision, "test", model)
    assert job.params.layer_decomposition and job.params.layer_max_images is None
    result = run_canvas_job(job.job_id)
    assert result.status == JobStatus.DONE, result.error
    assert result.params.layer_decomposition_result.usage.generated_images == 2
    document = read_canvas_document(project.project_id)
    stack = next(node.data for node in document.nodes if node.id == "layer-stack")
    assert stack.active_run_id is None and stack.base_version_id in document.content_versions
    assert len(stack.layers) == 1 and stack.layers[0].version_id in document.content_versions


def test_layer_decomposition_freezes_nb3_params_and_rejects_seedream_4k(isolated_data_root):
    from character_workflow.lib.canvas_runs import CanvasRunCommandError

    write_keys_db(KeysDB(keys=[
        KeySpec(
            alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
            access_key="tuzi", created_at="today",
            models=[ModelSpec(id="gemini-nano-banana-3", name="NB3", modality="image")],
        ),
        KeySpec(
            alias="ark", provider="seedream", base_url="https://ark.cn-beijing.volces.com/api/v3",
            access_key="ark", created_at="today",
            models=[ModelSpec(id="doubao-seedream-5-0-pro-260628", name="Seedream", modality="image")],
        ),
    ]))
    project, current, _ = _project_with_decomposition_node(
        alias="Tuzi", model="gemini-nano-banana-3", resolution="4K", ratio="9:16", thinking_level="minimal",
    )
    job, _ = submit_layer_decomposition_run(project.project_id, "layer-stack", current.revision, "Tuzi", "gemini-nano-banana-3")
    assert job.params.size == "4K"
    assert job.params.ratio == "9:16"
    assert job.params.thinking_level == "minimal"
    assert job.canvas_run.snapshot.normalized_params["ratio"] == "9:16"
    assert job.canvas_run.snapshot.normalized_params["thinking_level"] == "minimal"

    bad_project, bad_doc, _ = _project_with_decomposition_node(
        alias="ark", model="doubao-seedream-5-0-pro-260628", resolution="4K",
    )
    with pytest.raises(CanvasRunCommandError, match="不支持 4K"):
        submit_layer_decomposition_run(
            bad_project.project_id, "layer-stack", bad_doc.revision, "ark", "doubao-seedream-5-0-pro-260628",
        )


def _layer_png(image):
    stream = BytesIO()
    image.save(stream, "PNG")
    return stream.getvalue()


def test_nb3_layer_registration_rescales_and_crops_nonempty_layers(tmp_path):
    from PIL import Image
    from character_workflow.lib.callers.layer_stack_output import write_registered_layer_decomposition_outputs

    base = _layer_png(Image.new("RGB", (32, 16), "blue"))
    empty = Image.new("RGBA", (64, 32))
    front = empty.copy()
    front.paste((255, 0, 0, 255), (16, 8, 32, 24))
    front.putpixel((0, 0), (0, 0, 0, 2))
    paths, result = write_registered_layer_decomposition_outputs(
        [base, _layer_png(empty), _layer_png(front)], tmp_path, (64, 32))
    assert paths == [str(tmp_path / "v1.png"), str(tmp_path / "v2.png")]
    assert Image.open(paths[0]).size == (64, 32)
    assert Image.open(paths[1]).size == (16, 16)
    background, foreground = result["outputs"]
    assert background["bounding_box"] is None and background["z_index"] == 0
    assert foreground["z_index"] == foreground["output_index"] == 1
    assert foreground["bounding_box"] == {"absolute": [16, 8, 32, 24], "normalized": [250, 250, 500, 750]}
    assert result["usage"]["generated_images"] == 3


def test_nb3_layer_registration_preserves_faint_single_pixel_at_edge(tmp_path):
    from PIL import Image
    from character_workflow.lib.callers.layer_stack_output import write_registered_layer_decomposition_outputs

    front = Image.new("RGBA", (3000, 32))
    front.putpixel((2999, 31), (255, 0, 0, 1))
    _, result = write_registered_layer_decomposition_outputs(
        [_layer_png(Image.new("RGB", front.size)), _layer_png(front)], tmp_path)
    assert result["outputs"][1]["bounding_box"]["normalized"] == [999, 969, 1000, 1000]


@pytest.mark.parametrize("count,message", [(1, "模型只返回了单张图片"), (2, "拆分结果中没有有效前景图层")])
def test_nb3_layer_registration_rejects_missing_foreground(tmp_path, count, message):
    from PIL import Image
    from character_workflow.lib.callers.layer_stack_output import write_registered_layer_decomposition_outputs

    with pytest.raises(ValueError, match=message):
        write_registered_layer_decomposition_outputs([_layer_png(Image.new("RGBA", (4, 4)))] * count, tmp_path)


def test_nb3_resizes_registered_foreground_before_computing_its_bounds(tmp_path):
    from PIL import Image
    from character_workflow.lib.callers.layer_stack_output import write_registered_layer_decomposition_outputs

    base = Image.new("RGBA", (40, 40), (10, 20, 30, 255))
    front = Image.new("RGBA", (8, 8))
    front.paste((10, 20, 30, 255), (2, 3, 4, 5))
    paths, result = write_registered_layer_decomposition_outputs([_layer_png(base), _layer_png(front)], tmp_path)
    resized = front.resize(base.size, Image.Resampling.LANCZOS)
    bounds = resized.getchannel("A").point(lambda a: 255 if a > 2 else 0).getbbox()
    assert result["outputs"][1]["bounding_box"]["absolute"] == list(bounds)
    with Image.open(paths[1]) as output:
        assert output.tobytes() == resized.crop(bounds).tobytes()


def test_layer_stack_reconcile_clears_active_run_and_recovers_late_done(monkeypatch):
    from pathlib import Path
    from PIL import Image
    from character_workflow.lib.callers.layer_stack_output import write_registered_layer_decomposition_outputs
    from character_workflow.lib.canvas_runs import reconcile_canvas_jobs
    from character_workflow.lib.jobs import job_lock, read_job, write_job_under_lock
    from character_workflow.lib.schemas import LayerDecompositionResult

    model = "gemini-nano-banana-3"
    write_keys_db(KeysDB(keys=[KeySpec(
        alias="Google Gemini", provider="custom",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        access_key="test", created_at="today",
        models=[ModelSpec(id=model, name=model, modality="image")],
    )]))
    project, current, _ = _project_with_decomposition_node(alias="Google Gemini", model=model, resolution="auto")
    job, _ = submit_layer_decomposition_run(project.project_id, "layer-stack", current.revision, "Google Gemini", model)
    with job_lock(job.job_id):
        write_job_under_lock(read_job(job.job_id).model_copy(update={"runner_started_at": "2026-12-09T05:57:34Z"}))

    # 1. 重启回收正在运行中的图层拆分：必须同时清掉节点的 active_run_id 并写明错误，不能卡在「拆分中…」。
    reconcile_canvas_jobs(fail_pending=True, project_id=project.project_id)
    doc_after_fail = read_canvas_document(project.project_id)
    stack_after_fail = next(node.data for node in doc_after_fail.nodes if node.id == "layer-stack")
    assert stack_after_fail.active_run_id is None
    assert stack_after_fail.error and "服务已重启" in stack_after_fail.error

    # 2. 模拟历史卡死状态（旧版未清 active_run_id 但已把 candidate 标 failed，随后真实任务落盘 DONE + 5 层）：
    #    reconcile_canvas_jobs 必须把已完成图层恢复挂载进节点并清掉 active_run_id。
    base = Image.new("RGB", (32, 32), "blue")
    front = Image.new("RGBA", (32, 32))
    front.paste((255, 0, 0, 255), (4, 4, 20, 20))
    out_dir = Path(job.params.reference_images[0]).parents[1] / "outputs" / job.job_id
    out_dir.mkdir(parents=True, exist_ok=True)
    paths, raw_result = write_registered_layer_decomposition_outputs(
        [_layer_png(base), _layer_png(front)], out_dir, (32, 32),
    )
    from character_workflow.lib.canvas_projects import save_canvas_document
    stuck_doc = doc_after_fail.model_copy(update={
        "nodes": [
            node.model_copy(update={"data": node.data.model_copy(update={"active_run_id": job.canvas_run.run_id, "error": None})})
            if node.id == "layer-stack" else node
            for node in doc_after_fail.nodes
        ]
    })
    save_canvas_document(project.project_id, stuck_doc, expected_revision=doc_after_fail.revision)
    with job_lock(job.job_id):
        latest = read_job(job.job_id)
        write_job_under_lock(latest.model_copy(update={
            "status": JobStatus.DONE,
            "error": None,
            "output_paths": paths,
            "params": latest.params.model_copy(update={
                "layer_decomposition_result": LayerDecompositionResult.model_validate(raw_result),
            }),
        }))

    reconcile_canvas_jobs(fail_pending=False, project_id=project.project_id)
    recovered_doc = read_canvas_document(project.project_id)
    recovered_stack = next(node.data for node in recovered_doc.nodes if node.id == "layer-stack")
    assert recovered_stack.active_run_id is None
    assert recovered_stack.base_version_id in recovered_doc.content_versions
    assert len(recovered_stack.layers) == 1
    assert recovered_stack.layers[0].version_id in recovered_doc.content_versions
