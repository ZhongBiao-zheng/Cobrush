from pathlib import Path

import pytest
import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch, dispatch_video, modelscope
from character_workflow.lib.callers.openai_compat import key_api_root
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, MP4, png_bytes

IMAGE = "Qwen/Qwen-Image"
VIDEO = "MiniMax/MiniMax-H3"
LORAS = [{"id": "author/a", "weight": 0.5}, {"id": "author/b", "weight": 0.3}]


def configure(api, model=IMAGE, kind="image"):
    keys.add_key(
        keys.KeySpec(
            alias="ms",
            provider="custom",
            base_url=api.url,
            access_key="fixture",
            created_at="2026-12-07",
            models=[
                keys.ModelSpec(id=model, name=model, modality=kind, protocol=f"modelscope-{kind}")
            ],
        )
    )


@pytest.mark.parametrize("region", ["cn", "ai"])
def test_region_urls(region):
    from character_workflow.lib.callers.video_registry import resolve_protocol
    from character_workflow.lib.callers.openai_image import resolve_image_protocol
    from types import SimpleNamespace

    base = f"https://api-inference.modelscope.{region}"
    for url in (base, base + "/", base + "/v1"):
        assert key_api_root(SimpleNamespace(base_url=url, provider="custom")) == base + "/v1"
        assert resolve_protocol("custom", url, VIDEO) == "modelscope-video"
        assert resolve_image_protocol("custom", url, IMAGE) == "modelscope-image"


def test_image_serial_loras_outputs(tmp_path):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", {"task_id": "a"}, {"task_id": "b"})
        for task in ("a", "b"):
            api.on(
                "GET",
                "/v1/tasks/" + task,
                (503, {}),
                {"task_status": "RUNNING"},
                {"task_status": "SUCCEED", "output_images": [api.url + "/1", api.url + "/2"]},
            )
        api.on("GET", "/1", png_bytes())
        api.on("GET", "/2", png_bytes("blue"))
        params = {
            "loras": LORAS,
            "size": "2048x20",
            "negative_prompt": "cloud",
            "guidance": 2,
            "steps": 8,
            "seed": 12,
        }
        files = dispatch(
            alias="ms",
            model=IMAGE,
            prompt="sea",
            n=2,
            params=params,
            output_dir=tmp_path,
            poll_interval=0,
        )
        assert len(files) == 4 and all(Path(f).suffix == ".png" for f in files)
        for post in api.calls("POST"):
            assert post.headers["X-ModelScope-Async-Mode"] == "true"
            assert post.json() == {
                "prompt": "sea",
                "model": IMAGE,
                "loras": {"author/a": 0.625, "author/b": 0.375},
                "size": "1664x64",
                "negative_prompt": "cloud",
                "guidance": 2,
                "steps": 8,
                "seed": 12,
            }
        assert params["loras_sent"] == post.json()["loras"]
        assert params["provider_task_ids"] == ["a", "b"]
        assert all(
            r.headers["X-ModelScope-Task-Type"] == "image_generation"
            for r in api.calls("GET", "/v1/tasks/a")
        )
        assert all("Authorization" not in r.headers for r in api.calls("GET", "/1"))
        assert [r.path for r in api.received].index("/v1/tasks/a") < max(
            i for i, r in enumerate(api.received) if r.method == "POST"
        )


@pytest.mark.parametrize("kind", ["image", "video"])
def test_too_many_loras_never_submit(kind, tmp_path):
    with FakeVendor() as api:
        model = IMAGE if kind == "image" else VIDEO
        configure(api, model, kind)
        fn = dispatch if kind == "image" else dispatch_video
        with pytest.raises(ValueError, match="6 个 LoRA"):
            fn(
                alias="ms",
                model=model,
                prompt="sea",
                params={"loras": LORAS * 4},
                output_dir=tmp_path,
            )
        assert not api.received


def test_video_media_failed_at_submit(tmp_path):
    with FakeVendor() as api:
        configure(api, VIDEO, "video")
        api.on("POST", "/v1/videos/generations", {"status": "FAILED", "errors": "fixture error"})
        image = tmp_path / "in.png"
        image.write_bytes(png_bytes())
        with pytest.raises(ValueError, match="fixture error"):
            dispatch_video(
                alias="ms",
                model=VIDEO,
                prompt="sea",
                params={
                    "reference_images": [str(image)],
                    "size": "768x1280",
                    "duration": 10,
                    "loras": LORAS[:1],
                },
                output_dir=tmp_path,
            )
        [post] = api.received
        assert post.json()["media"][0]["type"] == "image"
        assert post.json()["media"][0]["url"].startswith("data:image/png;base64,")
        assert post.json()["loras"] == "author/a" and post.json()["duration"] == 10


