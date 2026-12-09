"""即梦智能超清：AK/SK 签名、caller 的提交 / 续查 / 报错、画布提交与估价、独立密钥接口。"""
from __future__ import annotations

import base64
import hashlib
import json
import time
from datetime import datetime, timezone
from io import BytesIO

import pytest
from PIL import Image

from character_workflow.lib.callers import jimeng_upscale
from character_workflow.lib.callers.jimeng_upscale import JimengError, JimengUnconfirmed
from character_workflow.lib.canvas_projects import (
    create_canvas_project,
    read_canvas_document,
    replace_canvas_node_media,
    save_canvas_document,
)
from character_workflow.lib.canvas_runs import (
    CanvasRunCommandError,
    submit_upscale_run,
)
from character_workflow.lib.generation_pricing import estimate_cost_cny
from character_workflow.lib.keys import JimengCredentials, KeysDB, read_keys_db, set_jimeng_credentials, write_keys_db
from character_workflow.lib.schemas import (
    CanvasImageNode,
    CanvasMediaDisplay,
    CanvasMediaNodeData,
    CanvasPoint,
)
from character_workflow.lib.smart_upscale import SMART_UPSCALE_ALIAS, SMART_UPSCALE_BASE_URL, SMART_UPSCALE_MODEL_ID
from tests.local_client import LocalTestClient as TestClient
from viewer_server.server_app import build_app

CREDS = JimengCredentials(access_key_id="AKLTtestaccesskey0001", secret_access_key="test-secret-not-real")


def _png(width: int, height: int, mode: str = "RGB", fmt: str = "PNG") -> bytes:
    buffer = BytesIO()
    Image.new(mode, (width, height), "white").save(buffer, fmt)
    return buffer.getvalue()


class _Response:
    def __init__(self, status: int, payload):
        self.status_code = status
        self._payload = payload
        self.ok = 200 <= status < 300
        self.headers = {}

    def json(self):
        return self._payload


def _fake_post(responses: list[_Response], calls: list[dict]):
    def post(url, headers=None, data=None, **kwargs):
        calls.append({"url": url, "headers": headers, "json": json.loads(data), "data": data})
        return responses.pop(0)
    return post


@pytest.fixture
def jimeng(isolated_data_root, monkeypatch):
    set_jimeng_credentials(CREDS)
    monkeypatch.setattr(jimeng_upscale, "_POLL_INTERVAL", 0)
    source = isolated_data_root / "source.png"
    source.write_bytes(_png(400, 300))
    return source


def test_render_submits_once_then_polls_base64_result(jimeng, tmp_path, monkeypatch):
    result = _png(800, 600)
    calls: list[dict] = []
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([
        _Response(200, {"code": 10000, "data": {"task_id": "T1"}, "message": "Success"}),
        _Response(200, {"code": 10000, "data": {"status": "generating"}}),
        _Response(200, {"code": 10000, "data": {
            "status": "done", "binary_data_base64": [base64.b64encode(result).decode()]}}),
    ], calls))
    params = {"reference_images": [str(jimeng)], "resolution": "8K", "smart_upscale_detail": 30}
    saves: list[dict] = []

    paths = jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path,
                                  params=params, on_params_changed=lambda: saves.append(
                                      json.loads(json.dumps(params["jimeng_state"]))))

    submit, *polls = calls
    assert submit["url"] == "https://visual.volcengineapi.com/?Action=CVSync2AsyncSubmitTask&Version=2022-08-31"
    assert submit["headers"]["Authorization"].startswith("HMAC-SHA256 Credential=AKLTtestaccesskey0001/")
    assert submit["headers"]["X-Content-Sha256"] == hashlib.sha256(submit["data"]).hexdigest()
    assert submit["json"]["req_key"] == SMART_UPSCALE_MODEL_ID
    assert submit["json"]["resolution"] == "8k"
    assert submit["json"]["scale"] == 30
    assert base64.b64decode(submit["json"]["binary_data_base64"][0]) == jimeng.read_bytes()
    assert all(call["url"].endswith("Action=CVSync2AsyncGetResult&Version=2022-08-31") for call in polls)
    assert json.loads(polls[0]["json"]["req_json"]) == {"return_url": False}
    # 发送前先落「未确认」，拿到任务号再改写：中途退出也不会再提交一次。
    assert saves[0] == {"uncertain": True}
    assert saves[1] == {"uncertain": False, "task_id": "T1"}
    assert len(paths) == 1 and paths[0].endswith(".png")
    assert Image.open(paths[0]).size == (800, 600)
    assert params["jimeng_state"]["terminal"] == "completed"


