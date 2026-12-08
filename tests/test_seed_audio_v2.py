import hashlib
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock

import pytest

from character_workflow.lib import canvas_locks, canvas_packages, canvas_projects, canvas_runs
from character_workflow.lib import data_root, gateway_keys, gateway_tasks, job_runner, jobs, trash, usage_stats
from character_workflow.lib.audio_caps import AUDIO_CAPS, validate_audio_inputs
from character_workflow.lib.callers import ark_audio, atelier_gateway
from character_workflow.lib.schemas import CanvasDocument, JobParams
from tests import test_ark_audio as ark_fixtures
from tests.local_client import LocalTestClient
from tests.test_ark_audio import MODEL, NOW, WAV, render, response
from tests.test_generation_recipe import MP4
from viewer_server import gateway_app, routes
from viewer_server.server_app import build_app


key = ark_fixtures.key
upstream = ark_fixtures.upstream


@pytest.fixture
def mixed(upstream, monkeypatch):
    upstream.return_value = response({"usage": {"duration_ms": 60000}, "content": {
        "audios": [{"url": "https://media.example/audio"}], "video_url": "https://media.example/video",
        "subtitles": [{"url": "https://media.example/subtitle", "format": "srt"}],
        "subtitles_source": [{"url": "https://media.example/source", "format": "srt"}]}})

    def fetch(url, **options):
        name = url.rsplit("/", 1)[1]
        if name == "video":
            options["response_headers"]["content-type"] = "video/mp4"
        return {"audio": WAV, "video": MP4, "subtitle": ("字" * 40001).encode(), "source": b"1\r\n"}[name]

    monkeypatch.setattr(ark_audio.outbound_guard, "fetch", fetch)
    monkeypatch.setattr(ark_audio.oss_upload, "upload_for_url", Mock(return_value="https://oss.example/input.mov"))
    return upstream


@pytest.mark.parametrize("voice,scheme", [("file-123", "file"), ("zh_female_vv_uranus_bigtts", "speaker")])
def test_voice_and_video_pricing(tmp_path, key, upstream, voice, scheme):
    params = {"voice": voice, "loudness": 120, "pitch": 0, "reference_videos": ["https://cdn.example/input.mp4"]}
    render(tmp_path, key, params)
    body = upstream.call_args.kwargs["json"]
    assert body["audio_config"] == {"sample_rate": 44100, "loudness_rate": 100}
    assert body["content"][1]["audio_url"]["url"] == f"{scheme}://{voice}"
    assert body["content"][2]["role"] == "reference_video"
    assert body["include"] == ["video_url"]
    assert params["actual_cost_cny"] == pytest.approx(25080 / 60000 * 6)


@pytest.mark.parametrize("task,audio,image,video,voice,language,message", [
    ("separate", 1, 0, 0, "file-1", None, "分轨需要连入 1 段音频"),
    ("separate", 1, 0, 1, "", None, "分轨需要连入 1 段音频"),
    ("dub", 0, 0, 0, "", "zh", "翻配需要连入 1 段视频"),
    ("dub", 0, 1, 1, "", "zh", "翻配不能连入音频或图片"),
    ("dub", 0, 0, 1, "preset", "zh", "翻配不能连入音频或图片"),
    ("dub", 0, 0, 1, "", "unknown", "请选择翻配语言"),
    ("generate", 6, 0, 0, "preset", None, "最多参考 6 段音频（含音色）"),
    ("generate", 0, 1, 1, "", None, "参考图片不能与参考音频或视频同时使用"),
    ("generate", 0, 1, 0, "preset", None, "参考图片不能与参考音频或视频同时使用"),
    ("generate", 0, 0, 2, "", None, "最多参考 1 段视频"),
])
def test_reject_inputs(task, audio, image, video, voice, language, message):
    with pytest.raises(ValueError) as caught:
        validate_audio_inputs(AUDIO_CAPS["ark-audio"], task=task, audio=audio, image=image, video=video,
                              voice=voice, dub_language=language)
    assert str(caught.value) == message


def test_missing_oss_before_post(tmp_path, key, upstream, monkeypatch):
    monkeypatch.setattr(ark_audio.oss_upload, "upload_for_url", Mock(side_effect=ark_audio.oss_upload.OssNotConfiguredError))
    with pytest.raises(ValueError) as caught:
        render(tmp_path, key, {"reference_videos": ["local.mov"]})
    assert str(caught.value) == "本机视频需要先配置对象存储（OSS）才能上传给模型"
    upstream.assert_not_called()


