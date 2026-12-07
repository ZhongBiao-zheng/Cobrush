import base64
from pathlib import Path

import pytest
import requests

from character_workflow.lib import keys, outbound_guard
from character_workflow.lib.callers import dispatch
from character_workflow.lib.callers.dashscope import api_root
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, png_bytes


MODEL = "qwen-image-3.0"
ENDPOINT = "/api/v1/services/aigc/multimodal-generation/generation"


def configure(url, model=MODEL, modality="image", protocol="dashscope-image"):
    keys.add_key(keys.KeySpec(
        alias="百炼", provider="custom", access_key="test", base_url=url + "/compatible-mode/v1",
        created_at="2026-12-07", models=[keys.ModelSpec(
            name=model, id=model, modality=modality, protocol=protocol,
        )],
    ))


@pytest.mark.parametrize("host", ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"])
@pytest.mark.parametrize("suffix", ["", "/compatible-mode/v1/", "/api/v1"])
def test_region_root(host, suffix):
    assert api_root(f"https://{host}{suffix}") == f"https://{host}"


def test_reference_and_explicit_parameters(tmp_path, monkeypatch):
    data = png_bytes()
    refs = [tmp_path / "1.png", tmp_path / "2.png"]
    for file in refs:
        file.write_bytes(data)
    urls = ["https://cdn.example/a.jpg", "https://cdn.example/b.jpg"]
    calls = []
    def download(url, *, max_bytes):
        assert max_bytes > 0
        calls.append(url)
        return data
    monkeypatch.setattr(outbound_guard, "fetch", download)
    with FakeVendor() as vendor:
        configure(vendor.url)
        vendor.on("POST", ENDPOINT, {"output": {"choices": [{"message": {
            "content": [{"image": url} for url in urls]}}]}})
        result = dispatch(alias="百炼", model=MODEL, prompt="draw", size="1024x1024", n=2,
                          output_dir=tmp_path, params={"reference_images": refs, "seed": 0,
                                                       "negative_prompt": "text"})
        [request] = vendor.received
        reference = {"image": "data:image/png;base64," + base64.b64encode(data).decode()}
        assert request.json() == {"model": MODEL, "input": {"messages": [
            {"role": "user", "content": [reference, reference, {"text": "draw"}]}]},
            "parameters": {"size": "1024*1024", "watermark": False, "prompt_extend": False,
                           "seed": 0, "negative_prompt": "text", "n": 2}}
        assert calls == urls and [Path(p).suffix for p in result] == [".png", ".png"]
        assert request.headers["Authorization"] == "Bearer test"


@pytest.mark.parametrize(("status", "error"), [(403, ValueError), (502, SubmissionUnconfirmed)])
def test_http_outcomes(tmp_path, status, error):
    with FakeVendor() as vendor:
        configure(vendor.url)
        vendor.on("POST", ENDPOINT, (status, {}))
        with pytest.raises(error):
            dispatch(alias="百炼", model=MODEL, prompt="draw", output_dir=tmp_path)
        assert len(vendor.received) == 1


@pytest.mark.parametrize(("model", "options"), [
    ("wan2.7-image", {"n": 1, "watermark": False, "enable_sequential": False, "thinking_mode": False}),
    ("wan2.6-t2i", {"n": 1, "watermark": False, "prompt_extend": False}),
    ("z-image-turbo", {"prompt_extend": False}),
])
def test_model_parameters(model, options, monkeypatch, tmp_path):
    monkeypatch.setattr(outbound_guard, "fetch", lambda *_args, **_kw: png_bytes())
    with FakeVendor() as vendor:
        configure(vendor.url, model=model)
        vendor.on("POST", ENDPOINT, {"output": {"choices": [{"message": {"content": [{"image": "https://cdn.example/a"}]}}]}})
        dispatch(alias="百炼", model=model, prompt="draw", output_dir=tmp_path)
        assert vendor.received[0].json()["parameters"] == {"size": "1280*1280" if model.startswith("wan") else "2048*2048", **options}
        max_count = 4 if model.startswith("wan") else 1
        with pytest.raises(ValueError, match="生成"):
            dispatch(alias="百炼", model=model, prompt="draw", n=max_count + 1, output_dir=tmp_path)
        if model in {"wan2.6-t2i", "z-image-turbo"}:
            with pytest.raises(ValueError, match="参考图"):
                dispatch(alias="百炼", model=model, prompt="draw", params={"reference_images": ["unused"]}, output_dir=tmp_path)
        assert len(vendor.received) == 1


def test_count_and_uncertain_timeout(tmp_path, monkeypatch):
    configure("http://127.0.0.1")
    calls = []
    def timeout(*args, **kwargs):
        calls.append(args)
        raise requests.ReadTimeout()
    monkeypatch.setattr(requests, "post", timeout)
    with pytest.raises(ValueError, match="6"):
        dispatch(alias="百炼", model=MODEL, prompt="draw", n=7, output_dir=tmp_path)
    with pytest.raises(SubmissionUnconfirmed):
        dispatch(alias="百炼", model=MODEL, prompt="draw", output_dir=tmp_path)
    assert len(calls) == 1