def test_render_resumes_known_task_without_resubmitting(jimeng, tmp_path, monkeypatch):
    calls: list[dict] = []
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([
        _Response(200, {"code": 10000, "data": {
            "status": "done", "binary_data_base64": [base64.b64encode(_png(10, 10)).decode()]}}),
    ], calls))
    params = {"reference_images": [str(jimeng)], "resolution": "4K",
              "jimeng_state": {"task_id": "T9", "uncertain": False}}

    jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path, params=params)

    assert [call["json"]["task_id"] for call in calls] == ["T9"]


def test_render_refuses_to_resubmit_unconfirmed_submission(jimeng, tmp_path, monkeypatch):
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([], []))
    params = {"reference_images": [str(jimeng)], "resolution": "4K", "jimeng_state": {"uncertain": True}}

    with pytest.raises(JimengUnconfirmed):
        jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path, params=params)


def test_render_marks_output_review_failure_terminal(jimeng, tmp_path, monkeypatch):
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([
        _Response(200, {"code": 10000, "data": {"task_id": "T2"}}),
        _Response(400, {"code": 50511, "data": None, "message": "Post Img Risk Not Pass"}),
    ], []))
    params = {"reference_images": [str(jimeng)], "resolution": "4K"}

    with pytest.raises(JimengError, match="结果未通过即梦审核"):
        jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path, params=params)

    assert params["jimeng_state"]["terminal"] == "failed"
    assert "T2" in params["jimeng_state"]["error"]


def test_render_translates_gateway_auth_error_and_clears_state(jimeng, tmp_path, monkeypatch):
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([
        _Response(401, {"ResponseMetadata": {"Error": {"Code": "InvalidAccessKey", "CodeN": 100009,
                                                       "Message": "invalid key"}}}),
    ], []))
    params = {"reference_images": [str(jimeng)], "resolution": "4K"}

    with pytest.raises(JimengError, match="即梦密钥无效，或账号没有开通智能超清") as raised:
        jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path, params=params)

    assert not isinstance(raised.value, JimengUnconfirmed)
    assert params["jimeng_state"] == {}


def test_render_server_error_on_submit_is_unconfirmed(jimeng, tmp_path, monkeypatch):
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([_Response(503, {})], []))
    params = {"reference_images": [str(jimeng)], "resolution": "4K"}

    with pytest.raises(JimengUnconfirmed):
        jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path, params=params)

    assert params["jimeng_state"] == {"uncertain": True}


def test_prepare_input_shrinks_and_converts_to_limits(tmp_path):
    source = tmp_path / "big.webp"
    source.write_bytes(_png(6000, 3000, fmt="WEBP"))

    prepared = Image.open(BytesIO(jimeng_upscale.prepare_input(source)))

    assert prepared.format in ("JPEG", "PNG")
    assert max(prepared.size) == 4096


def test_prepare_input_rejects_extreme_aspect(tmp_path):
    source = tmp_path / "strip.png"
    source.write_bytes(_png(400, 100))

    with pytest.raises(JimengError, match="1:3 – 3:1"):
        jimeng_upscale.prepare_input(source)


