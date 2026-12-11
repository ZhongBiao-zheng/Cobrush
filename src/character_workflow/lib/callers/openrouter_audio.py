"""OpenRouter Seed Audio 1.5 / 1.0 caller（协议 `openrouter-seed-audio`）。

契约源：https://openrouter.ai/docs/guides/overview/multimodal/text-to-speech
- 端点：同步 `POST {base}/audio/speech`
- 生成（generate）：返回二进制音频（MP3）；支持可选预设/自定义 `voice`，或 `input_references`
  （1–3 段 `input_audio`、或 1 张 `image_url`、或 1 段公网 `video_url` + 可选 1–3 段 `input_audio`）。
  `voice` 与 `input_references` 互斥。
- 分轨（separate，仅 1.5）：`separate_tracks: true` + `output_delivery: "url"` + 1 段 `input_audio`，
  返回 JSON `{"tracks": [{"type", "description", "media_type", "url" | "audio"}]}`。
"""
from __future__ import annotations

import base64
import mimetypes
import re
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests

from character_workflow.lib import keys, oss_upload, outbound_guard
from character_workflow.lib.audio_caps import audio_caps, normalize_speech_params, validate_audio_inputs
from character_workflow.lib.callers.connect_failure import never_sent
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed

PROTOCOL = "openrouter-seed-audio"
DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"
_AUDIO_FORMATS = {".wav": "wav", ".mp3": "mp3"}
_VIDEO_EXTS = {".mp4", ".mov"}


class OpenRouterAudioError(RuntimeError):
    pass


class OpenRouterAudioUnconfirmed(OpenRouterAudioError, SubmissionUnconfirmed):
    pass


def _input_audio_part(source: str, *, separate: bool) -> dict[str, Any]:
    raw = str(source).strip()
    limit_mb = 90 if separate else 15
    if raw.startswith(("http://", "https://")):
        suffix = Path(urlsplit(raw).path).suffix.lower()
        if suffix and suffix not in _AUDIO_FORMATS:
            raise ValueError("Seed Audio 只接受 wav 或 mp3 参考音频")
        return {"type": "input_audio", "input_audio": {"url": raw}}
    if raw.startswith("data:"):
        header, sep, encoded = raw.partition(",")
        fmt = "wav" if "wav" in header.lower() else ("mp3" if ("mpeg" in header.lower() or "mp3" in header.lower()) else "")
        if not sep or not fmt:
            raise ValueError("Seed Audio 只接受 wav 或 mp3 参考音频")
        return {"type": "input_audio", "input_audio": {"data": encoded, "format": fmt}}
    path = Path(raw)
    fmt = _AUDIO_FORMATS.get(path.suffix.lower())
    if not fmt:
        raise ValueError("Seed Audio 只接受 wav 或 mp3 参考音频")
    if path.stat().st_size > limit_mb * 1024 * 1024:
        raise ValueError(f"音频不能超过 {limit_mb} MB")
    encoded = base64.b64encode(path.read_bytes()).decode("ascii")
    return {"type": "input_audio", "input_audio": {"data": encoded, "format": fmt}}


def _image_part(source: str) -> dict[str, Any]:
    raw = str(source).strip()
    if raw.startswith(("http://", "https://", "data:")):
        return {"type": "image_url", "image_url": {"url": raw}}
    path = Path(raw)
    mime = mimetypes.guess_type(path.name.lower())[0]
    if not mime or not mime.startswith("image/"):
        raise ValueError("无法识别参考图片格式")
    encoded = base64.b64encode(path.read_bytes()).decode("ascii")
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{encoded}"}}


def _video_part(source: str) -> dict[str, Any]:
    raw = str(source).strip()
    remote = raw.startswith(("http://", "https://"))
    suffix = Path(urlsplit(raw).path if remote else raw).suffix.lower()
    if (suffix or not remote) and suffix not in _VIDEO_EXTS:
        raise ValueError("Seed Audio 只接受 mp4 或 mov 视频")
    if remote:
        return {"type": "video_url", "video_url": {"url": raw}}
    try:
        return {"type": "video_url", "video_url": {"url": oss_upload.upload_for_url(raw)}}
    except oss_upload.OssNotConfiguredError as exc:
        raise ValueError("本机视频需要先配置对象存储（OSS）才能上传给 OpenRouter") from exc


def build_payload(*, prompt: str, model: str, key: Any, options: dict[str, Any]) -> tuple[dict[str, Any], str, str]:
    spec = next((item for item in key.models if item.id == model), None)
    if spec is None:
        spec = keys.ModelSpec(id=model, name=model, modality="audio", protocol=PROTOCOL)
    caps = audio_caps(key, spec)
    if caps is None:
        raise OpenRouterAudioError(f"音频模型 {model!r} 缺少可用能力配置")
    text = prompt.strip()
    task = options.get("audio_task") if options.get("audio_task") is not None else "generate"
    if not text:
        raise ValueError("请输入提示词")
    if len(text) > caps.max_chars:
        raise ValueError(f"提示词不能超过 {caps.max_chars} 字")
    settings = normalize_speech_params(caps, options)
    audios = [str(item) for item in (options.get("reference_audios") or []) if item]
    images = [str(item) for item in (options.get("reference_images") or []) if item]
    videos = [str(item) for item in (options.get("reference_videos") or []) if item]
    validate_audio_inputs(
        caps,
        task=task,
        voice=settings.get("voice"),
        audio=len(audios),
        image=len(images),
        video=len(videos),
        dub_language=settings.get("dub_language"),
    )
    fmt = settings["response_format"]
    if task == "separate":
        return {
            "model": model,
            "separate_tracks": True,
            "output_delivery": "url",
            "input": text,
            "input_references": [_input_audio_part(audios[0], separate=True)],
        }, task, fmt

    payload: dict[str, Any] = {
        "model": model,
        "input": text,
        "response_format": fmt,
    }
    speed = settings.get("speed")
    if speed is not None and speed != 1:
        payload["speed"] = speed
    voice = settings.get("voice")
    if voice:
        payload["voice"] = voice
    refs: list[dict[str, Any]] = []
    for item in videos:
        refs.append(_video_part(item))
    for item in images:
        refs.append(_image_part(item))
    for item in audios:
        refs.append(_input_audio_part(item, separate=False))
    if refs:
        payload["input_references"] = refs
    return payload, task, fmt


