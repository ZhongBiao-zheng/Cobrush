"""Register full-canvas Nano Banana 3 PNGs in the source image's coordinate system."""
from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image

from character_workflow.lib.schemas import LayerDecompositionResult


def map_nb3_layer_resolution(raw: str | None) -> str:
    value = (raw or "").strip().upper()
    if value in {"1K", "4K"}:
        return value
    return "2K"


def map_nb3_layer_thinking_level(raw: str | None) -> str:
    value = (raw or "").strip().lower()
    return value if value in {"minimal", "medium", "high"} else "high"


def resolve_nb3_layer_aspect_ratio(
    raw: str | None,
    source_size: tuple[int, int],
) -> tuple[str, tuple[int, int] | None]:
    """Return (aspect_ratio, resample_target_size) for Nano Banana 3 layer decomposition.

    Default (`None` / `"auto"`): match nearest ratio to `source_size` and resample outputs
    back to `source_size`. Explicit ratio: send that ratio and keep the model's returned canvas size.
    """
    from character_workflow.lib.image_size_catalog import gemini_image_options
    from character_workflow.lib.video_caps import nearest_ratio

    ratios = tuple(gemini_image_options("gemini-nano-banana-3")["ratios"])
    value = (raw or "").strip()
    if value and value != "auto":
        if value not in ratios:
            raise ValueError("Nano Banana 3 拆分图层不支持所选比例")
        return value, None
    return nearest_ratio(*source_size, ratios), source_size


def build_nb3_layer_decomposition_prompt(user_prompt: str) -> str:
    instruction = user_prompt.strip() or "Decompose the image into 3-6 separate PNG layers."
    return (
        f"{instruction}\n\nReturn separate full-canvas, pixel-aligned PNG images in stacking order. "
        "Layer 0 is the complete opaque background, with all foreground elements removed "
        "and the missing background filled in. Each subsequent layer contains one foreground "
        "subject or element on a fully transparent background. Preserve its exact original "
        "pixel coordinates and scale. Do not center, resize, or crop any layer."
    )


def _normalized_bounds(start: int, end: int, extent: int) -> tuple[int, int]:
    # A one-pixel layer at the far edge can round both coordinates to 1000.
    lower = min(999, max(0, round(start * 1000 / extent)))
    upper = min(1000, max(lower + 1, round(end * 1000 / extent)))
    return lower, upper


def write_registered_layer_decomposition_outputs(
    raw_images: list[bytes], output_dir: Path, source_size: tuple[int, int] | None = None,
) -> tuple[list[str], dict[str, Any]]:
    if len(raw_images) < 2:
        raise ValueError("模型只返回了单张图片，未能拆分出独立图层，请补充具体元素描述后重试")

    output_dir.mkdir(parents=True, exist_ok=True)
    paths = []
    outputs = []
    canvas_size = source_size
    for index, raw in enumerate(raw_images):
        with Image.open(BytesIO(raw)) as decoded:
            canvas_size = canvas_size or decoded.size
            image = decoded.convert("RGBA" if index or decoded.mode == "RGBA" else "RGB")
        if index == 0 and image.mode == "RGBA":
            image.putalpha(255)
        if image.size != canvas_size:
            image = image.resize(canvas_size, Image.Resampling.LANCZOS)
        bounds = None
        if index:
            alpha = image.getchannel("A")
            box = alpha.point(lambda a: 255 if a > 2 else 0).getbbox() or alpha.getbbox()
            if box is None:
                continue
            left, top, right, bottom = box
            x1, x2 = _normalized_bounds(left, right, canvas_size[0])
            y1, y2 = _normalized_bounds(top, bottom, canvas_size[1])
            bounds = {"absolute": box, "normalized": (x1, y1, x2, y2)}
            image = image.crop(box)
        output_index = len(paths)
        path = output_dir / f"v{output_index + 1}.png"
        image.save(path, format="PNG")
        paths.append(str(path))
        outputs.append({
            "output_index": output_index, "z_index": output_index,
            "size": f"{image.width}x{image.height}", "output_format": "png", "bounding_box": bounds,
        })
    if len(paths) < 2:
        raise ValueError("拆分结果中没有有效前景图层，请调整提示词后重试")
    result = LayerDecompositionResult.model_validate({
        "outputs": outputs, "usage": {"input_images": 1, "generated_images": len(raw_images)},
    })
    return paths, result.model_dump(mode="json")
