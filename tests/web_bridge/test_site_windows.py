from unittest.mock import MagicMock

import pytest

from character_workflow.lib.web_bridge import accounts, sites
from .site_harness import local_site


def test_flow_window_matches_both_registered_hosts(monkeypatch):
    site = sites.get_site("google_flow")
    pool = MagicMock()
    monkeypatch.setattr(accounts, "browser_pool", pool)
    monkeypatch.setattr(accounts, "options", lambda _: {})
    accounts.window(site)
    match = pool.bring_to_front.call_args.kwargs["host_match"]
    assert match("https://flow.google.com/project/local") and match(site.home_url)
    assert not match("https://other.invalid/")


@pytest.mark.real_browser
def test_open_window_dismisses_only_the_optional_cookie_banner(monkeypatch):
    with local_site(monkeypatch, "deepseek") as (site, _):
        accounts.window(site)
        with accounts.visit(site) as page:
            assert page.exists(site.rule("prompt"))
            assert not page.exists(site.rule("cookie"))
