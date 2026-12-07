import base64
from pathlib import Path

import pytest
import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, png_bytes


IMAGE = "grok-imagine-image-2.0"


def configure(server, model=IMAGE, protocol="xai-image", modality="image"):
    keys.add_key(keys.KeySpec(alias="grok", provider="custom", base_url=server.url + "/v1",
                              access_key="fixture", created_at="2026-12-07",
                              models=[keys.ModelSpec(id=model, name=model, modality=modality,
                                                     protocol=protocol)]))


@pytest.mark.parametrize("edited", [False, True])
@pytest.mark.parametrize("inline", [False, True])
def test_xai_image_body_and_output(tmp_path, inline, edited):
    with FakeVendor() as api:
        configure(api)
        data = png_bytes()
        encoded = base64.b64encode(data).decode()
        source = tmp_path / "reference.png"
        source.write_bytes(data)
        path = "/v1/images/edits" if edited else "/v1/images/generations"
        api.on("POST", path, {"data": [{"b64_json": encoded} if inline else {"url": api.url + "/output.jpg"}]})
        api.on("GET", "/output.jpg", data)
        outputs = dispatch(alias="grok", model=IMAGE, prompt="draw", output_dir=tmp_path,
                           params={"reference_images": [str(source)]} if edited else {})
        assert Path(outputs[0]).suffix == ".png" and Path(outputs[0]).read_bytes() == data
        expected = {"model": IMAGE, "prompt": "draw"}
        if edited:
            expected["image"] = {"type": "image_url", "url": "data:image/png;base64," + encoded}
        post, = api.calls("POST")
        assert post.path == path and post.json() == expected
        assert post.headers["Authorization"] == "Bearer fixture"
        assert all("Authorization" not in r.headers for r in api.calls("GET"))


def test_xai_rejects_extra_refs_before_post(tmp_path):
    with FakeVendor() as api:
        configure(api)
        with pytest.raises(ValueError, match="最多使用一张"):
            dispatch(alias="grok", model=IMAGE, prompt="draw", output_dir=tmp_path,
                     params={"reference_images": ["a", "b"]})
        assert not api.received


@pytest.mark.parametrize(("status", "error"), [(400, ValueError), (500, SubmissionUnconfirmed)])
def test_xai_image_submission_failure(tmp_path, status, error):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", (status, {}))
        with pytest.raises(error):
            dispatch(alias="grok", model=IMAGE, prompt="draw", output_dir=tmp_path)
        assert len(api.received) == 1


def test_xai_timeout_never_reposts(monkeypatch, tmp_path):
    calls = []
    def timeout(*args, **kwargs):
        calls.append(args)
        raise requests.ReadTimeout()
    with FakeVendor() as api:
        configure(api)
        monkeypatch.setattr(requests, "post", timeout)
        with pytest.raises(SubmissionUnconfirmed):
            dispatch(alias="grok", model=IMAGE, prompt="draw", output_dir=tmp_path)
    assert len(calls) == 1


VIDEO = "grok-imagine-video-1.5"


