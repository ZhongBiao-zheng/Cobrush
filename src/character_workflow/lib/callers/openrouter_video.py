"""OpenRouter 视频 caller（异步 job：提交 → 轮询 → 下载）。

契约源 openrouter.ai/docs/guides/overview/multimodal/video-generation：
POST {base}/videos 得 202 {id, polling_url, status} → GET polling_url 轮询
status（pending/in_progress → completed/failed）→ completed 后从
unsigned_urls[0]（即 {base}/videos/{id}/content）带鉴权拉字节落 .mp4。

参考图两种模式（frame_images 优先）：
- frame_mode=first/last/firstlast → frame_images（image-to-video，逐张标 frame_type）
- frame_mode=auto/缺省 → input_references（reference-to-video，风格参考）
"""
from __future__ import annotations

import base64
from collections.abc import Callable
from pathlib import Path
from typing import Any

import requests

from character_workflow.lib import keys as _keys
from character_workflow.lib import oss_upload
from character_workflow.lib.callers import task_submission, video_poll
from character_workflow.lib.callers.openrouter_usage import cost_usd
from character_workflow.lib.video_caps import happywan_spec

DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"

_TERMINAL_FAILURE = {"failed", "cancelled", "expired"}


class OpenRouterVideoError(RuntimeError):
    pass


class OpenRouterVideoUnconfirmed(OpenRouterVideoError, task_submission.SubmissionUnconfirmed):
    """提交可能已被上游受理（见 task_submission）：不重发、不换家。"""


def _json(resp) -> dict[str, Any]:
    try:
        return resp.json()
    except Exception as e:  # noqa: BLE001
        raise OpenRouterVideoError(f"上游响应非 JSON: {getattr(resp, 'text', '')[:300]}") from e


def _err(payload: dict[str, Any], status_code: int) -> str:
    err = payload.get("error")
    if isinstance(err, dict):
        err = err.get("message") or err.get("code")
    return str(err or payload.get("message") or f"OpenRouter 上游 HTTP {status_code}")


def _image_payload_url(path_or_url: str) -> str:
    s = str(path_or_url).strip()
    if s.startswith(("http://", "https://", "data:")):
        return s
    try:
        raw = Path(s).read_bytes()
    except OSError as e:
        raise OpenRouterVideoError(f"读取参考图失败: {s}: {e}") from e
    ext = Path(s).suffix.lstrip(".").lower() or "png"
    mime = "image/jpeg" if ext in ("jpg", "jpeg") else f"image/{ext}"
    return f"data:{mime};base64,{base64.b64encode(raw).decode()}"


def _frame_images(images: list[str], frame_mode: str) -> list[dict[str, Any]]:
    def entry(path: str, frame_type: str) -> dict[str, Any]:
        return {
            "type": "image_url",
            "image_url": {"url": _image_payload_url(path)},
            "frame_type": frame_type,
        }

    mode = (frame_mode or "").lower()
    if mode == "last":
        return [entry(images[0], "last_frame")]
    if mode == "firstlast" and len(images) >= 2:
        return [entry(images[0], "first_frame"), entry(images[1], "last_frame")]
    return [entry(images[0], "first_frame")]


def _https_media_url(path_or_url: str, label: str) -> str:
    s = str(path_or_url).strip()
    if s.startswith("https://"):
        return s
    if s.startswith(("http://", "data:")):
        raise OpenRouterVideoError(f"OpenRouter {label}只支持公网 HTTPS 直链")
    try:
        return oss_upload.upload_for_url(s)
    except oss_upload.OssNotConfiguredError as exc:
        raise OpenRouterVideoError(f"OpenRouter 上传本机{label}需要先配置对象存储（OSS）") from exc