def test_audio_only_video_reference_keeps_speed(tmp_path, key, upstream):
    render(tmp_path, key, {"reference_videos": ["https://cdn.example/input.mov"], "dub_video": False,
                           "subtitles": True, "pitch": -4, "loudness": 0, "speed": 1.5})
    payload = upstream.call_args.kwargs["json"]
    assert payload["include"] == ["subtitles.srt"]
    assert payload["audio_config"] == {"sample_rate": 44100, "pitch_rate": -4, "speech_rate": 50}


def test_guest_can_return_srt_as_text_node():
    from character_workflow.lib import collab_guest_runs as runs
    from character_workflow.lib.schemas import CanvasFrozenGeneration
    from tests.test_collab_guest_runs import auth, make_canvas, reserve
    pid = make_canvas("audio")
    pending = reserve(pid, "audio")
    snapshot = CanvasFrozenGeneration(source_kind="canvas", mode="audio", model_id=MODEL, provider="seedream",
                                      params={"audio_task": "dub", "output_roles": ["audio", "video", "subtitle"]})
    result = runs.commit(pid, pending["collab_run_id"], runs.Outputs(media_count=3, snapshot=snapshot),
                         [WAV, MP4, b"subtitles\r\n"], auth)
    assert result["status"] == "done"
    doc = canvas_projects.read_canvas_document(pid)
    node = next(node for node in doc.nodes if node.title == "字幕")
    assert doc.content_versions[node.data.current_version_id].text == "subtitles\r\n"
    assert any(edge.source_node_id == pending["node_id"] and edge.target_node_id == node.id for edge in doc.connections)


def test_studio_dub_roundtrip(tmp_path, key, mixed, monkeypatch):
    monkeypatch.setattr(routes, "_run_studio_job_safely", lambda job_id: None)
    client = LocalTestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=tmp_path / "dist"))
    ref = routes._store_runtime_upload(".mp4", MP4)
    body = {"kind": "audio", "alias": key.alias, "model": MODEL, "prompt": "", "params": {
        "reference_videos": [str(ref)], "audio_task": "dub", "dub_language": "en", "subtitles": True}}
    assert JobParams.model_validate({"audio_task": "future"}).audio_task == "future"
    assert client.post("/api/studio/jobs", json={**body, "params": {"audio_task": "future"}}).status_code == 422
    created = client.post("/api/studio/jobs", json=body)
    assert created.status_code == 201, created.text
    job_id = created.json()["job_id"]
    assert job_id not in jobs.resumable_studio_jobs()
    done = job_runner.run_job(job_id)
    assert done.params.actual_cost_cny == 4
    assert done.params.warnings
    payload = mixed.call_args.kwargs["json"]
    assert payload["content"] == [{"type": "video_url", "role": "dubbing_video",
                                   "video_url": {"url": "https://oss.example/input.mov"}}]
    assert payload["audio_config"] == {"sample_rate": 44100}
    assert payload["dubbing_config"] == {"target_language": "en"}
    assert payload["include"] == ["video_url", "subtitles.srt", "subtitles_source.srt"]
    assert mixed.call_args.kwargs["timeout"] == (15, 1800)
    ark_audio.oss_upload.upload_for_url.assert_called_once_with(str(ref))
    assert done.params.output_roles == ["audio", "video", "subtitle", "subtitle_source"]
    assert [Path(path).suffix for path in done.output_paths] == [".wav", ".mp4", ".srt", ".srt"]
    raw = client.get("/api/raw", params={"path": done.output_paths[2], "job_id": job_id})
    assert raw.headers["content-type"] == "application/x-subrip" and raw.text == "字" * 40001
    project_id = canvas_projects.create_canvas_project("结果").project_id
    for index in range(4):
        added = client.post(f"/api/studio/jobs/{job_id}/canvas", json={"output_index": index, "project_id": project_id})
        assert added.status_code == 200, added.text
    doc = canvas_projects.read_canvas_document(project_id)
    assert [node.type for node in doc.nodes] == ["audio", "video", "text", "text"]
    assert doc.content_versions[doc.nodes[-1].data.current_version_id].text == "1\r\n"
    # 生成历史只展示音频/视频等媒体产物，不包含字幕文本
    history_items = client.get("/api/history").json()["items"]
    assert {item["kind"] for item in history_items} == {"audio", "video"}
    assert client.get("/api/history", params={"kind": "text"}).status_code == 422
    removed = jobs.trash_studio_job(job_id, done.output_paths[2])
    assert jobs.read_job(job_id).params.output_roles == ["audio", "video", "subtitle_source"]
    trash.restore(removed)
    assert jobs.read_job(job_id).params.output_roles == done.params.output_roles
    removed = jobs.trash_studio_job(job_id)
    assert usage_stats.mine_records(jobs.list_jobs(), {}, jobs.list_usage_archive())[0]["cost_cny"] == 4
    trash.restore(removed)
    assert jobs.read_job(job_id).output_paths == done.output_paths


