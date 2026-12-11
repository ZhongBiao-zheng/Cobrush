"""EvoLink Seed Audio 1.5 caller（协议 `evolink-seed-audio`）。

契约源：https://evolink.ai/docs/en/api-manual/audio-series/seed-audio-1.5/
- 统一提交 `POST https://api.evolink.ai/v1/audios/generations` + 轮询 `GET /v1/tasks/{id}`
- 画师只需登记基础入口 `seed-audio-1.5`，按任务与输入自动切换：
  - `seed-audio-1.5`（文生 / 图生声 / 参考音色）
  - `seed-audio-1.5-video-to-audio`（带参考视频的配声）
  - `seed-audio-1.5-video-dubbing`（视频翻配）
  - `seed-audio-1.5-audio-separation`（音频分轨）
- 本地图片走 EvoLink 自带文件上传；本地音频 / 视频经 OSS 转公网直链。
"""
from __future__ import annotations

import math
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import requests

from character_workflow.lib import keys, oss_upload, outbound_guard
from character_workflow.lib.audio_caps import AUDIO_CAPS, normalize_speech_params, validate_audio_inputs
from character_workflow.lib.callers import evolink as _evo
from character_workflow.lib.callers import task_submission, video_poll

PROTOCOL = "evolink-seed-audio"
_AUDIO_EXTS = {".wav", ".mp3"}
_VIDEO_EXTS = {".mp4", ".mov"}


class EvoLinkAudioError(RuntimeError):
    pass


class EvoLinkAudioUnconfirmed(EvoLinkAudioError, task_submission.SubmissionUnconfirmed):
    """提交可能已被上游受理：不重发、不换家。"""


def _media_url(source: str, *, allowed_exts: set[str], label: str) -> str:
    raw = str(source).strip()
    if raw.startswith(("http://", "https://")):
        suffix = Path(urlsplit(raw).path).suffix.lower()
        if suffix and suffix not in allowed_exts:
            raise EvoLinkAudioError(f"EvoLink Seed Audio 不支持的{label}格式：{suffix}")
        try:
            return _evo._public_url(raw)
        except _evo.EvoLinkError as exc:
            raise EvoLinkAudioError(str(exc)) from exc
    path = Path(raw)
    if path.suffix.lower() not in allowed_exts:
        raise EvoLinkAudioError(f"EvoLink Seed Audio 只接受 {', '.join(sorted(allowed_exts))} {label}")
    try:
        return oss_upload.upload_for_url(str(path))
    except oss_upload.OssNotConfiguredError as exc:
        raise EvoLinkAudioError(f"EvoLink 上传本机{label}需要先配置对象存储（OSS）") from exc


def _image_url(source: str, key: Any) -> str:
    try:
        return _evo._reference_url(str(source), key)
    except _evo.EvoLinkError as exc:
        raise EvoLinkAudioError(str(exc)) from exc


def build_request(
    *,
    prompt: str,
    model: str,
    key: Any,
    options: dict[str, Any],
) -> tuple[dict[str, Any], str, str, bool]:
    """返回 (body, task, fmt, want_subtitles)。"""
    del model
    caps = AUDIO_CAPS[PROTOCOL]
    text = prompt.strip()
    task = options.get("audio_task") if options.get("audio_task") is not None else "generate"
    if not text and task != "dub":
        raise ValueError("请输入提示词")
    if task != "dub" and len(text) > caps.max_chars:
        raise ValueError(f"提示词不能超过 {caps.max_chars} 字")
    settings = normalize_speech_params(caps, options)
    audios = [str(item) for item in (options.get("reference_audios") or []) if item]
    images = [str(item) for item in (options.get("reference_images") or []) if item]
    videos = [str(item) for item in (options.get("reference_videos") or []) if item]
    validate_audio_inputs(
        caps,
        task=task,
        voice="",
        audio=len(audios),
        image=len(images),
        video=len(videos),
        dub_language=settings.get("dub_language"),
    )
    fmt = settings["response_format"]
    want_subtitles = bool(settings.get("subtitles"))
    if task == "separate":
        return {
            "model": "seed-audio-1.5-audio-separation",
            "prompt": text,
            "audio_urls": [_media_url(audios[0], allowed_exts=_AUDIO_EXTS, label="音频")],
            "format": fmt,
            "sample_rate": 44100,
        }, task, fmt, False

    if task == "dub":
        body: dict[str, Any] = {
            "model": "seed-audio-1.5-video-dubbing",
            "video_urls": [_media_url(videos[0], allowed_exts=_VIDEO_EXTS, label="视频")],
            "target_language": settings["dub_language"],
            "return_video": bool(settings.get("dub_video", True)),
            "format": fmt,
            "sample_rate": 44100,
        }
        if want_subtitles:
            body["subtitles"] = True
            body["source_subtitles"] = True
        return body, task, fmt, want_subtitles

    body = {
        "model": "seed-audio-1.5-video-to-audio" if videos else "seed-audio-1.5",
        "prompt": text,
        "format": fmt,
        "sample_rate": 44100,
    }
    if settings.get("loudness"):
        body["loudness_rate"] = settings["loudness"]
    if settings.get("pitch"):
        body["pitch_rate"] = settings["pitch"]
    if not videos:
        speech_rate = round((settings["speed"] - 1) * 100)
        if speech_rate:
            body["speech_rate"] = speech_rate
    if want_subtitles:
        body["subtitles"] = True
    if videos:
        body["video_urls"] = [_media_url(videos[0], allowed_exts=_VIDEO_EXTS, label="视频")]
        body["return_video"] = bool(settings.get("dub_video", True))
    elif images:
        body["image_urls"] = [_image_url(images[0], key)]
    if audios:
        body["audio_urls"] = [
            _media_url(item, allowed_exts=_AUDIO_EXTS, label="参考音频") for item in audios
        ]
    return body, task, fmt, want_subtitles