def test_signed_request_follows_volcengine_v4_layout():
    body = {"req_key": SMART_UPSCALE_MODEL_ID, "task_id": "T1"}
    now = datetime(2026, 12, 1, 8, 30, 5, tzinfo=timezone.utc)

    url, headers, payload = jimeng_upscale.signed_request(CREDS, "CVSync2AsyncGetResult", body, now=now)
    _, other, _ = jimeng_upscale.signed_request(
        CREDS.model_copy(update={"secret_access_key": "another"}), "CVSync2AsyncGetResult", body, now=now)

    assert url == "https://visual.volcengineapi.com/?Action=CVSync2AsyncGetResult&Version=2022-08-31"
    assert json.loads(payload) == body
    assert headers["X-Date"] == "20261201T083005Z"
    assert headers["Host"] == "visual.volcengineapi.com"
    assert headers["Authorization"].startswith(
        "HMAC-SHA256 Credential=AKLTtestaccesskey0001/20261201/cn-north-1/cv/request, "
        "SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=")
    assert headers["Authorization"] != other["Authorization"]
    assert "test-secret-not-real" not in json.dumps(headers)


def test_render_requires_jimeng_credentials(isolated_data_root, tmp_path):
    with pytest.raises(JimengError, match="未配置即梦密钥"):
        jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path,
                              params={"reference_images": ["x.png"], "resolution": "4K"})


def test_price_only_on_official_host():
    common = {"kind": "image", "provider": "custom", "model_id": SMART_UPSCALE_MODEL_ID}
    assert estimate_cost_cny(base_url=SMART_UPSCALE_BASE_URL, **common) == 0.4
    assert estimate_cost_cny(base_url="https://relay.example.com", **common) is None


def test_jimeng_key_api_never_returns_the_secret(isolated_data_root):
    client = TestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=isolated_data_root / "dist"))
    write_keys_db(KeysDB())

    assert client.get("/api/tool-keys/jimeng").json() == {"configured": False, "access_key_id_hint": None}
    saved = client.put("/api/tool-keys/jimeng", json={
        "access_key_id": " AKLTtestaccesskey0001 ", "secret_access_key": "test-secret-not-real"})
    assert saved.status_code == 200
    assert saved.json() == {"configured": True, "access_key_id_hint": "AKLT…0001"}
    assert read_keys_db().jimeng == CREDS
    assert read_keys_db().keys == []
    for response in (client.get("/api/tool-keys/jimeng"), client.get("/api/keys")):
        assert "test-secret-not-real" not in response.text
    assert client.put("/api/tool-keys/jimeng", json={"access_key_id": "a b", "secret_access_key": "x"}).status_code == 422
    assert client.delete("/api/tool-keys/jimeng").json()["configured"] is False
    assert read_keys_db().jimeng is None


def _project_with_image(width: int, height: int):
    project = create_canvas_project("智能超清")
    current = read_canvas_document(project.project_id)
    source = CanvasImageNode(
        id="source-image", title="源图", type="image", position=CanvasPoint(x=0, y=0), z_index=0,
        data=CanvasMediaNodeData(current_version_id=None, generation_draft=None, active_run_id=None,
                                 display=CanvasMediaDisplay()),
    )
    saved = save_canvas_document(project.project_id, current.model_copy(update={"nodes": [source]}),
                                 current.revision)
    _, saved, _ = replace_canvas_node_media(project.project_id, source.id, "source.png", ".png",
                                            _png(width, height), "image", saved.revision)
    return project.project_id, saved


def test_canvas_submit_freezes_smart_upscale_run(isolated_data_root):
    set_jimeng_credentials(CREDS)
    project_id, document = _project_with_image(1200, 800)

    job, updated = submit_upscale_run(project_id, "source-image", document.revision, "8K", 30)

    assert (job.alias, job.model) == (SMART_UPSCALE_ALIAS, SMART_UPSCALE_MODEL_ID)
    assert job.prompt == "智能超清 8K"
    assert job.params.resolution == "8K"
    assert job.params.smart_upscale_detail == 30
    assert len(job.params.reference_images or []) == 1
    normalized = job.canvas_run.snapshot.normalized_params
    assert normalized["preset_id"] == "canvas.smart_upscale"
    assert normalized["upscale_target"] == "8K"
    result = next(node for node in updated.nodes if node.id != "source-image")
    assert result.title == "源图 8K"
    assert result.data.generation_draft is None


