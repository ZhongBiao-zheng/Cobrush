"""Bounded image editing, independent of the provider's mask fidelity."""
from __future__ import annotations

import io
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from PIL import Image

from .openai_image import image_family, supports_image_mask


# 局部修改 / 扩图按型号与渠道共同放行；EvoLink MJ 单独走原生编辑。
# 与前端 imageEditGeometry.ts 的 EDIT_MODEL_PATTERN 保持一致。
EDIT_MODEL_PATTERN = re.compile(r"^(gpt-image-2\.5(-[a-z0-9]+)?|(gemini-)?nano-banana-(2(\.1)?|3)(-[24]k)?|seedream-5\.0-pro|doubao-seedream-5-0-pro(-\d+)?)$")


def edit_transport(provider: str, model: str, protocol: str | None) -> str | None:
    if provider == "evolink":
        if protocol in {None, "evolink"}:
            return {"mj-v8.2": "evolink", "gemini-nano-banana-3": "mask"}.get(model)
        return None
    if provider != "openrouter" and protocol == "gemini-interactions" and model.removeprefix("models/") == "gemini-nano-banana-3":
        return "mask"
    if not EDIT_MODEL_PATTERN.match(model.lower().rsplit("/", 1)[-1]):
        return None
    family = image_family(model)
    if family == "midjourney":
        return None
    protocols = {None, "openai", "openrouter"} if provider == "openrouter" else {None, "openai", "ark"}
    if protocol not in protocols:
        return None
    if supports_image_mask(provider, model, protocol):
        return "mask"
    if family in {"seedream", "nano-banana", "gpt-image"} and provider in {
        "openai", "custom", "seedream", "tokendance", "openrouter",
    }:
        return "guide"
    return None


def edit_transport_for_key(key, model: str, mode: str = "inpaint") -> str | None:
    from .openai_image import _effective_image_protocol

    spec = next((item for item in key.models if item.id == model), None)
    if spec and spec.retired_interface:
        return None
    if spec and spec.workflow_inputs is not None:
        inputs = spec.workflow_inputs
        return "workflow" if (mode == "inpaint"
                              and sum(i.type == "image" for i in inputs) == 1
                              and sum(i.type == "mask" for i in inputs) == 1) else None
    if key.provider == "atelier":
        transports = [edit_transport(m.provider, m.model_id, m.protocol)
                      for m in (spec.via or [])] if spec else []
        return transports[0] if transports and all(transports) else None
    return edit_transport(key.provider, model, _effective_image_protocol(key, model))


OUTPAINT_FRAME_MAX_PIXELS = 64_000_000
OUTPAINT_WORK_MAX_PIXELS = 16_777_216


@dataclass(frozen=True)
class OutpaintGeometry:
    frame_size: tuple[int, int]
    source_box: tuple[int, int, int, int]
    work_size: tuple[int, int]
    work_source_size: tuple[int, int]
    work_position: tuple[int, int]

    def full_mask(self) -> Image.Image:
        from PIL import Image
        mask = Image.new("L", self.frame_size, 0)
        mask.paste(255, self.source_box)
        return mask


def _check_outpaint_frame(width: int, height: int, *, native_mj: bool) -> None:
    limit = OUTPAINT_WORK_MAX_PIXELS if native_mj else OUTPAINT_FRAME_MAX_PIXELS
    if min(width, height) < 1 or max(width, height) > 16384 or width * height > limit:
        maximum = "1600" if native_mj else "6400"
        raise ValueError(f"扩图边界必须完整包含原图，且不能超过 16384px 或 {maximum} 万像素")


def outpaint_work_size(width: int, height: int) -> tuple[int, int]:
    """Scale the frame into the work limit; rounding never pushes the area back over it."""
    scale = min(1.0, math.sqrt(OUTPAINT_WORK_MAX_PIXELS / (width * height)))
    work_w, work_h = max(1, round(width * scale)), max(1, round(height * scale))
    while work_w * work_h > OUTPAINT_WORK_MAX_PIXELS:
        if work_w >= work_h:
            work_w -= 1
        else:
            work_h -= 1
    return work_w, work_h


