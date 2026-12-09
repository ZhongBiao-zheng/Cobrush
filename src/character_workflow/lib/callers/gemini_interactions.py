"""Google's synchronous Interactions API for native media output."""
from __future__ import annotations

import base64
import io
from pathlib import Path

from character_workflow.lib import keys, net_env
from .layer_stack_output import (
    build_nb3_layer_decomposition_prompt, map_nb3_layer_resolution,
    write_registered_layer_decomposition_outputs,
)
from .image_registry import PartialImageBatch
from .image_output import write_image
from .image_edit import hard_mask_png
from .openai_image import (
    _image_data_url, normalized_model_id,
    supports_thinking_level, supports_transparent_background,
)
from .task_submission import SubmissionUnconfirmed, submit_task


def _input(prompt, paths):
    blocks = [] if prompt is None else [{"type": "text", "text": prompt}]
    for path in paths:
        prefix, data = _image_data_url(str(path)).split(",", 1)
        blocks.append({"type": "image", "mime_type": prefix[5:].split(";")[0], "data": data})
    return blocks


def _hard_mask_input(prompt, refs, mask_path):
    from PIL import Image, ImageOps
    if not refs:
        raise ValueError("Hard Mask 编辑需要一张原图")
    with Image.open(refs[0]) as source:
        # Rotation preserves all three bounds. Reject before decoding a large image.
        width, height = source.size
        if (min(width, height) < 512 or width * height > 2048 * 2048
                or max(width, height) > 8 * min(width, height)):
            raise ValueError("Hard Mask 原图短边至少 512 像素，长短边比例最多 8:1，总像素不能超过 2048 × 2048")
        oriented = ImageOps.exif_transpose(source)
        size = oriented.size
        alpha = "A" in oriented.getbands() or "transparency" in oriented.info
        stream = io.BytesIO()
        oriented.convert("RGBA" if alpha else "RGB").save(stream, format="PNG")
    images = [
        {"type": "image", "mime_type": "image/png", "data": base64.b64encode(data).decode("ascii"),
         "annotations": [{"type": "image_metadata", "reference_type": role}]}
        for role, data in (("base_image", stream.getvalue()), ("mask", hard_mask_png(mask_path, size)))
    ]
    text, *references = _input(prompt, refs[1:])
    return [*images, *references, text]


def _results(alias, model, blocks, fmt, attempt, on_submission, timeout, **options):
    key = keys.find_by_alias(alias)
    if key is None or not key.base_url:
        raise ValueError("供应商缺少 API 地址")
    root = key.base_url.rstrip("/").removesuffix("/openai").removesuffix("/v1beta")
    kind = fmt["type"]
    receipt = submit_task(
        url=f"{root}/v1beta/interactions",
        headers={"x-goog-api-key": key.access_key, "Api-Revision": "2026-05-20"},
        body={"model": model.removeprefix("models/"), "input": blocks, "response_format": fmt, **options},
        attempt=attempt, on_submission=on_submission, rejected=ValueError,
        unconfirmed=SubmissionUnconfirmed, noun="视频" if kind == "video" else "图片",
        reject_message=lambda body, status: f"Google 拒绝生成请求（HTTP {status}）",
        timeout=timeout, allow_redirects=False,
    )
    found = False
    for step in receipt.payload.get("steps") or []:
        if not isinstance(step, dict) or step.get("type") != "model_output":
            continue
        for block in step.get("content") or []:
            if isinstance(block, dict) and block.get("type") == kind and block.get("data"):
                try:
                    found = True
                    yield base64.b64decode(block["data"], validate=True)
                except (ValueError, TypeError) as exc:
                    raise receipt.unconfirmed("Google 已响应，产物数据无效。") from exc
    if not found:
        raise receipt.unconfirmed("Google 已响应，缺少预期的生成产物。")


def _render_nb3_canvas_task(prompt, model, alias, refs, directory, params, record, timeout):
    from PIL import Image
    from character_workflow.lib.generation_pricing import gemini_image_cost_cny
    from character_workflow.lib.image_size_catalog import gemini_image_options
    from character_workflow.lib.smart_upscale import NB3_UPSCALE_TARGETS, nb3_upscale_input_error
    from character_workflow.lib.video_caps import nearest_ratio

    model_id = normalized_model_id(model)
    if model_id != "gemini-nano-banana-3" or len(refs) != 1:
        raise ValueError("图层拆分与原生超清需要 Nano Banana 3 模型和一张原图")
    if str(refs[0]).startswith(("http://", "https://", "data:")):
        raise ValueError("请选择本地原图")
    with Image.open(refs[0]) as source:
        source_size = source.size
    fmt = {"type": "image", "mime_type": "image/png"}
    upscale = params.get("image_task") == "upscale"
    if upscale:
        resolution = params.get("resolution")
        if resolution not in NB3_UPSCALE_TARGETS:
            raise ValueError("Nano Banana 3 超清只支持 2K / 4K / 8K")
        if error := nb3_upscale_input_error(*source_size, resolution):
            raise ValueError(error[1])
        blocks = _input(None, refs)
        config = {"image_config": {"task": "upscale"}}
    else:
        resolution = map_nb3_layer_resolution(params.get("resolution") or params.get("size"))
        fmt["aspect_ratio"] = nearest_ratio(*source_size, tuple(gemini_image_options(model_id)["ratios"]))
        blocks = _input(build_nb3_layer_decomposition_prompt(prompt), refs)
        config = {"thinking_level": "high"}
    fmt["image_size"] = resolution
    if timeout == net_env.DEFAULT_TIMEOUT:
        timeout = (net_env.DEFAULT_TIMEOUT[0], 600.0)
    results = _results(alias, model, blocks, fmt, 1, record, timeout, generation_config=config)
    if upscale:
        paths = [str(write_image(directory, "v1", next(results)))]
    else:
        raw_images = list(results)
        paths, result = write_registered_layer_decomposition_outputs(raw_images, directory, source_size)
        params["layer_decomposition_result"] = result
        params["actual_cost_cny"] = gemini_image_cost_cny(model_id, resolution, len(raw_images))
    params["actual_n"] = len(paths)
    return paths


