"""P0-3: 视频 4×3 联系表、音频客观物理指标（PyAV）、禁主观音频夸奖与单轮费用聚合测试。"""
from __future__ import annotations

import math
import wave
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import av
import cv2
import numpy as np

from character_workflow.lib import (
    agent_instructions,
    agent_usage,
    canvas_agent_audio as audio,
    canvas_agent_video as video,
    canvas_thumbnails,
)
from character_workflow.lib.schemas import CanvasMediaVersion, CanvasUploadOrigin


def _write_wav(path: Path, samples: np.ndarray, sample_rate: int = 44100) -> None:
    pcm = np.clip(samples, -1.0, 1.0)
    int16 = (pcm * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(int16.tobytes())


def _write_mp3_via_pyav(path: Path, samples: np.ndarray, sample_rate: int = 44100) -> None:
    container = av.open(str(path), mode="w")
    try:
        stream = container.add_stream("mp3", rate=sample_rate)
        stream.layout = "mono"
        frame_size = 1152
        for offset in range(0, len(samples), frame_size):
            chunk = samples[offset:offset + frame_size].astype(np.float32)
            if len(chunk) < frame_size:
                chunk = np.pad(chunk, (0, frame_size - len(chunk)))
            frame = av.AudioFrame.from_ndarray(chunk[np.newaxis, :], format="fltp", layout="mono")
            frame.sample_rate = sample_rate
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode(None):
            container.mux(packet)
    finally:
        container.close()


def _write_test_video(path: Path, frames: int = 24, fps: float = 12.0) -> None:
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (320, 180))
    try:
        for i in range(frames):
            img = np.full((180, 320, 3), (i * 10 % 255, 80, 140), dtype=np.uint8)
            writer.write(img)
    finally:
        writer.release()


def test_video_contact_sheet_supports_4x3_12_frames_and_caches(isolated_data_root, tmp_path):
    mp4 = tmp_path / "clip.mp4"
    _write_test_video(mp4, frames=36, fps=12.0)
    info, picks, sheet = video.contact_sheet_for(mp4, count=12)
    assert len(picks) == 12
    assert info["width"] == 320
    cols, rows, _ = video.layout(info["width"], info["height"], 12)
    assert (cols, rows) == (4, 3)
    assert sheet.startswith(b"\xff\xd8")

    version = CanvasMediaVersion(
        version_id="ver-vid-1",
        created_at=datetime.now(timezone.utc).isoformat(),
        sha256="a" * 64,
        origin=CanvasUploadOrigin(kind="upload", upload_id="up-1"),
        kind="video",
        path="uploads/up-1.mp4",
        mime_type="video/mp4",
        bytes=mp4.stat().st_size,
        width=320,
        height=180,
    )
    cached = canvas_thumbnails.resolve_video_contact_sheet("canvas-1", version, mp4, count=12)
    assert cached is not None and cached.is_file()
    assert canvas_thumbnails.resolve_video_contact_sheet("canvas-1", version, mp4, count=12) == cached


