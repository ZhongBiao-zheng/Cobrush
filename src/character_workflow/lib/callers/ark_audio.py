"""火山方舟 Seed Audio：同步生成，只有确认未送达的请求可以重发。"""
from __future__ import annotations

import base64
import mimetypes
import re
import time
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

import requests

from character_workflow.lib import keys, outbound_guard
from character_workflow.lib.audio_caps import AUDIO_CAPS, normalize_speech_params, validate_audio_inputs
from character_workflow.lib.callers.connect_failure import never_sent
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from character_workflow.lib.generation_pricing import ark_audio_cost_cny

PROTOCOL = "ark-audio"
_BASE = "https://ark.cn-beijing.volces.com/api/v3"
_AUDIO_TYPES = {".wav": "audio/wav", ".mp3": "audio/mpeg"}
_FORMAT_ERROR = "Seed Audio 只接受 wav 或 mp3 参考音频"


class ArkAudioResponseError(RuntimeError):
    """已收到上游响应；不可改走另一条路由重发。"""


class ArkAudioUnconfirmed(ArkAudioResponseError, SubmissionUnconfirmed):
    pass


def _media_url(source: str, *, audio: bool, separate: bool) -> str:
    limit_mb = 90 if separate else 15
    limit = limit_mb * 1024 * 1024
    if source.startswith(("http://", "https://")):
        suffix = Path(urlsplit(source).path).suffix.lower()
        if audio and suffix and suffix not in _AUDIO_TYPES:
            raise ValueError(_FORMAT_ERROR)
        return source
    if source.startswith("data:"):
        if audio:
            header, separator, encoded = source.partition(",")
            if not separator or header.lower() not in {"data:audio/wav;base64", "data:audio/mpeg;base64",
                                                       "data:audio/mp3;base64"}:
                raise ValueError(_FORMAT_ERROR)
            size = len(encoded) * 3 // 4 - (2 if encoded.endswith("==") else int(encoded.endswith("=")))
            if size > limit:
                raise ValueError(f"音频不能超过 {limit_mb} MB")
        return source
    path = Path(source)
    if audio:
        mime = _AUDIO_TYPES.get(path.suffix.lower())
        if not mime:
            raise ValueError(_FORMAT_ERROR)
        if path.stat().st_size > limit:
            raise ValueError(f"音频不能超过 {limit_mb} MB")
    else:
        mime = mimetypes.guess_type(path.name.lower())[0]
        if not mime or not mime.startswith("image/"):
            raise ValueError("无法识别参考图片格式")
    return f"data:{mime};base64,{base64.b64encode(path.read_bytes()).decode('ascii')}"


def _submit(url: str, token: str, payload: dict, timeout) -> dict:
    for attempt in range(3):
        try:
            response = requests.post(url, headers={"Authorization": f"Bearer {token}"}, json=payload,
                                     timeout=timeout, allow_redirects=False)
        except requests.RequestException as error:
            if not never_sent(error):
                raise ArkAudioUnconfirmed("音频请求未收到完整响应，上游可能仍在生成并计费") from error
            if attempt == 2:
                raise
            time.sleep(attempt + 1)
            continue
        with response:
            try:
                body = response.json()
            except ValueError:
                body = None
            error_info = body.get("error") if isinstance(body, dict) else None
            if not 200 <= response.status_code < 300 or error_info:
                info = error_info if isinstance(error_info, dict) else {}
                error_type = ArkAudioUnconfirmed if response.status_code >= 500 else ArkAudioResponseError
                raise error_type((f"audio api {response.status_code} {info.get('code', '')}: "
                                  f"{info.get('message') or response.text[:500]}")[:500])
            if not isinstance(body, dict):
                raise ArkAudioUnconfirmed("audio api 未返回 JSON 对象")
            return body
    raise AssertionError("unreachable")


