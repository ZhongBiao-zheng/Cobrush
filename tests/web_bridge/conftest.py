import os
import threading

import pytest

from character_workflow.lib.web_bridge.launcher import find_browser, launch
from character_workflow.lib.web_bridge.page import PageSession
from .fake_site import fake_site


def pytest_runtest_setup(item):
    if item.get_closest_marker("real_browser") and os.environ.get("GAME_ATELIER_REQUIRE_BROWSER_TESTS") != "1":
        pytest.skip("仅在 GAME_ATELIER_REQUIRE_BROWSER_TESTS=1 时运行本机 Chrome")


# Deny external network traffic in the test profile, including background requests.
OFFLINE_ARGS = ("--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=127.0.0.1;localhost",
                "--disable-background-networking", "--disable-component-update", "--disable-sync")


@pytest.fixture
def real_page(tmp_path):
    binary = find_browser()
    assert binary, "需要安装 Chrome 或 Edge"
    before = set(threading.enumerate())
    with fake_site() as urls:
        owned = launch(binary, tmp_path / "profile", start_url="about:blank", extra_args=OFFLINE_ARGS)
        try:
            target = next(i for i in owned.client.send("Target.getTargets")["targetInfos"] if i["type"] == "page")
            page = PageSession(owned.client, target["targetId"])
            try:
                page.minimize()
                page.goto(urls[0])
                yield page, urls, owned
            finally:
                page.close()
        finally:
            owned.close()
    assert owned.process.poll() is not None
    assert not [t for t in set(threading.enumerate()) - before if t.name in {"cdp-reader", "cdp-frames", "cdp-capture"}]
