"""MAGI-2 全渠道（TokenDance / 兔子 / 贞贞工坊 / EvoLink）契约、路由与派发测试。"""
from __future__ import annotations

from pathlib import Path

import pytest

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch_video
from character_workflow.lib.callers import (
    evolink_video,
    magi_video,
    video_registry,
    zhenzhen_common,
    zhenzhen_video,
)
from character_workflow.lib.video_caps import first_last_video_defaults, magi_spec

_FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64


def _add_key(alias: str, provider: str, base_url: str, model_id: str, protocol: str | None = None) -> keys.KeySpec:
    spec = keys.KeySpec(
        alias=alias,
        provider=provider,
        access_key="sk-test",
        base_url=base_url,
        created_at="2026-12-11T00:00:00+00:00",
        modalities=["video"],
        models=[keys.ModelSpec(id=model_id, name=model_id, modality="video", protocol=protocol)],
    )
    keys.add_key(spec)
    return spec


def test_magi_protocol_resolution_and_defaults():
    assert video_registry.resolve_protocol("tokendance", "https://tokendance.space/gateway/v1", "magi-2") == "magi"
    assert video_registry.resolve_protocol("custom", "https://api.tu-zi.com", "magi-2") == "magi"
    assert video_registry.resolve_protocol("custom", "https://api.seedance.nz", "magi-2") == "zhenzhen-video"
    assert video_registry.resolve_protocol("custom", "https://api.seedance.nz", "magi-2-global") == "zhenzhen-video"
    assert video_registry.resolve_protocol("evolink", "https://api.evolink.ai/v1", "magi-2-text-to-video") == "evolink"
    assert magi_spec("magi-2") is not None
    assert first_last_video_defaults("magi", "magi-2", 1920, 1080) == {
        "duration": 4, "resolution": "1080p", "ratio": "16:9",
    }
    assert first_last_video_defaults("evolink", "magi-2-text-to-video", 1080, 1920) == {
        "duration": 4, "resolution": "1080p", "ratio": "9:16",
    }


def test_tokendance_magi_sand_request_and_free_asset_upload(monkeypatch, tmp_path: Path):
    key = _add_key("td-magi", "tokendance", "https://tokendance.space/gateway/v1", "magi-2", "magi")
    img = tmp_path / "ref.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    vid = tmp_path / "ref.mp4"
    vid.write_bytes(_FAKE_MP4)

    uploaded = []
    monkeypatch.setattr(
        magi_video,
        "_sand_asset_source",
        lambda src, k, label: (uploaded.append((Path(src).name, label)), {"assetId": f"ulid-{Path(src).stem}"})[1],
    )
    body = magi_video.build_tokendance_request(
        "海浪拍打礁石",
        "magi-2",
        {
            "duration": 6,
            "ratio": "16:9",
            "resolution": "1080p",
            "generate_audio": True,
            "seed": 42,
            "frame_mode": "auto",
            "reference_images": [str(img)],
            "reference_videos": [str(vid)],
        },
        key,
    )
    assert body["model"] == "magi-2"
    assert body["aspectRatio"] == "16:9"
    assert body["duration"] == 6
    assert body["generateAudio"] is True
    assert body["seed"] == 42
    assert body["parts"][1] == {"type": "reference_image", "image": {"assetId": "ulid-ref"}}
    assert body["parts"][2] == {"type": "reference_video", "video": {"assetId": "ulid-ref"}}

    # Full render flow via dispatch_video
    monkeypatch.setattr(magi_video, "_submit", lambda url, headers, body, attempt, on_sub: "sand-task-1")
    monkeypatch.setattr(magi_video, "_poll_sand", lambda **kw: "https://cdn.sandai.cn/out.mp4")
    monkeypatch.setattr(
        magi_video,
        "_download_mp4",
        lambda url, out_dir, idx, **kw: (
            out_dir.mkdir(parents=True, exist_ok=True),
            (out_dir / f"v{idx}.mp4").write_bytes(_FAKE_MP4),
            str(out_dir / f"v{idx}.mp4"),
        )[2],
    )
    paths = dispatch_video(
        prompt="海浪拍打礁石",
        model="magi-2",
        alias="td-magi",
        output_dir=tmp_path / "out",
        params={"duration": 5, "ratio": "16:9", "resolution": "1080p", "seed": 7},
    )
    assert len(paths) == 1 and Path(paths[0]).exists()