def test_audio_inspect_measures_wav_and_mp3_loudness_silence_and_clipping(tmp_path):
    sr = 44100
    t = np.linspace(0, 2.0, sr * 2, endpoint=False)
    tone = 0.25 * np.sin(2 * math.pi * 440.0 * t)
    wav_path = tmp_path / "tone.wav"
    _write_wav(wav_path, tone, sr)
    metrics = audio.inspect_audio(wav_path)
    assert 1950 <= metrics["duration_ms"] <= 2050
    assert metrics["sample_rate"] == sr
    assert metrics["channels"] == 1
    assert metrics["silent"] is False
    assert metrics["lufs"] is not None and -20.0 < metrics["lufs"] < -8.0
    assert metrics["peak_dbfs"] is not None and -13.0 < metrics["peak_dbfs"] < -11.0
    assert metrics["issues"] == []

    # MP3 跨格式解码验证
    mp3_path = tmp_path / "tone.mp3"
    _write_mp3_via_pyav(mp3_path, tone, sr)
    mp3_metrics = audio.inspect_audio(mp3_path)
    assert mp3_metrics["silent"] is False
    assert mp3_metrics["lufs"] is not None
    assert mp3_metrics["duration_ms"] >= 1900

    # 全静音检测
    silent_path = tmp_path / "silent.wav"
    _write_wav(silent_path, np.zeros(sr, dtype=np.float32), sr)
    silent_metrics = audio.inspect_audio(silent_path)
    assert silent_metrics["silent"] is True
    assert any("静音" in item for item in silent_metrics["issues"])

    # 削波 + 中间 2s 死区静音
    clipped = np.concatenate([
        np.ones(int(sr * 0.5), dtype=np.float32),
        np.zeros(sr * 2, dtype=np.float32),
        0.2 * np.sin(2 * math.pi * 440.0 * np.linspace(0, 0.5, int(sr * 0.5), endpoint=False)),
    ])
    bad_path = tmp_path / "bad.wav"
    _write_wav(bad_path, clipped, sr)
    bad_metrics = audio.inspect_audio(bad_path)
    assert bad_metrics["clipping_ratio"] > 0.05
    assert len(bad_metrics["silence_segments"]) >= 1
    assert bad_metrics["silence_segments"][0]["duration_ms"] >= 1800
    assert any("削波" in item for item in bad_metrics["issues"])
    assert any("静音段" in item for item in bad_metrics["issues"])


def test_agent_instructions_forbid_subjective_audio_praise():
    assert "无法直接听音频" in agent_instructions.CORE
    assert "客观物理指标" in agent_instructions.CORE


def test_session_totals_aggregates_per_turn_llm_and_generation_costs(isolated_data_root, monkeypatch):
    base = datetime(2026, 12, 6, 10, 0, 0, tzinfo=timezone.utc)
    messages = [
        SimpleNamespace(message_id="u1", role="user", created_at=base.isoformat()),
        SimpleNamespace(message_id="a1", role="assistant", created_at=(base + timedelta(seconds=8)).isoformat()),
        SimpleNamespace(message_id="u2", role="user", created_at=(base + timedelta(seconds=30)).isoformat()),
        SimpleNamespace(message_id="a2", role="assistant", created_at=(base + timedelta(seconds=42)).isoformat()),
    ]
    costs = iter([0.05, 0.08])
    monkeypatch.setattr(agent_usage, "request_cost", lambda *_a, **_kw: next(costs))
    key = SimpleNamespace(provider="openai")
    agent_usage.record_request(
        project_id=None, session_id="sess-turn", key=key, alias="openai", model="gpt-5",
        input_tokens=1000, output_tokens=200, cached_tokens=500,
        at=base + timedelta(seconds=3),
    )
    agent_usage.record_request(
        project_id=None, session_id="sess-turn", key=key, alias="openai", model="gpt-5",
        input_tokens=2000, output_tokens=300, cached_tokens=1000,
        at=base + timedelta(seconds=35),
    )
    jobs = [
        SimpleNamespace(
            job_id="job-1",
            status="done",
            provider="openai",
            submitted_at=(base + timedelta(seconds=5)).isoformat(),
            params=SimpleNamespace(actual_cost_cny=0.25, estimated_cost_cny=0.30, jimeng_credits=None),
        ),
        SimpleNamespace(
            job_id="job-2",
            status="done",
            provider="jimeng_cli",
            submitted_at=(base + timedelta(seconds=38)).isoformat(),
            params=SimpleNamespace(actual_cost_cny=None, estimated_cost_cny=None, jimeng_credits=12),
        ),
    ]
    totals = agent_usage.session_totals(
        None, "sess-turn", base - timedelta(minutes=1),
        agent_usage.last_user_turn(messages),
        messages=messages,
        jobs=jobs,
    )
    assert set(totals["turns"].keys()) == {"u1", "u2"}
    assert totals["turns"]["u1"]["llm_cost_cny"] == 0.05
    assert totals["turns"]["u1"]["generation_cost_cny"] == 0.25
    assert totals["turns"]["u1"]["total_cost_cny"] == 0.30
    assert totals["turns"]["u1"]["generation_jobs"] == 1
    assert totals["turns"]["u2"]["llm_cost_cny"] == 0.08
    assert totals["turns"]["u2"]["jimeng_credits"] == 12
    assert totals["turns"]["u2"]["total_cost_cny"] == 0.08
