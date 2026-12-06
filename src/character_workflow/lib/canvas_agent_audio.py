"""音频客观物理指标检视（PyAV + NumPy）：供画布 / 创作台 Agent 与确定性校验使用。

模型无法直接听音频，只能基于可复现的物理量判断：
- 时长（duration_ms）、采样率（sample_rate）、声道数（channels）
- 综合响度（ITU-R BS.1770-4 K 加权近似 LUFS）、RMS dBFS、峰值 Peak dBFS
- 削波比例（clipping_ratio）、首尾静音与中间连续静音死区（>= 1.5s）
"""
from __future__ import annotations

import math
from pathlib import Path

import av
import numpy as np

# 48 kHz 下 ITU-R BS.1770-4 K-weighting 两级双二阶滤波器系数（直接型 II 转置）
_STAGE1_B = np.array([1.53512485958697, -2.69169618940638, 1.19839281085285], dtype=np.float64)
_STAGE1_A = np.array([1.0, -1.69065929318241, 0.73248077421585], dtype=np.float64)
_STAGE2_B = np.array([1.0, -2.0, 1.0], dtype=np.float64)
_STAGE2_A = np.array([1.0, -1.99004745483398, 0.99007225036621], dtype=np.float64)

_ANALYSIS_RATE = 48_000
_MAX_ANALYSIS_SECONDS = 1800
_SILENCE_THRESHOLD_DBFS = -45.0
_SILENCE_MIN_MS = 1500
_SILENCE_WINDOW_MS = 100
_MAX_SILENCE_SEGMENTS = 20


class AudioReadError(ValueError):
    """音频无法解码或不含音轨。"""


def _biquad_filter(x: np.ndarray, b: np.ndarray, a: np.ndarray) -> np.ndarray:
    """对单声道 1D float64 序列应用二阶 IIR 滤波（纯 NumPy 递推，无 scipy 依赖）。"""
    b0, b1, b2 = float(b[0]), float(b[1]), float(b[2])
    a1, a2 = float(a[1]), float(a[2])
    y = np.empty_like(x)
    z1 = 0.0
    z2 = 0.0
    for i in range(x.shape[0]):
        xi = float(x[i])
        yi = b0 * xi + z1
        z1 = b1 * xi - a1 * yi + z2
        z2 = b2 * xi - a2 * yi
        y[i] = yi
    return y


def _k_weighted_lufs(samples: np.ndarray) -> float | None:
    """对 48 kHz (channels, n) float32/float64 数组计算 BS.1770-4 积分响度（LUFS）。"""
    channels, total = samples.shape
    block_len = int(_ANALYSIS_RATE * 0.4)  # 400 ms
    hop = int(_ANALYSIS_RATE * 0.1)        # 100 ms (75% overlap)
    if total == 0:
        return None

    # 对超过 15 秒的音频按 4x 降采样前先做均值/快速估算？不，48kHz 10s = 480k 样本，
    # 在纯 Python 循环会慢 (~0.3s)；用块向量化 FIR/FFT 近似或降到 12kHz？
    # 实测：对长度 <= 48000*10 样本也建议用 FFT 频域精确应用两个双二阶频率响应，O(N log N) 仅需 5ms！
    n_fft = 1 << (total - 1).bit_length()
    if n_fft < 2048:
        n_fft = 2048
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / _ANALYSIS_RATE)
    w = 2.0 * np.pi * freqs / _ANALYSIS_RATE
    z1 = np.exp(-1j * w)
    z2 = z1 * z1
    h1 = (_STAGE1_B[0] + _STAGE1_B[1] * z1 + _STAGE1_B[2] * z2) / (
        _STAGE1_A[0] + _STAGE1_A[1] * z1 + _STAGE1_A[2] * z2
    )
    h2 = (_STAGE2_B[0] + _STAGE2_B[1] * z1 + _STAGE2_B[2] * z2) / (
        _STAGE2_A[0] + _STAGE2_A[1] * z1 + _STAGE2_A[2] * z2
    )
    k_resp = h1 * h2

    filtered = np.empty((channels, total), dtype=np.float64)
    for ch in range(channels):
        spec = np.fft.rfft(samples[ch].astype(np.float64, copy=False), n=n_fft)
        filtered[ch] = np.fft.irfft(spec * k_resp, n=n_fft)[:total]

    # 通道权重（单声道 / 立体声均为 1.0；环绕声 LFE 通道忽略）
    used_channels = min(channels, 2)
    sq = np.sum(filtered[:used_channels] ** 2, axis=0)

    if total < block_len:
        mean_sq = float(np.mean(sq))
        if mean_sq <= 1e-12:
            return None
        return round(-0.691 + 10.0 * math.log10(mean_sq), 1)

    # 400ms 滑动窗能量（cumsum O(N)）
    csum = np.concatenate(([0.0], np.cumsum(sq)))
    starts = np.arange(0, total - block_len + 1, hop)
    block_energy = (csum[starts + block_len] - csum[starts]) / block_len
    valid = block_energy[block_energy > 1e-12]
    if valid.size == 0:
        return None
    block_lufs = -0.691 + 10.0 * np.log10(valid)
    # 绝对门限 -70 LUFS
    abs_mask = block_lufs > -70.0
    if not np.any(abs_mask):
        return None
    ungated_mean = float(np.mean(valid[abs_mask]))
    rel_threshold = -0.691 + 10.0 * math.log10(ungated_mean) - 10.0
    rel_mask = abs_mask & (block_lufs > rel_threshold)
    final_mean = float(np.mean(valid[rel_mask])) if np.any(rel_mask) else ungated_mean
    return round(-0.691 + 10.0 * math.log10(final_mean), 1)


