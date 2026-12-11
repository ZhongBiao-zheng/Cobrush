"""阿里 HappyWan / HappyWan-Prime 视频 caller（协议 `happywan`）。

覆盖三条路径：
1. 词元跳动 TokenDance（`happywan`、`happywan-prime`）：
   - `POST {gateway}/alibaba/happywan/v1/video-synthesis` + `GET {gateway}/alibaba/happywan/v1/tasks/{task_id}`
2. 阿里百炼 / MaaS 直连（`dashscope*.aliyuncs.com` / `*.maas.aliyuncs.com`）：
   - `POST {base}/services/aigc/video-generation/video-synthesis`（Header 带 `X-DashScope-Async: enable`）
   - `GET {base}/tasks/{task_id}`
3. 兔子 Tuzi（`happywan`、`happywan-prime`）：
   - `POST {root}/v1/videos`（平铺字段，不发 `Idempotency-Key`）+ `GET {root}/v1/videos/{id}`

支持 5 大任务：文生视频、首/尾/首尾帧（支持单独尾帧）、全模态参考（图 ≤50 / 视频 ≤10 / 音频 ≤10）、
视频编辑（`video_task="edit"`，锁定 `ratio="adaptive"` + `duration=-1`）、
视频延长（`video_task="extend"`，仅视频输入 + `ratio="adaptive"` + `duration` 2–45s）。
"""
from __future__ import annotations

import base64
import mimetypes
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import requests

from character_workflow.lib import keys as _keys
from character_workflow.lib import oss_upload
from character_workflow.lib.callers import task_submission, video_poll
from character_workflow.lib.callers.klingai_video import split_references
from character_workflow.lib.video_caps import HappyWanSpec, happywan_spec

DEFAULT_DASHSCOPE_BASE = "https://dashscope.aliyuncs.com/api/v1"
_SUCCESS = {"SUCCEEDED", "SUCCEED", "SUCCESS", "COMPLETED"}
_FAILURE = {"FAILED", "FAIL", "ERROR", "CANCELED", "CANCELLED", "UNKNOWN"}
_IMAGE_MIMES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
}
_AUDIO_MIMES = {".wav": "audio/wav", ".mp3": "audio/mpeg"}
_IMAGE_MAX_BYTES = 20 * 1024 * 1024
_AUDIO_MAX_BYTES = 15 * 1024 * 1024


class HappyWanVideoError(RuntimeError):
    pass


class HappyWanVideoUnconfirmed(HappyWanVideoError, task_submission.SubmissionUnconfirmed):
    """提交可能已被上游受理：不重发、不换家。"""


def _is_tuzi(base_url: str | None) -> bool:
    host = (urlsplit(str(base_url or "")).hostname or "").lower()
    return host == "tu-zi.com" or host.endswith(".tu-zi.com")


def _is_tokendance(key: Any) -> bool:
    host = (urlsplit(str(getattr(key, "base_url", None) or "")).hostname or "").lower()
    return getattr(key, "provider", None) == "tokendance" or "tokendance" in host


def _dashscope_endpoints(key: Any) -> tuple[str, str]:
    """返回 (submit_url, task_base_url)。"""
    raw = str(getattr(key, "base_url", None) or "").strip().rstrip("/") or DEFAULT_DASHSCOPE_BASE
    if _is_tokendance(key):
        root = raw[:-3] if raw.endswith("/v1") else raw
        api_root = f"{root}/alibaba/happywan/v1"
        return f"{api_root}/video-synthesis", f"{api_root}/tasks"
    return f"{raw}/services/aigc/video-generation/video-synthesis", f"{raw}/tasks"


def _tuzi_root(key: Any) -> str:
    raw = str(getattr(key, "base_url", None) or "").strip().rstrip("/")
    parts = urlsplit(raw)
    if not parts.scheme or not parts.netloc:
        raise HappyWanVideoError(f"无效的兔子 base_url: {raw!r}")
    return f"{parts.scheme}://{parts.netloc}"


