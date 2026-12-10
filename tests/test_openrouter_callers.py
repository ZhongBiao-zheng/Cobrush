"""OpenRouter 图片 / 视频 caller 契约测试（mock HTTP，不真打 API）。"""
from __future__ import annotations

import base64
from pathlib import Path

import pytest

import requests

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch, openrouter_image, openrouter_video, video_poll
from character_workflow.lib.keys import KeySpec

_PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16


@pytest.fixture
def openrouter_key(tmp_path, monkeypatch):
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    (tmp_path / ".runtime").mkdir(parents=True, exist_ok=True)
    keys.add_key(
        KeySpec(
            alias="OpenRouter",
            provider="openrouter",
            base_url="https://openrouter.ai/api/v1",
            access_key="AK-openrouter",
            secret_key=None,
            capabilities=["portrait"],
            models=[],
            notes="",
            created_at="2026-08-06T00:00:00Z",
        )
    )
    return tmp_path


def test_image_payload_ratio_maps_to_aspect_ratio():
    payload = openrouter_image._image_payload(
        prompt="p", model="bytedance-seed/seedream-4.5", n=2,
        kwargs={"size": "16:9", "params": {"resolution": "2k"}},
    )
    assert payload["aspect_ratio"] == "16:9"
    assert payload["resolution"] == "2K"
    assert payload["n"] == 2
    assert "size" not in payload
    assert "quality" not in payload  # 非 gpt-image 族不发 quality


@pytest.mark.parametrize("ratio,resolution,expected", [
    ("1:1", "2K", "2048x2048"),
    ("16:9", "4K", "3840x2160"),
    ("9:16", "4K", "2160x3840"),
    ("1:1", "4K", "2880x2880"),
    ("4:3", "4K", "3312x2480"),
    ("3:4", "4K", "2480x3312"),
])
def test_sunburst_tiers_submit_pixels(openrouter_key, tmp_path, monkeypatch,
                                    ratio, resolution, expected):
    seen = []
    def post(url, api_key, payload, *, timeout):
        seen.append(payload)
        return {"data": [{"b64_json": base64.b64encode(_PNG).decode()}]}
    monkeypatch.setattr(openrouter_image, "_post_json", post)
    dispatch(prompt="p", model="openai/gpt-image-2.5-sunburst", alias="OpenRouter",
             output_dir=tmp_path / "out", params={"size_mode": "ratio", "size": ratio,
                 "ratio": ratio, "resolution": resolution, "quality": "low"})
    assert seen == [{"model": "openai/gpt-image-2.5-sunburst", "prompt": "p", "n": 1,
                     "size": expected, "quality": "low"}]


def test_sunburst_26_tiers_submit_pixels_too(openrouter_key, tmp_path, monkeypatch):
    """2.6 Sunburst 与 2.5 同一套尺寸规则：2K/4K 档同样翻成显式像素。"""
    seen = []
    def post(url, api_key, payload, *, timeout):
        seen.append(payload)
        return {"data": [{"b64_json": base64.b64encode(_PNG).decode()}]}
    monkeypatch.setattr(openrouter_image, "_post_json", post)
    dispatch(prompt="p", model="openai/gpt-image-2.6-sunburst", alias="OpenRouter",
             output_dir=tmp_path / "out", params={"size_mode": "ratio", "size": "16:9",
                 "ratio": "16:9", "resolution": "2K", "quality": "low",
                 "complexity": "low", "output_format": "gif"})
    assert seen == [{"model": "openai/gpt-image-2.6-sunburst", "prompt": "p", "n": 1,
                     "size": "2048x1152", "quality": "low"}]


def test_sunburst_default_auto_and_explicit_pixels_ignore_tiers():
    for params, expected in [
        ({"size": "16:9"}, {"aspect_ratio": "16:9"}),
        ({"size": "auto", "resolution": "4K"}, {"aspect_ratio": "auto"}),
        ({"size": "2048x2048", "resolution": "4K"}, {"size": "2048x2048"}),
    ]:
        payload = openrouter_image._image_payload(
            prompt="p", model="openai/gpt-image-2.5-sunburst", n=1, kwargs={"params": params},
        )
        assert payload == {"model": "openai/gpt-image-2.5-sunburst", "prompt": "p", "n": 1,
                           **expected}


def test_image_payload_pixel_size_is_authoritative():
    # 显式 WxH 透传 size，且不与 aspect_ratio/resolution 同发（OpenRouter 同发 400）。
    payload = openrouter_image._image_payload(
        prompt="p", model="openai/gpt-image-2", n=1,
        kwargs={"size": "2048x2048", "params": {"resolution": "2K", "quality": "medium"}},
    )
    assert payload["size"] == "2048x2048"
    assert "aspect_ratio" not in payload
    assert "resolution" not in payload
    assert payload["quality"] == "medium"  # gpt-image 尾段发 quality


