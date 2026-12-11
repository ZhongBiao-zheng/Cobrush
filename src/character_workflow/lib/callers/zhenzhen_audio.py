"""贞贞工坊（api.seedance.nz）Seed Audio 1.5 caller（协议 `zhenzhen-seed-audio`）。

契约源：https://api.seedance.nz/docs/doubao-seed-audio-1.5.md
- 国内版 `doubao-seed-audio-1.5` 与海外版 `dola-seed-audio-1.5` 参数完全一致
- 自动按任务路由：
  - 文生 / 参考图 / 参考音频 → `{base}` via `POST /v1/audio/generations`
  - 视频配声（带参考视频） → `{base}-video-voice-over` via `POST /v1/audio/generations`
  - 视频翻配（dub） → `{base}-video-dubbing` via `POST /v1/video/generations`（无 prompt）
  - 音频分轨（separate） → `{base}-separation` via `POST /v1/audio/generations`
- 不发送 `speaker`（1.5 在贞贞工坊上显式拒绝 `speaker` 字段，音色克隆仅靠 `metadata.audio_urls`）。
- 本地素材走免费 `POST /v1/files/upload`（≤50 MB 无需 OSS）。
"""
from __future__ import annotations

import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

from character_workflow.lib import keys
from character_workflow.lib.audio_caps import AUDIO_CAPS, normalize_speech_params, validate_audio_inputs
from character_workflow.lib.callers import zhenzhen_common as zz

PROTOCOL = "zhenzhen-seed-audio"
_AUDIO_EXTS = {".wav", ".mp3"}
_VIDEO_EXTS = {".mp4", ".mov"}
_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
_VARIANT_SUFFIX = re.compile(r"-(?:video-voice-over|video-dubbing|separation)$")


def _base_model(model: str) -> str:
    bare = (model or "").strip().lower()
    bare = _VARIANT_SUFFIX.sub("", bare)
    if bare.startswith("dola-seed-audio-1.5"):
        return "dola-seed-audio-1.5"
    return "doubao-seed-audio-1.5"


def _extract_audio_items(payload: dict[str, Any], *, separate: bool) -> list[tuple[str, str, str]]:
    """返回 [(url, role_type, description), ...]。"""
    outer = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    inner = outer.get("data") if isinstance(outer.get("data"), dict) else {}
    content = inner.get("content") if isinstance(inner.get("content"), dict) else (
        outer.get("content") if isinstance(outer.get("content"), dict) else {}
    )
    items: list[tuple[str, str, str]] = []
    if separate:
        stems = content.get("stems")
        if isinstance(stems, list):
            for stem in stems:
                if isinstance(stem, dict) and isinstance(stem.get("audio_url"), str) and stem["audio_url"]:
                    items.append((
                        stem["audio_url"],
                        str(stem.get("role") or stem.get("type") or "")[:32],
                        str(stem.get("label") or stem.get("description") or "")[:200],
                    ))
    if not items:
        urls = content.get("audio_urls")
        if isinstance(urls, list):
            for url in urls:
                if isinstance(url, str) and url.startswith(("http://", "https://")):
                    items.append((url, "", ""))
    if not items:
        for candidate in (content.get("audio_url"), outer.get("result_url"), payload.get("result_url")):
            if isinstance(candidate, str) and candidate.startswith(("http://", "https://")):
                items.append((candidate, "", ""))
                break
    return items


def _extract_dub_video_url(payload: dict[str, Any]) -> str | None:
    outer = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    inner = outer.get("data") if isinstance(outer.get("data"), dict) else {}
    content = inner.get("content") if isinstance(inner.get("content"), dict) else {}
    for candidate in (outer.get("result_url"), content.get("video_url"), payload.get("result_url")):
        if isinstance(candidate, str) and candidate.startswith(("http://", "https://")):
            return candidate
    return None


