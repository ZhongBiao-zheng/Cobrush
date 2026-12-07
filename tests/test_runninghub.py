import json
from pathlib import Path

import pytest
import requests

from character_workflow.lib import data_root, keys, runninghub_workflows as hub
from character_workflow.lib.callers import dispatch, dispatch_video, runninghub
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from character_workflow.lib.comfyui_schema import WorkflowInput
from tests.fake_http_vendor import FakeVendor, MP4, png_bytes
from tests.local_client import LocalTestClient
from viewer_server.server_app import build_app

CREATE = "/task/openapi/create"
APP = "/task/openapi/ai-app/run"
QUERY = "/openapi/v2/query"
UPLOAD = "/openapi/v2/media/upload/binary"


@pytest.fixture
def api(monkeypatch):
    with FakeVendor() as server:
        monkeypatch.setitem(hub.SITES, "global", server.url)
        yield server


def setup_model(api, kind="image", app=False, mappings=()):
    model = "runninghub-" + ("app-" if app else "wf-") + "123"
    keys.add_key(keys.KeySpec(alias="rh", provider="custom", base_url=api.url, access_key="fixture",
        models=[keys.ModelSpec(id=model, name="测试工作流", modality=kind,
        protocol="runninghub-app" if app else "runninghub-workflow", workflow_inputs=list(mappings),
        input_modalities=["text", "image"])], created_at="2026-12-07"))
    return model


@pytest.mark.parametrize("region,member,enterprise,status,count", [
    ("global", "member", "enterprise", 201, 2), ("global", "", "enterprise", 201, 1),
    ("cn", "member", "", 201, 1), ("cn", "", "enterprise", 422, 0),
    ("global", "", "", 422, 0),
])
def test_connections(region, member, enterprise, status, count):
    client = LocalTestClient(build_app(), base_url="http://127.0.0.1")
    response = client.post("/api/runninghub/connections", json={"site": region, "member_key": member,
                                                                 "enterprise_key": enterprise})
    assert response.status_code == status
    rows = keys.read_keys_db().keys
    assert len(rows) == count
    if count:
        assert all(row.provider == "custom" for row in rows)
        if enterprise:
            assert rows[-1].base_url == hub.LLM_BASE and rows[-1].text_protocol == "openai-chat"
        if member:
            assert rows[0].base_url == hub.SITES[region]


def test_inspect_and_save(api):
    setup_model(api)
    client = LocalTestClient(build_app(), base_url="http://127.0.0.1")
    graph = {"9": {"class_type": "CLIPTextEncode", "inputs": {"text": "sea"}},
             "10": {"class_type": "SaveVideo", "inputs": {"frames": ["9", 0]}}}
    api.on("POST", "/api/openapi/getJsonApiFormat", {"code": 0, "data": {"prompt": json.dumps(graph)}})
    req = {"id": "19", "kind": "workflow"}
    result = client.post("/api/runninghub/rh/inspect", json=req).json()
    assert result["graph"] == graph and result["inputs"][0]["type"] == "prompt"
    saved = client.post("/api/runninghub/rh/models", json={**req, "name": "海浪", "modality": "video",
                                                          "graph": graph, "inputs": result["inputs"]})
    assert saved.status_code == 200
    assert keys.find_by_alias("rh").models[-1].id == "runninghub-wf-19"
    sample = [{"nodeId": str(i), "fieldName": f, "fieldValue": v} for i, (f, v) in enumerate(
        [("image", "a.png"), ("steps", 3), ("strength", 0.4), ("prompt", "sea")])]
    result = client.post("/api/runninghub/rh/inspect", json={"kind": "app", "id": "22", "sample": sample}).json()
    assert [item["type"] for item in result["candidates"]] == ["image", "int", "float", "prompt"]
    assert set(WorkflowInput.model_fields) == set("id label type node_id class_type field default min max step options required".split())