def test_image_payload_auto_does_not_fall_back_to_ratio_or_resolution():
    payload = openrouter_image._image_payload(
        prompt="p", model="openai/gpt-image-2", n=1,
        kwargs={"size": "auto", "params": {"ratio": "1:1", "resolution": "4K"}},
    )
    assert payload == {"model": "openai/gpt-image-2", "prompt": "p", "n": 1,
                       "aspect_ratio": "auto"}


def test_dispatch_auto_overrides_stale_top_level_size(openrouter_key, tmp_path, monkeypatch):
    seen = []
    def post(url, api_key, payload, *, timeout):
        seen.append(payload)
        return {"data": [{"b64_json": base64.b64encode(_PNG).decode()}]}
    monkeypatch.setattr(openrouter_image, "_post_json", post)
    params = {"size_mode": "auto", "size": "1024x1024", "ratio": "1:1",
              "resolution": "4K", "custom_size": "1600x2000"}
    dispatch(prompt="p", model="openai/gpt-image-2", alias="OpenRouter",
             output_dir=tmp_path / "out", size="1024x1024", params=params)
    assert seen[0]["aspect_ratio"] == "auto"
    assert "size" not in seen[0]
    assert "resolution" not in seen[0]
    assert params == {"size_mode": "auto", "size": "auto"}


def test_image_payload_references_become_input_references(tmp_path):
    ref = tmp_path / "ref.png"
    ref.write_bytes(_PNG)
    payload = openrouter_image._image_payload(
        prompt="p", model="openai/gpt-image-2", n=1,
        kwargs={"params": {"reference_images": [str(ref)]}},
    )
    refs = payload["input_references"]
    assert refs[0]["type"] == "image_url"
    assert refs[0]["image_url"]["url"].startswith("data:image/png;base64,")


def test_dispatch_openrouter_render_writes_b64_outputs(openrouter_key, tmp_path, monkeypatch):
    calls = {}

    def fake_post_json(url, api_key, payload, *, timeout):
        calls["url"] = url
        calls["payload"] = payload
        return {
            "data": [{"b64_json": base64.b64encode(_PNG).decode()}],
            "usage": {"cost": 0.04},
        }

    monkeypatch.setattr(openrouter_image, "_post_json", fake_post_json)
    out = tmp_path / "out"
    costs = []
    paths = dispatch(
        prompt="a cat", model="openai/gpt-image-2", alias="OpenRouter",
        output_dir=out, n=1, params={"size": "1:1", "quality": "medium"},
        on_cost_usd=costs.append,
    )
    assert calls["url"] == "https://openrouter.ai/api/v1/images"
    assert calls["payload"]["aspect_ratio"] == "1:1"
    assert len(paths) == 1
    assert Path(paths[0]).read_bytes() == _PNG
    assert costs == [0.04]


def test_video_body_frame_modes(tmp_path):
    first = tmp_path / "a.png"
    last = tmp_path / "b.png"
    first.write_bytes(_PNG)
    last.write_bytes(_PNG)

    body = openrouter_video._build_body(
        "p", "google/veo-3.1",
        {"reference_images": [str(first), str(last)], "frame_mode": "firstlast",
         "duration": 5, "resolution": "720p", "ratio": "16:9", "generate_audio": False},
    )
    assert [f["frame_type"] for f in body["frame_images"]] == ["first_frame", "last_frame"]
    assert "input_references" not in body
    assert body["duration"] == 5
    assert body["resolution"] == "720p"
    assert body["aspect_ratio"] == "16:9"
    assert body["generate_audio"] is False

    # frame_mode=auto → 参考图走 input_references（reference-to-video）
    body = openrouter_video._build_body(
        "p", "google/veo-3.1", {"reference_images": [str(first)], "frame_mode": "auto"},
    )
    assert "frame_images" not in body
    assert body["input_references"][0]["type"] == "image_url"


def test_video_render_submits_polls_downloads(openrouter_key, tmp_path, monkeypatch):
    seen = {"posts": 0, "polls": 0}

    class FakeResp:
        def __init__(self, payload=None, content=b""):
            self._payload = payload
            self.content = content
            self.ok = True
            self.status_code = 200

        def json(self):
            return self._payload

        def raise_for_status(self):
            return None

    def fake_post(url, *, headers, json, timeout):
        seen["posts"] += 1
        assert url == "https://openrouter.ai/api/v1/videos"
        return FakeResp({"id": "job1", "polling_url": f"{url}/job1", "status": "pending"})

    def fake_get(url, *, headers, timeout):
        if url.endswith("/content?index=0"):
            return FakeResp(content=b"MP4DATA")
        seen["polls"] += 1
        status = "pending" if seen["polls"] < 2 else "completed"
        payload = {"id": "job1", "status": status}
        if status == "completed":
            payload["unsigned_urls"] = [
                "https://openrouter.ai/api/v1/videos/job1/content?index=0"
            ]
            payload["usage"] = {"cost": 0.25}
        return FakeResp(payload)

    monkeypatch.setattr(openrouter_video.requests, "post", fake_post)
    monkeypatch.setattr(openrouter_video.requests, "get", fake_get)

    costs = []
    paths = openrouter_video.render_video(
        prompt="p", model="google/veo-3.1", alias="OpenRouter",
        output_dir=tmp_path / "vid", params={}, poll_interval=0,
        on_cost_usd=costs.append,
    )
    assert seen["posts"] == 1
    assert Path(paths[0]).read_bytes() == b"MP4DATA"
    assert costs == [0.25]


