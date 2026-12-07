"""Native Agnes image generation and editing."""
from __future__ import annotations

import base64
import re
from pathlib import Path
from urllib.parse import urlencode, urlsplit

import requests

from character_workflow.lib import keys, net_env, outbound_guard
from character_workflow.lib.image_size_catalog import agnes_image_options

from .video_poll import poll_responses
from .openai_text import _audio_url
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
    options = agnes_image_options()
    if size not in options["resolutions"] or ratio not in options["ratios"]:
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


VIDEO_RATIOS = ("21:9", "16:9", "4:3", "1:1", "3:4", "9:16")


def video_options(model, params, images, audios, videos):
    duration = params.get("duration") if params.get("duration") is not None else 5
    size = (params.get("resolution") or "720P").upper()
    ratio = params.get("ratio") or "16:9"
    sizes = ("720P", "1080P", "1K", "2K") if model == "agnes-video-2.5" else ("720P",)
    if type(duration) is not int or not 4 <= duration <= 12:
        raise ValueError("Agnes 视频时长应为 4 至 12 秒")
    if size not in sizes or ratio not in VIDEO_RATIOS:
        raise ValueError("Agnes 视频不支持所选分辨率或比例")
    if videos or images > 5 or audios > 3:
        raise ValueError("Agnes 视频最多支持 5 张图片和 3 段音频")
    frame_mode = params.get("frame_mode") or "auto"
    if frame_mode == "auto":
        mode = "reference" if images or audios else "text"
    else:
        expected = {"first": 1, "last": 1, "firstlast": 2}.get(frame_mode)
        if images != expected or audios:
            raise ValueError("Agnes 首尾帧不能与其他参考素材混用")
        mode = "keyframe"
    return {"mode": mode, "seconds": str(duration), "size": size, "aspect_ratio": ratio, "n": 1}


def _video_body(prompt, model, params):
    images = params.get("reference_images") or []
    audios = params.get("reference_audios") or []
    body = video_options(model, params, len(images), len(audios), len(params.get("reference_videos") or []))
    body.update(model=model, prompt=prompt)
    if (seed := params.get("seed")) is not None and seed >= 0:
        body["seed"] = seed
    if body["mode"] == "keyframe":
        fields = {"first": ["first_frame"], "last": ["last_frame"], "firstlast": ["first_frame", "last_frame"]}
        for field, ref in zip(fields[params["frame_mode"]], images, strict=True):
            body[field] = _image_data_url(str(ref))
    elif body["mode"] == "reference":
        if images:
            body["images"] = [_image_data_url(str(ref)) for ref in images]
        if audios:
            body["audios"] = [_audio_url(str(ref)) for ref in audios]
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
        if len(ids) != 1 or not _valid_order(ids[0]) or params.get("provider_task_protocol") != "agnes-video":
            raise ValueError("原视频订单无法用 Agnes 续查")
        if any(a.get("url") != base + "/videos" for a in params.get("video_submission_attempts") or []):
            raise ValueError("Agnes 地址已更改，请恢复原供应商地址后续查")
        order = ids[0]
    else:
        if should_cancel and should_cancel():
            raise ValueError("生成已按请求停止")
        result = _submit(base, "videos", headers, _video_body(prompt, model, params),
                         "视频", timeout, on_submission)
        order = result.payload.get("id")
        if not _valid_order(order):
            raise result.unconfirmed("Agnes 已响应，缺少有效视频订单号")
        params.update(provider_task_ids=[order], provider_task_protocol="agnes-video")
        if on_task_id:
            on_task_id(order)
    if on_phase:
        on_phase("sent")
    parts = urlsplit(base)
    query = urlencode({"video_id": order, "model_name": model})
    url = parts._replace(path="/agnesapi", query=query, fragment="").geturl()
    for response in poll_responses(url=url, headers=headers, timeout=timeout,
                                   max_polls=max_polls, poll_interval=poll_interval, task_ref=order,
                                   error_cls=ValueError, should_cancel=should_cancel):
        if not response.ok:
            raise ValueError(f"Agnes 视频订单 {order} 查询失败（HTTP {response.status_code}）")
        payload = response.json()
        status = str(payload.get("status") or "").lower()
        if "fail" in status or "error" in status:
            raise ValueError(f"Agnes 视频订单 {order} 失败：{payload.get('error') or status}")
        if status != "completed":
            continue
        if not isinstance(payload.get("url"), str):
            raise ValueError(f"Agnes 视频订单 {order} 缺少视频地址")
        if on_phase:
            on_phase("downloading")
        data = _download(base, payload["url"], 256 * 1024 * 1024)
        if data[4:8] != b"ftyp":
            raise ValueError(f"Agnes 视频订单 {order} 返回无效 MP4")
        path = Path(output_dir) / "v1.mp4"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return [str(path)]
    raise ValueError(f"Agnes 视频订单 {order} 等待超时")
