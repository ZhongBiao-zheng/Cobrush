"""Sand.ai MAGI-2 视频 caller（协议 `magi`，覆盖词元跳动 TokenDance 与兔子 Tuzi）。

渠道契约：
1. 词元跳动 TokenDance（`magi-2`）：
   - 文生与全模态参考：原生 `sand:generations` — `POST {gateway}/sandai/v2/generations` +
     轮询 `GET {gateway}/sandai/v2/generations/{id}`；本地图片/视频/音频 ≤64 MiB 走免费
     `POST {gateway}/sandai/v1/assets` 换取 `assetId`（超限经 OSS 转公网 HTTPS URL）。
   - 首帧 / 首尾帧：TokenDance 同模型声明支持 `seedance:generations`，委托
     `volcengine_video.render_video` 走 `{gateway}/ark/v3/generations/tasks`（`content[]` 首尾帧）。
2. 兔子 Tuzi（`magi-2`）：
   - 统一入口 `POST {root}/v1/videos`（严禁传 `Idempotency-Key`，否则 400）+ 轮询 `GET {root}/v1/videos/{id}`。
   - 文生与全模态参考走 DMC `parts[]` + `aspectRatio`；首帧 / 首尾帧走 DMC `content[]` + `ratio`。
   - 参考素材必须为公网 HTTPS URL（本地文件经 OSS 上传）。
"""
from __future__ import annotations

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
from character_workflow.lib.video_caps import MagiSpec, magi_spec

_SAND_UPLOAD_MAX_BYTES = 64 * 1024 * 1024
_SAND_SUCCESS = {"SUCCEEDED", "COMPLETED", "SUCCESS"}
_SAND_FAILURE = {"FAILED", "FAIL", "CANCELED", "CANCELLED", "ERROR"}
_TUZI_SUCCESS = {"COMPLETED", "SUCCEEDED", "SUCCESS"}
_TUZI_FAILURE = {"FAILED", "FAIL", "ERROR", "CANCELED", "CANCELLED"}


class MagiVideoError(RuntimeError):
    pass


class MagiVideoUnconfirmed(MagiVideoError, task_submission.SubmissionUnconfirmed):
    """提交可能已被上游受理：不重发、不换家。"""


def _is_tuzi(base_url: str | None) -> bool:
    host = (urlsplit(str(base_url or "")).hostname or "").lower()
    return host == "tu-zi.com" or host.endswith(".tu-zi.com")


def _is_tokendance(key: Any) -> bool:
    host = (urlsplit(str(getattr(key, "base_url", None) or "")).hostname or "").lower()
    return getattr(key, "provider", None) == "tokendance" or "tokendance" in host


def _gateway_root(key: Any) -> str:
    raw = str(getattr(key, "base_url", None) or "").strip().rstrip("/")
    if not raw:
        raise MagiVideoError("缺少供应商 base_url")
    if _is_tuzi(raw):
        parts = urlsplit(raw)
        return f"{parts.scheme}://{parts.netloc}"
    return raw[:-3] if raw.endswith("/v1") else raw


def _json(resp: Any) -> dict[str, Any]:
    try:
        payload = resp.json()
    except Exception as exc:  # noqa: BLE001
        raise MagiVideoError(f"MAGI-2 上游响应非 JSON: {getattr(resp, 'text', '')[:300]}") from exc
    if not isinstance(payload, dict):
        raise MagiVideoError(f"MAGI-2 上游响应格式无效: {str(payload)[:300]}")
    return payload


def _err(payload: dict[str, Any], status_code: int) -> str:
    err = payload.get("error")
    if isinstance(err, dict):
        err = err.get("message") or err.get("code")
    return str(err or payload.get("message") or f"MAGI-2 上游 HTTP {status_code}")[:500]