def outpaint_geometry(
    options: dict, source_size: tuple[int, int], *, native_mj: bool = False,
) -> OutpaintGeometry:
    """Validate source-pixel coordinates, then map them onto the model's working canvas."""
    width, height = int(options["width"]), int(options["height"])
    _check_outpaint_frame(width, height, native_mj=native_mj)
    x, y = int(options["x"]), int(options["y"])
    sw, sh = source_size
    if min(x, y) < 0 or x + sw > width or y + sh > height:
        raise ValueError("扩图边界必须完整包含原图")
    if (width, height) == source_size:
        raise ValueError("请向外扩大画框")
    scale = min(1.0, math.sqrt(OUTPAINT_WORK_MAX_PIXELS / (width * height)))
    work_w, work_h = outpaint_work_size(width, height)
    source_w = min(work_w, max(1, round(sw * scale)))
    source_h = min(work_h, max(1, round(sh * scale)))
    return OutpaintGeometry(
        frame_size=(width, height), source_box=(x, y, x + sw, y + sh),
        work_size=(work_w, work_h), work_source_size=(source_w, source_h),
        work_position=(min(round(x * scale), work_w - source_w), min(round(y * scale), work_h - source_h)),
    )


def _edit_base(source: Path, outpaint: dict | None) -> tuple[Image.Image, OutpaintGeometry | None]:
    from PIL import Image, ImageOps
    with Image.open(source) as opened:
        original = ImageOps.exif_transpose(opened).convert("RGBA")
    if outpaint is None:
        return original, None
    geometry = outpaint_geometry(outpaint, original.size)
    if original.size != geometry.work_source_size:
        original = original.resize(geometry.work_source_size, Image.Resampling.LANCZOS)
    base = Image.new("RGBA", geometry.work_size)
    base.paste(original, geometry.work_position)
    return base, geometry


def expanded_source(source: Path, options: dict) -> tuple[Image.Image, Image.Image]:
    """Return the working source and the full-resolution keep mask used by the canvas document."""
    base, geometry = _edit_base(source, options)
    return base, geometry.full_mask()


# Seam band as a share of the source's short side: wide enough that a model's global tone
# shift fades out instead of showing as a hard line.
OUTPAINT_SEAM_RATIO = .03
OUTPAINT_SEAM_MAX = 64


def outpaint_seam_mask(options: dict, source_size: tuple[int, int]) -> Image.Image:
    """Keep the source, ramping into generated pixels only along edges that were extended."""
    return _seam_mask(outpaint_geometry(options, source_size))


def _seam_mask(geometry: OutpaintGeometry) -> Image.Image:
    from PIL import Image, ImageChops
    width, height = geometry.work_size
    x, y = geometry.work_position
    w, h = geometry.work_source_size
    band = min(OUTPAINT_SEAM_MAX, max(1, round(min(w, h) * OUTPAINT_SEAM_RATIO)))
    ramp = [min(255, round(255 * (i + 1) / (band + 1))) for i in range(max(w, h))]
    alpha = Image.new("L", (w, h), 255)
    for extended, length, vertical, reverse in [
        (x > 0, w, False, False), (x + w < width, w, False, True),
        (y > 0, h, True, False), (y + h < height, h, True, True),
    ]:
        if not extended:
            continue
        values = ramp[:length][::-1] if reverse else ramp[:length]
        strip = Image.new("L", (1, length) if vertical else (length, 1))
        strip.putdata(values)
        alpha = ImageChops.multiply(alpha, strip.resize((w, h), Image.Resampling.NEAREST))
    mask = Image.new("L", (width, height), 0)
    mask.paste(alpha, (x, y))
    return mask


def _working_mask(mask_path: Path, frame_size: tuple[int, int], work_size: tuple[int, int]) -> Image.Image:
    from PIL import Image
    with Image.open(mask_path) as opened:
        if opened.size != frame_size:
            raise ValueError("蒙版尺寸与编辑画框不一致")
        if opened.size != work_size:
            return opened.resize(work_size, Image.Resampling.NEAREST).convert("L")
        return opened.convert("L")


