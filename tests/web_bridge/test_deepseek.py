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
