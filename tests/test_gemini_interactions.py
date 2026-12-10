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


@pytest.mark.parametrize("resolution,mapped,rate", [
    (None, "2K", 0.0504), ("auto", "2K", 0.0504), ("1.5K", "2K", 0.0504),
    ("2K", "2K", 0.0504), ("1K", "1K", 0.0336), ("4K", "4K", 0.113),
])
def test_nb3_layer_request_and_settlement(monkeypatch, tmp_path, resolution, mapped, rate):
    from PIL import Image
    from io import BytesIO
    from character_workflow.lib.generation_pricing import estimate_cost_cny

    model = "gemini-nano-banana-3"
    url = "https://generativelanguage.googleapis.com"
    configure(url, model)
    assert estimate_cost_cny(kind="image", base_url=url, protocol="gemini-interactions", model_id=model,
                             layer_decomposition=True, resolution=mapped) is None
    src = tmp_path / "source.png"
    Image.new("RGB", (159, 90)).save(src)
    empty = BytesIO()
    Image.new("RGBA", (159, 90)).save(empty, "PNG")
    payload = response("image", src.read_bytes())
    blocks = payload["steps"][0]["content"]
    blocks.extend([{"type": "image", "data": base64.b64encode(empty.getvalue()).decode()}, blocks[-1]])
    post = mock_interaction(monkeypatch, payload)
    params = {"size": resolution, "background": "transparent",
              "layer_decomposition": True, "reference_images": [str(src)]}
    saved = []
    paths = dispatch(alias="google", model=model, prompt="separate the flower", params=params, output_dir=tmp_path,
                     on_params_changed=lambda: saved.append(dict(params)))
    post.assert_called_once()
    call = post.call_args.kwargs
    assert call["timeout"] == (gemini.net_env.DEFAULT_TIMEOUT[0], 600.0)
    body = call["json"]
    assert body["response_format"] == {"type": "image", "aspect_ratio": "16:9", "image_size": mapped,
                                       "mime_type": "image/png"}
    assert body["generation_config"] == {"thinking_level": "high"}
    assert body["input"][0]["text"].startswith("separate the flower")
    assert saved[-1]["actual_cost_cny"] == pytest.approx(rate * 7 * 3)
    assert saved[-1]["actual_n"] == len(paths) == 2
    assert saved[-1]["layer_decomposition_result"]["usage"]["generated_images"] == 3


def test_nb3_layer_explicit_ratio_and_thinking_level_preserve_output_aspect(monkeypatch, tmp_path):
    from PIL import Image
    from io import BytesIO

    model = "gemini-nano-banana-3"
    configure("https://generativelanguage.googleapis.com", model)
    src = tmp_path / "source.png"
    Image.new("RGB", (160, 90)).save(src)
    out_bg = BytesIO()
    Image.new("RGB", (90, 160), "blue").save(out_bg, "PNG")
    out_fg = BytesIO()
    fg_img = Image.new("RGBA", (90, 160), (0, 0, 0, 0))
    fg_img.paste((255, 0, 0, 255), (10, 20, 50, 80))
    fg_img.save(out_fg, "PNG")
    payload = response("image", out_bg.getvalue())
    payload["steps"][0]["content"].append({"type": "image", "data": base64.b64encode(out_fg.getvalue()).decode()})
    post = mock_interaction(monkeypatch, payload)
    params = {"size": "4K", "ratio": "9:16", "thinking_level": "minimal",
              "layer_decomposition": True, "reference_images": [str(src)]}
    paths = dispatch(alias="google", model=model, prompt="", params=params, output_dir=tmp_path)
    body = post.call_args.kwargs["json"]
    assert body["response_format"]["aspect_ratio"] == "9:16"
    assert body["response_format"]["image_size"] == "4K"
    assert body["generation_config"] == {"thinking_level": "minimal"}
    assert Image.open(paths[0]).size == (90, 160)