def _post_speech(url: str, token: str, payload: dict[str, Any], timeout: Any) -> requests.Response:
    for attempt in range(3):
        try:
            resp = requests.post(
                url,
                headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                json=payload,
                timeout=timeout,
                allow_redirects=False,
            )
        except requests.RequestException as exc:
            if not never_sent(exc):
                raise OpenRouterAudioUnconfirmed("音频请求未收到完整响应，上游可能仍在生成并计费") from exc
            if attempt == 2:
                raise OpenRouterAudioError(str(exc)) from exc
            time.sleep(attempt + 1)
            continue
        if resp.status_code >= 400:
            err_cls = OpenRouterAudioUnconfirmed if resp.status_code >= 500 else OpenRouterAudioError
            raise err_cls(f"audio api {resp.status_code}: {resp.text[:500]}")
        return resp
    raise AssertionError("unreachable")


def _download_track(url: str, trusted: outbound_guard.Origin) -> bytes:
    try:
        return outbound_guard.fetch(url, trusted=trusted, max_bytes=128 * 1024 * 1024)
    except (requests.RequestException, outbound_guard.OutboundError) as exc:
        raise OpenRouterAudioError(f"OpenRouter 下载分轨音频失败：{exc}") from exc


def render(
    *,
    prompt: str,
    model: str,
    alias: str,
    output_dir: Path | str,
    params: dict[str, Any] | None = None,
    timeout: float | tuple[float, float] = (15, 600),
    on_params_changed: Callable[[], None] | None = None,
    **_kwargs: Any,
) -> list[str]:
    from character_workflow.lib.job_runner import is_valid_audio

    key = keys.find_by_alias(alias)
    if key is None:
        raise ValueError(f"alias not found: {alias}")
    options = params if params is not None else {}
    payload, task, fmt = build_payload(prompt=prompt, model=model, key=key, options=options)
    base = (key.base_url or "").strip().rstrip("/") or DEFAULT_BASE_URL
    resp = _post_speech(f"{base}/audio/speech", key.access_key, payload, timeout)

    target_dir = Path(output_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    if task == "separate":
        try:
            body = resp.json()
        except ValueError as exc:
            raise OpenRouterAudioError(f"OpenRouter 分轨响应非 JSON: {resp.text[:300]}") from exc
        raw_tracks = body.get("tracks") if isinstance(body, dict) else None
        if not isinstance(raw_tracks, list) or not raw_tracks:
            raise OpenRouterAudioError("OpenRouter 分轨响应缺少音轨列表")
        trusted = outbound_guard.origin(urlsplit(base))
        paths: list[str] = []
        tracks: list[dict[str, str]] = []
        for index, item in enumerate(raw_tracks[:6], 1):
            if not isinstance(item, dict):
                continue
            media_type = str(item.get("media_type") or "").lower()
            ext = "wav" if "wav" in media_type else "mp3"
            if isinstance(item.get("url"), str) and item["url"].startswith(("http://", "https://")):
                data = _download_track(item["url"], trusted)
            elif isinstance(item.get("audio"), str) and item["audio"]:
                data = base64.b64decode(item["audio"])
            else:
                raise OpenRouterAudioError("OpenRouter 分轨音轨缺少下载地址与音频数据")
            track_type = str(item.get("type") or "")[:32]
            label = re.sub("[^a-z]", "", track_type.lower()) or "track"
            target = target_dir / f"track-{index}-{label}.{ext}"
            target.write_bytes(data)
            if not is_valid_audio(target):
                target.unlink()
                raise RuntimeError(f"OpenRouter 返回的分轨音频文件头与 {ext} 不符")
            paths.append(str(target))
            tracks.append({"type": track_type, "description": str(item.get("description") or "")[:200]})
        if not paths:
            raise OpenRouterAudioError("OpenRouter 分轨未返回有效音频")
        options["output_roles"] = ["audio"] * len(paths)
        options["audio_tracks"] = tracks
        if on_params_changed:
            on_params_changed()
        return paths

    if not resp.content:
        raise OpenRouterAudioError("OpenRouter 音频接口返回空文件")
    content_type = str(resp.headers.get("content-type") or "").lower()
    if "json" in content_type or resp.content.lstrip().startswith((b"{", b"[")):
        raise OpenRouterAudioError(f"OpenRouter 音频接口返回了 JSON 而非音频: {resp.text[:500]}")
    target = target_dir / f"audio.{fmt}"
    target.write_bytes(resp.content)
    if not is_valid_audio(target):
        target.unlink()
        raise RuntimeError(f"OpenRouter 返回的音频文件头与 {fmt} 不符")
    options["output_roles"] = ["audio"]
    if on_params_changed:
        on_params_changed()
    return [str(target)]
