"""Synthesize a complete text and download the returned audio once."""
from pathlib import Path

from .. import keys, outbound_guard
from ..audio_caps import audio_caps, audio_submission_params
from .dashscope import generate


def render(*, prompt, model, alias, output_dir, params=None, timeout=(30, 600),
           on_submission=None, **kwargs):
    from ..job_runner import is_valid_audio

    key = keys.find_by_alias(alias)
    spec = next((item for item in key.models if item.id == model), None) if key else None
    if not spec or model not in {"qwen-audio-3.1-tts-flash", "qwen-audio-3.1-tts-plus",
                                 "cosyvoice-v3.5-flash", "cosyvoice-v3.5-plus"}:
        raise ValueError("当前百炼语音协议不支持这个型号")
    selected = audio_submission_params(audio_caps(key, spec), model, prompt, params or {}, 1,
                                       audio=0, image=0, video=0)
    receipt = generate(alias, "audio/tts/SpeechSynthesizer", {
        "model": model, "input": {"text": prompt, "voice": selected["voice"],
                                  "format": "mp3", "sample_rate": 24000},
    }, "语音", timeout, on_submission)
    audio = (receipt.payload.get("output") or {}).get("audio") or {}
    if not isinstance(audio.get("url"), str) or not audio["url"]:
        raise receipt.unconfirmed("百炼已响应，缺少音频地址")
    try:
        data = outbound_guard.fetch(audio["url"], max_bytes=128 * 1024 * 1024)
    except (outbound_guard.OutboundError, OSError) as exc:
        raise receipt.unconfirmed("百炼已响应，音频下载失败，请核对任务记录") from exc
    output = Path(output_dir) / "speech.mp3"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(data)
    if not is_valid_audio(output):
        output.unlink()
        raise receipt.unconfirmed("百炼返回的音频不是 MP3")
    return [str(output)]
