"""Native xAI image generation, editing and asynchronous video orders."""
from __future__ import annotations

import base64
import re
from pathlib import Path
from urllib.parse import urlsplit

import requests

from character_workflow.lib import keys, net_env, outbound_guard

from .video_poll import poll_responses
from .image_output import write_image
from .openai_image import _image_data_url
from .task_submission import SubmissionUnconfirmed, submit_task


def _connection(alias):
    key = keys.find_by_alias(alias)
    if not key or not key.base_url or not key.access_key:
        raise ValueError("xAI 需要请求地址和密钥")
    return key.base_url.rstrip("/"), {"Authorization": f"Bearer {key.access_key}"}


def _submit(base, path, headers, body, noun, timeout, on_submission):
    return submit_task(
        url=f"{base}/{path}", body=body, headers=headers, attempt=1, on_submission=on_submission,
        rejected=ValueError, unconfirmed=SubmissionUnconfirmed, noun=noun, timeout=timeout,
        reject_message=lambda _, status: f"xAI 拒绝{noun}请求（HTTP {status}）",
        allow_redirects=False,
    )


def _download(base, url, max_bytes):
    return outbound_guard.fetch(url, trusted=outbound_guard.origin(urlsplit(base)), max_bytes=max_bytes)


def render(*, prompt, model, alias, output_dir, params=None, n=1,
           on_params_changed=None, timeout=net_env.DEFAULT_TIMEOUT, **kwargs):
    from character_workflow.lib.job_runner import image_dimensions_from_bytes

    params = params if params is not None else {}
    refs = list(params.get("reference_images") or kwargs.get("reference_images") or [])
    source = params.get("source_image") or kwargs.get("source_image")
    if source and source not in refs:
        refs.insert(0, source)
    if n != 1 or len(refs) > 1:
        raise ValueError("xAI 每次生成一张图片，最多使用一张参考图")
    base, headers = _connection(alias)
    body = {"model": model, "prompt": prompt}
    path = "images/generations"
    if refs:
        path = "images/edits"
        body["image"] = {"url": _image_data_url(str(refs[0])), "type": "image_url"}

    def record(attempt):
        params["video_submission_attempts"] = [attempt]
        if on_params_changed:
            on_params_changed()

    result = _submit(base, path, headers, body, "图片", timeout, record)
    items = result.payload.get("data")
    if not isinstance(items, list) or not items or not isinstance(items[0], dict):
        raise result.unconfirmed("xAI 已响应，缺少图片产物")
    item = items[0]
    try:
        if isinstance(item.get("b64_json"), str):
            data = base64.b64decode(item["b64_json"], validate=True)
        elif isinstance(item.get("url"), str):
            data = _download(base, item["url"], 64 * 1024 * 1024)
        else:
            raise ValueError("missing image")
        if not image_dimensions_from_bytes(data[:262144]):
            raise ValueError("invalid image")
    except (ValueError, outbound_guard.OutboundError, requests.RequestException) as error:
        raise result.unconfirmed("xAI 已响应，图片未能取回或格式无效") from error
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    return [str(write_image(directory, "v1", data))]


VIDEO_RATIOS = ("16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2")


def video_resolutions(model):
    return ("480p", "720p", "1080p") if model.startswith("grok-imagine-video-1.5") else ("480p", "720p")


def _video_body(prompt, model, params):
    duration = params.get("duration")
    duration = 8 if duration is None else duration
    resolution = params.get("resolution") or "480p"
    ratio = params.get("ratio") or "16:9"
    audio = params.get("generate_audio")
    if type(duration) is not int or not 1 <= duration <= 15:
        raise ValueError("xAI 视频时长应为 1 至 15 秒")
    if resolution not in video_resolutions(model) or ratio not in VIDEO_RATIOS:
        raise ValueError("xAI 视频不支持所选分辨率或比例")
    if audio is not None and not isinstance(audio, bool):
        raise ValueError("xAI 视频声音选项无效")
    if params.get("reference_videos") or params.get("reference_audios"):
        raise ValueError("xAI 视频仅支持图片帧")
    refs = params.get("reference_images") or []
    mode = params.get("frame_mode") or "auto"
    if mode not in {"auto", "first", "last", "firstlast"}:
        raise ValueError("xAI 视频不支持此参考模式")
    if mode in {"last", "firstlast"} and model != "grok-imagine-video-1.5":
        raise ValueError("当前 xAI 视频模型不支持尾帧")
    fields = {"auto": ["image"] if refs else [], "first": ["image"],
              "last": ["last_frame"], "firstlast": ["image", "last_frame"]}[mode]
    if len(refs) != len(fields):
        raise ValueError("xAI 视频帧数与所选模式不符")
    body = {"model": model, "prompt": prompt, "duration": duration, "resolution": resolution,
            "generate_audio": True if audio is None else audio}
    for field, ref in zip(fields, refs, strict=True):
        body[field] = {"url": _image_data_url(str(ref))}
    if not refs:
        body["aspect_ratio"] = ratio
    return body


def _valid_order(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,512}", value) is not None


def render_video(*, prompt, model, alias, output_dir, params=None, on_submission=None,
                 on_task_id=None, on_phase=None, should_cancel=None, timeout=60,
                 max_polls=180, poll_interval=5, **kwargs):
    params = params if params is not None else {}
    base, headers = _connection(alias)
    ids = params.get("provider_task_ids") or []
    if ids:
        if len(ids) != 1 or not _valid_order(ids[0]) or params.get("provider_task_protocol") != "xai-video":
            raise ValueError("原视频订单无法用 xAI 续查")
        if any(a.get("url") != base + "/videos/generations" for a in params.get("video_submission_attempts") or []):
            raise ValueError("xAI 地址已更改，请恢复原供应商地址后续查")
        order = ids[0]
    else:
        if should_cancel and should_cancel():
            raise ValueError("生成已按请求停止")
        result = _submit(base, "videos/generations", headers, _video_body(prompt, model, params),
                         "视频", timeout, on_submission)
        order = result.payload.get("request_id")
        if not _valid_order(order):
            raise result.unconfirmed("xAI 已响应，缺少有效视频订单号")
        params.update(provider_task_ids=[order], provider_task_protocol="xai-video")
        if on_task_id:
            on_task_id(order)
    if on_phase:
        on_phase("sent")
    for response in poll_responses(url=f"{base}/videos/{order}", headers=headers, timeout=timeout,
                                   max_polls=max_polls, poll_interval=poll_interval, task_ref=order,
                                   error_cls=ValueError, should_cancel=should_cancel):
        if not response.ok:
            raise ValueError(f"xAI 视频订单 {order} 查询失败（HTTP {response.status_code}）")
        payload = response.json()
        status = payload.get("status")
        if status == "pending":
            continue
        if status == "failed":
            reason = (payload.get("error") or {}).get("message") or "厂商未提供原因"
            raise ValueError(f"xAI 视频订单 {order} 失败：{reason}")
        video = payload.get("video") or {}
        if status != "done" or not isinstance(video.get("url"), str):
            raise ValueError(f"xAI 视频订单 {order} 返回无效状态或缺少视频地址")
        if on_phase:
            on_phase("downloading")
        data = _download(base, video["url"], 256 * 1024 * 1024)
        if data[4:8] != b"ftyp":
            raise ValueError(f"xAI 视频订单 {order} 返回无效 MP4")
        path = Path(output_dir) / "v1.mp4"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return [str(path)]
    raise ValueError(f"xAI 视频订单 {order} 等待超时")