@pytest.mark.parametrize(("size", "target", "code"), [
    ((1200, 800), "4K", "canvas_smart_upscale_unconfigured"),
    ((4096, 2048), "4K", "canvas_upscale_not_needed"),
    ((1200, 300), "4K", "canvas_upscale_ratio_unsupported"),
])
def test_canvas_submit_rejects_before_billing(isolated_data_root, size, target, code):
    set_jimeng_credentials(None if code == "canvas_smart_upscale_unconfigured" else CREDS)
    project_id, document = _project_with_image(*size)

    with pytest.raises(CanvasRunCommandError) as raised:
        submit_upscale_run(project_id, "source-image", document.revision, target, 50)

    assert raised.value.code == code


def test_dispatch_routes_by_model_without_a_provider_key(isolated_data_root, monkeypatch):
    from character_workflow.lib.callers import dispatch

    seen = {}
    monkeypatch.setattr(jimeng_upscale, "render", lambda **kwargs: seen.update(kwargs) or ["out.png"])

    assert dispatch(prompt="", model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, params={}) == ["out.png"]
    assert seen["alias"] == SMART_UPSCALE_ALIAS


def test_canvas_job_freezes_the_smart_upscale_price(isolated_data_root):
    from character_workflow.lib import job_runner
    from character_workflow.lib.jobs import read_job

    set_jimeng_credentials(CREDS)
    project_id, document = _project_with_image(1200, 800)
    job, _ = submit_upscale_run(project_id, "source-image", document.revision, "4K", 50)
    params = job.params.model_dump(exclude_none=True)

    job_runner._freeze_estimated_cost(job, params)

    assert read_job(job.job_id).params.estimated_cost_cny == 0.4


def test_8k_square_result_still_gets_a_thumbnail(tmp_path):
    """8192² 超过旧的 6400 万像素上限时会退回发 14MB 原图，画布同屏有 8K 结果就卡。"""
    from character_workflow.lib.canvas_thumbnails import cached_image_thumbnail, snap_thumbnail_width

    source = tmp_path / "8k.png"
    Image.new("RGB", (8192, 8192), "white").save(source, "PNG")

    thumbnail = cached_image_thumbnail(tmp_path / "thumb.webp", source, 2048)

    assert snap_thumbnail_width(1500) == 2048
    assert thumbnail is not None and Image.open(thumbnail).size == (2048, 2048)


def test_render_resubmits_when_another_device_holds_the_concurrency(jimeng, tmp_path, monkeypatch):
    monkeypatch.setattr(jimeng_upscale, "_THROTTLE_RETRY_INTERVAL", 0)
    calls: list[dict] = []
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([
        _Response(429, {"code": 50430, "data": None, "message": "Request Has Reached API Concurrent Limit"}),
        _Response(200, {"code": 10000, "data": {"task_id": "T3"}}),
        _Response(200, {"code": 10000, "data": {
            "status": "done", "binary_data_base64": [base64.b64encode(_png(10, 10)).decode()]}}),
    ], calls))
    phases: list[str] = []
    params = {"reference_images": [str(jimeng)], "resolution": "4K"}

    jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path,
                          params=params, on_phase=phases.append)

    assert phases[0] == "sent"
    assert [call["url"].split("Action=")[1].split("&")[0] for call in calls] == [
        "CVSync2AsyncSubmitTask", "CVSync2AsyncSubmitTask", "CVSync2AsyncGetResult"]
    assert params["jimeng_state"]["task_id"] == "T3"
    assert not jimeng_upscale._slot.locked()


