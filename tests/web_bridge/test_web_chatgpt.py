import pytest

from character_workflow.lib.callers import web_account
from .fake_site import PNG
from .site_harness import local_site


@pytest.mark.real_browser
def test_chatgpt_conversation_and_original_image(monkeypatch, tmp_path):
    with local_site(monkeypatch, "chatgpt") as (site, _):
        params = {}
        common = dict(alias=site.site, prompt="离线测试", params=params)
        assert web_account.generate(model=site.models[0].id, **common) == ["本机回复"]
        paths = web_account.render(model=site.models[1].id, output_dir=tmp_path, **common)
        assert len(paths) == 1 and (tmp_path / "web-1.png").read_bytes() == PNG + b"/final-0.png"
        assert params["web_sent"]