def _json(resp: Any) -> dict[str, Any]:
    try:
        payload = resp.json()
    except Exception as exc:  # noqa: BLE001
        raise HappyWanVideoError(f"HappyWan 上游响应非 JSON: {getattr(resp, 'text', '')[:300]}") from exc
    if not isinstance(payload, dict):
        raise HappyWanVideoError(f"HappyWan 上游响应格式无效: {str(payload)[:300]}")
    return payload


def _err(payload: dict[str, Any], status_code: int) -> str:
    out = payload.get("output") if isinstance(payload.get("output"), dict) else {}
    err = payload.get("error")
    if isinstance(err, dict):
        err = err.get("message") or err.get("code")
    return str(
        out.get("message")
        or err
        or payload.get("message")
        or payload.get("code")
        or f"HappyWan 上游 HTTP {status_code}"
    )[:500]


def _image_url(source: str) -> str:
    s = str(source).strip()
    if s.startswith(("http://", "https://", "data:")):
        return s
    path = Path(s)
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise HappyWanVideoError(f"读取参考图失败: {s}: {exc}") from exc
    if len(raw) > _IMAGE_MAX_BYTES:
        try:
            return oss_upload.upload_for_url(s)
        except oss_upload.OssNotConfiguredError as exc:
            raise HappyWanVideoError("图片超过 20 MB 内联上限，请配置对象存储（OSS）或压缩图片") from exc
    mime = _IMAGE_MIMES.get(path.suffix.lower()) or mimetypes.guess_type(s)[0] or "image/png"
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


def _audio_url(source: str) -> str:
    s = str(source).strip()
    if s.startswith(("http://", "https://", "data:")):
        return s
    path = Path(s)
    mime = _AUDIO_MIMES.get(path.suffix.lower())
    if not mime:
        raise HappyWanVideoError("HappyWan 参考音频只支持 WAV 或 MP3")
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise HappyWanVideoError(f"读取参考音频失败: {s}: {exc}") from exc
    if len(raw) > _AUDIO_MAX_BYTES:
        raise HappyWanVideoError("HappyWan 参考音频单段不能超过 15 MB")
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


def _video_url(source: str) -> str:
    s = str(source).strip()
    if s.startswith(("http://", "https://")):
        return s
    if s.startswith("data:"):
        raise HappyWanVideoError("HappyWan 参考视频只支持公网 HTTP(S) 直链，不支持 Base64")
    try:
        return oss_upload.upload_for_url(s)
    except oss_upload.OssNotConfiguredError as exc:
        raise HappyWanVideoError("HappyWan 上传本机视频需要先配置对象存储（OSS）") from exc


def _normalize_resolution(raw: Any, spec: HappyWanSpec) -> str:
    value = str(raw or "720P").strip().upper()
    if value not in spec.resolutions:
        raise HappyWanVideoError(f"{spec.label} 不支持分辨率 {value}（支持 480P / 720P / 1080P）")
    return value