def render(*, prompt, model, alias, output_dir, params=None, n=1, size=None,
           on_params_changed=None, should_cancel=None, timeout=net_env.DEFAULT_TIMEOUT, **kwargs):
    from character_workflow.lib.image_size_catalog import gemini_image_options, gemini_reference_limit

    params = params if params is not None else {}
    refs = list(params.get("reference_images") or kwargs.get("reference_images") or [])
    source = params.get("source_image") or kwargs.get("source_image")
    if source:
        refs = list(dict.fromkeys([source, *refs]))
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)

    def record(attempt):
        history = params.get("video_submission_attempts") or []
        params["video_submission_attempts"] = [r for r in history if r["attempt"] != attempt["attempt"]] + [attempt]
        if on_params_changed:
            on_params_changed()

    if params.get("image_task") == "upscale" or params.get("layer_decomposition"):
        if should_cancel and should_cancel():
            raise ValueError("生成已按请求停止")
        paths = _render_nb3_canvas_task(prompt, model, alias, refs, directory, params, record, timeout)
        if on_params_changed:
            on_params_changed()
        return paths
    options = gemini_image_options(model)
    ratio = params.get("ratio") or size or "1:1"
    resolution = params.get("resolution") or "1K"
    if not options or ratio not in options["ratios"] or resolution not in options["resolutions"]:
        raise ValueError("当前 Gemini 模型不支持所选比例或分辨率")
    limit = gemini_reference_limit(model)
    if limit is not None and len(refs) > limit:
        raise ValueError(f"当前 Gemini 模型最多使用 {limit} 张参考图")
    if not 1 <= n <= 4:
        raise ValueError("每批生成 1 至 4 张图片")
    request_options = {}
    if params.get("mask_image") and normalized_model_id(model) == "gemini-nano-banana-3":
        blocks = _hard_mask_input(prompt, refs, params["mask_image"])
        request_options["response_modalities"] = ["text", "image"]
    else:
        blocks = _input(prompt, refs)
    fmt = {"type": "image", "mime_type": "image/png", "aspect_ratio": ratio,
           "image_size": "0.5K" if resolution == "512" else resolution}
    if params.get("background") == "transparent" and supports_transparent_background(
        "custom", model, protocol="gemini-interactions",
    ):
        fmt["background"] = "transparent"
    level = params.get("thinking_level")
    if level in {"minimal", "medium", "high"} and supports_thinking_level(
        "custom", model, protocol="gemini-interactions",
    ):
        request_options["generation_config"] = {"thinking_level": level}
    if timeout == net_env.DEFAULT_TIMEOUT and (resolution in {"4K", "8K"} or level == "high"):
        timeout = (net_env.DEFAULT_TIMEOUT[0], 600.0)
    paths = []
    for i in range(1, n + 1):
        try:
            if should_cancel and should_cancel():
                raise ValueError("生成已按请求停止")
            for data in _results(alias, model, blocks, fmt, i, record, timeout, **request_options):
                paths.append(str(write_image(directory, f"v{len(paths) + 1}", data)))
                params["actual_n"] = len(paths)
            if len(paths) >= n:
                break
        except (ValueError, SubmissionUnconfirmed) as exc:
            if paths:
                raise PartialImageBatch(paths, f"已保留 {len(paths)} 张图片。{exc}") from exc
            raise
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
    frame_mode = params.get("frame_mode")
    if frame_mode == "firstlast" and references:
        if len(references) != 2 or duration > 10:
            raise ValueError("Omni 首尾帧需要两张图片，视频时长应为 3 至 10 秒")
        prompt = "Use the first image as the first frame and the second image as the last frame. " + prompt
    elif frame_mode in {"first", "last"} and references:
        if len(references) != 1:
            raise ValueError("Omni 单帧模式需要一张图片")
        prompt = f"Use the image as the {frame_mode} frame. " + prompt
    if should_cancel and should_cancel():
        raise ValueError("生成已按请求停止")
    fmt = {"type": "video", "aspect_ratio": ratio, "resolution": resolution, "duration": f"{duration}s"}
    blocks = _input(prompt, references)
    data = next(_results(alias, model, [*blocks[1:], blocks[0]], fmt, 1, on_submission, timeout))
    if data[4:8] != b"ftyp":
        raise ValueError("Google 返回的视频不是 MP4")
    output = Path(output_dir) / "v1.mp4"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(data)
    return [str(output)]