def composite_result(source: Path, mask_path: Path, result: Path, options: dict) -> Path:
    from PIL import Image, ImageChops, ImageFilter, ImageOps
    base, geometry = _edit_base(source, options if options.get("mode") == "outpaint" else None)
    mask = _working_mask(mask_path, geometry.frame_size if geometry else base.size, base.size)
    with Image.open(result) as opened:
        generated = ImageOps.exif_transpose(opened).convert("RGBA")
    if abs((generated.width / generated.height) / (base.width / base.height) - 1) > .02:
        raise ValueError("模型返回图片比例与编辑画框不一致，请调整尺寸后重试；原图未修改")
    if generated.size != base.size:
        generated = generated.resize(base.size, Image.Resampling.LANCZOS)
    if geometry is not None:
        seam = _seam_mask(geometry)
        mask = seam if geometry.work_size == geometry.frame_size else ImageChops.multiply(mask, seam)
    elif options.get("mode") == "inpaint":
        # Average inward erosions: a short transition wholly inside the selection.
        # Unlike Gaussian blur this cannot leak generated pixels into protected RGBA.
        selection = ImageOps.invert(mask)
        feathered = selection.copy()
        radius = min(8, max(1, round(min(base.size) / 256)))
        for step in range(1, radius + 1):
            selection = selection.filter(ImageFilter.MinFilter(3))
            feathered = Image.blend(feathered, selection, 1 / (step + 1))
        mask = ImageOps.invert(feathered)
    target = result.with_suffix(".png")
    Image.composite(base, generated, mask).save(target, format="PNG")
    return target


def hard_mask_png(path: Path | str, source_size: tuple[int, int]) -> bytes:
    """Encode the internal keep mask as a PNG with white editable pixels."""
    from PIL import Image
    with Image.open(path) as opened:
        if opened.size != source_size:
            raise ValueError("蒙版尺寸必须与原图一致")
        mask = opened.convert("L").point(lambda value: 255 if value < 128 else 0)
    if not mask.getbbox():
        raise ValueError("蒙版至少需要一个可修改的像素")
    stream = io.BytesIO()
    mask.save(stream, format="PNG")
    return stream.getvalue()


def _record_inputs(params: dict, work: Path, prompt: str, files: list[tuple[str, bytes]]) -> None:
    """Keep the exact provider payload images and prompt; the runner moves them next to outputs."""
    work.mkdir(parents=True, exist_ok=True)
    entries = []
    for index, (role, content) in enumerate(files):
        path = work / f"{index + 1}-{role}.png"
        path.write_bytes(content)
        entries.append({"role": role, "path": str(path)})
    params["edit_inputs"] = entries
    params["edit_prompt"] = prompt


