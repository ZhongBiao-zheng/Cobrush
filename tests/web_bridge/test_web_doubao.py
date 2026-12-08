from pathlib import Path

import pytest

from character_workflow.lib import callers
from character_workflow.lib.web_bridge import accounts
from character_workflow.lib.web_bridge.errors import WebBridgeError, friendly
from .fake_site import PNG
from .site_harness import local_site


@pytest.mark.real_browser
def test_doubao_chat_group_and_region(monkeypatch, tmp_path):
    with local_site(monkeypatch, "doubao") as (site, _):
        ref = tmp_path / "ref.png"
        ref.write_bytes(PNG)
        args = dict(alias=site.site, prompt="测试", params={"reference_images": [str(ref)]})
        assert callers.dispatch_text(model="web-doubao-chat", **args) == ["附件已就绪"]
        files = callers.dispatch(model="web-doubao-image", output_dir=tmp_path, **args)
        assert [Path(f).read_bytes() for f in files] == [PNG + f"/final-{i}.png".encode() for i in range(4)]
        with accounts.visit(site) as page:
            page.goto(site.home_url + "security/doubao-region-ban?source=1")
            with pytest.raises(WebBridgeError) as caught:
                page.guard()
            assert caught.value.code == "web_region_login_required"
            assert friendly(caught.value) == "当前地区需登录后使用"


@pytest.mark.real_browser
def test_doubao_video_and_risk_during_generation(monkeypatch, tmp_path):
    with local_site(monkeypatch, "doubao") as (site, _):
        args = dict(alias=site.site, model="web-doubao-video", prompt="测试", output_dir=tmp_path)
        files = callers.dispatch_video(**args)
        assert len(files) == 1 and Path(files[0]).suffix == ".mp4"
        assert Path(files[0]).read_bytes()[4:8] == b"ftyp"
        with accounts.visit(site) as page:
            page.eval("sessionStorage.setItem('injectRisk','true')")
        with pytest.raises(WebBridgeError) as caught:
            callers.dispatch_video(**args)
        assert caught.value.code == "web_risk"