@pytest.mark.parametrize("edge,target,accepted", [(1024, "2K", True), (1024, "8K", False), (2048, "8K", True)])
def test_nb3_native_upscale_request(monkeypatch, tmp_path, edge, target, accepted):
    from PIL import Image
    model = "gemini-nano-banana-3"
    configure("https://generativelanguage.googleapis.com", model)
    post = mock_interaction(monkeypatch, response("image", png_bytes()))
    src = tmp_path / "source.png"
    Image.new("RGB", (edge, edge)).save(src)
    params = {"image_task": "upscale", "resolution": target, "reference_images": [str(src)],
              "thinking_level": "high", "background": "transparent", "ratio": "1:1"}
    options = dict(alias="google", model=model, prompt="ignored", params=params, output_dir=tmp_path)
    if not accepted:
        with pytest.raises(ValueError, match="需要 2K"):
            dispatch(**options)
        post.assert_not_called()
        return
    assert dispatch(**options) == [str(tmp_path / "v1.png")]
    post.assert_called_once()
    assert post.call_args.kwargs["json"] == {
        "model": model, "generation_config": {"image_config": {"task": "upscale"}},
        "response_format": {"type": "image", "image_size": target, "mime_type": "image/png"},
        "input": [{"type": "image", "mime_type": "image/png", "data": base64.b64encode(src.read_bytes()).decode()}],
    }
    assert post.call_args.kwargs["timeout"] == (gemini.net_env.DEFAULT_TIMEOUT[0], 600.0)
    assert params["actual_n"] == 1


@pytest.mark.parametrize("task,model,refs,target,message", [
    ({"image_task": "upscale"}, "gemini-3.1-flash-image", 1, "4K", "Nano Banana 3"),
    ({"layer_decomposition": True}, "gemini-3.1-flash-image", 1, "2K", "Nano Banana 3"),
    ({"image_task": "upscale"}, "gemini-nano-banana-3", 1, "1K", "只支持"),
    ({"image_task": "upscale"}, "gemini-nano-banana-3", 1, "2K", "宽高比"),
    ({"layer_decomposition": True}, "gemini-nano-banana-3", 0, "2K", "一张原图"),
    ({"image_task": "upscale"}, "gemini-nano-banana-3", 2, "4K", "一张原图"),
])
def test_nb3_canvas_task_input_validation_before_submission(monkeypatch, tmp_path, task, model, refs, target, message):
    from PIL import Image
    configure("https://generativelanguage.googleapis.com", model)
    post = mock_interaction(monkeypatch, {})
    src = tmp_path / "source.png"
    Image.new("RGB", (200, 20)).save(src)
    with pytest.raises(ValueError, match=message):
        dispatch(alias="google", model=model, prompt="", output_dir=tmp_path,
                 params={**task, "reference_images": [str(src)] * refs, "resolution": target})
    post.assert_not_called()


def test_persisted_models_prefix_backfills_protocol_dispatches_and_prices(monkeypatch, tmp_path):
    from character_workflow.lib.generation_pricing import estimate_submission
    from character_workflow.lib.image_size_catalog import gemini_image_options, gemini_reference_limit

    keys.add_key(keys.KeySpec(
        alias="google-legacy", provider="custom",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        access_key="test", created_at="2026-12-09",
        models=[
            keys.ModelSpec(name="models/gemini-nano-banana-3", id="models/gemini-nano-banana-3",
                           modality="image", protocol=None),
            keys.ModelSpec(name="models/gemini-omni-1.2-flash", id="models/gemini-omni-1.2-flash",
                           modality="video", protocol=None),
        ],
    ))
    loaded = keys.find_by_alias("google-legacy")
    assert loaded is not None
    assert loaded.models[0].protocol == "gemini-interactions"
    assert loaded.models[1].protocol == "gemini-omni"
    assert "8K" in gemini_image_options("models/gemini-nano-banana-3")["resolutions"]
    assert gemini_reference_limit("models/gemini-nano-banana-3") == 14
    assert estimate_submission(loaded, "models/gemini-nano-banana-3", "image", {"resolution": "2K"}) is not None

    post = mock_interaction(monkeypatch, response("image", png_bytes()))
    outputs = dispatch(
        alias="google-legacy", model="models/gemini-nano-banana-3", prompt="bird",
        params={"ratio": "4:3", "resolution": "2K", "background": "transparent", "thinking_level": "high"},
        output_dir=tmp_path,
    )
    assert len(outputs) == 1
    body = post.call_args.kwargs["json"]
    assert body["model"] == "gemini-nano-banana-3"
    assert body["response_format"]["background"] == "transparent"
    assert body["generation_config"] == {"thinking_level": "high"}


def test_google_openai_models_preview_strips_models_prefix_and_sets_protocols(monkeypatch):
    from viewer_server.routes import _ModelsPreviewPayload, keys_models_preview

    fake_body = {
        "data": [
            {"id": "models/gemini-nano-banana-3"},
            {"id": "models/gemini-3.8-flash"},
            {"id": "models/gemini-omni-1.2-flash"},
        ],
    }
    monkeypatch.setattr("viewer_server.routes._fetch_model_body", lambda *_a, **_kw: fake_body)
    res = keys_models_preview(_ModelsPreviewPayload(
        provider="custom",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        access_key="test",
    ))
    by_id = {m["id"]: m for m in res["models"]}
    assert set(by_id) == {"gemini-nano-banana-3", "gemini-3.8-flash", "gemini-omni-1.2-flash"}
    assert by_id["gemini-nano-banana-3"]["protocol"] == "gemini-interactions"
    assert by_id["gemini-nano-banana-3"]["modality"] == "image"
    assert by_id["gemini-omni-1.2-flash"]["protocol"] == "gemini-omni"
    assert by_id["gemini-omni-1.2-flash"]["modality"] == "video"


