import base64
from pathlib import Path

import pytest
import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor, png_bytes


IMAGE = "agnes-image-2.5-flash"


def configure(server, model=IMAGE, protocol="agnes-image", modality="image"):
    keys.add_key(keys.KeySpec(alias="agnes", provider="custom", base_url=server.url + "/v1",
                              access_key="fixture", created_at="2026-12-07",
                              models=[keys.ModelSpec(id=model, name=model, modality=modality,
                                                     protocol=protocol)]))


@pytest.mark.parametrize("edited", [False, True])
@pytest.mark.parametrize("inline", [False, True])
def test_agnes_image_body_and_output(tmp_path, inline, edited):
    with FakeVendor() as api:
        configure(api)
        data = png_bytes()
        encoded = base64.b64encode(data).decode()
        source = tmp_path / "reference.png"
        source.write_bytes(data)
        path = "/v1/images/generations"
        api.on("POST", path, {"data": [{"b64_json": encoded} if inline else {"url": api.url + "/output.jpg"}]})
        api.on("GET", "/output.jpg", data)
        outputs = dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path,
                           params={"reference_images": [str(source)]} if edited else {})
        assert Path(outputs[0]).suffix == ".png" and Path(outputs[0]).read_bytes() == data
        expected = {"model": IMAGE, "prompt": "draw", "size": "1K", "ratio": "1:1",
                    "extra_body": {"response_format": "b64_json"}}
        if edited:
            expected["image"] = ["data:image/png;base64," + encoded]
        post, = api.calls("POST")
        assert post.path == path and post.json() == expected
        assert post.headers["Authorization"] == "Bearer fixture"
        assert all("Authorization" not in r.headers for r in api.calls("GET"))


def test_agnes_rejects_invalid_size_before_post(tmp_path):
    with FakeVendor() as api:
        configure(api)
        with pytest.raises(ValueError, match="分辨率"):
            dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path,
                     params={"resolution": "8K"})
        assert not api.received


@pytest.mark.parametrize(("status", "error"), [(400, ValueError), (500, SubmissionUnconfirmed)])
def test_agnes_image_submission_failure(tmp_path, status, error):
    with FakeVendor() as api:
        configure(api)
        api.on("POST", "/v1/images/generations", (status, {}))
        with pytest.raises(error):
            dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path)
        assert len(api.received) == 1


def test_agnes_timeout_never_reposts(monkeypatch, tmp_path):
    calls = []
    def timeout(*args, **kwargs):
        calls.append(args)
        raise requests.ReadTimeout()
    with FakeVendor() as api:
        configure(api)
        monkeypatch.setattr(requests, "post", timeout)
        with pytest.raises(SubmissionUnconfirmed):
            dispatch(alias="agnes", model=IMAGE, prompt="draw", output_dir=tmp_path)
    assert len(calls) == 1