def test_video_render_failed_status_raises(openrouter_key, tmp_path, monkeypatch):
    class FakeResp:
        ok = True
        status_code = 200

        def __init__(self, payload):
            self._payload = payload

        def json(self):
            return self._payload

    monkeypatch.setattr(
        openrouter_video.requests, "post",
        lambda url, **kw: FakeResp({"id": "j", "polling_url": "https://x/videos/j"}),
    )
    monkeypatch.setattr(
        openrouter_video.requests, "get",
        lambda url, **kw: FakeResp({"status": "failed", "error": "Content policy violation"}),
    )
    with pytest.raises(openrouter_video.OpenRouterVideoError, match="Content policy"):
        openrouter_video.render_video(
            prompt="p", model="openai/sora-2-pro", alias="OpenRouter",
            output_dir=tmp_path / "vid", params={}, poll_interval=0,
        )


class _VidResp:
    def __init__(self, payload=None, content=b"MP4", status_code=200):
        self._payload = payload or {}
        self.content = content
        self.status_code = status_code

    @property
    def ok(self):
        return self.status_code < 400

    def json(self):
        return self._payload

    def raise_for_status(self):
        if not self.ok:
            raise RuntimeError(f"HTTP {self.status_code}")


_DONE = {"status": "completed", "unsigned_urls": ["https://openrouter.ai/api/v1/videos/j/content"]}


def _submit_ok(*a, **k):
    return _VidResp({"id": "job-77", "polling_url": "https://openrouter.ai/api/v1/videos/job-77"})


def _render_video(tmp_path, **kw):
    return openrouter_video.render_video(
        prompt="p", model="google/veo-3.1", alias="OpenRouter",
        output_dir=tmp_path / "vid", params={}, poll_interval=0, **kw,
    )


def test_video_poll_recovers_from_transient_network_error(openrouter_key, tmp_path, monkeypatch):
    # 轮询窗口 30 分钟（120×15s），期间一次代理切节点不该把已计费的 job 判死。
    monkeypatch.setattr(openrouter_video.requests, "post", _submit_ok)
    calls = {"n": 0}

    def fake_get(url, headers=None, timeout=None):
        if url.endswith("/content"):
            return _VidResp()
        calls["n"] += 1
        if calls["n"] <= 2:
            raise requests.ConnectionError("Connection reset by peer")
        return _VidResp(_DONE)

    monkeypatch.setattr(openrouter_video.requests, "get", fake_get)
    # max_polls=1：抖动若吃预算就会当场超时。
    assert _render_video(tmp_path, max_polls=1)
    assert calls["n"] == 3


def test_video_poll_transient_5xx_is_not_task_failure(openrouter_key, tmp_path, monkeypatch):
    monkeypatch.setattr(openrouter_video.requests, "post", _submit_ok)
    seq = [_VidResp({"error": "upstream"}, status_code=503), _VidResp(_DONE)]

    def fake_get(url, headers=None, timeout=None):
        return _VidResp() if url.endswith("/content") else seq.pop(0)

    monkeypatch.setattr(openrouter_video.requests, "get", fake_get)
    assert _render_video(tmp_path, max_polls=1)


def test_video_abandon_after_consecutive_failures_names_job_id(openrouter_key, tmp_path, monkeypatch):
    # 放弃可以，但必须交出 job id：产物挂在 {base}/videos/{id}/content，有 id 才能手动取回。
    monkeypatch.setattr(video_poll, "_TRANSIENT_WINDOW_SECONDS", 3.0)
    monkeypatch.setattr(openrouter_video.requests, "post", _submit_ok)

    def always_down(url, headers=None, timeout=None):
        raise requests.ConnectionError("dns failure")

    monkeypatch.setattr(openrouter_video.requests, "get", always_down)
    with pytest.raises(openrouter_video.OpenRouterVideoError, match="job-77"):
        _render_video(tmp_path)