def build_request(
    *,
    prompt: str,
    model: str,
    key: Any,
    options: dict[str, Any],
) -> tuple[str, dict[str, Any], str, str]:
    """返回 (endpoint_path, body, task, fmt)。"""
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
    base = _base_model(model)
    fmt = settings["response_format"]
    if task == "separate":
        audio_url = zz.ensure_public_url(
            audios[0], base_url=key.base_url, api_key=key.access_key,
            allowed_exts=_AUDIO_EXTS, kind_label="音频",
        )
        return "/v1/audio/generations", {
            "model": f"{base}-separation",
            "prompt": text,
            "metadata": {"audio_urls": [audio_url], "format": fmt},
        }, task, fmt

    if task == "dub":
        video_url = zz.ensure_public_url(
            videos[0], base_url=key.base_url, api_key=key.access_key,
            allowed_exts=_VIDEO_EXTS, kind_label="视频",
        )
        return "/v1/video/generations", {
            "model": f"{base}-video-dubbing",
            "metadata": {
                "video_url": video_url,
                "target_language": settings["dub_language"],
            },
        }, task, fmt

    metadata: dict[str, Any] = {"format": fmt, "sample_rate": "44100"}
    if settings.get("loudness"):
        metadata["loudness_rate"] = settings["loudness"]
    if settings.get("pitch"):
        metadata["pitch_rate"] = settings["pitch"]
    if not videos:
        speech_rate = round((settings["speed"] - 1) * 100)
        if speech_rate:
            metadata["speech_rate"] = speech_rate
    if audios:
        metadata["audio_urls"] = [
            zz.ensure_public_url(
                item, base_url=key.base_url, api_key=key.access_key,
                allowed_exts=_AUDIO_EXTS, kind_label="参考音频",
            )
            for item in audios
        ]
    body: dict[str, Any] = {"prompt": text, "metadata": metadata}
    if videos:
        body["model"] = f"{base}-video-voice-over"
        metadata["video_url"] = zz.ensure_public_url(
            videos[0], base_url=key.base_url, api_key=key.access_key,
            allowed_exts=_VIDEO_EXTS, kind_label="参考视频",
        )
    else:
        body["model"] = base
        if images:
            body["images"] = [
                zz.ensure_public_url(
                    item, base_url=key.base_url, api_key=key.access_key,
                    allowed_exts=_IMAGE_EXTS, kind_label="参考图",
                )
                for item in images
            ]
    return "/v1/audio/generations", body, task, fmt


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
    on_params_changed: Callable[[], None] | None = None,
    **_kwargs: Any,
) -> list[str]:
    from character_workflow.lib.job_runner import is_valid_audio

    key = keys.find_by_alias(alias)
    if key is None:
        raise ValueError(f"alias not found: {alias}")
    options = params if params is not None else {}
    endpoint_path, body, task, fmt = build_request(
        prompt=prompt, model=model, key=key, options=options,
    )
    if should_cancel and should_cancel():
        raise ValueError("生成已按请求停止")
    task_id = zz.submit_generation(
        base_url=key.base_url,
        api_key=key.access_key,
        endpoint_path=endpoint_path,
        body=body,
        attempt=1,
        on_submission=on_submission,
        noun="音频",
    )
    if on_task_id:
        on_task_id(task_id)
    if on_phase:
        on_phase("sent")
    payload = zz.poll_task(
        base_url=key.base_url,
        api_key=key.access_key,
        endpoint_path=endpoint_path,
        task_id=task_id,
        max_polls=max_polls,
        poll_interval=poll_interval,
        should_cancel=should_cancel,
    )
    cost = zz.extract_usage_cny(payload)
    if cost is not None:
        options["actual_cost_cny"] = cost
        if on_params_changed:
            on_params_changed()

    separate = task == "separate"
    items = _extract_audio_items(payload, separate=separate)
    if not items:
        raise zz.ZhenzhenError("贞贞工坊音频任务成功但未返回音频地址")
    if len(items) > (6 if separate else 1):
        items = items[: (6 if separate else 1)]

    if on_phase:
        on_phase("downloading")
    target_dir = Path(output_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    paths: list[str] = []
    tracks: list[dict[str, str]] = []
    for index, (url, track_type, desc) in enumerate(items, 1):
        resp_headers: dict[str, str] = {}
        data = zz.download_bytes(url, base_url=key.base_url, max_mb=128, response_headers=resp_headers)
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
            raise RuntimeError(f"贞贞工坊返回的音频文件头与 {ext} 不符")
        paths.append(str(target))
        tracks.append({"type": track_type, "description": desc})

    roles = ["audio"] * len(paths)
    if task == "dub" and options.get("dub_video", True):
        video_url = _extract_dub_video_url(payload)
        if video_url and video_url not in {item[0] for item in items}:
            resp_headers = {}
            video_bytes = zz.download_bytes(
                video_url, base_url=key.base_url, max_mb=256, response_headers=resp_headers,
            )
            mime = resp_headers.get("content-type", "").partition(";")[0].lower().strip()
            suffix = ".mov" if mime == "video/quicktime" or video_url.lower().endswith(".mov") else ".mp4"
            target = target_dir / f"video{suffix}"
            target.write_bytes(video_bytes)
            paths.append(str(target))
            roles.append("video")

    options["output_roles"] = roles
    if separate:
        options["audio_tracks"] = tracks
    if on_params_changed:
        on_params_changed()
    return paths