def _build_body(prompt: str, model: str, params: dict[str, Any]) -> dict[str, Any]:
    hw = happywan_spec(model)
    video_task = str(params.get("video_task") or "").strip().lower()
    if video_task and video_task not in {"generate", "edit", "extend"}:
        raise OpenRouterVideoError(f"不支持的视频任务类型: {video_task}")

    body: dict[str, Any] = {"model": model, "prompt": prompt}
    images = [str(p) for p in (params.get("reference_images") or []) if p]
    videos = [str(v) for v in (params.get("reference_videos") or []) if v]
    audios = [str(a) for a in (params.get("reference_audios") or []) if a]
    frame_mode = str(params.get("frame_mode") or "auto").lower()

    if video_task in {"edit", "extend"}:
        if not videos:
            raise OpenRouterVideoError("视频编辑与延长至少需要 1 段源视频")
        if video_task == "extend" and hw is not None and (images or audios):
            raise OpenRouterVideoError("HappyWan 视频延长仅支持输入视频，不能同时传入图片或音频")
        body["task"] = video_task
        refs: list[dict[str, Any]] = [
            {"type": "video_url", "video_url": {"url": _https_media_url(v, "参考视频")}}
            for v in videos
        ]
        if video_task == "edit":
            refs.extend(
                {"type": "image_url", "image_url": {"url": _image_payload_url(u)}}
                for u in images
            )
            refs.extend(
                {"type": "audio_url", "audio_url": {"url": _https_media_url(a, "参考音频")}}
                for a in audios
            )
        body["input_references"] = refs
    else:
        refs = []
        if images:
            if frame_mode in ("first", "last", "firstlast"):
                body["frame_images"] = _frame_images(images, frame_mode)
            else:
                refs.extend(
                    {"type": "image_url", "image_url": {"url": _image_payload_url(u)}}
                    for u in images
                )
        for v in videos:
            refs.append({"type": "video_url", "video_url": {"url": _https_media_url(v, "参考视频")}})
        for a in audios:
            refs.append({"type": "audio_url", "audio_url": {"url": _https_media_url(a, "参考音频")}})
        if refs:
            body["input_references"] = refs

    if params.get("duration") is not None and video_task != "edit":
        body["duration"] = int(params["duration"])
    if params.get("resolution"):
        res = str(params["resolution"])
        body["resolution"] = res.lower() if hw is not None else res
    ratio = params.get("ratio") or params.get("aspect_ratio")
    if ratio and video_task not in {"edit", "extend"}:
        ratio_str = str(ratio)
        if not (hw is not None and ratio_str in {"adaptive", "auto"}):
            body["aspect_ratio"] = ratio_str
    if params.get("generate_audio") is not None:
        body["generate_audio"] = bool(params["generate_audio"])
    if params.get("seed") is not None and int(params["seed"]) >= 0:
        body["seed"] = int(params["seed"])
    return body


def _poll_job(
    *, polling_url: str, headers: dict, max_polls: int, poll_interval: float,
    task_ref: str = "", should_cancel: Callable[[], bool] | None = None,
) -> tuple[str, float | None]:
    """轮询到终态返回下载地址。

    网络抖动 / 5xx 交给 video_poll 吞掉重试（不扣 max_polls）；终态只认 body 里的 status。
    此处失败一律带 job id —— OpenRouter 的产物挂在 {base}/videos/{id}/content，
    有 id 就还能手动取回。
    """
    ref = task_ref or polling_url
    for resp in video_poll.poll_responses(
        url=polling_url, headers=headers, timeout=180, max_polls=max_polls,
        poll_interval=poll_interval, task_ref=ref, error_cls=OpenRouterVideoError,
        should_cancel=should_cancel,
    ):
        payload = _json(resp)
        if not resp.ok:
            raise OpenRouterVideoError(
                video_poll.with_task_ref(_err(payload, resp.status_code), ref)
            )
        status = str(payload.get("status") or "").lower()
        if status == "completed":
            # unsigned_urls 是上游明确的产物位置，不刮整个 payload：输入参考图走
            # input_references / frame_images，回显进不了这里。
            urls = payload.get("unsigned_urls")
            if isinstance(urls, list) and urls and isinstance(urls[0], str):
                return urls[0], cost_usd(payload)
            raise OpenRouterVideoError(
                video_poll.with_task_ref("视频任务成功但未返回下载地址", ref)
            )
        if status in _TERMINAL_FAILURE:
            raise OpenRouterVideoError(
                video_poll.with_task_ref(_err(payload, resp.status_code), ref)
            )
    raise OpenRouterVideoError(f"视频任务轮询超时: {ref}")


