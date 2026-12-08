from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

import pytest
from character_workflow.lib import (canvas_agent_models, collab_borrow, gateway_access, job_runner,
                                    jobs, keys, model_routes)
from character_workflow.lib.llm_protocols.detect import agent_tools_unverified
from character_workflow.lib.schemas import Job, JobParams, JobStatus
from character_workflow.lib.web_bridge import accounts, profiles, sites
from character_workflow.lib.web_bridge.errors import RESTARTED, SENT_CANCELED
from character_workflow.lib.web_bridge.launcher import launch
from character_workflow.lib.web_bridge.pool import BrowserPool
from tests.local_client import LocalTestClient
from viewer_server.server_app import build_app
from .conftest import OFFLINE_ARGS
from .fake_site import CHUNKS, PNG, fake_site
from .test_sites import register_fake


class FakeDriver(sites.SiteDriver):
    def chat(self, page, prompt, images, cancel):
        page.fill(self.site.rule("prompt"), prompt)
        with page.capture("/api/chat") as capture:
            page.click_send(self.site.rule("send"))
            return capture.body(timeout=5).decode()

    def image(self, page, prompt, refs, cancel):
        page.fill(self.site.rule("prompt"), prompt)
        page.click_send(self.site.rule("image"))
        result = [{"css": "#result"}]
        url = page.attr_of(result, "src")
        with TemporaryDirectory() as out:
            return [page.download(self.site.home_url.rstrip("/") + url, Path(out)).read_bytes()]


def local_account(monkeypatch, url=None):
    fake = register_fake(monkeypatch, url)
    monkeypatch.setattr(sites, "driver_for", FakeDriver)
    client = LocalTestClient(build_app(), base_url="http://127.0.0.1")
    body = dict(alias="网页测试", provider="web_account", web_site="fake")
    response = client.post("/api/keys", json=body)
    assert response.status_code == 201, response.text
    return fake, client, keys.find_by_alias("网页测试")


def test_account_api_and_exclusions(monkeypatch):
    site, client, key = local_account(monkeypatch)
    for body in ({"web_site": "../unknown"}, {"access_key": "dummy"}):
        assert client.post("/api/keys", json={"provider": "web_account", "alias": "x", "web_site": "fake", **body}).status_code == 422
    assert client.patch("/api/keys/网页测试", json={"models": []}).status_code == 422
    assert client.get("/api/web-accounts").json()["sites"][0]["alias"] == key.alias
    assert not model_routes._routes(keys.read_keys_db())
    assert not collab_borrow.borrowable_models()
    assert not gateway_access.member_relayable("image", SimpleNamespace(provider="web_account"))
    from character_workflow.lib import canvas_agent_runtime, canvas_model_catalog, studio_agent
    assert canvas_model_catalog.model_rows("image")
    assert not canvas_model_catalog.model_rows("image", external=True)
    assert not studio_agent.studio_models(canvas_agent_runtime.ALL_MODELS, "image")
    assert not canvas_agent_models.list_chat_models()["models"]
    assert agent_tools_unverified(key, key.models[0])
    profile = profiles.profile_dir(site.site)
    profile.mkdir(parents=True)
    assert client.delete("/api/web-accounts/fake").status_code == 204
    assert not profile.exists() and keys.find_by_alias(key.alias) is None


def pending(kind, suffix):
    return Job(job_id="web-" + suffix, character_id="studio", prompt="测试",
               submitted_at="2026-12-08T00:00:00Z", namespace="studio", kind=kind,
               model="web-fake-" + ("chat" if kind == "text" else "image"),
               alias="网页测试", provider="web_account", params=JobParams(), output_paths=[], error=None, status=JobStatus.PENDING)


def test_restart():
    job = pending("text", "restart")
    jobs.save_job(job)
    assert jobs.fail_orphan_studio_jobs() == [job.job_id]
    assert jobs.read_job(job.job_id).error == RESTARTED