def test_nb3_layer_decomposition_via_tuzi_generate_content(monkeypatch, tmp_path):
    from PIL import Image
    from io import BytesIO

    keys.add_key(keys.KeySpec(
        alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
        access_key="tuzi-secret", created_at="2026-12-10",
        models=[keys.ModelSpec(name="Nano Banana 3", id="nano-banana-3", modality="image", protocol=None)],
    ))
    src = tmp_path / "source.png"
    Image.new("RGB", (159, 90), "blue").save(src)
    fg = Image.new("RGBA", (159, 90), (0, 0, 0, 0))
    fg.paste((255, 0, 0, 255), (20, 10, 60, 50))
    fg_buf = BytesIO()
    fg.save(fg_buf, "PNG")
    thought_img = base64.b64encode(src.read_bytes()).decode("ascii")
    bg_b64 = base64.b64encode(src.read_bytes()).decode("ascii")
    fg_b64 = base64.b64encode(fg_buf.getvalue()).decode("ascii")
    post = mock_interaction(monkeypatch, {
        "candidates": [{
            "content": {"parts": [
                {"thoughtSignature": "sig-0"},
                {"thought": True, "inlineData": {"mimeType": "image/png", "data": thought_img}},
                {"inlineData": {"mimeType": "image/jpeg", "data": bg_b64}},
                {"inlineData": {"mimeType": "image/png", "data": fg_b64}},
            ]},
            "finishReason": "STOP",
        }],
    })
    params = {"size": "auto", "layer_decomposition": True, "reference_images": [str(src)]}
    saved = []
    paths = dispatch(
        alias="Tuzi", model="nano-banana-3", prompt="split foreground", params=params,
        output_dir=tmp_path, on_params_changed=lambda: saved.append(dict(params)),
    )
    post.assert_called_once()
    assert post.call_args.args[0] == "https://api.tu-zi.com/v1beta/models/gemini-nano-banana-3:generateContent"
    call = post.call_args.kwargs
    assert call["headers"] == {"Authorization": "Bearer tuzi-secret"}
    assert call["timeout"] == (gemini.net_env.DEFAULT_TIMEOUT[0], 600.0)
    assert call["json"]["generationConfig"] == {
        "responseModalities": ["TEXT", "IMAGE"],
        "imageConfig": {"aspectRatio": "16:9", "imageSize": "2K"},
        "thinkingConfig": {"thinkingLevel": "HIGH"},
    }
    assert call["json"]["contents"][0]["parts"][0]["text"].startswith("split foreground")
    assert len(paths) == 2
    assert saved[-1]["actual_n"] == 2
    assert saved[-1]["layer_decomposition_result"]["usage"]["generated_images"] == 2
    assert "actual_cost_cny" not in saved[-1]


def test_nb3_layer_decomposition_via_custom_relay_uses_goog_key_and_404_message(monkeypatch, tmp_path):
    from unittest.mock import Mock
    from PIL import Image

    keys.add_key(keys.KeySpec(
        alias="MyRelay", provider="custom", base_url="https://relay.example/v1",
        access_key="relay-secret", created_at="2026-12-10",
        models=[keys.ModelSpec(name="Nano Banana 3", id="gemini-nano-banana-3", modality="image", protocol=None)],
    ))
    src = tmp_path / "source.png"
    Image.new("RGB", (64, 64), "green").save(src)
    reply = Mock(status_code=404, ok=False, headers={})
    reply.json.return_value = {"error": {"message": "not found"}}
    post = Mock(return_value=reply)
    monkeypatch.setattr(requests, "post", post)
    with pytest.raises(ValueError, match="generateContent.*404"):
        dispatch(
            alias="MyRelay", model="gemini-nano-banana-3", prompt="",
            params={"size": "1K", "layer_decomposition": True, "reference_images": [str(src)]},
            output_dir=tmp_path,
        )
    assert post.call_args.args[0] == "https://relay.example/v1beta/models/gemini-nano-banana-3:generateContent"
    assert post.call_args.kwargs["headers"] == {"x-goog-api-key": "relay-secret"}