def test_canvas_dub_regeneration_and_package(key, mixed):
    pid = canvas_projects.create_canvas_project("翻配").project_id
    doc = canvas_projects.read_canvas_document(pid)
    raw = doc.model_dump()
    draft = {"mode": "audio", "prompt": "", "alias": key.alias, "model": MODEL, "updated_at": NOW,
             "params": {"audio_task": "future", "dub_language": "zh", "subtitles": True}}
    raw["nodes"] = [{"id": "video", "title": "输入", "type": "video", "position": {"x": 0, "y": 0}, "data": {}},
                    {"id": "anchor", "title": "翻配", "type": "audio", "position": {"x": 350, "y": 0},
                     "data": {"generation_draft": draft}}]
    raw["connections"] = [{"id": "input", "role": "input", "source_node_id": "video", "target_node_id": "anchor"}]
    doc = canvas_projects.save_canvas_document(pid, CanvasDocument.model_validate(raw), doc.revision)
    assert doc.nodes[1].data.generation_draft.params.audio_task is None
    doc.nodes[1].data.generation_draft.params.audio_task = "dub"
    doc = canvas_projects.save_canvas_document(pid, doc, doc.revision)
    _, doc, _ = canvas_projects.replace_canvas_node_media(pid, "video", "input.mp4", ".mp4", MP4, "video", doc.revision)
    for attempt in range(2):
        job, _ = canvas_runs.submit_canvas_run(pid, "anchor", doc.revision)
        done = canvas_runs.run_canvas_job(job.job_id)
        assert done.status == "done"
        doc = canvas_projects.read_canvas_document(pid)
        assert len(doc.nodes) == 5 and len(doc.connections) == 4
        for node, role in zip(doc.nodes[2:], ["video", "subtitle", "subtitle_source"]):
            digest = hashlib.sha256(f"anchor:{role}".encode()).hexdigest()[:20]
            assert node.id == f"audio-{'video' if role == 'video' else 'subtitle'}-{digest}"
            assert any(edge.source_node_id == "anchor" and edge.target_node_id == node.id for edge in doc.connections)
        if attempt == 0:
            doc.nodes[-1].position.x = 911
            doc = canvas_projects.save_canvas_document(pid, doc, doc.revision)
            canvas_locks.update_canvas_locks(pid, "lock", [doc.nodes[-1].id])
    assert doc.nodes[-1].position.x == 911
    assert doc.content_versions[doc.nodes[-2].data.current_version_id].text == "字" * 40000
    package, _ = canvas_packages.export_canvas_projects([pid])
    inspection = canvas_packages.inspect_canvas_package(package)
    imported, = canvas_packages.commit_canvas_package(inspection.token)
    for job in jobs.list_jobs():
        if job.canvas_project_id == imported.project_id:
            assert len(job.output_paths) == len(job.params.output_roles) == 4
            assert (data_root.resolve_data_root() / job.output_paths[2]).read_bytes().decode() == "字" * 40001