def _validate_common(
    prompt: str, model: str, params: dict[str, Any],
) -> tuple[MagiSpec, str, str | None, str | None, list[str], list[str], list[str], int, str, bool]:
    spec = magi_spec(model)
    if spec is None:
        raise MagiVideoError(f"不是 MAGI-2 模型: {model!r}")
    text = (prompt or "").strip()
    if not text:
        raise MagiVideoError("MAGI-2 需要非空提示词")
    if len(text) > 15_000:
        raise MagiVideoError("MAGI-2 提示词不能超过 15000 字")

    first, last, refs = split_references(params)
    videos = [str(item) for item in (params.get("reference_videos") or []) if item]
    audios = [str(item) for item in (params.get("reference_audios") or []) if item]
    if last and not first:
        raise MagiVideoError("MAGI-2 不支持只设置尾帧，请先设置首帧")
    if (first or last) and (refs or videos or audios):
        raise MagiVideoError("MAGI-2 首尾帧不能与全能参考素材混用")
    if len(refs) > spec.max_images:
        raise MagiVideoError(f"MAGI-2 最多参考 {spec.max_images} 张图片")
    if len(videos) > spec.max_videos:
        raise MagiVideoError(f"MAGI-2 最多参考 {spec.max_videos} 段视频")
    if len(audios) > spec.max_audios:
        raise MagiVideoError(f"MAGI-2 最多参考 {spec.max_audios} 段音频")

    raw_dur = params.get("duration")
    duration = spec.default_duration if raw_dur is None else int(raw_dur)
    if not spec.min_duration <= duration <= spec.max_duration:
        raise MagiVideoError(f"MAGI-2 时长必须在 {spec.min_duration}–{spec.max_duration} 秒之间")

    resolution = str(params.get("resolution") or "1080p").strip().lower()
    if resolution != "1080p":
        raise MagiVideoError(f"MAGI-2 仅支持 1080p，不支持 {resolution}")

    ratio = str(params.get("ratio") or params.get("aspect_ratio") or "16:9").strip()
    if ratio in ("", "adaptive", "auto"):
        ratio = "16:9"
    if ratio not in spec.ratios:
        raise MagiVideoError(f"MAGI-2 不支持画幅 {ratio}")

    generate_audio = True if params.get("generate_audio") is None else bool(params.get("generate_audio"))
    return spec, text, first, last, refs, videos, audios, duration, ratio, generate_audio


def _https_url_via_oss(source: str, label: str) -> str:
    raw = str(source).strip()
    if raw.startswith(("http://", "https://")):
        return raw
    if raw.startswith("data:"):
        raise MagiVideoError(f"兔子 MAGI-2 {label}只支持公网 HTTPS 直链，不支持 Base64")
    try:
        return oss_upload.upload_for_url(raw)
    except oss_upload.OssNotConfiguredError as exc:
        raise MagiVideoError(f"兔子 MAGI-2 上传本机{label}需要先配置对象存储（OSS）") from exc


def _sand_asset_source(source: str, key: Any, label: str) -> dict[str, str]:
    """TokenDance Sand 素材源：公网 URL 直接传 url；本地文件 ≤64 MiB 走免费 /sandai/v1/assets。"""
    raw = str(source).strip()
    if raw.startswith(("http://", "https://")):
        return {"url": raw}
    path = Path(raw)
    if not path.is_file():
        raise MagiVideoError(f"找不到本地{label}：{raw}")
    if path.stat().st_size > _SAND_UPLOAD_MAX_BYTES:
        try:
            return {"url": oss_upload.upload_for_url(raw)}
        except oss_upload.OssNotConfiguredError as exc:
            raise MagiVideoError(f"{label}超过 TokenDance 64 MiB 上传上限，请配置对象存储（OSS）") from exc
    root = _gateway_root(key)
    mime = mimetypes.guess_type(path.name.lower())[0] or "application/octet-stream"
    try:
        with path.open("rb") as handle:
            resp = requests.post(
                f"{root}/sandai/v1/assets",
                headers={"Authorization": f"Bearer {key.access_key}"},
                files={"file": (path.name, handle, mime)},
                timeout=(15, 180),
                allow_redirects=False,
            )
    except requests.RequestException as exc:
        raise MagiVideoError(f"TokenDance MAGI-2 上传{label}失败：{exc}") from exc
    payload = _json(resp)
    if not resp.ok:
        raise MagiVideoError(f"TokenDance MAGI-2 上传{label}被拒：{_err(payload, resp.status_code)}")
    asset_id = payload.get("id") or (payload.get("data") or {}).get("id") if isinstance(payload.get("data"), dict) else payload.get("id")
    if not isinstance(asset_id, str) or not asset_id.strip():
        raise MagiVideoError("TokenDance MAGI-2 素材上传未返回有效 id")
    return {"assetId": asset_id.strip()}


def build_tokendance_request(
    prompt: str, model: str, params: dict[str, Any], key: Any,
) -> dict[str, Any]:
    _spec, text, first, last, refs, videos, audios, duration, ratio, generate_audio = _validate_common(
        prompt, model, params,
    )
    if first or last:
        raise MagiVideoError("首尾帧请求应委托 seedance 协议处理")
    parts: list[dict[str, Any]] = [{"type": "text", "text": text}]
    for item in refs:
        parts.append({"type": "reference_image", "image": _sand_asset_source(item, key, "参考图")})
    for item in videos:
        parts.append({"type": "reference_video", "video": _sand_asset_source(item, key, "参考视频")})
    for item in audios:
        parts.append({"type": "reference_audio", "audio": _sand_asset_source(item, key, "参考音频")})
    body: dict[str, Any] = {
        "model": model,
        "parts": parts,
        "duration": duration,
        "aspectRatio": ratio,
        "resolution": "1080p",
        "generateAudio": generate_audio,
        "watermark": bool(params.get("watermark", False)),
    }
    seed = params.get("seed")
    if seed is not None and int(seed) >= 0:
        body["seed"] = int(seed)
    return body


