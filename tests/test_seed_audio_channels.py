"""Seed Audio 1.5 多渠道（TokenDance / EvoLink / 贞贞工坊 / OpenRouter）契约与派发测试。"""
from __future__ import annotations

import base64
from pathlib import Path
from types import SimpleNamespace

import pytest

from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch_audio
from character_workflow.lib.callers import (
    ark_audio,
    evolink_audio,
    openrouter_audio,
    zhenzhen_audio,
    zhenzhen_common,
)
from character_workflow.lib.generation_pricing import ark_audio_cost_cny
from viewer_server.routes import _ark_audio_protocol, _audio_protocol


_FAKE_MP3 = b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"\x00" * 64
_FAKE_WAV = b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 64
_FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64


def _add_key(alias: str, provider: str, base_url: str, model_id: str, protocol: str) -> keys.KeySpec:
    spec = keys.KeySpec(
        alias=alias,
        provider=provider,
        access_key="sk-test",
        base_url=base_url,
        created_at="2026-12-11T00:00:00+00:00",
        modalities=["audio"],
        models=[keys.ModelSpec(id=model_id, name=model_id, modality="audio", protocol=protocol)],
    )
    keys.add_key(spec)
    return spec


def test_models_preview_audio_protocol_routing():
    assert _audio_protocol(
        {"id": "seed-audio-1.5", "supported_protocols": ["ark:audio-generations-v2"]},
        provider="tokendance",
        base_url="https://tokendance.space/gateway/v1",
    ) == "ark-audio"
    assert _audio_protocol(
        {"id": "bytedance-seed/seed-audio-1-5", "architecture": {"output_modalities": ["speech"]}},
        provider="openrouter",
        base_url="https://openrouter.ai/api/v1",
    ) == "openrouter-seed-audio"
    assert _ark_audio_protocol("https://api.seedance.nz", "doubao-seed-audio-1.5") == "zhenzhen-seed-audio"
    assert _ark_audio_protocol("https://api.seedance.nz/v1", "dola-seed-audio-1.5-video-dubbing") == "zhenzhen-seed-audio"
    assert _ark_audio_protocol("https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-audio-1-5-261128") == "ark-audio"


def test_tokendance_ark_audio_url_and_pricing(monkeypatch, tmp_path: Path):
    _add_key("td-audio", "tokendance", "https://tokendance.space/gateway/v1", "seed-audio-1.5", "ark-audio")
    captured = {}

    def fake_submit(url, token, payload, timeout):
        captured["url"] = url
        captured["payload"] = payload
        return {
            "usage": {"duration_ms": 6000},
            "content": {"audios": [{"url": "https://tokendance.space/out.wav", "type": "speech"}]},
        }

    monkeypatch.setattr(ark_audio, "_submit", fake_submit)
    monkeypatch.setattr(ark_audio, "_download", lambda url, trusted, headers=None: _FAKE_WAV)
    from character_workflow.lib import tokendance_prices
    monkeypatch.setattr(
        tokendance_prices,
        "model_pricing",
        lambda mid: {
            "items": [{
                "id": "ark:audio-generations:reported_seconds",
                "skus": [
                    {"specs": {"mode": "generation"}, "rate": "0.016666666666666667", "unit": "seconds"},
                    {"specs": {"mode": "dubbing_video"}, "rate": "0.066666666666666667", "unit": "seconds"},
                ],
            }],
        },
    )

    params: dict = {}
    paths = dispatch_audio(
        prompt="清晨站台汽笛响起",
        model="seed-audio-1.5",
        alias="td-audio",
        output_dir=tmp_path,
        params=params,
    )
    assert captured["url"] == "https://tokendance.space/gateway/ark/v3/contents/generations"
    assert captured["payload"]["model"] == "seed-audio-1.5"
    assert len(paths) == 1 and Path(paths[0]).name == "audio.wav"
    assert params["actual_cost_cny"] == pytest.approx(0.1)
    assert ark_audio_cost_cny(
        provider="tokendance", base_url="https://tokendance.space/gateway/v1",
        model_id="seed-audio-1.5", task="dub", duration_ms=15000,
    ) == pytest.approx(1.0)