def test_stop_while_queued_does_not_resubmit(jimeng, tmp_path, monkeypatch):
    calls: list[dict] = []
    monkeypatch.setattr(jimeng_upscale.requests, "post", _fake_post([
        _Response(429, {"code": 50430, "data": None, "message": "busy"}),
    ], calls))
    params = {"reference_images": [str(jimeng)], "resolution": "4K"}

    with pytest.raises(JimengError, match="已停止"):
        jimeng_upscale.render(model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path,
                              params=params, should_cancel=lambda: len(calls) >= 1)

    assert len(calls) == 1
    assert params["jimeng_state"] == {}


def test_second_job_waits_locally_without_calling_jimeng(jimeng, tmp_path, monkeypatch):
    """即梦免费试用并发为 1：后来的任务在本机排队，轮到之前一个请求都不发。"""
    import threading

    first_polling = threading.Event()
    release_first = threading.Event()
    calls: list[dict] = []
    done = {"status": "done", "binary_data_base64": [base64.b64encode(_png(10, 10)).decode()]}

    def post(url, headers=None, data=None, **kwargs):
        body = json.loads(data)
        calls.append({"action": url.split("Action=")[1].split("&")[0], "task": body.get("task_id")})
        if "task_id" not in body:
            return _Response(200, {"code": 10000, "data": {"task_id": f"T{len(calls)}"}})
        if body["task_id"] == "T1" and not release_first.is_set():
            first_polling.set()
            release_first.wait(5)
        return _Response(200, {"code": 10000, "data": done})

    monkeypatch.setattr(jimeng_upscale.requests, "post", post)
    phases: list[str] = []
    first = threading.Thread(target=lambda: jimeng_upscale.render(
        model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path / "a",
        params={"reference_images": [str(jimeng)], "resolution": "4K"}))
    second = threading.Thread(target=lambda: jimeng_upscale.render(
        model=SMART_UPSCALE_MODEL_ID, alias=SMART_UPSCALE_ALIAS, output_dir=tmp_path / "b",
        params={"reference_images": [str(jimeng)], "resolution": "8K"}, on_phase=phases.append))
    first.start()
    assert first_polling.wait(5)
    second.start()
    deadline = time.monotonic() + 5
    while "queued:1" not in phases and time.monotonic() < deadline:
        time.sleep(0.05)

    assert phases == ["queued:1"]
    assert [call["action"] for call in calls] == ["CVSync2AsyncSubmitTask", "CVSync2AsyncGetResult"]
    release_first.set()
    first.join(5)
    second.join(5)
    assert [call["action"] for call in calls].count("CVSync2AsyncSubmitTask") == 2
    assert phases[-1] == "downloading" and not jimeng_upscale._slot.locked()


@pytest.fixture
def nb3_keys():
    from character_workflow.lib.keys import KeySpec, ModelSpec

    google = KeySpec(alias="google", provider="custom", base_url="https://generativelanguage.googleapis.com",
                     models=[ModelSpec(id="gemini-nano-banana-3", name="NB3", modality="image")],
                     access_key="test", created_at="today")
    evo = KeySpec(alias="evo", provider="evolink", base_url="https://api.evolink.ai",
                  access_key="test", created_at="today")
    entries = [google.model_copy(update={"alias": "relay", "base_url": "https://relay.example"}),
               google.model_copy(update={"alias": "disabled", "enabled": False}), google, evo,
               google.model_copy(update={"alias": "other-google"}), evo.model_copy(update={"alias": "other-evo"})]
    write_keys_db(KeysDB(keys=entries))