def _download(url: str, trusted: outbound_guard.Origin) -> bytes:
    for attempt in range(3):
        try:
            return outbound_guard.fetch(url, trusted=trusted, max_bytes=128 * 1024 * 1024)
        except (requests.RequestException, outbound_guard.OutboundError) as error:
            if attempt == 2 or not never_sent(error):
                raise ArkAudioResponseError(f"audio api 下载音频失败：{error}") from error
            time.sleep(attempt + 1)
    raise AssertionError("unreachable")


def render(*, prompt: str, model: str, alias: str, output_dir: Path | str,
           params: dict[str, Any] | None = None, timeout=(15, 900),
           on_params_changed: Callable[[], None] | None = None, **_kwargs: Any) -> list[str]:
    from character_workflow.lib.job_runner import is_valid_audio

    key = keys.find_by_alias(alias)
    if key is None:
        raise ValueError(f"alias not found: {alias}")
    caps = AUDIO_CAPS[PROTOCOL]
    text = prompt.strip()
    if not text:
        raise ValueError("请输入提示词")
    if len(text) > caps.max_chars:
        raise ValueError(f"提示词不能超过 {caps.max_chars} 字")
    options = params if params is not None else {}
    settings = normalize_speech_params(caps, options)
    separate = settings.get("audio_task") == "separate"
    audios = options.get("reference_audios") or []
    images = options.get("reference_images") or []
    validate_audio_inputs(caps, provider=key.provider, separate=separate, audio=len(audios),
                          image=len(images), video=len(options.get("reference_videos") or []))
    content = [{"type": "text", "text": text}]
    for source in audios:
        content.append({"type": "audio_url", "role": "separate_audio" if separate else "reference_audio",
                        "audio_url": {"url": _media_url(source, audio=True, separate=separate)}})
    for source in images:
        content.append({"type": "image_url", "role": "reference_image",
                        "image_url": {"url": _media_url(source, audio=False, separate=False)}})
    audio_config = {"sample_rate": 44100}
    if not separate:
        audio_config["speech_rate"] = round((settings["speed"] - 1) * 100)
    fmt = settings["response_format"]
    base = ((key.base_url or "").strip() or _BASE).rstrip("/")
    body = _submit(f"{base}/contents/generations", key.access_key, {
        "model": model, "content": content, "output_format": fmt,
        "audio_config": audio_config, "watermark": False,
    }, timeout)
    duration = (body.get("usage") or {}).get("duration_ms")
    if type(duration) is int and duration >= 0:
        options["billed_duration_ms"] = duration
        cost = ark_audio_cost_cny(provider=key.provider, base_url=key.base_url, model_id=model,
                                  task="separate" if separate else "generate", duration_ms=duration)
        if cost is not None:
            options["actual_cost_cny"] = cost
        if on_params_changed:
            on_params_changed()
    items = (body.get("content") or {}).get("audios")
    if not isinstance(items, list) or not items:
        raise RuntimeError("audio api 没有返回音频")
    if len(items) > (6 if separate else 1):
        raise RuntimeError("audio api 返回的音频数量超出上限")
    target_dir = Path(output_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    paths, tracks = [], []
    trusted = outbound_guard.origin(urlsplit(base))
    for index, item in enumerate(items, 1):
        if not isinstance(item, dict) or not isinstance(item.get("url"), str) or not item["url"]:
            raise ArkAudioResponseError("audio api 没有返回音频下载地址")
        track_type = str(item.get("type") or "")[:32]
        label = re.sub("[^a-z]", "", track_type) or "track"
        name = f"track-{index}-{label}" if separate else "audio"
        target = target_dir / f"{name}.{fmt}"
        target.write_bytes(_download(item["url"], trusted))
        if not is_valid_audio(target):
            target.unlink()
            raise RuntimeError(f"audio api 返回的音频文件头与 {fmt} 不符")
        paths.append(str(target))
        tracks.append({"type": track_type, "description": str(item.get("description") or "")[:200]})
    if separate:
        options["audio_tracks"] = tracks
        if on_params_changed:
            on_params_changed()
    return paths
