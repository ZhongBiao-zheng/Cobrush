"""MiniMax H3 direct media protocols."""
from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import urlsplit

import requests

from character_workflow.lib import keys, outbound_guard

from .openai_image import _image_data_url
from .image_output import write_image
from .image_registry import PartialImageBatch
from .task_submission import SubmissionUnconfirmed, submit_task


def _connection(alias):
    key = keys.find_by_alias(alias)
    if not key or not key.base_url or not key.access_key:
        raise ValueError("MiniMax 需要接口地址和密钥")
    root = key.base_url.rstrip("/").removesuffix("/v1")
    return root, {"Authorization": f"Bearer {key.access_key}"}


def _message(payload, fallback):
    base = payload.get("base_resp") or {}
    error = payload.get("error") or {}
    return str(base.get("status_msg") or error.get("message") or fallback)


def _check_status(payload):
    base = payload.get("base_resp") or {}
    if base.get("status_code") not in (None, 0):
        raise ValueError(_message(payload, "MiniMax 拒绝请求"))


def _submit(root, path, headers, body, noun, timeout, on_submission):
    result = submit_task(url=root + path, body=body, attempt=1, headers=headers,
                         on_submission=on_submission, rejected=ValueError,
                         unconfirmed=SubmissionUnconfirmed, noun=noun, timeout=timeout,
                         reject_message=lambda p, code: _message(p, f"MiniMax 拒绝请求（HTTP {code}）"),
                         allow_redirects=False)
    _check_status(result.payload)
    return result


def _ratio(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9]\d{0,2}:[1-9]\d{0,2}", value):
        raise ValueError("MiniMax H3 图片比例无效")
    width, height = map(int, value.split(":"))
    if max(width, height) > 300 or max(width, height) > 3 * min(width, height):
        raise ValueError("MiniMax H3 图片比例超出范围")
    return value


def render(*, prompt, model, alias, output_dir, n=1, params=None, on_params_changed=None,
           timeout=(30, 610), **kwargs):
    from character_workflow.lib.job_runner import image_dimensions_from_bytes

    params = params if params is not None else {}
    if type(n) is not int or not 1 <= n <= 10:
        raise ValueError("MiniMax H3 单次图片数量应为 1 至 10 张")
    refs = list(params.get("reference_images") or kwargs.get("reference_images") or [])
    source = params.get("source_image") or kwargs.get("source_image")
    if source and source not in refs:
        refs.insert(0, source)
    if len(refs) > 16:
        raise ValueError("MiniMax 编辑最多使用 16 张参考图")
    area = params.get("resolution") or "4K"
    if area not in {"1K", "2K", "4K"}:
        raise ValueError("MiniMax H3 图片支持 1K、2K、4K")
    root, headers = _connection(alias)
    body = {"model": model, "prompt": prompt, "n": n, "aspect_ratio": _ratio(params.get("ratio") or "1:1"),
            "area": area, "response_format": "url", "output_format": "jpeg", "aigc_watermark": False}
    path = "/v1/images/generations"
    if refs:
        notice = "MiniMax 会增强编辑提示词"
        if notice not in (params.get("warnings") or []):
            params["warnings"] = [*(params.get("warnings") or []), notice]
        path = "/v1/images/edits"
        body["images"] = [{"image_url": _image_data_url(str(ref))} for ref in refs]
    else:
        body["disable_prompt_enhanced"] = True

    def record(attempt):
        params["video_submission_attempts"] = [attempt]
        if on_params_changed:
            on_params_changed()

    result = _submit(root, path, headers, body, "图片", timeout, record)
    items = result.payload.get("data")
    if not isinstance(items, list) or not items:
        raise result.unconfirmed("MiniMax 已响应，但缺少图片产物")
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    paths = []
    errors = []
    for index, item in enumerate(items[:n], 1):
        if isinstance(item, dict) and isinstance(item.get("error"), dict):
            errors.append(str(item["error"].get("message") or "图片生成失败"))
            continue
        try:
            if not isinstance(item, dict) or not isinstance(item.get("url"), str):
                raise ValueError("缺少下载地址")
            data = outbound_guard.fetch(item["url"], trusted=outbound_guard.origin(urlsplit(root)),
                                        max_bytes=64 * 1024 * 1024)
            if not image_dimensions_from_bytes(data):
                raise ValueError("无效图片")
            paths.append(str(write_image(directory, f"v{index}", data)))
        except (ValueError, outbound_guard.OutboundError, requests.RequestException):
            errors.append("无法取回有效图片")
    if len(paths) != n:
        reason = f"已取回 {len(paths)}/{n} 张图片：" + "、".join(errors or ["缺少产物"])
        if paths:
            raise PartialImageBatch(paths, reason)
        if all(isinstance(i, dict) and i.get("error") for i in items):
            raise ValueError(reason)
        raise result.unconfirmed(reason)
    return paths


VIDEO_RATIOS = ("16:9", "9:16", "1:1", "4:3", "3:4", "21:9")


