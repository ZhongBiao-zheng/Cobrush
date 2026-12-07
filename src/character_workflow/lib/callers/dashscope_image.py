"""DashScope multimodal image generation and editing."""
from __future__ import annotations

import re
from pathlib import Path

from .. import outbound_guard
from ..image_size_catalog import dashscope_image_spec
from . import dashscope
from .image_output import write_image
from .image_registry import PartialImageBatch
from .openai_image import _image_data_url

def render(*, prompt, model, alias, output_dir, n=1, size=None, params=None, seed=None,
           on_submission=None, timeout=(30, 900), **kwargs):
    from ..job_runner import image_dimensions_from_bytes

    params = params or {}
    spec = dashscope_image_spec(model)
    if not spec:
        raise ValueError("当前百炼图片协议不支持这个型号")
    if type(n) is not int or not 1 <= n <= spec["count"]:
        raise ValueError(f"该模型每次可生成 1 至 {spec['count']} 张图片")
    refs = list(params.get("reference_images") or kwargs.get("reference_images") or [])
    source = params.get("source_image") or kwargs.get("source_image")
    if source:
        refs = list(dict.fromkeys([source, *refs]))
    if len(refs) > spec["refs"]:
        raise ValueError(f"当前模型最多使用 {spec['refs']} 张参考图")
    default_edge = 1280 if model.startswith("wan") else 2048
    dimensions = str(size or params.get("size") or f"{default_edge}*{default_edge}").replace("x", "*")
    if not re.fullmatch(r"[1-9]\d{0,4}\*[1-9]\d{0,4}", dimensions):
        raise ValueError("百炼图片需要有效的像素宽度和高度")
    width, height = map(int, dimensions.split("*"))
    max_edge = min(2048, spec["max_edge"]) if refs else spec["max_edge"]
    ratio_limit = 4 if model == "wan2.6-t2i" else 8
    if (not spec["min_edge"]**2 <= width * height <= max_edge**2
            or max(width, height) > ratio_limit * min(width, height)):
        raise ValueError("图片尺寸超出当前百炼模型范围")
    content = [{"image": _image_data_url(str(path))} for path in refs] + [{"text": prompt}]
    options = {"size": dimensions}
    if model != "z-image-turbo":
        options.update(n=n, watermark=False)
    if model.startswith("wan2.7-"):
        options.update(enable_sequential=False, thinking_mode=False)
    else:
        options["prompt_extend"] = False
    if negative := params.get("negative_prompt"):
        if model.startswith("wan2.7-") or model == "z-image-turbo":
            raise ValueError("当前模型不支持反向提示词")
        options["negative_prompt"] = negative
    fixed = params.get("seed", seed)
    if fixed is not None and fixed != -1:
        if type(fixed) is not int or not 0 <= fixed <= 2147483647:
            raise ValueError("百炼种子应为 0 至 2147483647 的整数")
        options["seed"] = fixed
    receipt = dashscope.generate(alias, "aigc/multimodal-generation/generation", {
        "model": model, "input": {"messages": [{"role": "user", "content": content}]},
        "parameters": options,
    }, "图片", timeout, on_submission)
    try:
        choices = receipt.payload["output"]["choices"]
        urls = [part["image"] for choice in choices for part in choice["message"]["content"]
                if isinstance(part, dict) and isinstance(part.get("image"), str) and part["image"]]
    except (TypeError, KeyError) as exc:
        raise receipt.unconfirmed("百炼已响应，图片结果格式无效") from exc
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    paths = []
    for index, url in enumerate(urls[:n], 1):
        try:
            data = outbound_guard.fetch(url, max_bytes=64 * 1024 * 1024)
            if not image_dimensions_from_bytes(data):
                raise ValueError("百炼产物不是有效的图片")
            paths.append(str(write_image(directory, f"v{index}", data)))
        except (ValueError, outbound_guard.OutboundError, OSError) as exc:
            if paths:
                raise PartialImageBatch(paths, f"仅取回 {len(paths)}/{n} 张图片") from exc
            raise receipt.unconfirmed("百炼已响应，图片下载失败，请核对任务记录") from exc
    if not paths:
        raise receipt.unconfirmed("百炼已响应，缺少图片地址")
    if len(paths) < n:
        raise PartialImageBatch(paths, f"百炼返回 {len(paths)}/{n} 张图片")
    return paths