def build_tuzi_request(prompt: str, model: str, params: dict[str, Any]) -> dict[str, Any]:
    _spec, text, first, last, refs, videos, audios, duration, ratio, generate_audio = _validate_common(
        prompt, model, params,
    )
    if first:
        content: list[dict[str, Any]] = [
            {"type": "text", "text": text},
            {"type": "image_url", "image_url": {"url": _https_url_via_oss(first, "首帧图")}, "role": "first_frame"},
        ]
        if last:
            content.append(
                {"type": "image_url", "image_url": {"url": _https_url_via_oss(last, "尾帧图")}, "role": "last_frame"},
            )
        body_fl: dict[str, Any] = {
            "model": model,
            "content": content,
            "duration": duration,
            "ratio": ratio,
            "resolution": "1080p",
        }
        if not generate_audio:
            body_fl["generate_audio"] = False
        return body_fl

    parts: list[dict[str, Any]] = [{"type": "text", "text": text}]
    for item in refs:
        parts.append({"type": "reference_image", "image": {"url": _https_url_via_oss(item, "参考图")}})
    for item in videos:
        parts.append({"type": "reference_video", "video": {"url": _https_url_via_oss(item, "参考视频")}})
    for item in audios:
        parts.append({"type": "reference_audio", "audio": {"url": _https_url_via_oss(item, "参考音频")}})
    body: dict[str, Any] = {
        "model": model,
        "parts": parts,
        "duration": duration,
        "aspectRatio": ratio,
        "resolution": "1080p",
    }
    if not generate_audio:
        body["generateAudio"] = False
    seed = params.get("seed")
    if seed is not None and int(seed) >= 0:
        body["seed"] = int(seed)
    return body


def _submit(url: str, headers: dict[str, str], body: dict[str, Any], attempt: int,
            on_submission: Callable[[dict[str, Any]], None] | None) -> str:
    submitted = task_submission.submit_task(
        url=url,
        headers=headers,
        body=body,
        attempt=attempt,
        on_submission=on_submission,
        rejected=MagiVideoError,
        unconfirmed=MagiVideoUnconfirmed,
        noun="视频",
        reject_message=_err,
        timeout=(15, 120),
        allow_redirects=False,
    )
    payload = submitted.payload
    task_id = payload.get("id") or payload.get("task_id")
    if not task_id and isinstance(payload.get("data"), dict):
        task_id = payload["data"].get("id") or payload["data"].get("task_id")
    if not isinstance(task_id, str) or not task_id.strip():
        raise submitted.unconfirmed(task_submission.MISSING_ID_UNCONFIRMED.format(noun="视频"))
    return task_id.strip()


def _poll_sand(
    *, poll_base: str, headers: dict[str, str], task_id: str,
    max_polls: int, poll_interval: float, should_cancel: Callable[[], bool] | None,
) -> str:
    url = f"{poll_base}/{quote(task_id, safe='')}"
    for resp in video_poll.poll_responses(
        url=url, headers=headers, timeout=60, max_polls=max_polls,
        poll_interval=poll_interval, task_ref=task_id, error_cls=MagiVideoError,
        should_cancel=should_cancel,
    ):
        payload = _json(resp)
        if not resp.ok:
            raise MagiVideoError(video_poll.with_task_ref(_err(payload, resp.status_code), task_id))
        status = str(payload.get("status") or "").strip().upper()
        if status in _SAND_FAILURE:
            raise MagiVideoError(video_poll.with_task_ref(_err(payload, 200), task_id))
        out = payload.get("output") if isinstance(payload.get("output"), dict) else {}
        video_url = out.get("videoUrl") or out.get("video_url") or payload.get("videoUrl") or payload.get("video_url")
        if status in _SAND_SUCCESS and isinstance(video_url, str) and video_url.startswith("http"):
            return video_url
    raise MagiVideoError(f"MAGI-2 任务轮询超时: {task_id}")