def _validate_and_split(
    prompt: str, model: str, params: dict[str, Any],
) -> tuple[
    HappyWanSpec, str, str, str | None, str | None,
    list[str], list[str], list[str], str, str, int | None, bool, bool,
]:
    spec = happywan_spec(model)
    if spec is None:
        raise HappyWanVideoError(f"不是 HappyWan 系列模型: {model!r}")
    text = (prompt or "").strip()
    video_task = str(params.get("video_task") or "generate").strip().lower()
    if video_task not in {"generate", "edit", "extend"}:
        raise HappyWanVideoError(f"不支持的视频任务类型: {video_task}")

    first, last, refs = split_references(params)
    videos = [str(item) for item in (params.get("reference_videos") or []) if item]
    audios = [str(item) for item in (params.get("reference_audios") or []) if item]

    if video_task == "edit":
        if first or last:
            raise HappyWanVideoError("视频编辑不能使用首尾帧，请通过参考视频传入源视频")
        if not videos:
            raise HappyWanVideoError("视频编辑至少需要 1 段参考视频")
        if not text:
            raise HappyWanVideoError("视频编辑需要非空提示词")
    elif video_task == "extend":
        if first or last or refs or audios:
            raise HappyWanVideoError("视频延长仅支持输入视频，不能同时传入图片或音频")
        if not videos:
            raise HappyWanVideoError("视频延长至少需要 1 段源视频")
    else:
        if (first or last) and (refs or videos or audios):
            raise HappyWanVideoError("HappyWan 首尾帧不能与全模态参考素材混用")
        if not text and not (first or last or refs or videos or audios):
            raise HappyWanVideoError("HappyWan 需要提示词或参考素材")

    if len(refs) > spec.max_images:
        raise HappyWanVideoError(f"HappyWan 最多参考 {spec.max_images} 张图片")
    if len(videos) > spec.max_videos:
        raise HappyWanVideoError(f"HappyWan 最多参考 {spec.max_videos} 段视频")
    if len(audios) > spec.max_audios:
        raise HappyWanVideoError(f"HappyWan 最多参考 {spec.max_audios} 段音频")

    resolution = _normalize_resolution(params.get("resolution"), spec)
    ratio = str(params.get("ratio") or params.get("aspect_ratio") or "adaptive").strip()
    if video_task in {"edit", "extend"}:
        ratio = "adaptive"
    elif ratio == "auto":
        ratio = "adaptive"
    elif ratio not in spec.ratios:
        raise HappyWanVideoError(f"HappyWan 不支持画幅 {ratio}")

    duration: int | None
    if video_task == "edit":
        duration = -1
    else:
        raw_dur = params.get("duration")
        duration = spec.default_duration if raw_dur is None else int(raw_dur)
        if duration != -1 and not spec.min_duration <= duration <= spec.max_duration:
            raise HappyWanVideoError(f"HappyWan 时长必须在 {spec.min_duration}–{spec.max_duration} 秒之间")

    audio = True if params.get("generate_audio") is None else bool(params.get("generate_audio"))
    watermark = bool(params.get("watermark", False))
    return (
        spec, text, video_task, first, last, refs, videos, audios,
        resolution, ratio, duration, audio, watermark,
    )


def build_dashscope_request(prompt: str, model: str, params: dict[str, Any]) -> dict[str, Any]:
    (
        _spec, text, video_task, first, last, refs, videos, audios,
        resolution, ratio, duration, audio, watermark,
    ) = _validate_and_split(prompt, model, params)

    media: list[dict[str, str]] = []
    if first:
        media.append({"type": "first_frame", "url": _image_url(first)})
    if last:
        media.append({"type": "last_frame", "url": _image_url(last)})
    for item in refs:
        media.append({"type": "reference_image", "url": _image_url(item)})
    for item in videos:
        media.append({"type": "reference_video", "url": _video_url(item)})
    for item in audios:
        media.append({"type": "reference_audio", "url": _audio_url(item)})

    inp: dict[str, Any] = {}
    if text:
        inp["prompt"] = text
    if media:
        inp["media"] = media

    ref_task_type = (
        video_task if video_task in {"edit", "extend"}
        else ("reference" if (refs or videos or audios) else "auto")
    )
    parameters: dict[str, Any] = {
        "resolution": resolution,
        "ratio": ratio,
        "duration": duration,
        "reference_task_type": ref_task_type,
        "audio": audio,
        "watermark": watermark,
    }
    return {"model": model, "input": inp, "parameters": parameters}


def build_tuzi_request(prompt: str, model: str, params: dict[str, Any]) -> dict[str, Any]:
    (
        _spec, text, video_task, first, last, refs, videos, audios,
        resolution, ratio, duration, audio, watermark,
    ) = _validate_and_split(prompt, model, params)

    ref_task_type = (
        video_task if video_task in {"edit", "extend"}
        else ("reference" if (refs or videos or audios) else "auto")
    )
    body: dict[str, Any] = {
        "model": model,
        "resolution": resolution,
        "ratio": ratio,
        "reference_task_type": ref_task_type,
        "audio": audio,
        "watermark": watermark,
    }
    if text:
        body["prompt"] = text
    if duration is not None and duration != -1:
        body["duration"] = duration
    elif video_task == "edit":
        body["duration"] = -1
    if first:
        body["first_frame"] = _image_url(first)
    if last:
        body["last_frame"] = _image_url(last)
    if refs:
        body["reference_images"] = [_image_url(item) for item in refs]
    if videos:
        body["reference_videos"] = [_video_url(item) for item in videos]
    if audios:
        body["reference_audio"] = [_audio_url(item) for item in audios]
    return body


