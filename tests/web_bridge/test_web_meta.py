from pathlib import Path
from threading import Thread

import pytest
from websockets.sync.server import serve

from character_workflow.lib import callers
from character_workflow.lib.web_bridge import accounts, sites
from character_workflow.lib.web_bridge.errors import WebBridgeError
from .fake_site import PNG
from .site_harness import driver_page, local_site


def test_meta_video_stays_out_of_catalog():
    site = sites.get_site("meta")
    assert "video" not in site.capabilities
    assert all(m.modality != "video" for m in site.models)


@pytest.mark.real_browser
def test_meta_websocket_page_media_and_region(monkeypatch, tmp_path):
    def reply(ws):
        ws.send("本机")
        ws.send("回复")

    with serve(reply, "127.0.0.1", 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            ws = f"ws://127.0.0.1:{server.socket.getsockname()[1]}/reply"
            with local_site(monkeypatch, "meta", ws_url=ws) as (site, _):
                assert callers.dispatch_text(alias="meta", model="web-meta-chat", prompt="测试") == ["本机回复"]
                ref = tmp_path / "ref.png"
                ref.write_bytes(PNG)
                files = callers.dispatch(alias="meta", model="web-meta-image", prompt="测试", output_dir=tmp_path,
                                         params={"reference_images": [str(ref)]})
                assert len(files) == 4 and Path(files[-1]).read_bytes() == PNG + b"/final-3.png"
                with driver_page(site, "web-meta-image") as (driver, page):
                    page.goto(site.home_url + "video")
                    assert driver.video(page, "测试", [], None)[4:8] == b"ftyp"
                with accounts.visit(site) as page:
                    page.goto(site.home_url + "refusal")
                    with pytest.raises(WebBridgeError) as caught:
                        page.guard()
                    assert caught.value.code == "web_region_unavailable"
        finally:
            server.shutdown()
            thread.join(3)