def _poll_tuzi(
    *, poll_base: str, headers: dict[str, str], task_id: str,
    max_polls: int, poll_interval: float, should_cancel: Callable[[], bool] | None,
) -> str:
    url = f"{poll_base}/{quote(task_id, safe='')}"
    for resp in video_poll.poll_responses(
        url=url, headers=headers, timeout=60, max_polls=max_polls,
        poll_interval=poll_interval, task_ref=task_id, error_cls=MagiVideoError,
        should_cancel=should_cancel,
    ):
        payload = _json(resp)
        if not resp.ok:
            raise MagiVideoError(video_poll.with_task_ref(_err(payload, resp.status_code), task_id))
        status = str(payload.get("status") or "").strip().upper()
        if status in _TUZI_FAILURE:
            raise MagiVideoError(video_poll.with_task_ref(_err(payload, 200), task_id))
        if status in _TUZI_SUCCESS:
            meta = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
            video_url = payload.get("video_url") or meta.get("url")
            if isinstance(video_url, str) and video_url.startswith("http"):
                return video_url
            return f"{url}/content"
    raise MagiVideoError(f"兔子 MAGI-2 任务轮询超时: {task_id}")


def _download_mp4(url: str, output_dir: Path, index: int, *, task_ref: str,
                  headers: dict[str, str] | None = None) -> str:
    output_dir.mkdir(parents=True, exist_ok=True)
    try:
        resp = requests.get(url, headers=headers, timeout=600)
        resp.raise_for_status()
    except requests.RequestException as exc:
        raise MagiVideoError(
            video_poll.with_task_ref(f"下载 MAGI-2 视频失败（源地址 {url}）: {exc}", task_ref)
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
    poll_interval: float = 8.0,
    on_phase: Callable[[str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    on_task_id: Callable[[str], None] | None = None,
    on_submission: Callable[[dict[str, Any]], None] | None = None,
    **_kwargs: Any,
) -> list[str]:
    params = dict(params or {})
    key = _keys.find_by_alias(alias) if alias else None
    if key is None:
        raise MagiVideoError(f"未找到 Key: {alias}")

    resume = _kwargs.get("resume_video")
    report = _kwargs.get("on_resume_state")

    # TokenDance 首尾帧走其声明的 seedance:generations 协议，保留 1080p 与时长校验。
    if _is_tokendance(key):
        first, last, refs = split_references(params)
        use_seedance_frames = bool(
            (resume and resume.get("transport") == "seedance")
            or (not resume and first and not refs and not params.get("reference_videos") and not params.get("reference_audios"))
        )
        if use_seedance_frames:
            if not resume:
                _validate_common(prompt, model, params)
            from . import volcengine_video

            def _wrap_report(state: dict[str, Any]) -> None:
                if report:
                    report({**state, "transport": "seedance"})

            return volcengine_video.render_video(
                prompt=prompt,
                model=model,
                alias=alias,
                output_dir=output_dir,
                params={**params, "resolution": "1080p"},
                max_polls=max_polls,
                poll_interval=poll_interval,
                on_phase=on_phase,
                should_cancel=should_cancel,
                on_task_id=on_task_id,
                on_submission=on_submission,
                resume_video=resume,
                on_resume_state=_wrap_report if report else None,
            )

    tuzi = _is_tuzi(key.base_url)
    root = _gateway_root(key)
    endpoint = f"{root}/v1/videos" if tuzi else f"{root}/sandai/v2/generations"
    headers = {"Authorization": f"Bearer {key.access_key}", "Content-Type": "application/json"}

    task_ids: list[str] = []
    if resume:
        task_ids = [str(item["id"]) for item in resume.get("tasks") or []]
    else:
        body = build_tuzi_request(prompt, model, params) if tuzi else build_tokendance_request(
            prompt, model, params, key,
        )
        n = max(1, min(4, int(params.get("n") or 1)))
        for index in range(n):
            if should_cancel and should_cancel():
                raise MagiVideoError("生成已按请求停止")
            task_id = _submit(endpoint, headers, body, index + 1, on_submission)
            if on_task_id:
                on_task_id(task_id)
            task_ids.append(task_id)
            if report:
                report({"tasks": [{"id": item} for item in task_ids], "transport": "tuzi" if tuzi else "sand"})
    if on_phase:
        on_phase("sent")

    out_dir = Path(output_dir)
    paths: list[str] = []
    poll_headers = {"Authorization": f"Bearer {key.access_key}"}
    for task_id in task_ids:
        if tuzi:
            video_url = _poll_tuzi(
                poll_base=endpoint, headers=poll_headers, task_id=task_id,
                max_polls=max_polls, poll_interval=poll_interval, should_cancel=should_cancel,
            )
        else:
            video_url = _poll_sand(
                poll_base=endpoint, headers=poll_headers, task_id=task_id,
                max_polls=max_polls, poll_interval=poll_interval, should_cancel=should_cancel,
            )
        if on_phase and not paths:
            on_phase("downloading")
        dl_headers = poll_headers if tuzi and video_url.startswith(root) else None
        paths.append(_download_mp4(video_url, out_dir, len(paths) + 1, task_ref=task_id, headers=dl_headers))
    return paths
