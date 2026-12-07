from pathlib import Path

import pytest
import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch
from character_workflow.lib.callers.image_registry import PartialImageBatch
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, png_bytes


IMAGE = "MiniMax-H3-Image"
VIDEO = "MiniMax-H3"


def configure(api, model=IMAGE, protocol="minimax-image", modality="image"):
    keys.add_key(keys.KeySpec(alias="mm", provider="custom", base_url=api.url + "/v1",
                              access_key="fixture", created_at="2026-12-07",
                              models=[keys.ModelSpec(id=model, name=model, modality=modality,
                                                     protocol=protocol, input_modalities=["text", "image"])]))


@pytest.mark.parametrize("editing", [False, True])
def test_minimax_image_request_and_download(tmp_path, editing):
    import base64
    data = png_bytes()
    source = tmp_path / "source.png"
    source.write_bytes(data)
    path = "/v1/images/edits" if editing else "/v1/images/generations"
    with FakeVendor() as api:
        configure(api)
        api.on("POST", path, {"data": [{"url": api.url + "/result.jpg"}] * 2})
        api.on("GET", "/result.jpg", data)
        paths = dispatch(prompt="sea", model=IMAGE, alias="mm", n=2, output_dir=tmp_path,
                         params={"ratio": "3:2", "resolution": "1K",
                                 "reference_images": [str(source)] if editing else []})
        [post] = api.calls("POST")
        assert post.path == path and post.json() == {
            "model": IMAGE, "prompt": "sea", "n": 2, "aspect_ratio": "3:2", "area": "1K",
            "aigc_watermark": False, "response_format": "url", "output_format": "jpeg",
            **({"images": [{"image_url": "data:image/png;base64," + base64.b64encode(data).decode()}]}
               if editing else {"disable_prompt_enhanced": True})}
        assert len(paths) == 2
        assert all(Path(p).suffix == ".png" and Path(p).read_bytes() == data for p in paths)
        assert all("Authorization" not in r.headers for r in api.calls("GET"))


@pytest.mark.parametrize(("status", "expected"), [(200, ValueError), (400, ValueError), (503, SubmissionUnconfirmed)])
def test_minimax_refusal_or_unconfirmed(tmp_path, status, expected):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", (status, {"base_resp": {"status_code": 1008, "status_msg": "余额不足"}}))
        with pytest.raises(expected, match="余额不足" if status < 500 else None):
            dispatch(prompt="sea", model=IMAGE, alias="mm", output_dir=tmp_path)
        assert len(api.received) == 1


def test_minimax_partial_response_keeps_later_success(tmp_path):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", {"data": [{"error": {"message": "failed"}}, {"url": api.url + "/ok"}]})
        api.on("GET", "/ok", png_bytes())
        with pytest.raises(PartialImageBatch) as caught:
            dispatch(prompt="sea", model=IMAGE, alias="mm", n=2, output_dir=tmp_path)
        assert Path(caught.value.paths[0]).name == "v2.png"


def test_minimax_image_timeout_is_one_post(tmp_path, monkeypatch):
    with FakeVendor() as api:
        configure(api)
        sent = []
        def timeout(url, **kwargs):
            sent.append(url)
            raise requests.ReadTimeout()
        monkeypatch.setattr(requests, "post", timeout)
        with pytest.raises(SubmissionUnconfirmed):
            dispatch(prompt="sea", model=IMAGE, alias="mm", output_dir=tmp_path)
        assert sent == [api.url + "/v1/images/generations"]


