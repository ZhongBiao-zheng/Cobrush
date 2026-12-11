"""HappyWan / HappyWan-Prime 全渠道视频单测（TokenDance / 阿里百炼直连 / Tuzi / OpenRouter / EvoLink / 贞贞工坊）。"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from character_workflow.lib.callers import evolink_video, happywan_video, openrouter_video, video_registry, zhenzhen_video
from character_workflow.lib.callers.zhenzhen_common import ZhenzhenError
from character_workflow.lib.canvas_runs import _validate_input_capabilities
from character_workflow.lib.generation_pricing import estimate_cost_cny
from character_workflow.lib.keys import ModelSpec
from character_workflow.lib.schemas import CanvasSnapshotInput, JobKind, JobParams
from character_workflow.lib.video_caps import first_last_video_defaults, happywan_spec


def _key(alias: str, provider: str, base_url: str, *, models: list[ModelSpec] | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        alias=alias,
        provider=provider,
        access_key="sk-test",
        base_url=base_url,
        models=models or [],
    )


def _resp(payload: dict, *, status_code: int = 200, ok: bool = True, content: bytes = b"") -> MagicMock:
    r = MagicMock()
    r.status_code = status_code
    r.ok = ok
    r.json.return_value = payload
    r.text = str(payload)
    r.content = content
    r.raise_for_status = MagicMock()
    return r


def test_happywan_spec_and_protocol_resolution():
    assert happywan_spec("happywan").label == "HappyWan"
    assert happywan_spec("happywan-prime").label == "HappyWan Prime"
    assert happywan_spec("alibaba/happywan-prime").label == "HappyWan Prime"
    assert happywan_spec("happywan-1.0-text-to-video").label == "HappyWan"
    assert happywan_spec("happywan-1.0-prime-text-to-video").label == "HappyWan Prime"
    assert happywan_spec("happywan-prime-r2v").sku_mode == "r2v"
    assert happywan_spec("happywan-global-standard-t2v").sku_mode == "t2v"
    assert happywan_spec("happywan-standard-i2v").sku_mode == "i2v"
    assert happywan_spec("happyhorse-1.0-t2v") is None

    assert video_registry.resolve_protocol(
        "tokendance", "https://api.tokendance.com/v1", "happywan-prime",
    ) == "happywan"
    assert video_registry.resolve_protocol(
        "openai", "https://dashscope.aliyuncs.com/api/v1", "happywan",
    ) == "happywan"
    assert video_registry.resolve_protocol(
        "openai", "https://api.tu-zi.com/v1", "happywan-prime",
    ) == "happywan"
    assert video_registry.resolve_protocol(
        "openrouter", "https://openrouter.ai/api/v1", "alibaba/happywan",
    ) == "openrouter"
    assert video_registry.resolve_protocol(
        "evolink", "https://api.evolink.ai/v1", "happywan-1.0-text-to-video",
    ) == "evolink"
    assert video_registry.resolve_protocol(
        "openai", "https://api.seedance.nz/v1", "happywan-prime-t2v",
    ) == "zhenzhen-video"


def test_happywan_first_last_defaults():
    assert first_last_video_defaults("happywan", "happywan", 1280, 720) == {
        "ratio": "adaptive", "duration": 2, "resolution": "480P", "watermark": False,
    }
    assert first_last_video_defaults("openrouter", "alibaba/happywan-prime", 1280, 720) == {
        "ratio": "16:9", "duration": 2, "resolution": "480p",
    }
    assert first_last_video_defaults("zhenzhen-video", "happywan-prime-i2v", 1280, 720) == {
        "ratio": "adaptive", "duration": 2, "resolution": "480p",
    }
    assert first_last_video_defaults("zhenzhen-video", "happywan-prime-t2v", 1280, 720) is None


def test_happywan_dashscope_and_tokendance_payload_and_last_frame_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    img = tmp_path / "tail.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)
    body = happywan_video.build_dashscope_request(
        "镜头拉远", "happywan-prime",
        {
            "reference_images": [str(img)],
            "frame_mode": "last",
            "duration": 12,
            "resolution": "1080p",
            "ratio": "9:16",
            "generate_audio": False,
        },
    )
    assert body["model"] == "happywan-prime"
    assert body["input"]["media"][0]["type"] == "last_frame"
    assert body["input"]["media"][0]["url"].startswith("data:image/png;base64,")
    assert body["parameters"] == {
        "resolution": "1080P",
        "ratio": "9:16",
        "duration": 12,
        "reference_task_type": "auto",
        "audio": False,
        "watermark": False,
    }

    # 视频编辑锁定 adaptive + duration=-1
    edit_body = happywan_video.build_dashscope_request(
        "把背景换成雨夜", "happywan",
        {
            "video_task": "edit",
            "reference_videos": ["https://cdn.example.com/src.mp4"],
            "reference_images": [str(img)],
            "resolution": "720P",
            "ratio": "16:9",
            "duration": 10,
        },
    )
    assert edit_body["parameters"]["reference_task_type"] == "edit"
    assert edit_body["parameters"]["ratio"] == "adaptive"
    assert edit_body["parameters"]["duration"] == -1
    assert [m["type"] for m in edit_body["input"]["media"]] == ["reference_image", "reference_video"]

    # 视频延长拒绝图片/音频，且保留用户时长
    with pytest.raises(happywan_video.HappyWanVideoError, match="仅支持输入视频"):
        happywan_video.build_dashscope_request(
            "续写镜头", "happywan",
            {
                "video_task": "extend",
                "reference_videos": ["https://cdn.example.com/src.mp4"],
                "reference_images": [str(img)],
            },
        )
    ext_body = happywan_video.build_dashscope_request(
        "继续向前推进", "happywan",
        {"video_task": "extend", "reference_videos": ["https://cdn.example.com/src.mp4"], "duration": 20},
    )
    assert ext_body["parameters"]["reference_task_type"] == "extend"
    assert ext_body["parameters"]["ratio"] == "adaptive"
    assert ext_body["parameters"]["duration"] == 20

    # 端到端 TokenDance vs 阿里直连 Header 与 URL 区分
    td_key = _key("td", "tokendance", "https://gw.tokendance.test/v1")
    ali_key = _key("ali", "openai", "https://dashscope.aliyuncs.com/api/v1")
    calls: list[tuple[str, dict, dict]] = []

    def fake_post(url: str, *, headers: dict, json: dict, **_kw):
        calls.append((url, headers, json))
        return _resp({"output": {"task_id": "hw-task-1"}})

    def fake_get(url: str, *, headers: dict | None = None, **_kw):
        if url.endswith("/hw-task-1"):
            return _resp({"output": {"task_status": "SUCCEEDED", "video_url": "https://cdn.example.com/out.mp4"}})
        return _resp({}, content=b"\x00\x00\x00\x18ftypmp42")

    monkeypatch.setattr("character_workflow.lib.keys.find_by_alias", lambda a: td_key if a == "td" else ali_key)
    monkeypatch.setattr("character_workflow.lib.callers.task_submission.requests.post", fake_post)
    monkeypatch.setattr("character_workflow.lib.callers.video_poll.requests.get", fake_get)
    monkeypatch.setattr("character_workflow.lib.callers.happywan_video.requests.get", fake_get)

    out_td = happywan_video.render_video(
        prompt="海边日出", model="happywan", alias="td", output_dir=tmp_path / "td",
        params={"duration": 2, "resolution": "480P"}, poll_interval=0,
    )
    out_ali = happywan_video.render_video(
        prompt="海边日出", model="happywan", alias="ali", output_dir=tmp_path / "ali",
        params={"duration": 2, "resolution": "480P"}, poll_interval=0,
    )
    assert Path(out_td[0]).exists() and Path(out_ali[0]).exists()
    assert calls[0][0] == "https://gw.tokendance.test/alibaba/happywan/v1/video-synthesis"
    assert "X-DashScope-Async" not in calls[0][1]
    assert calls[1][0] == "https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis"
    assert calls[1][1]["X-DashScope-Async"] == "enable"


def test_happywan_tuzi_flat_payload_and_poll(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tuzi_key = _key("tuzi", "openai", "https://api.tu-zi.com/v1")
    posted: list[tuple[str, dict, dict]] = []

    def fake_post(url: str, *, headers: dict, json: dict, **_kw):
        posted.append((url, headers, json))
        return _resp({"id": "tz-hw-9"})

    def fake_get(url: str, *, headers: dict | None = None, **_kw):
        if url.endswith("/v1/videos/tz-hw-9"):
            return _resp({"status": "completed", "video_url": "https://cdn.tu-zi.test/v.mp4"})
        return _resp({}, content=b"\x00\x00\x00\x18ftypmp42")

    monkeypatch.setattr("character_workflow.lib.keys.find_by_alias", lambda _a: tuzi_key)
    monkeypatch.setattr("character_workflow.lib.callers.task_submission.requests.post", fake_post)
    monkeypatch.setattr("character_workflow.lib.callers.video_poll.requests.get", fake_get)
    monkeypatch.setattr("character_workflow.lib.callers.happywan_video.requests.get", fake_get)

    paths = happywan_video.render_video(
        prompt="水墨山水", model="happywan-prime", alias="tuzi", output_dir=tmp_path / "tz",
        params={
            "duration": 5, "resolution": "720P", "ratio": "16:9",
            "reference_videos": ["https://cdn.example.com/ref.mp4"],
        },
        poll_interval=0,
    )
    assert Path(paths[0]).exists()
    url, headers, body = posted[0]
    assert url == "https://api.tu-zi.com/v1/videos"
    assert "Idempotency-Key" not in headers
    assert body["reference_task_type"] == "reference"
    assert body["reference_videos"] == ["https://cdn.example.com/ref.mp4"]
    assert body["resolution"] == "720P"


def test_happywan_openrouter_video_audio_and_edit_extend():
    t2v = openrouter_video._build_body(
        "森林晨雾", "alibaba/happywan",
        {"duration": 6, "resolution": "720P", "ratio": "adaptive", "generate_audio": True},
    )
    assert t2v["resolution"] == "720p"
    assert "aspect_ratio" not in t2v  # OpenRouter HappyWan 不收 adaptive
    assert t2v["generate_audio"] is True

    edit = openrouter_video._build_body(
        "换成雪地", "alibaba/happywan-prime",
        {
            "video_task": "edit",
            "reference_videos": ["https://cdn.example.com/a.mp4"],
            "reference_images": ["https://cdn.example.com/style.png"],
            "reference_audios": ["https://cdn.example.com/bgm.mp3"],
            "duration": 10,
            "ratio": "16:9",
            "resolution": "1080P",
        },
    )
    assert edit["task"] == "edit"
    assert "duration" not in edit and "aspect_ratio" not in edit
    assert edit["resolution"] == "1080p"
    assert [item["type"] for item in edit["input_references"]] == ["video_url", "image_url", "audio_url"]

    extend = openrouter_video._build_body(
        "继续向前", "alibaba/happywan",
        {"video_task": "extend", "reference_videos": ["https://cdn.example.com/a.mp4"], "duration": 15},
    )
    assert extend["task"] == "extend"
    assert extend["duration"] == 15
    assert "aspect_ratio" not in extend


def test_happywan_evolink_five_mode_routing():
    evo_key = _key("evo", "evolink", "https://api.evolink.ai/v1")
    _, t2v = evolink_video.build_request(
        "海浪拍岸", "happywan-1.0-text-to-video",
        {"duration": 5, "resolution": "720P", "ratio": "16:9", "generate_audio": True}, evo_key,
    )
    assert t2v["model"] == "happywan-1.0-text-to-video"
    assert t2v["quality"] == "720p"

    _, i2v = evolink_video.build_request(
        "镜头推进", "happywan-1.0-prime-text-to-video",
        {"reference_images": ["https://cdn.example.com/last.png"], "frame_mode": "last", "resolution": "1080P"},
        evo_key,
    )
    assert i2v["model"] == "happywan-1.0-prime-image-to-video"
    assert i2v["image_end"] == "https://cdn.example.com/last.png"
    assert "image_start" not in i2v

    _, r2v = evolink_video.build_request(
        "参考角色走路", "happywan-1.0-text-to-video",
        {
            "reference_images": ["https://cdn.example.com/c.png"],
            "reference_videos": ["https://cdn.example.com/m.mp4"],
            "reference_audios": ["https://cdn.example.com/a.mp3"],
        },
        evo_key,
    )
    assert r2v["model"] == "happywan-1.0-reference-video"
    assert r2v["video_urls"] == ["https://cdn.example.com/m.mp4"]
    assert r2v["audio_urls"] == ["https://cdn.example.com/a.mp3"]

    _, edit = evolink_video.build_request(
        "换装", "happywan-1.0-prime-text-to-video",
        {"video_task": "edit", "reference_videos": ["https://cdn.example.com/m.mp4"], "duration": 8},
        evo_key,
    )
    assert edit["model"] == "happywan-1.0-prime-video-edit"
    assert "duration" not in edit and "aspect_ratio" not in edit

    _, ext = evolink_video.build_request(
        "续写", "happywan-1.0-text-to-video",
        {"video_task": "extend", "reference_videos": ["https://cdn.example.com/m.mp4"], "duration": 12},
        evo_key,
    )
    assert ext["model"] == "happywan-1.0-video-extend"
    assert ext["duration"] == 12


def test_happywan_zhenzhen_twelve_skus():
    zz_key = _key("zz", "openai", "https://api.seedance.nz/v1")
    t2v = zhenzhen_video.build_request(
        "日落云海", "happywan-prime-t2v",
        {"duration": 6, "resolution": "1080P", "ratio": "16:9"}, zz_key,
    )
    assert t2v["model"] == "happywan-prime-t2v"
    assert t2v["seconds"] == "6"
    assert t2v["metadata"]["resolution"] == "1080p"

    r2v_edit = zhenzhen_video.build_request(
        "替换背景", "happywan-global-prime-r2v",
        {"video_task": "edit", "reference_videos": ["https://cdn.example.com/src.mp4"], "resolution": "720P"},
        zz_key,
    )
    assert r2v_edit["metadata"]["reference_task_type"] == "edit"
    assert r2v_edit["metadata"]["duration"] == -1
    assert "seconds" not in r2v_edit

    with pytest.raises(ZhenzhenError, match="仅支持文生视频"):
        zhenzhen_video.build_request(
            "错用图片", "happywan-standard-t2v",
            {"reference_images": ["https://cdn.example.com/a.png"]}, zz_key,
        )


def test_tokendance_happywan_pricing_estimate(monkeypatch: pytest.MonkeyPatch):
    snapshot = {
        "items": [
            {
                "id": "alibaba:happywan:input_video_seconds",
                "skus": [
                    {"specs": {"resolution": "480P"}, "unit": "seconds", "rate": "0.145"},
                ],
            },
            {
                "id": "alibaba:happywan:output_video_seconds",
                "skus": [
                    {"specs": {"resolution": "480P"}, "unit": "seconds", "rate": "0.205"},
                    {"specs": {"resolution": "720P"}, "unit": "seconds", "rate": "0.375"},
                ],
            },
        ],
    }
    monkeypatch.setattr("character_workflow.lib.tokendance_prices.model_pricing", lambda _m: snapshot)
    # 2s @ 480P 只按 output_video_seconds 估价（跳过 input_video_seconds）
    cost_480 = estimate_cost_cny(
        provider="tokendance", base_url="https://api.tokendance.com/v1",
        model_id="happywan", kind="video", duration=2, resolution="480P",
    )
    assert cost_480 == pytest.approx(0.41, abs=1e-4)
    cost_720 = estimate_cost_cny(
        provider="tokendance", base_url="https://api.tokendance.com/v1",
        model_id="happywan", kind="video", duration=5, resolution="720P",
    )
    assert cost_720 == pytest.approx(1.875, abs=1e-4)
    # 带参考视频时输入时长未知，不估价
    cost_with_ref = estimate_cost_cny(
        provider="tokendance", base_url="https://api.tokendance.com/v1",
        model_id="happywan", kind="video", duration=5, resolution="480P", has_reference_video=True,
    )
    assert cost_with_ref is None


def test_canvas_validate_input_capabilities_for_new_video_protocols():
    vid = CanvasSnapshotInput(
        node_id="n1", version_id="v1", kind="video", order=0, source="input_connection",
    )
    img = CanvasSnapshotInput(
        node_id="n2", version_id="v2", kind="image", order=1, source="input_connection",
    )
    hw_model = ModelSpec(id="happywan-prime", name="HappyWan Prime", modality="video", protocol="happywan")
    _validate_input_capabilities(hw_model, JobKind.VIDEO, [vid, img], JobParams(video_task="edit"), "tokendance")
    with pytest.raises(ValueError, match="仅支持输入视频"):
        _validate_input_capabilities(hw_model, JobKind.VIDEO, [vid, img], JobParams(video_task="extend"), "tokendance")

    or_hw = ModelSpec(id="alibaba/happywan", name="HappyWan", modality="video", protocol="openrouter")
    _validate_input_capabilities(or_hw, JobKind.VIDEO, [vid], JobParams(video_task="extend"), "openrouter")

    magi_model = ModelSpec(id="magi-2", name="MAGI-2", modality="video", protocol="magi")
    _validate_input_capabilities(magi_model, JobKind.VIDEO, [vid, img], JobParams(), "tokendance")
    with pytest.raises(ValueError, match="不支持只设置尾帧"):
        _validate_input_capabilities(
            magi_model, JobKind.VIDEO, [img], JobParams(frame_mode="last"), "tokendance",
        )

    zz_r2v = ModelSpec(id="happywan-prime-r2v", name="HappyWan Prime R2V", modality="video", protocol="zhenzhen-video")
    _validate_input_capabilities(zz_r2v, JobKind.VIDEO, [vid], JobParams(video_task="edit"), "openai")
