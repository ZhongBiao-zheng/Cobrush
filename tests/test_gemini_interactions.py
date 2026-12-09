import base64

import pytest
import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch, gemini_interactions as gemini
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, png_bytes


def configure(url, model="gemini-3.1-flash-image", protocol="gemini-interactions", modality="image"):
    keys.add_key(keys.KeySpec(alias="google", provider="custom", base_url=url + "/v1beta/openai",
                              access_key="test", created_at="2026-12-07", models=[
                                  keys.ModelSpec(name=model, id=model, modality=modality, protocol=protocol)]))


def response(kind, content):
    return {"steps": [{"type": "model_output", "content": [{"type": "text", "text": "ok"},
            {"type": kind, "data": base64.b64encode(content).decode()}]}]}


def test_image_reference_request_and_attempts(tmp_path):
    model = "gemini-3.1-flash-image"
    paths = [tmp_path / "a.png", tmp_path / "b.png"]
    for f in paths:
        f.write_bytes(png_bytes())
    with FakeVendor() as server:
        configure(server.url)
        server.on("POST", "/v1beta/interactions", response("image", png_bytes()))
        params = {"resolution": "512", "ratio": "1:4", "reference_images": paths}
        outputs = dispatch(alias="google", model=model, prompt="draw", n=2, params=params, output_dir=tmp_path)
        first, second = server.calls()
        assert len(outputs) == 2 and first.json() == second.json()
        assert first.headers["x-goog-api-key"] == "test" and first.headers["Api-Revision"] == "2026-05-20"
        ref = {"type": "image", "mime_type": "image/png", "data": base64.b64encode(png_bytes()).decode()}
        assert first.json() == {"model": model, "input": [{"type": "text", "text": "draw"}, ref, ref],
                                "response_format": {"type": "image", "mime_type": "image/png",
                                                    "image_size": "0.5K", "aspect_ratio": "1:4"}}
        assert [r["attempt"] for r in params["video_submission_attempts"]] == [1, 2]


@pytest.mark.parametrize(("status", "error"), [(400, ValueError), (503, SubmissionUnconfirmed)])
def test_rejection_and_unknown_outcome(tmp_path, status, error):
    with FakeVendor() as server:
        configure(server.url)
        server.on("POST", "/v1beta/interactions", (status, {}))
        with pytest.raises(error):
            dispatch(alias="google", model="gemini-3.1-flash-image", prompt="draw", output_dir=tmp_path)
        assert len(server.received) == 1


def test_partial_image_batch_keeps_first_paid_output(tmp_path):
    from character_workflow.lib.callers.image_registry import PartialImageBatch
    with FakeVendor() as server:
        configure(server.url)
        server.on("POST", "/v1beta/interactions", response("image", png_bytes()), (503, {}))
        with pytest.raises(PartialImageBatch) as error:
            dispatch(alias="google", model="gemini-3.1-flash-image", prompt="draw", n=3, output_dir=tmp_path)
        assert error.value.paths == [str(tmp_path / "v1.png")]
        assert (tmp_path / "v1.png").read_bytes() == png_bytes()
        assert len(server.received) == 2


def test_first_and_last_frame_wire_order(tmp_path):
    from tests.fake_http_vendor import MP4
    with FakeVendor() as server:
        model = "gemini-omni-1.2-flash"
        configure(server.url, model, "gemini-omni", "video")
        server.on("POST", "/v1beta/interactions", response("video", MP4))
        paths = [tmp_path / "first.png", tmp_path / "last.png"]
        for i, path in enumerate(paths):
            path.write_bytes(png_bytes() + bytes([i]))
        gemini.render_video(alias="google", model=model, prompt="transition", output_dir=tmp_path,
                            params={"duration": 10, "frame_mode": "firstlast", "reference_images": paths})
        first, last, prompt = server.received[0].json()["input"]
        assert [base64.b64decode(b["data"]) for b in (first, last)] == [p.read_bytes() for p in paths]
        assert prompt["text"].endswith("transition")