def test_evolink_seed_audio_auto_routing_and_render(monkeypatch, tmp_path: Path):
    key = _add_key("evo-audio", "evolink", "https://api.evolink.ai/v1", "seed-audio-1.5", "evolink-seed-audio")
    body_gen, task, fmt, _ = evolink_audio.build_request(
        prompt="海浪与轻柔旁白", model="seed-audio-1.5", key=key,
        options={"speed": 1.25, "loudness": 10, "pitch": -2, "response_format": "mp3"},
    )
    assert task == "generate" and fmt == "mp3"
    assert body_gen["model"] == "seed-audio-1.5"
    assert body_gen["speech_rate"] == 25 and body_gen["loudness_rate"] == 10 and body_gen["pitch_rate"] == -2

    body_v2a, *_ = evolink_audio.build_request(
        prompt="给画面配脚步声", model="seed-audio-1.5", key=key,
        options={"reference_videos": ["https://cdn.example.com/a.mp4"]},
    )
    assert body_v2a["model"] == "seed-audio-1.5-video-to-audio"
    assert body_v2a["video_urls"] == ["https://cdn.example.com/a.mp4"]

    body_dub, *_ = evolink_audio.build_request(
        prompt="", model="seed-audio-1.5", key=key,
        options={"audio_task": "dub", "dub_language": "en", "subtitles": True,
                 "reference_videos": ["https://cdn.example.com/a.mp4"]},
    )
    assert body_dub["model"] == "seed-audio-1.5-video-dubbing"
    assert body_dub["target_language"] == "en" and body_dub["subtitles"] is True and body_dub["source_subtitles"] is True

    body_sep, *_ = evolink_audio.build_request(
        prompt="分离人声和配乐", model="seed-audio-1.5", key=key,
        options={"audio_task": "separate", "reference_audios": ["https://cdn.example.com/mix.wav"]},
    )
    assert body_sep["model"] == "seed-audio-1.5-audio-separation"

    monkeypatch.setattr(
        evolink_audio.task_submission,
        "submit_task",
        lambda **kw: SimpleNamespace(payload={"id": "task-evo-1"}),
    )
    monkeypatch.setattr(
        evolink_audio.video_poll,
        "poll_responses",
        lambda **kw: iter([SimpleNamespace(
            ok=True, status_code=200,
            json=lambda: {
                "status": "completed",
                "results": ["https://cdn.evolink.ai/out.wav"],
                "usage": {"cost": {"usd": 0.04}},
            },
        )]),
    )
    monkeypatch.setattr(evolink_audio, "_download", lambda url, trusted, max_mb=128, headers_out=None: _FAKE_WAV)
    usd_seen = []
    params: dict = {}
    paths = dispatch_audio(
        prompt="海浪与旁白", model="seed-audio-1.5", alias="evo-audio",
        output_dir=tmp_path, params=params, on_cost_usd=usd_seen.append,
    )
    assert len(paths) == 1 and Path(paths[0]).name == "audio.wav"
    assert usd_seen == [0.04]
    assert params["output_roles"] == ["audio"]