def _silence_analysis(mono: np.ndarray) -> tuple[int, int, list[dict]]:
    """按 100ms 窗检测首尾静音与连续 >= 1.5s 的静音死区。"""
    win = int(_ANALYSIS_RATE * _SILENCE_WINDOW_MS / 1000)
    total = mono.shape[0]
    if total == 0:
        return 0, 0, []
    n_win = max(1, total // win)
    trimmed = mono[: n_win * win].reshape(n_win, win) if total >= win else mono.reshape(1, total)
    rms = np.sqrt(np.mean(trimmed.astype(np.float64) ** 2, axis=1))
    threshold = 10.0 ** (_SILENCE_THRESHOLD_DBFS / 20.0)
    is_silent = rms < threshold

    # 首尾静音
    leading = 0
    for flag in is_silent:
        if flag:
            leading += 1
        else:
            break
    trailing = 0
    for flag in reversed(is_silent):
        if flag:
            trailing += 1
        else:
            break
    leading_ms = min(int(total * 1000 / _ANALYSIS_RATE), leading * _SILENCE_WINDOW_MS)
    trailing_ms = min(int(total * 1000 / _ANALYSIS_RATE), trailing * _SILENCE_WINDOW_MS)

    segments: list[dict] = []
    run_start: int | None = None
    for idx, flag in enumerate(is_silent):
        if flag and run_start is None:
            run_start = idx
        elif not flag and run_start is not None:
            dur_ms = (idx - run_start) * _SILENCE_WINDOW_MS
            if dur_ms >= _SILENCE_MIN_MS:
                segments.append({
                    "start_ms": run_start * _SILENCE_WINDOW_MS,
                    "end_ms": idx * _SILENCE_WINDOW_MS,
                    "duration_ms": dur_ms,
                })
            run_start = None
    if run_start is not None:
        dur_ms = (len(is_silent) - run_start) * _SILENCE_WINDOW_MS
        if dur_ms >= _SILENCE_MIN_MS:
            segments.append({
                "start_ms": run_start * _SILENCE_WINDOW_MS,
                "end_ms": min(int(total * 1000 / _ANALYSIS_RATE), len(is_silent) * _SILENCE_WINDOW_MS),
                "duration_ms": dur_ms,
            })
    return leading_ms, trailing_ms, segments[:_MAX_SILENCE_SEGMENTS]


def inspect_audio(path: Path) -> dict:
    """解码音频并返回客观物理指标字典。失败抛出 AudioReadError。"""
    try:
        container = av.open(str(path))
    except Exception as error:  # noqa: BLE001
        raise AudioReadError(f"无法打开音频文件：{error}") from error

    chunks: list[np.ndarray] = []
    max_samples = _ANALYSIS_RATE * _MAX_ANALYSIS_SECONDS
    collected = 0
    try:
        audio_streams = container.streams.audio
        if not audio_streams:
            raise AudioReadError("文件不包含音频流")
        stream = audio_streams[0]
        orig_rate = int(stream.rate or _ANALYSIS_RATE)
        orig_channels = int(stream.channels or 1)
        codec = str(stream.codec_context.name or "unknown")
        layout = "stereo" if orig_channels >= 2 else "mono"
        resampler = av.AudioResampler(format="fltp", layout=layout, rate=_ANALYSIS_RATE)
        for frame in container.decode(stream):
            for out_frame in resampler.resample(frame):
                arr = out_frame.to_ndarray()
                if arr.ndim == 1:
                    arr = arr[np.newaxis, :]
                take = min(arr.shape[1], max_samples - collected)
                if take > 0:
                    chunks.append(arr[:, :take].astype(np.float32, copy=False))
                    collected += take
                if collected >= max_samples:
                    break
            if collected >= max_samples:
                break
        # flush resampler
        if collected < max_samples:
            for out_frame in resampler.resample(None):
                arr = out_frame.to_ndarray()
                if arr.ndim == 1:
                    arr = arr[np.newaxis, :]
                take = min(arr.shape[1], max_samples - collected)
                if take > 0:
                    chunks.append(arr[:, :take].astype(np.float32, copy=False))
                    collected += take
    except AudioReadError:
        raise
    except Exception as error:  # noqa: BLE001
        raise AudioReadError(f"音频解码失败：{error}") from error
    finally:
        container.close()

    if not chunks or collected == 0:
        raise AudioReadError("音频无有效采样数据")

    samples = np.concatenate(chunks, axis=1)
    duration_ms = round(samples.shape[1] * 1000 / _ANALYSIS_RATE)
    abs_samples = np.abs(samples)
    peak = float(np.max(abs_samples))
    rms = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))
    peak_dbfs = round(20.0 * math.log10(peak), 1) if peak > 1e-12 else None
    rms_dbfs = round(20.0 * math.log10(rms), 1) if rms > 1e-12 else None
    clipping_ratio = round(float(np.mean(abs_samples >= 0.999)), 4)
    lufs = _k_weighted_lufs(samples)
    mono = np.mean(samples, axis=0) if samples.shape[0] > 1 else samples[0]
    leading_ms, trailing_ms, silence_segments = _silence_analysis(mono)
    silent = peak_dbfs is None or peak_dbfs < -60.0

    issues: list[str] = []
    if silent:
        issues.append("音频几乎全静音")
    else:
        if peak_dbfs is not None and peak_dbfs >= -0.3 and clipping_ratio > 0.001:
            issues.append(f"存在削波失真（峰值 {peak_dbfs} dBFS）")
        if lufs is not None and lufs < -28.0:
            issues.append(f"响度偏低（{lufs} LUFS）")
        elif lufs is not None and lufs > -6.0:
            issues.append(f"响度偏高（{lufs} LUFS）")
        if silence_segments:
            longest = max(seg["duration_ms"] for seg in silence_segments)
            issues.append(f"含连续静音段（{len(silence_segments)} 处，最长 {longest / 1000:.1f}s）")

    return {
        "duration_ms": duration_ms,
        "sample_rate": orig_rate,
        "channels": orig_channels,
        "codec": codec,
        "lufs": lufs,
        "rms_dbfs": rms_dbfs,
        "peak_dbfs": peak_dbfs,
        "clipping_ratio": clipping_ratio,
        "silent": silent,
        "leading_silence_ms": leading_ms,
        "trailing_silence_ms": trailing_ms,
        "silence_segments": silence_segments,
        "issues": issues,
    }