def test_timeout_never_resubmits(monkeypatch, tmp_path):
    configure("http://127.0.0.1")
    calls = []
    def timeout(*args, **kwargs):
        calls.append(1)
        raise requests.ReadTimeout()
    monkeypatch.setattr(requests, "post", timeout)
    with pytest.raises(SubmissionUnconfirmed):
        gemini.render(alias="google", model="gemini-3.1-flash-image", prompt="draw", n=3, output_dir=tmp_path)
    assert calls == [1]


def test_omni_inline_video_and_frame_limits(tmp_path):
    from character_workflow.lib.callers import dispatch_video
    from tests.fake_http_vendor import MP4

    model = "gemini-omni-1.2-flash"
    with FakeVendor() as server:
        configure(server.url, model, "gemini-omni", "video")
        server.on("POST", "/v1beta/interactions", response("video", MP4))
        options = dict(alias="google", model=model, prompt="film", output_dir=tmp_path)
        with pytest.raises(ValueError, match="10 秒"):
            dispatch_video(**options, params={"frame_mode": "firstlast", "duration": 12,
                                              "reference_images": ["a", "b"]})
        assert dispatch_video(**options, params={"duration": 15}) == [str(tmp_path / "v1.mp4")]
        assert (tmp_path / "v1.mp4").read_bytes() == MP4
        assert len(server.received) == 1
        assert server.received[0].json()["response_format"] == {
            "type": "video", "aspect_ratio": "16:9", "duration": "15s", "resolution": "720p"}


def mock_interaction(monkeypatch, payload):
    from unittest.mock import Mock
    reply = Mock(status_code=200, ok=True, headers={})
    reply.json.return_value = payload
    post = Mock(return_value=reply)
    monkeypatch.setattr(requests, "post", post)
    return post


@pytest.mark.parametrize("requested", [1, 3])
def test_nb3_transparent_8k_high_and_three_images_from_one_response(monkeypatch, tmp_path, requested):
    from pathlib import Path
    model = "gemini-nano-banana-3"
    configure("https://generativelanguage.googleapis.com", model)
    images = [png_bytes(color) for color in ("red", "green", "blue")]
    blocks = [{"type": "image", "data": base64.b64encode(data).decode()} for data in images]
    post = mock_interaction(monkeypatch, {"steps": [
        {"type": "model_output", "content": blocks[:2]},
        {"type": "other", "content": blocks},
        {"type": "model_output", "content": blocks[2:]},
    ]})
    paths = dispatch(alias="google", model=model, prompt="layers", n=requested, output_dir=tmp_path,
                     params={"ratio": "8:1", "resolution": "8K", "background": "transparent",
                             "thinking_level": "high"})
    post.assert_called_once()
    call = post.call_args.kwargs
    assert call["json"]["response_format"] == {
        "type": "image", "mime_type": "image/png", "aspect_ratio": "8:1",
        "image_size": "8K", "background": "transparent",
    }
    assert call["json"]["generation_config"] == {"thinking_level": "high"}
    assert call["timeout"] == (gemini.net_env.DEFAULT_TIMEOUT[0], 600.0)
    assert [Path(path).read_bytes() for path in paths] == images


@pytest.mark.parametrize("size,mask_size,keep,message", [
    ((511, 1024), None, 0, "512"), ((2048, 2049), None, 0, "2048"),
    ((4097, 512), None, 0, "8:1"), ((512, 512), (256, 256), 0, "尺寸"),
    ((512, 512), (512, 512), 255, "像素"),
])
def test_nb3_hard_mask_rejected_before_post(monkeypatch, tmp_path, size, mask_size, keep, message):
    from PIL import Image
    model = "gemini-nano-banana-3"
    configure("https://generativelanguage.googleapis.com", model)
    post = mock_interaction(monkeypatch, {})
    src, mask = tmp_path / "source.png", tmp_path / "mask.png"
    Image.new("RGB", size).save(src)
    Image.new("L", mask_size or size, keep).save(mask)
    with pytest.raises(ValueError, match=message):
        dispatch(alias="google", model=model, prompt="change", output_dir=tmp_path,
                 params={"mask_image": str(mask), "reference_images": [str(src)]})
    with pytest.raises(ValueError, match="原图"):
        dispatch(alias="google", model=model, prompt="change", output_dir=tmp_path,
                 params={"mask_image": str(mask)})
    post.assert_not_called()