def _sent_urls_from_body(body: dict[str, Any], *, tuzi: bool) -> set[str]:
    urls: list[str] = []
    if tuzi:
        for key in ("first_frame", "last_frame"):
            v = body.get(key)
            if isinstance(v, str) and v.startswith("http"):
                urls.append(v)
        for key in ("reference_images", "reference_videos", "reference_audio"):
            for item in body.get(key) or []:
                if isinstance(item, str) and item.startswith("http"):
                    urls.append(item)
    else:
        for item in (body.get("input") or {}).get("media") or []:
            if isinstance(item, dict) and isinstance(item.get("url"), str) and item["url"].startswith("http"):
                urls.append(item["url"])
    return video_poll.sent_url_set(urls)


def _submit(url: str, headers: dict[str, str], body: dict[str, Any], attempt: int,
            on_submission: Callable[[dict[str, Any]], None] | None) -> str:
    submitted = task_submission.submit_task(
        url=url,
        headers=headers,
        body=body,
        attempt=attempt,
        on_submission=on_submission,
        rejected=HappyWanVideoError,
        unconfirmed=HappyWanVideoUnconfirmed,
        noun="视频",
        reject_message=_err,
        timeout=(15, 120),
        allow_redirects=False,
    )
    payload = submitted.payload
    out = payload.get("output") if isinstance(payload.get("output"), dict) else {}
    task_id = (
        out.get("task_id")
        or payload.get("task_id")
        or payload.get("id")
        or ((payload.get("data") or {}).get("id") if isinstance(payload.get("data"), dict) else None)
    )
    if not isinstance(task_id, str) or not task_id.strip():
        raise submitted.unconfirmed(task_submission.MISSING_ID_UNCONFIRMED.format(noun="视频"))
    return task_id.strip()


def _poll_dashscope(
    *, task_base: str, headers: dict[str, str], task_id: str,
    max_polls: int, poll_interval: float, sent: set[str],
    should_cancel: Callable[[], bool] | None,
) -> str:
    url = f"{task_base}/{quote(task_id, safe='')}"
    for resp in video_poll.poll_responses(
        url=url, headers=headers, timeout=180, max_polls=max_polls,
        poll_interval=poll_interval, task_ref=task_id, error_cls=HappyWanVideoError,
        should_cancel=should_cancel,
    ):
        payload = _json(resp)
        if not resp.ok:
            raise HappyWanVideoError(video_poll.with_task_ref(_err(payload, resp.status_code), task_id))
        out = payload.get("output") if isinstance(payload.get("output"), dict) else {}
        status = str(out.get("task_status") or payload.get("task_status") or "").strip().upper()
        if status in _FAILURE:
            raise HappyWanVideoError(video_poll.with_task_ref(_err(payload, 200), task_id))
        if status in _SUCCESS:
            for candidate in (out.get("video_url"), out.get("url")):
                if isinstance(candidate, str) and candidate.startswith("http") and not video_poll.is_echoed_input(candidate, sent):
                    return candidate
            raise HappyWanVideoError(video_poll.with_task_ref("HappyWan 任务成功但未返回视频地址", task_id))
    raise HappyWanVideoError(f"HappyWan 任务轮询超时: {task_id}")


def _poll_tuzi(
    *, poll_base: str, headers: dict[str, str], task_id: str,
    max_polls: int, poll_interval: float, sent: set[str],
    should_cancel: Callable[[], bool] | None,
) -> str:
    url = f"{poll_base}/{quote(task_id, safe='')}"
    for resp in video_poll.poll_responses(
        url=url, headers=headers, timeout=180, max_polls=max_polls,
        poll_interval=poll_interval, task_ref=task_id, error_cls=HappyWanVideoError,
        should_cancel=should_cancel,
    ):
        payload = _json(resp)
        if not resp.ok:
            raise HappyWanVideoError(video_poll.with_task_ref(_err(payload, resp.status_code), task_id))
        status = str(payload.get("status") or "").strip().upper()
        if status in _FAILURE:
            raise HappyWanVideoError(video_poll.with_task_ref(_err(payload, 200), task_id))
        if status in _SUCCESS:
            meta = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
            for candidate in (payload.get("video_url"), meta.get("url")):
                if isinstance(candidate, str) and candidate.startswith("http") and not video_poll.is_echoed_input(candidate, sent):
                    return candidate
            return f"{url}/content"
    raise HappyWanVideoError(f"兔子 HappyWan 任务轮询超时: {task_id}")