def render(*, prompt: str, model: str, alias: str, output_dir: Path,
           params: dict[str, Any], **kwargs) -> list[str]:
    from PIL import Image, ImageOps
    from character_workflow.lib import keys
    from . import dispatch

    options = params["image_edit"]
    validate_result = kwargs.pop("validate_result", None)
    key = keys.find_by_alias(alias)
    if key is None:
        raise ValueError("编辑模型的密钥已经不存在")
    if not key.enabled:
        raise ValueError("供应商已停用")
    transport = edit_transport_for_key(key, model, options["mode"])
    if transport == "evolink":
        import base64

        from .evolink import _edit_source, mask_data_uri
        from .evolink import render as render_evolink
        if params.get("reference_images") and params.get("mask_image"):
            content, size = _edit_source(str(params["reference_images"][0]))
            if options["mode"] == "outpaint":
                _check_outpaint_frame(
                    int(options.get("width", size[0])), int(options.get("height", size[1])), native_mj=True,
                )
            mask = mask_data_uri(params["mask_image"], size).split(",", 1)[1]
            _record_inputs(params, output_dir / "edit-inputs", prompt.strip(),
                           [("source", content), ("mask", base64.b64decode(mask))])
        return render_evolink(prompt=prompt, model=model, alias=alias, output_dir=output_dir,
                             params=params, **kwargs)
    if not transport or not params.get("mask_image") or not params.get("reference_images"):
        raise ValueError("图片编辑缺少有效源图、蒙版或兼容模型")
    source = Path(params["reference_images"][0])
    saved_mask = Path(params["mask_image"])
    mask_path = saved_mask
    work = output_dir / "edit-inputs"
    work.mkdir(parents=True, exist_ok=True)
    request = dict(params)
    request.pop("image_edit", None)
    refs = list(params["reference_images"])
    base, geometry = _edit_base(source, options if options["mode"] == "outpaint" else None)
    if geometry and geometry.work_size != geometry.frame_size:
        mask_path = work / "working-mask.png"
        _working_mask(saved_mask, geometry.frame_size, geometry.work_size).save(mask_path)
        request["mask_image"] = str(mask_path)
    input_path = work / "source.png"
    base.save(input_path)
    refs[0] = str(input_path)
    if transport == "workflow":
        if len(refs) != 1:
            raise ValueError("局部重绘工作流只接受一张原图和一个遮罩")
        with Image.open(mask_path) as opened:
            protected = opened.convert("L")
        if protected.size != base.size:
            raise ValueError("蒙版尺寸与编辑画框不一致")
        # ComfyUI RGB channels use white=edit; its alpha mask uses 1-alpha.
        selection = ImageOps.invert(protected)
        sent_mask = work / "mask.png"
        Image.merge("RGBA", (selection, selection, selection, protected)).save(sent_mask)
        request.update(reference_images=refs, mask_image=str(sent_mask))
        _record_inputs(params, work / "sent", prompt,
                       [("source", input_path.read_bytes()), ("mask", sent_mask.read_bytes())])
        paths = dispatch(prompt=prompt, model=model, alias=alias,
                         output_dir=output_dir, params=request, **kwargs)
        if validate_result:
            for path in paths:
                with Image.open(path) as opened:
                    validate_result(ImageOps.exif_transpose(opened).convert("RGBA"))
        return [str(composite_result(source, saved_mask, Path(path), options)) for path in paths]
    instruction = (
        "Extend only the new canvas area, continuing the scene naturally. "
        if options["mode"] == "outpaint" else "Edit only the selected region. "
    )
    instruction += "Keep image composition, camera, object positions and aspect ratio unchanged. "
    if transport == "guide":
        with Image.open(mask_path) as opened:
            edit_mask = ImageOps.invert(opened.convert("L"))
        if options["mode"] == "inpaint":
            guide = edit_mask
            instruction += (
                "Image 1 is the clean source. Image 2 is a selection mask: white marks "
                "the area to edit and black marks areas to preserve. Return the edited "
                "original only; do NOT reproduce the mask. "
            )
        else:
            overlay = Image.new("RGBA", base.size, (212, 165, 116, 255))
            guide = Image.composite(overlay, base, edit_mask.point(lambda value: value // 2))
            instruction += (
                "Image 1 is the clean source. Image 2 marks the editable region in amber; "
                "the marking is guidance only and must NOT appear in the result. "
            )
        guide_path = work / "selection.png"
        guide.save(guide_path)
        refs.insert(1, str(guide_path))
        request.pop("mask_image", None)
    else:
        instruction += "The supplied mask identifies the editable region. "
    if len(params["reference_images"]) > 1:
        instruction += "The last image is replacement content reference, not the base image. "
    request["reference_images"] = refs
    # Provider order/cost metadata is durable; temporary processing paths must never be saved.
    persist = kwargs.pop("on_params_changed", None)

    def changed():
        for field in ("provider_task_ids", "provider_task_protocol", "warnings",
                      "evolink_state", "video_submission_attempts",
                      "actual_cost_cny", "actual_n", "gateway_idempotency_key",
                      "gateway_request_fingerprint", "gateway_unconfirmed", "gateway_reattach_of"):
            if field in request:
                params[field] = request[field]
        if persist:
            persist()

    final_prompt = instruction + "\n" + prompt
    if transport == "mask" and model == "gemini-nano-banana-3":
        request.pop("source_image", None)  # refs[0] already contains the oriented/expanded base.
        sent_files = [("source", input_path.read_bytes()), ("mask", hard_mask_png(mask_path, base.size))]
        sent_files += [("reference", Path(ref).read_bytes()) for ref in refs[1:]]
    elif transport == "mask":
        from .openai_image import _normalized_edit_image, _normalized_edit_mask
        sent, size = _normalized_edit_image(input_path)
        sent_files = [("source", sent), ("mask", _normalized_edit_mask(mask_path, size))]
        sent_files += [("reference", _normalized_edit_image(Path(ref))[0]) for ref in refs[1:]]
    else:
        sent_files = [("source", input_path.read_bytes()), ("guide", guide_path.read_bytes())]
        sent_files += [("reference", Path(ref).read_bytes()) for ref in refs[2:]]
    _record_inputs(params, work / "sent", final_prompt, sent_files)
    from .image_registry import PartialImageBatch
    partial = None
    try:
        paths = dispatch(prompt=final_prompt, model=model, alias=alias,
                         output_dir=output_dir, params=request, on_params_changed=changed, **kwargs)
    except PartialImageBatch as exc:
        partial = exc
        paths = exc.paths
    changed()
    if validate_result:
        for path in paths:
            with Image.open(path) as opened:
                validate_result(ImageOps.exif_transpose(opened).convert("RGBA"))
    outputs = [str(composite_result(source, saved_mask, Path(path), options)) for path in paths]
    if partial is not None:
        raise PartialImageBatch(outputs, str(partial)) from partial
    return outputs