@pytest.mark.real_browser
def test_browser_account_jobs(monkeypatch, tmp_path):
    pool = BrowserPool(interval=lambda: 0, launcher=lambda *a, **kw: launch(*a, **kw, extra_args=OFFLINE_ARGS))
    monkeypatch.setattr(accounts, "browser_pool", pool)
    with fake_site() as (url, cross, _ws):
        site, client, _key = local_account(monkeypatch, url)
        try:
            checks = client.post("/api/web-accounts/fake/check").json()["items"]
            assert checks and all(row["ok"] for row in checks), checks
            for kind in ("text", "image"):
                job = pending(kind, kind)
                jobs.save_job(job)
                saved = job_runner.run_job(job.job_id)
                assert saved.status == JobStatus.DONE and saved.params.web_sent and saved.params.web_site == "fake"
                assert Path(saved.output_paths[0]).read_bytes() == (PNG if kind == "image" else b"".join(CHUNKS))
            # The job runner observes the durable send marker from inside the browser wait.
            job = pending("text", "cancel")
            jobs.save_job(job)
            with pytest.raises(job_runner.JobCanceled):
                job_runner.run_job(job.job_id, should_cancel=lambda: jobs.read_job(job.job_id).params.web_sent)
            assert jobs.read_job(job.job_id).error == SENT_CANCELED
            with accounts.visit(site) as page:
                page.eval("document.querySelector('iframe').src=" + repr(cross + "/captcha"))
                page.wait_until(lambda: any("/captcha" in u for u in page.frame_urls()), timeout=6)
            job = pending("text", "captcha")
            jobs.save_job(job)
            with pytest.raises(job_runner.JobRunnerError):
                job_runner.run_job(job.job_id)
            status = client.get("/api/web-accounts").json()["sites"][0]
            assert status["error_code"] == "web_captcha"
            assert profiles.profile_dir("fake").is_relative_to(tmp_path)
        finally:
            pool.close_all()


def test_canvas_saves_whole_page_result_group(monkeypatch):
    from character_workflow.lib import canvas_projects, canvas_runs
    from tests.test_generation_recipe import NOW, _media_node, _save_nodes
    _, _, key = local_account(monkeypatch)
    project = canvas_projects.create_canvas_project("网页图片")
    doc = _save_nodes(project.project_id, [_media_node("node", dict(
        mode="image", prompt="测试", alias=key.alias, model="web-fake-image", params={}, updated_at=NOW), "image")], [])
    job, _ = canvas_runs.submit_canvas_run(project.project_id, "node", doc.revision)
    assert job.params.web_site == "fake"

    def page_outputs(*, output_dir, **_):
        files = [output_dir / f"group-{i}.png" for i in range(2)]
        for file in files:
            file.write_bytes(PNG)
        return [str(file) for file in files]

    monkeypatch.setattr(job_runner, "dispatch", page_outputs)
    done = canvas_runs.run_canvas_job(job.job_id)
    assert done.status == JobStatus.DONE and len(done.output_paths) == 2
    assert len(done.canvas_run.candidates) == 2
    assert all(candidate.version_id for candidate in done.canvas_run.candidates)


def test_video_dispatch_uses_declared_capability_and_file_header(monkeypatch, tmp_path):
    from contextlib import nullcontext
    from character_workflow.lib import callers

    site, _, key = local_account(monkeypatch)
    model = sites.SiteModel(id="fake-video", name="测试视频", modality="video", input_modalities=["text"])
    site.capabilities.append("video")
    site.models.append(model)
    key.models.append(keys.ModelSpec(**model.model_dump(), protocol="web_account"))
    keys.write_keys_db(keys.KeysDB(keys=[key]))
    body = bytes.fromhex("1a45dfa3") + b"synthetic"
    monkeypatch.setattr(sites, "driver_for", lambda _: SimpleNamespace(video=lambda *args: body))
    monkeypatch.setattr(accounts, "visit", lambda *args: nullcontext(SimpleNamespace(guard=lambda: None)))
    params = {}
    paths = callers.dispatch_video(alias=key.alias, model=model.id, prompt="测试", output_dir=tmp_path, params=params)
    assert params["web_site"] == site.site
    assert len(paths) == 1 and Path(paths[0]).suffix == ".webm" and Path(paths[0]).read_bytes() == body


def test_count_limit_and_serial_text_submissions(monkeypatch):
    from contextlib import contextmanager
    from character_workflow.lib import callers
    fake, _, key = local_account(monkeypatch)
    model = fake.models[0]
    with pytest.raises(ValueError, match="最多生成 1"):
        callers.dispatch_text(alias=key.alias, model=model.id, prompt="测试", n=2)
    model.max_n = 2
    leases = []
    @contextmanager
    def lease(*args):
        leases.append("open")
        yield SimpleNamespace(guard=lambda: None)
        leases.append("close")
    monkeypatch.setattr(accounts, "visit", lease)
    monkeypatch.setattr(sites, "driver_for", lambda _: SimpleNamespace(chat=lambda *args: "答复"))
    assert callers.dispatch_text(alias=key.alias, model=model.id, prompt="测试", n=2) == ["答复", "答复"]
    assert leases == ["open", "close", "open", "close"]
