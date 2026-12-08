from pathlib import Path
from unittest.mock import MagicMock

import pytest

from character_workflow.lib import callers
from character_workflow.lib.web_bridge import accounts, sites
from character_workflow.lib.web_bridge.errors import WebBridgeError, friendly
from .fake_site import PNG
from .site_harness import local_site


def test_flow_model_contract():
    models = sites.get_site("google_flow").models
    assert [(m.min_refs, m.max_refs, m.max_n) for m in models] == [(1, 1, 1), (1, 3, 1)]
    assert all(m.price_label == "按 Google Flow 积分扣费" for m in models)


@pytest.mark.real_browser
def test_flow_landing_accessibility_and_css(monkeypatch):
    with local_site(monkeypatch, "google_flow") as (site, _), accounts.visit(site) as page:
        rule = site.rule("landing_entry")
        page.goto(site.home_url + "landing")
        assert page.exists(rule[:1])
        with pytest.raises(WebBridgeError, match="web_login_required"):
            page.guard()
        page.goto(site.home_url + "landing-hidden")
        assert not page.exists(rule[:1])
        assert page.exists(rule)


@pytest.mark.real_browser
def test_flow_project_reuse_and_quantity_wire_value(monkeypatch, tmp_path):
    submissions = []
    with local_site(monkeypatch, "google_flow", submissions=submissions) as (site, _):
        refs = []
        for i in range(3):
            file = tmp_path / f"input-{i}.png"
            file.write_bytes(PNG)
            refs.append(str(file))
        common = dict(alias=site.site, prompt="测试", output_dir=tmp_path)
        with pytest.raises(ValueError, match="参考"):
            callers.dispatch(model="web-flow-image-edit", **common)
        images = callers.dispatch(model="web-flow-image-edit", params={"reference_images": refs[:1]}, **common)
        assert Path(images[0]).read_bytes() == PNG + b"/flow.png"
        videos = callers.dispatch_video(model="web-flow-video", params={"reference_images": refs}, **common)
        assert Path(videos[0]).read_bytes()[4:8] == b"ftyp"
        with accounts.visit(site) as page:
            assert page.eval("localStorage.creates") == "1"
            assert page.eval("localStorage.otherVisited") is None
            page.eval("localStorage.unreadable='yes'")
        params = {"reference_images": refs[:1]}
        with pytest.raises(WebBridgeError) as caught:
            callers.dispatch(model="web-flow-image-edit", params=params, **common)
        assert friendly(caught.value) == "无法确认生成数量，已停止"
        assert "web_sent" not in params
        assert submissions == ["/submitted?count=1&refs=1&kind=image", "/submitted?count=1&refs=3&kind=video"]


@pytest.mark.parametrize("count", [[], ["每次生成数量"], ["1", "2"]])
def test_unknown_quantity_never_changes_controls(count):
    driver = sites.driver_for(sites.get_site("google_flow"))
    page = MagicMock()
    page.read_matches.return_value = count
    with pytest.raises(WebBridgeError, match="web_output_count_unknown"):
        driver.single_output(page)
    page.click.assert_not_called()
    page.select_value.assert_not_called()
