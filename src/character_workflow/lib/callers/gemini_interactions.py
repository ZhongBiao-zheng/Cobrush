"""Google's synchronous Interactions API for native media output."""
from __future__ import annotations

import base64
from pathlib import Path

from character_workflow.lib import keys, net_env
from .image_output import write_image
from .openai_image import _image_data_url
from .task_submission import SubmissionUnconfirmed, submit_task


def _input(prompt, paths):
    blocks = [{"type": "text", "text": prompt}]
    for path in paths:
        prefix, data = _image_data_url(str(path)).split(",", 1)
        blocks.append({"type": "image", "mime_type": prefix[5:].split(";")[0], "data": data})
    return blocks


def _result(alias, model, blocks, fmt, attempt, on_submission, timeout):
    key = keys.find_by_alias(alias)
    if key is None or not key.base_url:
        raise ValueError("供应商缺少 API 地址")
    root = key.base_url.rstrip("/").removesuffix("/openai").removesuffix("/v1beta")
    kind = fmt["type"]
    receipt = submit_task(
        url=f"{root}/v1beta/interactions",
        headers={"x-goog-api-key": key.access_key, "Api-Revision": "2026-05-20"},
        body={"model": model, "input": blocks, "response_format": fmt},
        attempt=attempt, on_submission=on_submission, rejected=ValueError,
        unconfirmed=SubmissionUnconfirmed, noun="视频" if kind == "video" else "图片",
        reject_message=lambda body, status: f"Google 拒绝生成请求（HTTP {status}）",
        timeout=timeout, allow_redirects=False,
    )
    for step in receipt.payload.get("steps") or []:
        if not isinstance(step, dict) or step.get("type") != "model_output":
            continue
        for block in step.get("content") or []:
            if isinstance(block, dict) and block.get("type") == kind and block.get("data"):
                try:
                    return base64.b64decode(block["data"], validate=True)
                except (ValueError, TypeError) as exc:
                    raise receipt.unconfirmed("Google 已响应，产物数据无效。") from exc
    raise receipt.unconfirmed("Google 已响应，缺少预期的生成产物。")


def render(*, prompt, model, alias, output_dir, params=None, n=1, size=None,
           on_params_changed=None, should_cancel=None, timeout=net_env.DEFAULT_TIMEOUT, **kwargs):
    from character_workflow.lib.image_size_catalog import gemini_image_options

    params = params if params is not None else {}
    options = gemini_image_options(model)
    ratio = params.get("ratio") or size or "1:1"
    resolution = params.get("resolution") or "1K"
    if ratio not in options["ratios"] or resolution not in options["resolutions"]:
        raise ValueError("当前 Gemini 模型不支持所选比例或分辨率")
    refs = list(params.get("reference_images") or kwargs.get("reference_images") or [])
    source = params.get("source_image") or kwargs.get("source_image")
    if source:
        refs = list(dict.fromkeys([source, *refs]))
    if len(refs) > 14:
        raise ValueError("Gemini 图片最多使用 14 张参考图")
    if not 1 <= n <= 4:
        raise ValueError("每批生成 1 至 4 张图片")
    blocks = _input(prompt, refs)
    fmt = {"type": "image", "mime_type": "image/png", "aspect_ratio": ratio,
           "image_size": "0.5K" if resolution == "512" else resolution}
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    paths = []

    def record(attempt):
        history = params.get("video_submission_attempts") or []
        params["video_submission_attempts"] = [r for r in history if r["attempt"] != attempt["attempt"]] + [attempt]
        if on_params_changed:
            on_params_changed()

    for i in range(1, n + 1):
        if should_cancel and should_cancel():
            raise ValueError("生成已按请求停止")
        data = _result(alias, model, blocks, fmt, i, record, timeout)
        paths.append(str(write_image(directory, f"v{i}", data)))
    return paths


def render_video(*, prompt, model, alias, output_dir, params=None, on_submission=None,
                 should_cancel=None, timeout=(30, 900), **kwargs):
    params = params or {}
    duration = params.get("duration") or 10
    references = params.get("reference_images") or []
    ratio = params.get("ratio") or "16:9"
    resolution = (params.get("resolution") or "720p").lower()
    if not isinstance(duration, int) or not 3 <= duration <= 15:
        raise ValueError("Omni 视频时长应为 3 至 15 秒")
    if ratio not in {"16:9", "9:16"} or resolution not in {"360p", "720p", "1080p", "4k"}:
        raise ValueError("Omni 视频不支持所选比例或分辨率")
    if len(references) > 6:
        raise ValueError("Omni 视频最多使用 6 张参考图")
    if references and params.get("frame_mode") in {"first", "last", "firstlast"}:
        if params["frame_mode"] == "firstlast" and duration > 10:
            raise ValueError("Omni 首尾帧视频时长应为 3 至 10 秒")
        raise ValueError("当前 Omni 接口仅支持普通参考图")
    if should_cancel and should_cancel():
        raise ValueError("生成已按请求停止")
    fmt = {"type": "video", "aspect_ratio": ratio, "resolution": resolution, "duration": f"{duration}s"}
    data = _result(alias, model, _input(prompt, references), fmt, 1, on_submission, timeout)
    if data[4:8] != b"ftyp":
        raise ValueError("Google 返回的视频不是 MP4")
    output = Path(output_dir) / "v1.mp4"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(data)
    return [str(output)]