def test_video_failure_timeout_and_download_carry_job_id(openrouter_key, tmp_path, monkeypatch):
    monkeypatch.setattr(openrouter_video.requests, "post", _submit_ok)

    monkeypatch.setattr(openrouter_video.requests, "get",
                        lambda url, **k: _VidResp({"status": "failed", "error": "nsfw"}))
    with pytest.raises(openrouter_video.OpenRouterVideoError, match="job-77"):
        _render_video(tmp_path)

    monkeypatch.setattr(openrouter_video.requests, "get",
                        lambda url, **k: _VidResp({"status": "in_progress"}))
    with pytest.raises(openrouter_video.OpenRouterVideoError, match="job-77"):
        _render_video(tmp_path, max_polls=2)

    def fail_download(url, headers=None, timeout=None):
        if url.endswith("/content"):
            raise requests.ConnectionError("reset")
        return _VidResp(_DONE)

    monkeypatch.setattr(openrouter_video.requests, "get", fail_download)
    with pytest.raises(openrouter_video.OpenRouterVideoError, match="job-77"):
        _render_video(tmp_path)


def test_dispatch_openrouter_nb3_layer_decomposition_uses_chat_completions(openrouter_key, tmp_path, monkeypatch):
    from io import BytesIO
    from PIL import Image

    src = tmp_path / "source.png"
    Image.new("RGB", (159, 90), "blue").save(src)
    fg = Image.new("RGBA", (159, 90), (0, 0, 0, 0))
    fg.paste((255, 0, 0, 255), (10, 10, 50, 50))
    fg_buf = BytesIO()
    fg.save(fg_buf, "PNG")
    bg_url = "data:image/png;base64," + base64.b64encode(src.read_bytes()).decode("ascii")
    fg_url = "data:image/png;base64," + base64.b64encode(fg_buf.getvalue()).decode("ascii")

    calls = {}

    def fake_post_json(url, api_key, payload, *, timeout):
        calls["url"] = url
        calls["payload"] = payload
        calls["timeout"] = timeout
        return {
            "choices": [{
                "message": {
                    "role": "assistant",
                    "images": [
                        {"type": "image_url", "image_url": {"url": bg_url}},
                        {"type": "image_url", "image_url": {"url": fg_url}},
                    ],
                },
            }],
            "usage": {"cost": 0.219},
        }

    monkeypatch.setattr(openrouter_image, "_post_json", fake_post_json)
    costs = []
    saved = []
    params = {"size": "1K", "layer_decomposition": True, "reference_images": [str(src)]}
    paths = dispatch(
        prompt="split bird", model="google/gemini-nano-banana-3", alias="OpenRouter",
        output_dir=tmp_path / "out", n=1, params=params,
        on_cost_usd=costs.append, on_params_changed=lambda: saved.append(dict(params)),
    )
    assert calls["url"] == "https://openrouter.ai/api/v1/chat/completions"
    assert calls["timeout"][1] == 600.0
    assert calls["payload"]["model"] == "google/gemini-nano-banana-3"
    assert calls["payload"]["modalities"] == ["image", "text"]
    assert calls["payload"]["image_config"] == {"aspect_ratio": "16:9", "image_size": "1K"}
    assert calls["payload"]["reasoning"] == {"effort": "high"}
    assert calls["payload"]["messages"][0]["content"][0]["text"].startswith("split bird")
    assert len(paths) == 2
    assert costs == [0.219]
    assert saved[-1]["actual_n"] == 2
    assert saved[-1]["layer_decomposition_result"]["usage"]["generated_images"] == 2

    # 4K + explicit ratio + minimal / medium thinking level
    params_min = {"size": "4K", "ratio": "9:16", "thinking_level": "minimal",
                  "layer_decomposition": True, "reference_images": [str(src)]}
    dispatch(prompt="", model="google/gemini-nano-banana-3", alias="OpenRouter",
             output_dir=tmp_path / "out_min", n=1, params=params_min)
    assert calls["payload"]["image_config"] == {"aspect_ratio": "9:16", "image_size": "4K"}
    assert calls["payload"]["reasoning"] == {"effort": "minimal"}

    params_med = {"size": "2K", "thinking_level": "medium",
                  "layer_decomposition": True, "reference_images": [str(src)]}
    dispatch(prompt="", model="google/gemini-nano-banana-3", alias="OpenRouter",
             output_dir=tmp_path / "out_med", n=1, params=params_med)
    assert "reasoning" not in calls["payload"]


def test_dispatch_openrouter_rejects_layer_decomposition_for_non_nb3(openrouter_key, tmp_path):
    from character_workflow.lib.callers.openai_image import OpenAIImageError

    with pytest.raises(OpenAIImageError, match="不支持图层拆分"):
        dispatch(
            prompt="", model="openai/gpt-image-2", alias="OpenRouter",
            output_dir=tmp_path / "out", params={"layer_decomposition": True},
        )