def _download_mp4(url: str, output_dir: Path, index: int, *, task_ref: str,
                  headers: dict[str, str] | None = None) -> str:
    output_dir.mkdir(parents=True, exist_ok=True)
    try:
        resp = requests.get(url, headers=headers, timeout=600)
        resp.raise_for_status()
    except requests.RequestException as exc:
        raise HappyWanVideoError(
            video_poll.with_task_ref(f"下载 HappyWan 视频失败（源地址 {url}）: {exc}", task_ref)
        ) from exc
    path = output_dir / f"v{index}.mp4"
    path.write_bytes(resp.content)
    return str(path)


def render_video(
    *,
    prompt: str,
    model: str,
    alias: str | None,
    output_dir: Path | str,
    params: dict[str, Any] | None = None,
    max_polls: int = 240,
    poll_interval: float = 10.0,
    on_phase: Callable[[str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    on_task_id: Callable[[str], None] | None = None,
    on_submission: Callable[[dict[str, Any]], None] | None = None,
    **_kwargs: Any,
) -> list[str]:
    params = dict(params or {})
    key = _keys.find_by_alias(alias) if alias else None
    if key is None:
        raise HappyWanVideoError(f"未找到 Key: {alias}")

    tuzi = _is_tuzi(key.base_url)
    tokendance = _is_tokendance(key)
    if tuzi:
        root = _tuzi_root(key)
        submit_url = f"{root}/v1/videos"
        poll_base = submit_url
        headers = {"Authorization": f"Bearer {key.access_key}", "Content-Type": "application/json"}
    else:
        submit_url, poll_base = _dashscope_endpoints(key)
        headers = {"Authorization": f"Bearer {key.access_key}", "Content-Type": "application/json"}
        if not tokendance:
            headers["X-DashScope-Async"] = "enable"

    resume = _kwargs.get("resume_video")
    report = _kwargs.get("on_resume_state")
    task_ids: list[str] = []
    if resume:
        task_ids = [str(item["id"]) for item in resume.get("tasks") or []]
        sent = set(resume.get("sent") or [])
    else:
        body = build_tuzi_request(prompt, model, params) if tuzi else build_dashscope_request(prompt, model, params)
        sent = _sent_urls_from_body(body, tuzi=tuzi)
        n = max(1, min(4, int(params.get("n") or 1)))
        for index in range(n):
            if should_cancel and should_cancel():
                raise HappyWanVideoError("生成已按请求停止")
            task_id = _submit(submit_url, headers, body, index + 1, on_submission)
            if on_task_id:
                on_task_id(task_id)
            task_ids.append(task_id)
            if report:
                report({"tasks": [{"id": item} for item in task_ids], "sent": sorted(sent)})
    if on_phase:
        on_phase("sent")

    out_dir = Path(output_dir)
    paths: list[str] = []
    poll_headers = {"Authorization": f"Bearer {key.access_key}"}
    tuzi_origin = _tuzi_root(key) if tuzi else ""
    for task_id in task_ids:
        if tuzi:
            video_url = _poll_tuzi(
                poll_base=poll_base, headers=poll_headers, task_id=task_id,
                max_polls=max_polls, poll_interval=poll_interval, sent=sent, should_cancel=should_cancel,
            )
        else:
            video_url = _poll_dashscope(
                task_base=poll_base, headers=poll_headers, task_id=task_id,
                max_polls=max_polls, poll_interval=poll_interval, sent=sent, should_cancel=should_cancel,
            )
        if on_phase and not paths:
            on_phase("downloading")
        dl_headers = poll_headers if tuzi and video_url.startswith(tuzi_origin) else None
        paths.append(_download_mp4(video_url, out_dir, len(paths) + 1, task_ref=task_id, headers=dl_headers))
    return paths