@pytest.mark.parametrize("code,error", [(802, "无效"), (810, "手动运行"), (812, "余额"), (421, "并发"),
                                        (801, "会员"), (803, "节点"), (1501, "审核")])
def test_rejected(api, tmp_path, code, error):
    model = setup_model(api)
    api.on("POST", CREATE, {"code": code})
    with pytest.raises(ValueError, match=error):
        dispatch(model=model, alias="rh", prompt="a", params={}, output_dir=tmp_path)
    assert len(api.received) == 1


@pytest.mark.parametrize("response", [{"code": 804}, {"code": 813}, (502, {}), (503, {}), {}])
def test_unconfirmed(api, tmp_path, response):
    model = setup_model(api)
    api.on("POST", CREATE, response)
    with pytest.raises(SubmissionUnconfirmed):
        dispatch(model=model, alias="rh", prompt="a", output_dir=tmp_path)
    assert len(api.received) == 1


def test_upload_app_multifile(api, tmp_path):
    mappings = [WorkflowInput(id="ref", label="底图", node_id="4", class_type="LoadImage", field="image", type="image"),
                WorkflowInput(id="steps", label="步数", node_id="5", class_type="App", field="steps", type="int")]
    model = setup_model(api, app=True, mappings=mappings)
    ref = data_root.resolve_data_root() / "ref.png"
    ref.write_bytes(png_bytes())
    params = {"reference_images": [str(ref)], "workflow_inputs": {"steps": 3}}
    api.on("POST", UPLOAD, {"code": 0, "data": {"filename": "openapi/ref.png", "download_url": "ignored"}})
    api.on("POST", APP, {"code": 804, "data": {"taskId": "43"}})
    api.on("POST", QUERY, {"status": "QUEUED"}, (503, {}), {"status": "SUCCESS", "results": [
        {"url": api.url + path, "outputType": ext} for path, ext in [("/a", "jpg"), ("/b", "png"), ("/v", "mp4")]],
        "usage": {"consumeMoney": "1.25", "consumeCoins": "4"}})
    api.on("GET", "/a", png_bytes())
    api.on("GET", "/b", png_bytes("red"))
    outputs = dispatch(model=model, alias="rh", prompt="sea", params=params, output_dir=tmp_path, poll_interval=0)
    assert len(outputs) == 2 and all(Path(f).suffix == ".png" for f in outputs)
    post = api.calls("POST", APP)[0].json()
    assert post["webappId"] == "123" and post["nodeInfoList"] == [
        {"nodeId": "4", "fieldName": "image", "fieldValue": "openapi/ref.png"},
        {"nodeId": "5", "fieldName": "steps", "fieldValue": "3"}]
    assert api.calls("POST", UPLOAD)[0].headers["Authorization"] == "Bearer fixture"
    assert not api.calls("GET", "/v") and all("Authorization" not in r.headers for r in api.calls("GET"))
    assert params["runninghub_money"] == 1.25 and params["runninghub_coins"] == 4


def test_cancel_and_fail(api, tmp_path):
    model = setup_model(api, kind="video")
    api.on("POST", CREATE, {"code": 200, "data": {"taskId": "43"}})
    api.on("POST", QUERY, {"status": "RUNNING"}, {"status": "FAILED", "errorMessage": "失败原因"})
    api.on("POST", "/task/openapi/cancel", (500, {}))
    kwargs = dict(alias="rh", model=model, prompt="a", params={}, output_dir=tmp_path, poll_interval=0)
    with pytest.raises(ValueError, match="停止"):
        dispatch_video(**kwargs, should_cancel=lambda: bool(api.calls("POST", QUERY)))
    assert api.calls("POST", "/task/openapi/cancel")[0].json()["taskId"] == "43"
    with pytest.raises(ValueError, match="失败原因"):
        dispatch_video(**kwargs)
    assert len(api.calls("POST", CREATE)) == 1


