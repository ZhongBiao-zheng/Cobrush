from pathlib import Path
from threading import Event
from unittest.mock import MagicMock

import pytest

from character_workflow.lib import job_runner, jobs
from character_workflow.lib.web_bridge import accounts, sites
from character_workflow.lib.web_bridge.errors import CANCELED, TIMEOUT, WebBridgeError
from .site_harness import local_site
from .test_accounts import pending


@pytest.mark.real_browser
def test_deepseek_text_jobs_and_blocked_pages(monkeypatch):
    with local_site(monkeypatch, "deepseek") as (site, _):
        rows = accounts.check(site)
        assert {row["step"] for row in rows} == set(site.locators)
        for model in site.models:
            job = pending("text", model.id)
            job.alias, job.model = site.site, model.id
            jobs.save_job(job)
            done = job_runner.run_job(job.job_id)
            assert Path(done.output_paths[0]).read_text() == "正文"
            with accounts.visit(site) as page:
                assert page.attr_of(site.rule("think_toggle"), "aria-pressed") == str(model.id.endswith("think")).lower()
                assert page.attr_of(site.rule("search_toggle"), "aria-pressed") == "false"
        for path, code in [("risk", "web_risk"), ("sign_in", "web_login_required")]:
            with accounts.visit(site) as page:
                page.goto(site.home_url + path)
                with pytest.raises(WebBridgeError) as caught:
                    page.guard()
                assert caught.value.code == code


@pytest.mark.parametrize("code", [TIMEOUT, CANCELED])
def test_interrupted_capture_never_repeats_send(code):
    driver = sites.driver_for(sites.get_site("deepseek"))
    page = MagicMock()
    page.capture.return_value.__enter__.return_value.wait_finished.side_effect = WebBridgeError(code)
    with pytest.raises(WebBridgeError) as caught:
        driver.stream_answer(page, "提示", Event(), timeout=300)
    assert caught.value.code == code
    page.click_send.assert_called_once()


@pytest.mark.real_browser
def test_canvas_text_node_creates_a_text_version(monkeypatch):
    from character_workflow.lib import canvas_projects, canvas_runs
    from tests.test_generation_recipe import NOW, _media_node, _save_nodes

    with local_site(monkeypatch, "deepseek", home_delay=1) as (site, _):
        project = canvas_projects.create_canvas_project("网页测试")
        node = _media_node("text", dict(mode="text", prompt="测试", alias=site.site,
                                       model="web-deepseek-chat", params={}, updated_at=NOW), "text")
        node["data"].pop("display")
        doc = _save_nodes(project.project_id, [node], [])
        job, _ = canvas_runs.submit_canvas_run(project.project_id, "text", doc.revision)
        done = canvas_runs.run_canvas_job(job.job_id)
        assert done.canvas_run.candidates[0].version_id
        assert Path(done.output_paths[0]).read_text() == "正文"
