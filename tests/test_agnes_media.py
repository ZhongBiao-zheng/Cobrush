import base64
from pathlib import Path

import pytest
import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, png_bytes


IMAGE = "agnes-image-2.5-flash"


def configure(server, model=IMAGE, protocol="agnes-image", modality="image"):
    keys.add_key(keys.KeySpec(alias="agnes", provider="custom", base_url=server.url + "/v1",
                              access_key="fixture", created_at="2026-12-07",
                              models=[keys.ModelSpec(id=model, name=model, modality=modality,
                                                     protocol=protocol)]))


@pytest.mark.parametrize("edited", [False, True])
@pytest.mark.parametrize("inline", [False, True])
def test_agnes_image_body_and_output(tmp_path, inline, edited):
    with FakeVendor() as api:
        configure(api)
        data = png_bytes()
        encoded = base64.b64encode(data).decode()
        source = tmp_path / "reference.png"
        source.write_bytes(data)
        path = "/v1/images/generations"
        api.on("POST", path, {"data": [{"b64_json": encoded} if inline else {"url": api.url + "/output.jpg"}]})
        api.on("GET", "/output.jpg", data)
        outputs = dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path,
                           params={"reference_images": [str(source)]} if edited else {})
        assert Path(outputs[0]).suffix == ".png" and Path(outputs[0]).read_bytes() == data
        expected = {"model": IMAGE, "prompt": "draw", "size": "1K", "ratio": "1:1",
                    "extra_body": {"response_format": "b64_json"}}
        if edited:
            expected["image"] = ["data:image/png;base64," + encoded]
        post, = api.calls("POST")
        assert post.path == path and post.json() == expected
        assert post.headers["Authorization"] == "Bearer fixture"
        assert all("Authorization" not in r.headers for r in api.calls("GET"))


def test_agnes_rejects_invalid_size_before_post(tmp_path):
    with FakeVendor() as api:
        configure(api)
        with pytest.raises(ValueError, match="分辨率"):
            dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path,
                     params={"resolution": "8K"})
        assert not api.received


@pytest.mark.parametrize(("status", "error"), [(400, ValueError), (500, SubmissionUnconfirmed)])
def test_agnes_image_submission_failure(tmp_path, status, error):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", (status, {}))
        with pytest.raises(error):
            dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path)
        assert len(api.received) == 1


def test_agnes_timeout_never_reposts(monkeypatch, tmp_path):
    calls = []
    def timeout(*args, **kwargs):
        calls.append(args)
        raise requests.ReadTimeout()
    with FakeVendor() as api:
        configure(api)
        monkeypatch.setattr(requests, "post", timeout)
        with pytest.raises(SubmissionUnconfirmed):
            dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path)
    assert len(calls) == 1


VIDEO = "agnes-video-2.5-flash"