def test_tuzi_nb3_layer_decomposition_supports_4k_ratio_and_thinking_level(monkeypatch, tmp_path):
    from PIL import Image
    from io import BytesIO

    keys.add_key(keys.KeySpec(
        alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
        access_key="tuzi-secret", created_at="2026-12-10",
        models=[keys.ModelSpec(name="Nano Banana 3", id="gemini-nano-banana-3", modality="image", protocol=None)],
    ))
    src = tmp_path / "source.png"
    Image.new("RGB", (160, 90), "blue").save(src)
    out_bg = BytesIO()
    Image.new("RGB", (90, 160), "blue").save(out_bg, "PNG")
    out_fg = BytesIO()
    fg = Image.new("RGBA", (90, 160), (0, 0, 0, 0))
    fg.paste((255, 0, 0, 255), (10, 10, 40, 60))
    fg.save(out_fg, "PNG")
    post = mock_interaction(monkeypatch, {
        "candidates": [{"content": {"parts": [
            {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(out_bg.getvalue()).decode("ascii")}},
            {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(out_fg.getvalue()).decode("ascii")}},
        ]}}],
    })
    params = {"size": "4K", "ratio": "9:16", "thinking_level": "medium",
              "layer_decomposition": True, "reference_images": [str(src)]}
    paths = dispatch(alias="Tuzi", model="gemini-nano-banana-3", prompt="", params=params, output_dir=tmp_path)
    assert post.call_args.kwargs["json"]["generationConfig"] == {
        "responseModalities": ["TEXT", "IMAGE"],
        "imageConfig": {"aspectRatio": "9:16", "imageSize": "4K"},
        "thinkingConfig": {"thinkingLevel": "MEDIUM"},
    }
    assert Image.open(paths[0]).size == (90, 160)


def test_tuzi_nb3_regular_image_uses_native_generate_content(monkeypatch, tmp_path):
    from PIL import Image

    keys.add_key(keys.KeySpec(
        alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
        access_key="tuzi-secret", created_at="2026-12-10",
        models=[keys.ModelSpec(name="Nano Banana 3", id="nano-banana-3", modality="image", protocol=None)],
    ))
    ref = tmp_path / "ref.png"
    Image.new("RGB", (64, 64), "red").save(ref)
    b64 = base64.b64encode(png_bytes()).decode("ascii")
    post = mock_interaction(monkeypatch, {
        "candidates": [{"content": {"parts": [
            {"thought": True, "inlineData": {"mimeType": "image/png", "data": b64}},
            {"inlineData": {"mimeType": "image/png", "data": b64}},
        ]}}],
    })
    params = {
        "size_mode": "ratio", "ratio": "8:1", "resolution": "8K",
        "background": "transparent", "thinking_level": "high",
        "reference_images": [str(ref)],
    }
    paths = dispatch(alias="Tuzi", model="nano-banana-3", prompt="panoramic banner",
                     params=params, n=2, output_dir=tmp_path / "out")
    assert len(paths) == 2 and post.call_count == 2
    assert post.call_args.args[0] == "https://api.tu-zi.com/v1beta/models/gemini-nano-banana-3:generateContent"
    call = post.call_args.kwargs
    assert call["headers"] == {"Authorization": "Bearer tuzi-secret"}
    assert call["timeout"] == (gemini.net_env.DEFAULT_TIMEOUT[0], 600.0)
    assert call["json"]["generationConfig"] == {
        "responseModalities": ["TEXT", "IMAGE"],
        "imageConfig": {"aspectRatio": "8:1", "imageSize": "8K", "background": "TRANSPARENT"},
        "thinkingConfig": {"thinkingLevel": "HIGH"},
    }
    assert call["json"]["contents"][0]["parts"][0] == {"text": "panoramic banner"}
    assert "inlineData" in call["json"]["contents"][0]["parts"][1]
    assert params["actual_n"] == 2

    # Defaults stay 1K without thinkingConfig or background; legacy quality still maps cleanly.
    post.reset_mock()
    dispatch(alias="Tuzi", model="nano-banana-3", prompt="default", params={}, n=1, output_dir=tmp_path / "def")
    assert post.call_args.kwargs["json"]["generationConfig"] == {
        "responseModalities": ["TEXT", "IMAGE"],
        "imageConfig": {"aspectRatio": "1:1", "imageSize": "1K"},
    }
    post.reset_mock()
    dispatch(alias="Tuzi", model="nano-banana-3", prompt="legacy", params={"quality": "high"}, n=1,
             output_dir=tmp_path / "legacy")
    assert post.call_args.kwargs["json"]["generationConfig"]["imageConfig"]["imageSize"] == "4K"