def test_read_timeout(api, tmp_path, monkeypatch):
    model = setup_model(api)

    def timeout(*args, **kwargs):
        raise requests.ReadTimeout()

    monkeypatch.setattr(requests, "post", timeout)
    with pytest.raises(SubmissionUnconfirmed):
        dispatch(model=model, alias="rh", prompt="a", output_dir=tmp_path)


@pytest.mark.parametrize("canvas", [False, True])
@pytest.mark.parametrize("kind", ["image", "video"])
def test_recovery_resumes_original_task(api, monkeypatch, canvas, kind):
    from character_workflow.lib import canvas_projects, canvas_runs, jobs, job_runner
    from character_workflow.lib.schemas import JobKind, JobStatus
    from tests.test_generation_recipe import NOW, _media_node, _save_nodes

    class Interrupted(BaseException):
        pass

    def stop(**kwargs):
        raise Interrupted()

    model = setup_model(api, kind, app=kind == "video")
    submit = APP if kind == "video" else CREATE
    protocol = "runninghub-app" if kind == "video" else "runninghub-workflow"
    api.on("POST", submit, {"code": 813, "data": {"taskId": "order"}})
    api.on("POST", QUERY, (503, {}), {"status": "SUCCESS", "usage": {"consumeCoins": "5"},
           "results": [{"url": api.url + "/asset", "outputType": "mp4" if kind == "video" else "png"}]})
    asset = MP4 if kind == "video" else png_bytes()
    api.on("GET", "/asset", asset)
    if canvas:
        project = canvas_projects.create_canvas_project("工作流")
        doc = _save_nodes(project.project_id, [_media_node("node", dict(mode=kind, prompt="",
            alias="rh", model=model, params={}, updated_at=NOW), kind)], [])
        job, _ = canvas_runs.submit_canvas_run(project.project_id, "node", doc.revision)
        run = canvas_runs.run_canvas_job
    else:
        job = jobs.write_job(job_id="rh-1", character_id="test", prompt="",
            alias="rh", model=model, params={}, kind=JobKind(kind), status=JobStatus.PENDING)
        run = job_runner.run_job
    poll = runninghub.poll_responses
    monkeypatch.setattr(runninghub, "poll_responses", stop)
    with pytest.raises(Interrupted):
        run(job.job_id)
    saved = jobs.read_job(job.job_id)
    assert saved.params.provider_task_ids == ["order"] and saved.params.provider_task_protocol == protocol
    if canvas:
        assert canvas_runs.reconcile_canvas_jobs(fail_pending=True) == [job.job_id]
    else:
        assert jobs.is_resumable_studio_job(saved)
    monkeypatch.setattr(runninghub, "poll_responses", lambda **kw: poll(**{**kw, "poll_interval": 0}))
    done = run(job.job_id)
    assert done.status == JobStatus.DONE and Path(done.output_paths[0]).read_bytes() == asset
    assert done.params.actual_cost_cny is None and done.params.runninghub_coins == 5
    assert len(api.calls("POST", submit)) == 1


def test_enterprise_chat(api, monkeypatch):
    from character_workflow.lib.callers import dispatch_text
    monkeypatch.setattr(hub, "LLM_BASE", api.url + "/v1")
    client = LocalTestClient(build_app(), base_url="http://127.0.0.1")
    alias = client.post("/api/runninghub/connections", json={"site": "global", "enterprise_key": "ent-fixture"}).json()["aliases"][0]
    keys.patch_key(alias, {"models": [{"name": "对话", "id": "example-id", "modality": "text",
                                       "protocol": "openai-chat", "input_modalities": ["text"]}]})
    api.on("POST", "/v1/chat/completions", {"choices": [{"message": {"role": "assistant", "content": "海"}}]})
    assert dispatch_text(alias=alias, model="example-id", prompt="主题") == ["海"]
    assert api.calls("POST")[0].headers["Authorization"] == "Bearer ent-fixture"
