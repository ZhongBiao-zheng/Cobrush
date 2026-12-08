from pathlib import Path

import pytest

from character_workflow.lib import callers
from .fake_site import PNG
from .site_harness import local_site


@pytest.mark.real_browser
def test_grok_waits_for_upload_and_saves_whole_group(monkeypatch, tmp_path):
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG)
    with local_site(monkeypatch, "grok") as (site, _):
        text = callers.dispatch_text(alias=site.site, model="web-grok-chat", prompt="测试",
                                     params={"reference_images": [str(ref)]})
        assert text == ["附件已就绪"]
        paths = callers.dispatch(alias=site.site, model="web-grok-image", prompt="测试", output_dir=tmp_path)
        assert [Path(path).read_bytes() for path in paths] == [PNG + f"/final-{i}.png".encode() for i in range(2)]