def video_options(model):
    if model == "MiniMax-H3":
        return ("768p", "2K"), 4
    if model in {"MiniMax-H3-Highspeed", "MiniMax-H3-Lite", "MiniMax-H3-Max"}:
        return ("480p", "768p"), 5 if model == "MiniMax-H3-Max" else 4
    raise ValueError("未知 MiniMax H3 视频型号")


def _video_body(prompt, model, params):
    resolutions, minimum = video_options(model)
    duration = params.get("duration")
    duration = 5 if duration is None else duration
    resolution = str(params.get("resolution") or "768p").upper()
    if resolution not in {r.upper() for r in resolutions}:
        raise ValueError("当前 MiniMax H3 型号不支持所选分辨率")
    if type(duration) is not int or not minimum <= duration <= 15:
        raise ValueError(f"当前 MiniMax H3 型号时长应为 {minimum} 至 15 秒")
    ratio = params.get("ratio") or "16:9"
    if ratio not in VIDEO_RATIOS:
        raise ValueError("MiniMax H3 视频不支持此比例")
    refs = params.get("reference_images") or []
    if params.get("reference_videos") or params.get("reference_audios"):
        raise ValueError("当前 MiniMax H3 接入支持文字与图片")
    mode = params.get("frame_mode") or "auto"
    if mode in {"first", "last", "firstlast"}:
        roles = {"first": ["first_frame"], "last": ["last_frame"],
                 "firstlast": ["first_frame", "last_frame"]}[mode]
        if len(refs) != len(roles):
            raise ValueError("MiniMax H3 的参考图数量与帧模式不符")
        ratio = "adaptive"
    elif mode == "auto" and len(refs) <= 9:
        roles = ["reference_image"] * len(refs)
    else:
        raise ValueError("MiniMax H3 视频最多使用 9 张参考图")
    content = [{"type": "text", "text": prompt}]
    for role, ref in zip(roles, refs, strict=True):
        content.append({"type": "image_url", "role": role, "image_url": {"url": _image_data_url(str(ref))}})
    return {"model": model, "content": content, "resolution": resolution, "duration": duration,
            "ratio": ratio, "generate_audio": params.get("generate_audio") is not False,
            "aigc_watermark": False, "response_format": "flat"}


def render_video(*, prompt, model, alias, output_dir, params=None, on_submission=None,
                 on_task_id=None, on_phase=None, should_cancel=None, max_polls=240,
                 poll_interval=5, timeout=60, **kwargs):
    from .video_poll import poll_responses

    params = params if params is not None else {}
    root, headers = _connection(alias)
    path = "/v2/video_generation"
    ids = params.get("provider_task_ids") or []
    if ids:
        if len(ids) != 1 or params.get("provider_task_protocol") != "minimax-video":
            raise ValueError("原订单与 MiniMax 视频协议不符")
        if any(a.get("url") != root + path for a in params.get("video_submission_attempts") or []):
            raise ValueError("MiniMax 地址已更改，请恢复原供应商地址后续查")
        order = ids[0]
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,512}", order):
            raise ValueError("MiniMax 视频订单号无效")
    else:
        if should_cancel and should_cancel():
            raise ValueError("生成已按请求停止")
        result = _submit(root, path, headers, _video_body(prompt, model, params), "视频", timeout, on_submission)
        order = result.payload.get("task_id")
        if not isinstance(order, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,512}", order):
            raise result.unconfirmed("MiniMax 已响应，但缺少有效订单号")
        params.update(provider_task_ids=[order], provider_task_protocol="minimax-video")
        if on_task_id:
            on_task_id(order)
    if on_phase:
        on_phase("sent")
    for response in poll_responses(url=f"{root}/v2/query/video_generation/{order}", headers=headers,
                                   timeout=timeout, max_polls=max_polls, poll_interval=poll_interval,
                                   task_ref=order, error_cls=ValueError, should_cancel=should_cancel):
        if not response.ok:
            raise ValueError(f"MiniMax 视频订单 {order} 查询失败（HTTP {response.status_code}）")
        payload = response.json()
        _check_status(payload)
        status = payload.get("status")
        if status in {"queued", "running"}:
            continue
        if status in {"failed", "cancelled"}:
            raise ValueError(f"MiniMax 视频订单 {order} {status}：{_message(payload, '厂商未提供原因')}")
        url = (payload.get("content") or {}).get("url")
        if status != "succeeded" or not isinstance(url, str):
            raise ValueError(f"MiniMax 视频订单 {order} 缺少有效状态或视频地址")
        if on_phase:
            on_phase("downloading")
        data = outbound_guard.fetch(url, trusted=outbound_guard.origin(urlsplit(root)), max_bytes=256 * 1024 * 1024)
        if data[4:8] != b"ftyp":
            raise ValueError(f"MiniMax 视频订单 {order} 返回无效 MP4")
        out = Path(output_dir) / "v1.mp4"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(data)
        return [str(out)]
    raise ValueError(f"MiniMax 视频订单 {order} 等待超时")
