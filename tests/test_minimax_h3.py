from pathlib import Path

import pytest
import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch
from character_workflow.lib.callers.image_registry import PartialImageBatch
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, png_bytes


IMAGE = "MiniMax-H3-Image"
VIDEO = "MiniMax-H3"


def configure(api, model=IMAGE, protocol="minimax-image", modality="image"):
    keys.add_key(keys.KeySpec(alias="mm", provider="custom", base_url=api.url + "/v1",
                              access_key="fixture", created_at="2026-12-07",
                              models=[keys.ModelSpec(id=model, name=model, modality=modality,
                                                     protocol=protocol, input_modalities=["text", "image"])]))


@pytest.mark.parametrize("editing", [False, True])
def test_minimax_image_request_and_download(tmp_path, editing):
    import base64
    data = png_bytes()
    source = tmp_path / "source.png"
    source.write_bytes(data)
    path = "/v1/images/edits" if editing else "/v1/images/generations"
    with FakeVendor() as api:
        configure(api)
        api.on("POST", path, {"data": [{"url": api.url + "/result.jpg"}] * 2})
        api.on("GET", "/result.jpg", data)
        paths = dispatch(prompt="sea", model=IMAGE, alias="mm", n=2, output_dir=tmp_path,
                         params={"ratio": "3:2", "resolution": "1K",
                                 "reference_images": [str(source)] if editing else []})
        [post] = api.calls("POST")
        assert post.path == path and post.json() == {
            "model": IMAGE, "prompt": "sea", "n": 2, "aspect_ratio": "3:2", "area": "1K",
            "aigc_watermark": False, "response_format": "url", "output_format": "jpeg",
            **({"images": [{"image_url": "data:image/png;base64," + base64.b64encode(data).decode()}]}
               if editing else {"disable_prompt_enhanced": True})}
        assert len(paths) == 2
        assert all(Path(p).suffix == ".png" and Path(p).read_bytes() == data for p in paths)
        assert all("Authorization" not in r.headers for r in api.calls("GET"))


@pytest.mark.parametrize(("status", "expected"), [(200, ValueError), (400, ValueError), (503, SubmissionUnconfirmed)])
def test_minimax_refusal_or_unconfirmed(tmp_path, status, expected):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", (status, {"base_resp": {"status_code": 1008, "status_msg": "余额不足"}}))
        with pytest.raises(expected, match="余额不足" if status < 500 else None):
            dispatch(prompt="sea", model=IMAGE, alias="mm", output_dir=tmp_path)
        assert len(api.received) == 1


def test_minimax_partial_response_keeps_later_success(tmp_path):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", {"data": [{"error": {"message": "failed"}}, {"url": api.url + "/ok"}]})
        api.on("GET", "/ok", png_bytes())
        with pytest.raises(PartialImageBatch) as caught:
            dispatch(prompt="sea", model=IMAGE, alias="mm", n=2, output_dir=tmp_path)
        assert Path(caught.value.paths[0]).name == "v2.png"


def test_minimax_image_timeout_is_one_post(tmp_path, monkeypatch):
    with FakeVendor() as api:
        configure(api)
        sent = []
        def timeout(url, **kwargs):
            sent.append(url)
            raise requests.ReadTimeout()
        monkeypatch.setattr(requests, "post", timeout)
        with pytest.raises(SubmissionUnconfirmed):
            dispatch(prompt="sea", model=IMAGE, alias="mm", output_dir=tmp_path)
        assert sent == [api.url + "/v1/images/generations"]
