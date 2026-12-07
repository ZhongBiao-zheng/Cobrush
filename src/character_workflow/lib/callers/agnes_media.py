"""Native Agnes image generation and editing."""
from __future__ import annotations

import base64
from pathlib import Path
from urllib.parse import urlsplit

import requests

from character_workflow.lib import keys, net_env, outbound_guard

from .image_output import write_image
from .openai_image import _image_data_url
from .task_submission import SubmissionUnconfirmed, submit_task


def _connection(alias):
    key = keys.find_by_alias(alias)
    if not key or not key.base_url or not key.access_key:
        raise ValueError("Agnes 需要请求地址和密钥")
    return key.base_url.rstrip("/"), {"Authorization": f"Bearer {key.access_key}"}


def _submit(base, path, headers, body, noun, timeout, on_submission):
    return submit_task(
        url=f"{base}/{path}", body=body, headers=headers, attempt=1, on_submission=on_submission,
        rejected=ValueError, unconfirmed=SubmissionUnconfirmed, noun=noun, timeout=timeout,
        reject_message=lambda _, status: f"Agnes 拒绝{noun}请求（HTTP {status}）",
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
    if n != 1:
        raise ValueError("Agnes 每次生成一张图片")
    size = params.get("resolution") or "1K"
    ratio = params.get("ratio") or "1:1"
    if size not in ("1K", "2K", "3K", "4K") or ratio not in (
        "1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9",
    ):
        raise ValueError("Agnes 图片不支持所选分辨率或比例")
    base, headers = _connection(alias)
    body = {"model": model, "prompt": prompt, "size": size, "ratio": ratio,
            "extra_body": {"response_format": "b64_json"}}
    if refs:
        body["image"] = [_image_data_url(str(ref)) for ref in refs]

    def record(attempt):
        params["video_submission_attempts"] = [attempt]
        if on_params_changed:
            on_params_changed()

    result = _submit(base, "images/generations", headers, body, "图片", timeout, record)
    items = result.payload.get("data")
    if not isinstance(items, list) or not items or not isinstance(items[0], dict):
        raise result.unconfirmed("Agnes 已响应，缺少图片产物")
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    outputs = []
    for index, item in enumerate(items, start=1):
        if not isinstance(item, dict):
            raise result.unconfirmed("Agnes 返回无效图片产物")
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
            raise result.unconfirmed("Agnes 已响应，图片未能取回或格式无效") from error
        outputs.append(str(write_image(directory, f"v{index}", data)))
    return outputs
