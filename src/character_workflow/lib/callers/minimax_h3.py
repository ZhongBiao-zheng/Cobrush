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