@pytest.mark.parametrize("canvas", [False, True], ids=["studio", "canvas"])
def test_video_order_survives_restart(monkeypatch, canvas):
    from character_workflow.lib import jobs, job_runner
    from character_workflow.lib.callers import xai_media
    from character_workflow.lib.schemas import JobKind, JobStatus
    from tests.fake_http_vendor import MP4

    class Interrupted(BaseException):
        pass

    def stop_before_poll(**kwargs):
        raise Interrupted()

    with FakeVendor() as api:
        configure(api, VIDEO, "xai-video", "video")
        api.on("POST", "/v1/videos/generations", {"request_id": "order-1"})
        api.on("GET", "/v1/videos/order-1", (503, {}), {"status": "pending"},
               {"status": "done", "video": {"url": api.url + "/movie"}})
        api.on("GET", "/movie", MP4)
        if canvas:
            from character_workflow.lib import canvas_projects, canvas_runs
            from tests.test_generation_recipe import NOW, _media_node, _save_nodes
            project = canvas_projects.create_canvas_project("xAI 视频")
            doc = _save_nodes(project.project_id, [_media_node("video", dict(
                mode="video", prompt="sea", model=VIDEO, alias="grok", params={}, updated_at=NOW), "video")], [])
            job, _ = canvas_runs.submit_canvas_run(project.project_id, "video", doc.revision)
            run = canvas_runs.run_canvas_job
        else:
            job = jobs.write_job(job_id="xai-1", character_id="grok", prompt="sea", model=VIDEO,
                                 alias="grok", params={}, kind=JobKind.VIDEO, status=JobStatus.PENDING)
            run = job_runner.run_job
        poll = xai_media.poll_responses
        monkeypatch.setattr(xai_media, "poll_responses", stop_before_poll)
        with pytest.raises(Interrupted):
            run(job.job_id)
        saved = jobs.read_job(job.job_id)
        assert saved.params.provider_task_ids == ["order-1"]
        assert saved.params.provider_task_protocol == "xai-video"
        if canvas:
            assert canvas_runs.reconcile_canvas_jobs(fail_pending=True) == [job.job_id]
        else:
            assert jobs.is_resumable_studio_job(saved)
        def fast_poll(**kw):
            return poll(**{**kw, "poll_interval": 0})
        monkeypatch.setattr(xai_media, "poll_responses", fast_poll)
        get = requests.get
        def interrupted_get(url, **kw):
            if not getattr(interrupted_get, "retried", False):
                interrupted_get.retried = True
                raise requests.ConnectionError("interrupted")
            return get(url, **kw)
        monkeypatch.setattr(requests, "get", interrupted_get)
        done = run(job.job_id)
        if canvas:
            assert done.canvas_run.candidates[0].version_id
        assert done.status == JobStatus.DONE and Path(done.output_paths[0]).read_bytes() == MP4
        [post] = api.calls("POST")
        assert post.json() == {"model": VIDEO, "prompt": "sea", "duration": 8, "aspect_ratio": "16:9",
                               "resolution": "480p", "generate_audio": True}
        assert len(api.calls("GET", "/v1/videos/order-1")) == 3


def test_video_firstlast_and_failed_response(tmp_path):
    from character_workflow.lib.callers import dispatch_video
    with FakeVendor() as api:
        configure(api, VIDEO, "xai-video", "video")
        api.on("POST", "/v1/videos/generations", {"request_id": "order-2"})
        api.on("GET", "/v1/videos/order-2", {"status": "failed", "error": {"message": "test rejection"}})
        refs = []
        for color in ("red", "blue"):
            path = tmp_path / f"{color}.png"
            path.write_bytes(png_bytes(color))
            refs.append(str(path))
        with pytest.raises(ValueError, match="order-2.*test rejection"):
            dispatch_video(prompt="sea", model=VIDEO, alias="grok", output_dir=tmp_path, poll_interval=0,
                           params={"frame_mode": "firstlast", "reference_images": refs, "duration": 15,
                                   "resolution": "1080p", "generate_audio": False})
        post = api.calls("POST")[0].json()
        assert post == {"model": VIDEO, "prompt": "sea", "duration": 15, "resolution": "1080p",
                        "generate_audio": False, **{field: {"url": "data:image/png;base64," +
                        base64.b64encode(Path(path).read_bytes()).decode()} for field, path in
                        zip(("image", "last_frame"), refs, strict=True)}}


@pytest.mark.parametrize("params", [{"resolution": "1080p"}, {"duration": 0}, {"duration": 16},
                                    {"frame_mode": "last", "reference_images": ["a"]}])
def test_classic_video_invalid_options_never_submit(tmp_path, params):
    from character_workflow.lib.callers import dispatch_video
    model = "grok-imagine-video"
    with FakeVendor() as api:
        configure(api, model, "xai-video", "video")
        with pytest.raises(ValueError, match="xAI"):
            dispatch_video(prompt="sea", model=model, alias="grok", output_dir=tmp_path, params=params)
        assert not api.received