@pytest.mark.parametrize("canvas", [False, True], ids=["studio", "canvas"])
def test_video_order_survives_restart(monkeypatch, canvas):
    from character_workflow.lib import jobs, job_runner
    from character_workflow.lib.callers import agnes_media
    from character_workflow.lib.schemas import JobKind, JobStatus
    from tests.fake_http_vendor import MP4

    class Interrupted(BaseException):
        pass

    def stop_before_poll(**kwargs):
        raise Interrupted()

    with FakeVendor() as api:
        configure(api, VIDEO, "agnes-video", "video")
        api.on("POST", "/v1/videos", {"id": "order-1"})
        api.on("GET", "/agnesapi", (503, {}), {"status": "pending"},
               {"status": "completed", "url": api.url + "/movie"})
        api.on("GET", "/movie", MP4)
        if canvas:
            from character_workflow.lib import canvas_projects, canvas_runs
            from tests.test_generation_recipe import NOW, _media_node, _save_nodes
            project = canvas_projects.create_canvas_project("Agnes 视频")
            doc = _save_nodes(project.project_id, [_media_node("video", dict(
                mode="video", prompt="sea", model=VIDEO, alias="agnes", params={}, updated_at=NOW), "video")], [])
            job, _ = canvas_runs.submit_canvas_run(project.project_id, "video", doc.revision)
            run = canvas_runs.run_canvas_job
        else:
            job = jobs.write_job(job_id="agnes-1", character_id="agnes", prompt="sea", model=VIDEO,
                                 alias="agnes", params={}, kind=JobKind.VIDEO, status=JobStatus.PENDING)
            run = job_runner.run_job
        poll = agnes_media.poll_responses
        monkeypatch.setattr(agnes_media, "poll_responses", stop_before_poll)
        with pytest.raises(Interrupted):
            run(job.job_id)
        saved = jobs.read_job(job.job_id)
        assert saved.params.provider_task_ids == ["order-1"]
        assert saved.params.provider_task_protocol == "agnes-video"
        if canvas:
            assert canvas_runs.reconcile_canvas_jobs(fail_pending=True) == [job.job_id]
        else:
            assert jobs.is_resumable_studio_job(saved)
        def fast_poll(**kw):
            return poll(**{**kw, "poll_interval": 0})
        monkeypatch.setattr(agnes_media, "poll_responses", fast_poll)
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
        assert post.json() == {"model": VIDEO, "prompt": "sea", "seconds": "5", "aspect_ratio": "16:9",
                               "size": "720P", "mode": "text", "n": 1}
        assert len(api.calls("GET", "/agnesapi")) == 3
        assert all(r.query == f"video_id=order-1&model_name={VIDEO}" for r in api.calls("GET", "/agnesapi"))


@pytest.mark.parametrize("mode", ["first", "last", "firstlast", "auto"])
def test_video_media_fields(tmp_path, mode):
    from character_workflow.lib.callers import dispatch_video
    with FakeVendor() as api:
        configure(api, VIDEO, "agnes-video", "video")
        api.on("POST", "/v1/videos", {"id": "r"})
        api.on("GET", "/agnesapi", {"status": "generation_error", "error": "fixture"})
        img = tmp_path / "in.png"
        img.write_bytes(png_bytes())
        refs = [str(img)] * (2 if mode == "firstlast" else 1)
        audio = tmp_path / "ref.wav"
        audio.write_bytes(b"RIFFfixture")
        params = {"frame_mode": mode, "reference_images": refs, "duration": 12, "seed": 42}
        if mode == "auto":
            params["reference_audios"] = [str(audio)]
        with pytest.raises(ValueError, match="fixture"):
            dispatch_video(alias="agnes", model=VIDEO, prompt="sea", params=params,
                           output_dir=tmp_path, poll_interval=0)
        body = api.calls("POST")[0].json()
        assert body["seconds"] == "12" and body["seed"] == 42
        if mode == "auto":
            assert body["mode"] == "reference" and body["images"][0].startswith("data:image/")
            assert body["audios"][0].startswith("data:audio/")
        else:
            assert body["mode"] == "keyframe" and "images" not in body
            assert ("first_frame" in body) == (mode != "last")
            assert ("last_frame" in body) == (mode != "first")


@pytest.mark.parametrize("params", [
    {"frame_mode": "first", "reference_images": ["a"], "reference_audios": ["a"]},
    {"frame_mode": "last", "reference_images": ["a", "b"]}, {"reference_images": ["a"] * 6},
    {"reference_audios": ["a"] * 4}, {"reference_videos": ["a"]}, {"resolution": "2K"}, {"duration": 3},
])
def test_invalid_video_options_never_submit(tmp_path, params):
    from character_workflow.lib.callers import dispatch_video
    with FakeVendor() as api:
        configure(api, VIDEO, "agnes-video", "video")
        with pytest.raises(ValueError, match="Agnes"):
            dispatch_video(alias="agnes", model=VIDEO, prompt="sea", params=params, output_dir=tmp_path)
        assert not api.received