def _usd(payload: dict[str, Any]) -> float | None:
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
    cost = usage.get("cost") if isinstance(usage.get("cost"), dict) else {}
    usd = cost.get("usd")
    if isinstance(usd, (int, float)) and not isinstance(usd, bool) and math.isfinite(usd) and usd >= 0:
        return float(usd)
    return None


def _extract_artifacts(
    payload: dict[str, Any], *, sent: set[str],
) -> tuple[list[tuple[str, str, str]], str | None, str | None, str | None]:
    """返回 (audios[(url, type, desc)], video_url, subtitle_url, source_subtitle_url)。"""
    audios: list[tuple[str, str, str]] = []
    video_url: str | None = None
    subtitle_url: str | None = None
    source_subtitle_url: str | None = None

    def classify(url: str, kind_hint: str = "", track_type: str = "", desc: str = "") -> None:
        nonlocal video_url, subtitle_url, source_subtitle_url
        if not isinstance(url, str) or not url.startswith(("http://", "https://")):
            return
        if video_poll.is_echoed_input(url, sent):
            return
        low = urlsplit(url).path.lower()
        hint = kind_hint.lower()
        if "source" in hint and (low.endswith(".srt") or "subtitle" in hint):
            source_subtitle_url = source_subtitle_url or url
        elif low.endswith(".srt") or "subtitle" in hint:
            subtitle_url = subtitle_url or url
        elif low.endswith((".mp4", ".mov")) or hint == "video":
            video_url = video_url or url
        else:
            if url not in {item[0] for item in audios}:
                audios.append((url, track_type[:32], desc[:200]))

    result_data = payload.get("result_data")
    if isinstance(result_data, dict):
        for item in result_data.get("audios") or []:
            if isinstance(item, dict) and item.get("url"):
                classify(
                    str(item["url"]),
                    "audio",
                    str(item.get("type") or item.get("role") or ""),
                    str(item.get("description") or item.get("label") or ""),
                )
        if result_data.get("video_url"):
            classify(str(result_data["video_url"]), "video")
        for field, hint in (("subtitles", "subtitle"), ("subtitles_source", "subtitle_source")):
            for item in result_data.get(field) or []:
                if isinstance(item, dict) and item.get("url") and item.get("format", "srt") == "srt":
                    classify(str(item["url"]), hint)
    elif isinstance(result_data, list):
        for item in result_data:
            if isinstance(item, dict) and item.get("url"):
                classify(
                    str(item["url"]),
                    str(item.get("kind") or item.get("media_type") or ""),
                    str(item.get("type") or item.get("role") or ""),
                    str(item.get("description") or item.get("label") or ""),
                )

    for url in payload.get("results") or []:
        if isinstance(url, str):
            classify(url)
    return audios, video_url, subtitle_url, source_subtitle_url


def _download(url: str, trusted: outbound_guard.Origin, max_mb: int = 128,
              headers_out: dict[str, str] | None = None) -> bytes:
    try:
        return outbound_guard.fetch(
            url,
            trusted=trusted,
            max_bytes=max_mb * 1024 * 1024,
            **({"response_headers": headers_out} if headers_out is not None else {}),
        )
    except (requests.RequestException, outbound_guard.OutboundError) as exc:
        raise EvoLinkAudioError(f"EvoLink 下载音频产物失败（源地址 {url}）：{exc}") from exc