@pytest.mark.parametrize("canvas", [False, True], ids=["studio", "canvas"])
def test_minimax_restart_is_one_paid_submission(monkeypatch, canvas):
    from character_workflow.lib import canvas_projects, canvas_runs, job_runner, jobs
    from character_workflow.lib.callers import video_poll
    from character_workflow.lib.schemas import JobKind, JobStatus
    from tests.fake_http_vendor import MP4
    from tests.test_generation_recipe import NOW, _media_node, _save_nodes

    with FakeVendor() as api:
        configure(api, VIDEO, "minimax-video", "video")
        api.on("POST", "/v2/video_generation", {"task_id": "order-1"})
        api.on("GET", "/v2/query/video_generation/order-1", (502, {}), {"status": "queued"},
               {"status": "running"}, {"status": "succeeded", "content": {"url": api.url + "/result"}})
        api.on("GET", "/result", MP4)
        params = {"duration": 4, "resolution": "2K", "ratio": "3:4", "generate_audio": False}
        if canvas:
            pid = canvas_projects.create_canvas_project("MiniMax 视频").project_id
            doc = _save_nodes(pid, [_media_node("video", dict(mode="video", prompt="sea", model=VIDEO, alias="mm",
                                                               params=params, updated_at=NOW), "video")], [])
            job, _ = canvas_runs.submit_canvas_run(pid, "video", doc.revision)
            run = canvas_runs.run_canvas_job
        else:
            job = jobs.write_job(job_id="mm-order", character_id="mm", prompt="sea", model=VIDEO, alias="mm",
                                 params=params, kind=JobKind.VIDEO, status=JobStatus.PENDING)
            run = job_runner.run_job
        def stop(**kw):
            raise SystemExit
        with monkeypatch.context() as patch:
            patch.setattr(video_poll, "poll_responses", stop)
            with pytest.raises(SystemExit):
                run(job.job_id)
        saved = jobs.read_job(job.job_id)
        assert saved.params.provider_task_ids == ["order-1"]
        assert saved.params.provider_task_protocol == "minimax-video"
        if canvas:
            assert canvas_runs.reconcile_canvas_jobs(fail_pending=True) == [job.job_id]
        else:
            assert jobs.is_resumable_studio_job(saved)
        poll = video_poll.poll_responses
        monkeypatch.setattr(video_poll, "poll_responses", lambda **kw: poll(**{**kw, "poll_interval": 0}))
        final = run(job.job_id)
        assert final.status == JobStatus.DONE and Path(final.output_paths[0]).read_bytes() == MP4
        if canvas:
            assert final.canvas_run.candidates[0].version_id
        [post] = api.calls("POST")
        assert post.json() == {"model": VIDEO, "content": [{"type": "text", "text": "sea"}],
                               "ratio": "3:4", "resolution": "2K", "duration": 4,
                               "generate_audio": False, "aigc_watermark": False, "response_format": "flat"}


@pytest.mark.parametrize(("mode", "role", "ratio"), [("first", "first_frame", "adaptive"),
                                                     ("auto", "reference_image", "16:9")])
@pytest.mark.parametrize("status", ["failed", "cancelled"])
def test_minimax_video_inputs_and_terminal_refusal(tmp_path, mode, role, ratio, status):
    from character_workflow.lib.callers import dispatch_video
    with FakeVendor() as api:
        configure(api, VIDEO, "minimax-video", "video")
        api.on("POST", "/v2/video_generation", {"task_id": "1"})
        api.on("GET", "/v2/query/video_generation/1", {"status": status, "error": {"message": "已结束"}})
        ref = tmp_path / "ref.png"
        ref.write_bytes(png_bytes())
        with pytest.raises(ValueError, match=f"{status}.*已结束"):
            dispatch_video(alias="mm", model=VIDEO, prompt="sea", output_dir=tmp_path, poll_interval=0,
                           params={"frame_mode": mode, "reference_images": [str(ref)]})
        body = api.calls("POST")[0].json()
        assert body["ratio"] == ratio and body["resolution"] == "768P"
        assert body["content"][1]["role"] == role
        assert body["content"][1]["image_url"]["url"].startswith("data:image/png;base64,")


@pytest.mark.parametrize(("model", "invalid"), [(VIDEO, {"resolution": "480p"}),
                                                ("MiniMax-H3-Lite", {"resolution": "2K"}),
                                                ("MiniMax-H3-Max", {"duration": 4})])
def test_minimax_video_invalid_model_option_never_submits(tmp_path, model, invalid):
    from character_workflow.lib.callers import dispatch_video
    with FakeVendor() as api:
        configure(api, model, "minimax-video", "video")
        with pytest.raises(ValueError, match="MiniMax"):
            dispatch_video(alias="mm", model=model, prompt="sea", output_dir=tmp_path, params=invalid)
        assert not api.received


@pytest.mark.parametrize("model", ["speech-2.8-hd", "speech-2.8-turbo"])
def test_official_speech_models_reuse_t2a(tmp_path, model):
    from character_workflow.lib.audio_caps import AUDIO_CAPS
    from character_workflow.lib.callers import dispatch_audio, minimax_speech
    assert model in AUDIO_CAPS["minimax-t2a"].official_model_ids
    assert minimax_speech._endpoint("https://api.minimax.cn/v1") == "https://api.minimax.cn/v1/t2a_v2"
    with FakeVendor() as api:
        configure(api, model, "minimax-t2a", "audio")
        api.on("POST", "/v1/t2a_v2", {"data": {"audio": b"ID3audio".hex()}, "base_resp": {"status_code": 0}})
        outputs = dispatch_audio(prompt="你好", model=model, alias="mm", output_dir=tmp_path, params={})
        assert Path(outputs[0]).read_bytes() == b"ID3audio"
        assert api.calls("POST")[0].json()["model"] == model