def test_gateway_host_audio_inputs(key, mixed, monkeypatch):
    record, _ = gateway_keys.create_key("member", None)
    monkeypatch.setattr(gateway_tasks, "pump", lambda: None)
    def submit(name, params, **files):
        return gateway_tasks.submit(record, kind="audio", idempotency_key=name, model=MODEL, prompt="声", n=1,
                                    size=None, params=params, files=files)
    with pytest.raises(gateway_tasks.GatewayRequestError) as caught:
        submit("bad", {"audio_task": "future"})
    assert caught.value.status == 422
    assert len(submit("six", {}, audio=[("ref.wav", WAV)] * 6).files["audio"]) == 6
    assert submit("picture", {"pitch": 2}, ref=[("ref.png", b"image")]).params["pitch"] == 2
    task = submit("dub", {"audio_task": "dub", "dub_language": "fr", "subtitles": True}, video=[("ref.mp4", MP4)])
    done = gateway_tasks.run_task(task)
    view = gateway_app._task_view(done)
    assert view["output_roles"] == ["audio", "video", "subtitle", "subtitle_source"]
    assert view["output_types"][2:] == ["application/x-subrip"] * 2
    assert gateway_tasks.output_file(record.id, task.task_id, 2).suffix == ".srt"
    mixed.return_value = response({"content": {"audios": [
        {"url": "https://media.example/audio", "type": "speaker", "description": "人声"},
        {"url": "https://media.example/audio", "type": "bgm", "description": "配乐"}]}})
    separated = gateway_tasks.run_task(submit("tracks", {"audio_task": "separate"}, audio=[("ref.wav", WAV)]))
    assert separated.output_roles == ["audio", "audio"]
    assert [track["description"] for track in separated.audio_tracks] == ["人声", "配乐"]


def test_gateway_multipart_roundtrip(tmp_path, key, mixed, monkeypatch):
    from fastapi.testclient import TestClient
    from character_workflow.lib import keys
    _, token = gateway_keys.create_key("member", None)
    app = gateway_app.create_gateway_app()
    client = TestClient(app)
    monkeypatch.setattr(atelier_gateway, "_session", lambda: nullcontext(client))
    monkeypatch.setattr(gateway_tasks, "pump", lambda: gateway_tasks.run_task(gateway_tasks._all_tasks()[0]))
    base = "http://testserver"
    models = atelier_gateway.gateway_models(client.get("/gateway/v1/models",
                                            headers={"Authorization": f"Bearer {token}"}).json()["models"])
    keys.add_key(keys.KeySpec(alias="relay", provider="atelier", access_key=token, created_at=NOW,
                              base_url=base, models=models))
    video = tmp_path / "reference.mp4"
    video.write_bytes(MP4)
    params = {"audio_task": "dub", "dub_language": "en", "subtitles": True, "reference_videos": [str(video)]}
    paths = atelier_gateway.render_audio(alias="relay", model=MODEL, prompt="", output_dir=tmp_path, params=params)
    assert [Path(path).suffix for path in paths] == [".wav", ".mp4", ".srt", ".srt"]
    assert params["output_roles"] == ["audio", "video", "subtitle", "subtitle_source"]
    assert Path(paths[-1]).read_bytes() == b"1\r\n"
    stored = Path(ark_audio.oss_upload.upload_for_url.call_args.args[0])
    assert stored != video and stored.read_bytes() == MP4


@pytest.mark.parametrize("supported", [False, True])
def test_gateway_client_feature_before_submit(tmp_path, monkeypatch, supported):
    from types import SimpleNamespace
    session = Mock()
    info = response({"features": ["audio_inputs"]} if supported else {})
    subtitle = response({})
    subtitle._content = b"subtitle"
    subtitle.headers["content-type"] = "application/x-subrip"
    session.get.side_effect = [info, response({}), subtitle]
    monkeypatch.setattr(atelier_gateway, "_session", lambda: nullcontext(session))
    monkeypatch.setattr(atelier_gateway._keys, "find_by_alias", lambda alias: SimpleNamespace(
        provider="atelier", access_key="test-only", base_url="http://example.test", enabled=True))
    submit = Mock(return_value="task")
    monkeypatch.setattr(atelier_gateway, "_submit", submit)
    monkeypatch.setattr(atelier_gateway, "_poll", Mock(return_value={
        "status": "done", "outputs": 2, "output_roles": ["audio", "subtitle"]}))
    params = {"subtitles": True}
    def run():
        return atelier_gateway.render_audio(alias="alias", model=MODEL, prompt="声", output_dir=tmp_path, params=params)
    if not supported:
        with pytest.raises(atelier_gateway.GatewayError, match="主机版本较旧，不支持参考素材、分轨和翻配"):
            run()
        submit.assert_not_called()
    else:
        paths = run()
        submit.assert_called_once()
        assert Path(paths[1]).suffix == ".srt" and Path(paths[1]).read_bytes() == b"subtitle"
        assert params["output_roles"] == ["audio", "subtitle"]