def render(
    *,
    prompt: str,
    model: str,
    alias: str,
    output_dir: Path | str,
    params: dict[str, Any] | None = None,
    max_polls: int = 240,
    poll_interval: float = 4.0,
    on_phase: Callable[[str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    on_task_id: Callable[[str], None] | None = None,
    on_submission: Callable[[dict[str, Any]], None] | None = None,
    on_cost_usd: Callable[[float], None] | None = None,
    on_params_changed: Callable[[], None] | None = None,
    **_kwargs: Any,
) -> list[str]:
    from character_workflow.lib.job_runner import is_valid_audio

    key = keys.find_by_alias(alias)
    if key is None:
        raise ValueError(f"alias not found: {alias}")
    try:
        root = _evo._api_root(key)
    except _evo.EvoLinkError as exc:
        raise EvoLinkAudioError(str(exc)) from exc
    options = params if params is not None else {}
    body, task, fmt, want_subtitles = build_request(
        prompt=prompt, model=model, key=key, options=options,
    )
    sent = video_poll.sent_url_set([
        *(body.get("image_urls") or []),
        *(body.get("audio_urls") or []),
        *(body.get("video_urls") or []),
    ])
    if should_cancel and should_cancel():
        raise ValueError("生成已按请求停止")
    submitted = task_submission.submit_task(
        url=f"{root}/v1/audios/generations",
        headers={"Authorization": f"Bearer {key.access_key}"},
        body=body,
        attempt=1,
        on_submission=on_submission,
        rejected=EvoLinkAudioError,
        unconfirmed=EvoLinkAudioUnconfirmed,
        noun="音频",
        reject_message=lambda payload, status: _evo._error(payload, status, key.access_key),
        timeout=(15, 120),
        allow_redirects=False,
    )
    task_id = submitted.payload.get("id")
    if not isinstance(task_id, str) or not task_id:
        raise submitted.unconfirmed(task_submission.MISSING_ID_UNCONFIRMED.format(noun="音频"))
    if on_task_id:
        on_task_id(task_id)
    if on_phase:
        on_phase("sent")

    completed: dict[str, Any] | None = None
    for resp in video_poll.poll_responses(
        url=f"{root}/v1/tasks/{quote(task_id, safe='')}",
        headers={"Authorization": f"Bearer {key.access_key}"},
        timeout=60,
        max_polls=max_polls,
        poll_interval=poll_interval,
        task_ref=task_id,
        error_cls=EvoLinkAudioError,
        should_cancel=should_cancel,
    ):
        try:
            payload = _evo._json(resp)
        except _evo.EvoLinkError as exc:
            raise EvoLinkAudioError(str(exc)) from exc
        if not resp.ok:
            raise EvoLinkAudioError(video_poll.with_task_ref(
                _evo._error(payload, resp.status_code, key.access_key), task_id,
            ))
        status = str(payload.get("status") or "").lower()
        if status == "failed":
            raise EvoLinkAudioError(video_poll.with_task_ref(
                _evo._error(payload, 200, key.access_key), task_id,
            ))
        if status == "completed":
            completed = payload
            break
    if completed is None:
        raise EvoLinkAudioError(f"EvoLink 音频任务轮询超时: {task_id}")

    usd = _usd(completed)
    if on_cost_usd and usd is not None:
        on_cost_usd(usd)

    separate = task == "separate"
    audios, video_url, subtitle_url, source_subtitle_url = _extract_artifacts(completed, sent=sent)
    if not audios:
        raise EvoLinkAudioError(video_poll.with_task_ref("EvoLink 音频任务成功但未返回音频地址", task_id))
    if len(audios) > (6 if separate else 1):
        audios = audios[: (6 if separate else 1)]

    if on_phase:
        on_phase("downloading")
    target_dir = Path(output_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    trusted = outbound_guard.origin(urlsplit(root))
    paths: list[str] = []
    tracks: list[dict[str, str]] = []
    for index, (url, track_type, desc) in enumerate(audios, 1):
        resp_headers: dict[str, str] = {}
        data = _download(url, trusted, max_mb=128, headers_out=resp_headers)
        mime = resp_headers.get("content-type", "").partition(";")[0].lower().strip()
        ext = "mp3" if mime == "audio/mpeg" or url.lower().endswith(".mp3") else (
            "wav" if mime in {"audio/wav", "audio/x-wav"} or url.lower().endswith(".wav") else fmt
        )
        label = re.sub("[^a-z]", "", track_type.lower()) or "track"
        name = f"track-{index}-{label}" if separate else "audio"
        target = target_dir / f"{name}.{ext}"
        target.write_bytes(data)
        if not is_valid_audio(target):
            target.unlink()
            raise RuntimeError(f"EvoLink 返回的音频文件头与 {ext} 不符")
        paths.append(str(target))
        tracks.append({"type": track_type, "description": desc})

    roles = ["audio"] * len(paths)
    if video_url and body.get("return_video"):
        resp_headers = {}
        video_bytes = _download(video_url, trusted, max_mb=256, headers_out=resp_headers)
        mime = resp_headers.get("content-type", "").partition(";")[0].lower().strip()
        suffix = ".mov" if mime == "video/quicktime" or video_url.lower().endswith(".mov") else ".mp4"
        target = target_dir / f"video{suffix}"
        target.write_bytes(video_bytes)
        paths.append(str(target))
        roles.append("video")
    if want_subtitles and subtitle_url:
        sub_bytes = _download(subtitle_url, trusted, max_mb=16)
        sub_bytes.decode("utf-8")
        target = target_dir / "subtitle.srt"
        target.write_bytes(sub_bytes)
        paths.append(str(target))
        roles.append("subtitle")
    if want_subtitles and task == "dub" and source_subtitle_url:
        sub_bytes = _download(source_subtitle_url, trusted, max_mb=16)
        sub_bytes.decode("utf-8")
        target = target_dir / "subtitle_source.srt"
        target.write_bytes(sub_bytes)
        paths.append(str(target))
        roles.append("subtitle_source")

    options["output_roles"] = roles
    if separate:
        options["audio_tracks"] = tracks
    if on_params_changed:
        on_params_changed()
    return paths
