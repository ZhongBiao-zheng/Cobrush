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


def test_fresh_pool_waits_for_first_navigation_before_leasing(monkeypatch, tmp_path):
    from types import SimpleNamespace
    from character_workflow.lib.web_bridge import page, pool

    def send(method, *args, **kw):
        if method == "Target.getTargets":
            return {"targetInfos": [{"type": "page", "targetId": "owned", "url": "about:blank"}]}
        if method == "Target.createTarget":
            return {"targetId": "another"}
        raise AssertionError(method)

    session = MagicMock()
    attach = MagicMock(return_value=session)
    monkeypatch.setattr(page, "PageSession", attach)
    owned = SimpleNamespace(client=SimpleNamespace(send=send), process=SimpleNamespace(poll=lambda: None),
                            close=lambda: None)
    launcher = MagicMock(return_value=owned)
    browsers = pool.BrowserPool(launcher=launcher)
    url = "http://127.0.0.1:9999/"
    try:
        with browsers.acquire("local", browser=tmp_path / "mock", profile_dir=tmp_path / "profile",
                              start_url=url, host_match=lambda u: u == url):
            assert launcher.call_args.kwargs["start_url"] == "about:blank"
            assert attach.call_args.args[1] == "owned"
            assert session.goto.call_args.args == (url,)
    finally:
        browsers.close_all()