def test_tuzi_magi_dmc_parts_and_content_frames(monkeypatch, tmp_path: Path):
    _add_key("tz-magi", "custom", "https://api.tu-zi.com", "magi-2", "magi")
    body_t2v = magi_video.build_tuzi_request(
        "清晨海岸", "magi-2", {"duration": 4, "ratio": "21:9", "generate_audio": False, "seed": 0},
    )
    assert body_t2v["parts"] == [{"type": "text", "text": "清晨海岸"}]
    assert body_t2v["aspectRatio"] == "21:9" and body_t2v["generateAudio"] is False and body_t2v["seed"] == 0

    body_fl = magi_video.build_tuzi_request(
        "平滑过渡", "magi-2",
        {
            "duration": 5,
            "ratio": "16:9",
            "frame_mode": "firstlast",
            "reference_images": ["https://cdn.example.com/a.png", "https://cdn.example.com/b.png"],
        },
    )
    assert "content" in body_fl and "parts" not in body_fl
    assert body_fl["ratio"] == "16:9"
    assert [c.get("role") for c in body_fl["content"][1:]] == ["first_frame", "last_frame"]

    with pytest.raises(magi_video.MagiVideoError, match="不支持只设置尾帧"):
        magi_video.build_tuzi_request(
            "平滑过渡", "magi-2",
            {"duration": 5, "frame_mode": "last", "reference_images": ["https://cdn.example.com/b.png"]},
        )


def test_zhenzhen_magi_video_free_upload_and_usage(monkeypatch, tmp_path: Path):
    key = _add_key("zz-magi", "custom", "https://api.seedance.nz", "magi-2", "zhenzhen-video")
    img = tmp_path / "start.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    monkeypatch.setattr(
        zhenzhen_common,
        "upload_file",
        lambda p, **kw: f"https://api.seedance.nz/tmp/{Path(p).name}",
    )
    body = zhenzhen_video.build_request(
        "镜头推进", "magi-2",
        {"duration": 6, "ratio": "9:16", "frame_mode": "first", "reference_images": [str(img)], "seed": 9},
        key,
    )
    assert body["model"] == "magi-2" and body["seconds"] == "6"
    assert body["images"] == ["https://api.seedance.nz/tmp/start.png"]
    assert body["metadata"]["generation_type"] == "frame"
    assert body["metadata"]["ratio"] == "9:16" and body["metadata"]["seed"] == 9

    monkeypatch.setattr(zhenzhen_common, "submit_generation", lambda **kw: "zz-vid-1")
    monkeypatch.setattr(
        zhenzhen_common,
        "poll_task",
        lambda **kw: {
            "data": {
                "status": "SUCCESS",
                "result_url": "https://api.seedance.nz/out.mp4",
                "usage": {"amount": 2.4, "currency": "CNY"},
            },
        },
    )
    monkeypatch.setattr(zhenzhen_common, "download_bytes", lambda url, **kw: _FAKE_MP4)
    params: dict = {"duration": 4, "ratio": "16:9"}
    paths = dispatch_video(
        prompt="镜头推进", model="magi-2", alias="zz-magi",
        output_dir=tmp_path / "zz_out", params=params,
    )
    assert len(paths) == 1 and params["actual_cost_cny"] == 2.4


def test_evolink_magi_auto_routing_and_seed_rejection(monkeypatch, tmp_path: Path):
    key = _add_key("evo-magi", "evolink", "https://api.evolink.ai/v1", "magi-2-text-to-video", "evolink")
    monkeypatch.setattr(evolink_video, "_upload_image", lambda v, k: f"https://files.evolink.ai/{Path(v).name}")

    _, body_t2v = evolink_video.build_request(
        "海风吹过", "magi-2-text-to-video", {"duration": 5, "ratio": "21:9", "generate_audio": True}, key,
    )
    assert body_t2v["model"] == "magi-2-text-to-video" and body_t2v["aspect_ratio"] == "21:9"

    _, body_i2v = evolink_video.build_request(
        "过渡", "magi-2-text-to-video",
        {"duration": 6, "ratio": "21:9", "frame_mode": "firstlast",
         "reference_images": ["a.png", "b.png"]},
        key,
    )
    assert body_i2v["model"] == "magi-2-image-to-video"
    # EvoLink MAGI-2 i2v omits 21:9; caller maps safely to auto.
    assert body_i2v["aspect_ratio"] == "auto"
    assert len(body_i2v["image_urls"]) == 2

    _, body_r2v = evolink_video.build_request(
        "融合参考", "magi-2-text-to-video",
        {"duration": 8, "ratio": "16:9", "frame_mode": "auto",
         "reference_images": ["a.png"], "reference_videos": ["https://cdn.example.com/v.mp4"],
         "reference_audios": ["https://cdn.example.com/a.mp3"]},
        key,
    )
    assert body_r2v["model"] == "magi-2-reference-to-video"
    assert body_r2v["video_urls"] == ["https://cdn.example.com/v.mp4"]
    assert body_r2v["audio_urls"] == ["https://cdn.example.com/a.mp3"]

    with pytest.raises(ValueError, match="不支持固定种子"):
        dispatch_video(
            prompt="test", model="magi-2-text-to-video", alias="evo-magi",
            output_dir=tmp_path, params={"seed": 123},
        )