@pytest.mark.parametrize("engine,base_alias", [("gemini", "google"), ("evolink", "evo")])
@pytest.mark.parametrize("target,explicit_alias", [("2K", False), ("4K", True), ("8K", False)])
def test_nb3_upscale_canvas_submit(nb3_keys, engine, base_alias, target, explicit_alias):
    size = (2048, 1536) if target == "8K" else (1024, 128)
    project_id, document = _project_with_image(*size)
    alias = f"other-{base_alias}" if explicit_alias else None
    job, _ = submit_upscale_run(project_id, "source-image", document.revision, target, 50,
                                engine=engine, alias=alias)
    assert job.alias == (alias or base_alias)
    assert job.model == ("gemini-nano-banana-3" if engine == "gemini" else "gemini-nano-banana-3-upscale")
    assert job.prompt == f"Nano Banana 3 超清 {target}"
    assert job.params.resolution == target and job.params.n == 1
    assert job.params.image_task == ("upscale" if engine == "gemini" else None)
    assert job.params.smart_upscale_detail is None and len(job.params.reference_images) == 1
    normalized = job.canvas_run.snapshot.normalized_params
    assert normalized["upscale_engine"] == engine and normalized["upscale_alias"] == job.alias
    assert normalized["preset_id"] == "canvas.smart_upscale" and normalized["upscale_target"] == target


@pytest.mark.parametrize("engine,target,alias,size,code", [
    ("jimeng", "2K", None, (512, 512), "canvas_upscale_target_invalid"),
    ("jimeng", "4K", None, (1024, 128), "canvas_upscale_ratio_unsupported"),
    ("gemini", "8K", None, (1024, 1024), "canvas_upscale_8k_requires_2k"),
    ("evolink", "8K", None, (1024, 1024), "canvas_upscale_8k_requires_2k"),
    ("gemini", "2K", None, (2000, 1950), "canvas_upscale_not_needed"),
    ("evolink", "4K", None, (1025, 128), "canvas_upscale_ratio_unsupported"),
    ("gemini", "4K", "disabled", (512, 512), "canvas_smart_upscale_unconfigured"),
    ("gemini", "4K", "relay", (512, 512), "canvas_smart_upscale_unconfigured"),
    ("evolink", "4K", "google", (512, 512), "canvas_smart_upscale_unconfigured"),
])
def test_upscale_validation_precedes_job_creation(nb3_keys, engine, target, alias, size, code):
    from character_workflow.lib.jobs import list_jobs
    project_id, document = _project_with_image(*size)
    with pytest.raises(CanvasRunCommandError) as raised:
        submit_upscale_run(project_id, "source-image", document.revision, target, 50, engine=engine, alias=alias)
    assert raised.value.code == code
    assert not list_jobs()


def test_nb3_upscale_dimensions_and_tier_boundaries():
    from character_workflow.lib.smart_upscale import (
        nb3_upscale_8k_input_supported, nb3_upscale_dimensions_supported,
    )
    assert nb3_upscale_dimensions_supported(16384, 4096)
    assert not nb3_upscale_dimensions_supported(16385, 4096)
    assert not nb3_upscale_dimensions_supported(16384, 4097)
    assert not nb3_upscale_dimensions_supported(15, 120)
    assert not nb3_upscale_8k_input_supported(2048, 1024)
    assert nb3_upscale_8k_input_supported(2048, 1025)
    assert nb3_upscale_8k_input_supported(4096, 512)


def test_upscale_route_freezes_engine_and_alias(nb3_keys, monkeypatch):
    from viewer_server import routes
    project_id, document = _project_with_image(512, 512)
    monkeypatch.setattr(routes, "_run_canvas_job_safely", lambda _: None)
    client = TestClient(app=build_app(), base_url="http://127.0.0.1")
    response = client.post(f"/api/canvas/projects/{project_id}/runs/upscale", json={
        "expected_revision": document.revision, "surface_node_id": "source-image", "target": "2K",
        "engine": "evolink", "alias": "other-evo",
    })
    assert response.status_code == 201, response.text
    assert response.json()["job"]["canvas_run"]["snapshot"]["normalized_params"]["upscale_alias"] == "other-evo"


def test_default_upscale_engine_is_recorded_for_retry():
    set_jimeng_credentials(CREDS)
    project_id, document = _project_with_image(512, 512)
    job, _ = submit_upscale_run(project_id, "source-image", document.revision, "4K", 50)
    normalized = job.canvas_run.snapshot.normalized_params
    assert normalized["upscale_engine"] == "jimeng" and normalized["upscale_alias"] == SMART_UPSCALE_ALIAS