def test_zhenzhen_seed_audio_routing_free_upload_and_dub(monkeypatch, tmp_path: Path):
    key = _add_key("zz-audio", "custom", "https://api.seedance.nz", "doubao-seed-audio-1.5", "zhenzhen-seed-audio")
    local_audio = tmp_path / "ref.wav"
    local_audio.write_bytes(_FAKE_WAV)
    local_video = tmp_path / "clip.mp4"
    local_video.write_bytes(_FAKE_MP4)

    uploaded = []
    monkeypatch.setattr(
        zhenzhen_common,
        "upload_file",
        lambda p, **kw: (uploaded.append(Path(p).name), f"https://api.seedance.nz/tmp/{Path(p).name}")[1],
    )

    ep, body, task, _ = zhenzhen_audio.build_request(
        prompt="复刻音色说你好", model="doubao-seed-audio-1.5", key=key,
        options={"reference_audios": [str(local_audio)], "voice": "ignored-speaker"},
    )
    assert ep == "/v1/audio/generations" and body["model"] == "doubao-seed-audio-1.5"
    assert "speaker" not in body["metadata"]
    assert body["metadata"]["audio_urls"] == ["https://api.seedance.nz/tmp/ref.wav"]

    ep_dub, body_dub, task_dub, _ = zhenzhen_audio.build_request(
        prompt="", model="dola-seed-audio-1.5", key=key,
        options={"audio_task": "dub", "dub_language": "ja", "reference_videos": [str(local_video)]},
    )
    assert ep_dub == "/v1/video/generations" and task_dub == "dub"
    assert body_dub["model"] == "dola-seed-audio-1.5-video-dubbing"
    assert "prompt" not in body_dub
    assert body_dub["metadata"]["target_language"] == "ja"

    monkeypatch.setattr(zhenzhen_common, "submit_generation", lambda **kw: "zz-task-1")
    monkeypatch.setattr(
        zhenzhen_common,
        "poll_task",
        lambda **kw: {
            "code": "success",
            "data": {
                "status": "SUCCESS",
                "result_url": "https://api.seedance.nz/out.mp3",
                "usage": {"amount": 0.25, "currency": "CNY"},
            },
        },
    )
    monkeypatch.setattr(
        zhenzhen_common,
        "download_bytes",
        lambda url, **kw: _FAKE_MP3,
    )
    params: dict = {"response_format": "mp3"}
    paths = dispatch_audio(
        prompt="微风吹过稻田", model="doubao-seed-audio-1.5", alias="zz-audio",
        output_dir=tmp_path, params=params,
    )
    assert len(paths) == 1 and Path(paths[0]).name == "audio.mp3"
    assert params["actual_cost_cny"] == 0.25


def test_openrouter_seed_audio_generate_separate_and_voice_exclusion(monkeypatch, tmp_path: Path):
    key = _add_key(
        "or-audio", "openrouter", "https://openrouter.ai/api/v1",
        "bytedance-seed/seed-audio-1-5", "openrouter-seed-audio",
    )
    local_audio = tmp_path / "mix.mp3"
    local_audio.write_bytes(_FAKE_MP3)

    with pytest.raises(ValueError, match="不能同时连入参考素材"):
        openrouter_audio.build_payload(
            prompt="hello", model="bytedance-seed/seed-audio-1-5", key=key,
            options={"voice": "Vivi", "reference_audios": [str(local_audio)]},
        )

    payload_gen, _, _ = openrouter_audio.build_payload(
        prompt="hello world", model="bytedance-seed/seed-audio-1-5", key=key,
        options={"voice": "Vivi", "speed": 1.25},
    )
    assert payload_gen == {
        "model": "bytedance-seed/seed-audio-1-5",
        "input": "hello world",
        "response_format": "mp3",
        "speed": 1.25,
        "voice": "Vivi",
    }

    # Generate binary mp3
    monkeypatch.setattr(
        openrouter_audio,
        "_post_speech",
        lambda url, token, payload, timeout: SimpleNamespace(
            status_code=200, content=_FAKE_MP3, headers={"content-type": "audio/mpeg"}, text="",
        ),
    )
    params: dict = {"voice": "Vivi"}
    out = dispatch_audio(
        prompt="hello", model="bytedance-seed/seed-audio-1-5", alias="or-audio",
        output_dir=tmp_path / "gen", params=params,
    )
    assert len(out) == 1 and Path(out[0]).name == "audio.mp3"

    # Separate tracks (inline base64 fallback)
    monkeypatch.setattr(
        openrouter_audio,
        "_post_speech",
        lambda url, token, payload, timeout: SimpleNamespace(
            status_code=200,
            content=b"{}",
            headers={"content-type": "application/json"},
            json=lambda: {
                "tracks": [
                    {"type": "speaker", "description": "speech", "media_type": "audio/mpeg",
                     "audio": base64.b64encode(_FAKE_MP3).decode()},
                    {"type": "bgm", "description": "music", "media_type": "audio/mpeg",
                     "audio": base64.b64encode(_FAKE_MP3).decode()},
                ],
            },
            text="",
        ),
    )
    sep_params: dict = {"audio_task": "separate", "reference_audios": [str(local_audio)]}
    sep_out = dispatch_audio(
        prompt="split speech and bgm", model="bytedance-seed/seed-audio-1-5", alias="or-audio",
        output_dir=tmp_path / "sep", params=sep_params,
    )
    assert len(sep_out) == 2
    assert sep_params["output_roles"] == ["audio", "audio"]
    assert [t["type"] for t in sep_params["audio_tracks"]] == ["speaker", "bgm"]
