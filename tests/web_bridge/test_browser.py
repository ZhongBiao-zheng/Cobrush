import json
from pathlib import Path
import sys
import time

import pytest

from .fake_site import CHUNKS, PNG, VIDEO


@pytest.mark.real_browser
def test_minimized_controls(real_page, tmp_path):
    page, _, owned = real_page
    wid = page.client.send("Browser.getWindowForTarget", {"targetId": page.target_id})["windowId"]
    def bounds():
        return page.client.send("Browser.getWindowBounds", {"windowId": wid})["bounds"]["windowState"]
    assert page.wait_until(lambda: bounds() == "minimized", timeout=4)
    prompt = [{"role": "textbox", "names": ["Missing", "输入"]}]
    page.fill(prompt, "第一行\n第二行")
    assert page.eval("document.querySelector('textarea').value") == "第一行\n第二行"
    editor = [{"label": "多行"}]
    page.fill(editor, "甲\n乙", multiline="shift_enter")
    page.press_enter()
    assert page.attr_of(editor, "data-sent") == "1"
    page.click([{"css": "[data-missing]"}, {"role": "button", "name_contains": "内部"}])
    assert page.eval("document.body.dataset.shadow") == "yes"
    files = [tmp_path / "one.png", tmp_path / "two.png"]
    for p in files:
        p.write_bytes(PNG)
    page.upload(files, input_rule=[{"css": "#files"}])
    assert page.text_of([{"css": "#uploaded"}]) == "one.png,two.png"
    page.upload(files[1:], trigger_rule=[{"role": "button", "name": "上传文件"}])
    assert page.text_of([{"css": "#uploaded"}]) == "two.png"
    assert page.locate([{"role": "button", "name": "Child"}]).session != page.session
    page.bring_to_front()
    assert bounds() == "normal"
    assert owned.process.poll() is None
    # The mounted profile is reused only by the process that launched it.
    from character_workflow.lib.web_bridge.launcher import launch
    assert launch(Path(sys.executable), owned.profile_dir, start_url="about:blank") is owned


@pytest.mark.real_browser
def test_minimized_stream_and_downloads(real_page, tmp_path):
    page, (home, cross, ws), _ = real_page
    page.fill([{"placeholder": "输入"}], "测试")
    with page.capture("/api/chat") as captured:
        page.click([{"role": "button", "name": "发送"}])
        assert captured.wait_response()[0] == 200
        chunks = []
        captured.stream(lambda data: chunks.append((time.monotonic(), data)))
        assert b"".join(data for _, data in chunks) == b"".join(CHUNKS)
        assert len(chunks) >= 2 and chunks[-1][0] - chunks[0][0] > .15
        assert captured.body() == b"".join(CHUNKS)
    with page.capture("/frames", include_ws=True) as captured:
        page.eval("void (window.testSocket = new WebSocket(" + json.dumps(ws) + "))")
        frames = []
        captured.ws_frames(frames.append, timeout=4)
        assert frames == ["first", "second"]
    blob = page.eval("URL.createObjectURL(new Blob(['result']))")
    for url, data in [(home + "/pixel.png", PNG), (blob, b"result"),
                      (cross + "/attachment", PNG), (home + "/large.mp4", VIDEO)]:
        assert page.download(url, tmp_path / "downloads", timeout=12).read_bytes() == data