@pytest.mark.parametrize("code", [401, 429, 503])
def test_submission_code(tmp_path, code):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", (code, {}))
        with pytest.raises(
            SubmissionUnconfirmed if code == 503 else ValueError,
            match={401: "Token 无效", 429: "免费额度限流", 503: "未确认"}[code],
        ):
            dispatch(alias="ms", model=IMAGE, prompt="sea", output_dir=tmp_path)
        assert len(api.received) == 1


def test_poll_429_is_fatal(tmp_path):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", {"task_id": "a"})
        api.on("GET", "/v1/tasks/a", (429, {}))
        with pytest.raises(ValueError, match="免费额度限流"):
            dispatch(alias="ms", model=IMAGE, prompt="sea", output_dir=tmp_path, poll_interval=0)
        assert len(api.received) == 2


@pytest.mark.parametrize("canvas", [False, True])
@pytest.mark.parametrize("kind", ["image", "video"])
def test_restart_once(monkeypatch, kind, canvas):
    from character_workflow.lib import canvas_projects, canvas_runs, jobs, job_runner
    from character_workflow.lib.schemas import JobKind, JobStatus
    from tests.test_generation_recipe import NOW, _media_node, _save_nodes

    class Interrupted(BaseException):
        pass

    def stop(**kw):
        raise Interrupted()

    with FakeVendor() as api:
        model = IMAGE if kind == "image" else VIDEO
        configure(api, model, kind)
        api.on("POST", f"/v1/{kind}s/generations", {"task_id": "order"})
        out = (
            {"output_images": [api.url + "/asset"]}
            if kind == "image"
            else {"outputs": {"url": api.url + "/asset"}}
        )
        api.on("GET", "/v1/tasks/order", (503, {}), {"task_status": "SUCCEED", **out})
        asset = png_bytes() if kind == "image" else MP4
        api.on("GET", "/asset", asset)
        if canvas:
            project = canvas_projects.create_canvas_project("魔搭")
            doc = _save_nodes(
                project.project_id,
                [
                    _media_node(
                        "node",
                        dict(
                            mode=kind,
                            prompt="sea",
                            alias="ms",
                            model=model,
                            params={"loras": LORAS},
                            updated_at=NOW,
                        ),
                        kind,
                    )
                ],
                [],
            )
            job, _ = canvas_runs.submit_canvas_run(project.project_id, "node", doc.revision)
            run = canvas_runs.run_canvas_job
        else:
            job = jobs.write_job(
                job_id="ms-1",
                character_id="test",
                prompt="sea",
                model=model,
                alias="ms",
                params={"loras": LORAS},
                kind=JobKind(kind),
                status=JobStatus.PENDING,
            )
            run = job_runner.run_job
        poll = modelscope.poll_responses
        monkeypatch.setattr(modelscope, "poll_responses", stop)
        with pytest.raises(Interrupted):
            run(job.job_id)
        saved = jobs.read_job(job.job_id)
        assert saved.params.provider_task_ids == ["order"]
        assert saved.params.provider_task_protocol == f"modelscope-{kind}"
        if canvas:
            assert canvas_runs.reconcile_canvas_jobs(fail_pending=True) == [job.job_id]
        else:
            assert jobs.is_resumable_studio_job(saved)
        monkeypatch.setattr(
            modelscope, "poll_responses", lambda **kw: poll(**{**kw, "poll_interval": 0})
        )
        done = run(job.job_id)
        assert done.status == JobStatus.DONE and Path(done.output_paths[0]).read_bytes() == asset
        assert done.params.loras_sent == {"author/a": 0.625, "author/b": 0.375}
        assert (
            len(api.calls("POST")) == 1
            and api.calls("GET", "/v1/tasks/order")[0].headers["X-ModelScope-Task-Type"]
            == f"{kind}_generation"
        )


def test_read_timeout_uncertain(tmp_path, monkeypatch):
    with FakeVendor() as api:
        configure(api)

        def timeout(*a, **kw):
            raise requests.ReadTimeout()

        monkeypatch.setattr(requests, "post", timeout)
        with pytest.raises(SubmissionUnconfirmed):
            dispatch(alias="ms", model=IMAGE, prompt="sea", output_dir=tmp_path)