def _download_mp4(
    url: str, headers: dict, output_dir: Path, index: int, *, task_ref: str = ""
) -> str:
    output_dir.mkdir(parents=True, exist_ok=True)
    try:
        # unsigned_urls 指向 {base}/videos/{id}/content，仍需 Bearer 鉴权。
        resp = requests.get(url, headers=headers, timeout=600)
        resp.raise_for_status()
    except requests.RequestException as e:
        # 任务已跑完并计费，只是产物没拉下来 —— 带上 job id 和源地址供人工找回。
        raise OpenRouterVideoError(
            video_poll.with_task_ref(f"下载上游视频失败（源地址 {url}）: {e}", task_ref)
        ) from e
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
    max_polls: int = 120,
    poll_interval: float = 15.0,
    on_phase: Callable[[str], None] | None = None,
    on_cost_usd: Callable[[float], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    **_kwargs,
) -> list[str]:
    """提交 n 条 OpenRouter 视频任务（先全部提交再逐个轮询），下 .mp4，返回本地路径 list[str]。

    on_phase: 进度卡点回调 —— 全部提交成功后 "sent"、开始下载产物时 "downloading"。"""
    params = dict(params or {})
    key = _keys.find_by_alias(alias) if alias else None
    if key is None:
        raise OpenRouterVideoError(f"未找到 Key: {alias}")
    base = str(key.base_url or "").rstrip("/") or DEFAULT_BASE_URL
    headers = {
        "Authorization": f"Bearer {key.access_key}",
        "Content-Type": "application/json",
    }
    resume = _kwargs.get("resume_video")
    report = _kwargs.get("on_resume_state")
    on_task_id = _kwargs.get("on_task_id")
    # (polling_url, job id)——id 是报错时唯一能拿去找回产物的标识，单独留着。
    jobs: list[tuple[str, str]] = []
    if resume:
        # 主机重启后续查：用提交时上游给的 polling_url 只轮询，不再提交。
        # 结果走 unsigned_urls，没有回显输入素材的问题，不需要回显过滤集合。
        jobs = [(str(item["poll_url"]), str(item["id"])) for item in resume.get("tasks") or []]
    else:
        body = _build_body(prompt, model, params)
        n = max(1, min(4, int(params.get("n") or 1)))
        for index in range(n):
            submitted = task_submission.submit_task(
                url=f"{base}/videos", headers=headers, body=body, attempt=index + 1,
                on_submission=_kwargs.get("on_submission"), rejected=OpenRouterVideoError,
                unconfirmed=OpenRouterVideoUnconfirmed, reject_message=_err)
            payload = submitted.payload
            job_id = str(payload.get("id") or "")
            polling_url = payload.get("polling_url") or (f"{base}/videos/{job_id}" if job_id else None)
            if not polling_url:
                raise submitted.unconfirmed(task_submission.MISSING_ID_UNCONFIRMED.format(noun="视频"))
            jobs.append((str(polling_url), job_id))
            # 订单号一拿到就报：之后失败不会被当成「没执行」换别家重提，主机重启也能续查。
            if on_task_id and job_id:
                on_task_id(job_id)
            if report:
                report({"tasks": [{"id": jid, "poll_url": url} for url, jid in jobs]})
    if on_phase:
        on_phase("sent")

    out_dir = Path(output_dir)
    ready_urls: list[str] = []
    total_cost_usd = 0.0
    for polling_url, job_id in jobs:
        ready_url, cost_usd = _poll_job(
            polling_url=polling_url, headers=headers, max_polls=max_polls,
            poll_interval=poll_interval, task_ref=job_id,
            should_cancel=should_cancel,
        )
        ready_urls.append(ready_url)
        if cost_usd is not None:
            total_cost_usd += cost_usd
            if on_cost_usd is not None:
                on_cost_usd(total_cost_usd)
    if on_phase:
        on_phase("downloading")
    return [
        _download_mp4(url, headers, out_dir, i + 1, task_ref=jobs[i][1])
        for i, url in enumerate(ready_urls)
    ]
