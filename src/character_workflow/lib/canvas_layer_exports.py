"""Download registered layers as a PNG, multi-layer ZIP, or layered PSD with baked transforms."""
from __future__ import annotations

import io
import re
import shutil
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from zipfile import ZipFile, ZIP_STORED


from character_workflow.lib.canvas_projects import (
    _read_canvas_document_unlocked,
    _resolve_canvas_media_version,
    canvas_media_response_metadata,
    canvas_project_lock_path,
)
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.schemas import CanvasDocument, CanvasLayerStackNode


@dataclass(frozen=True)
class _LayerFile:
    key: str
    name: str
    path: Path
    # Base layer covers the whole canvas and has no bounding box.
    bounds: tuple[int, int, int, int] | None
    visible: bool
    locked: bool = False
    offset_x: float = 0.0
    offset_y: float = 0.0
    rotation: float = 0.0
    flip_x: bool = False
    flip_y: bool = False

    @property
    def has_pixel_transform(self) -> bool:
        return bool(self.flip_x or self.flip_y or (self.rotation % 360) != 0)


def _filename_stem(name: str) -> str:
    return re.sub(r'[<>:"/\\|?*\x00-\x1f]', "-", name).strip(" .")[:80] or "图层"


def has_local_layer_transforms(node: CanvasLayerStackNode) -> bool:
    """Whether any layer or the base has position/rotation/mirror/lock edits beyond raw import."""
    data = node.data
    if (
        data.base_locked
        or data.base_offset_x != 0
        or data.base_offset_y != 0
        or (data.base_rotation % 360) != 0
        or data.base_flip_x
        or data.base_flip_y
    ):
        return True
    return any(
        layer.locked
        or layer.offset_x != 0
        or layer.offset_y != 0
        or (layer.rotation % 360) != 0
        or layer.flip_x
        or layer.flip_y
        for layer in data.layers
    )


def _collect_layer_files(
    project_id: str,
    document: CanvasDocument,
    node: CanvasLayerStackNode,
    selected_keys: Sequence[str] | None = None,
) -> tuple[list[_LayerFile], tuple[int, int] | None]:
    """Bottom-to-top stacking order, the same order the Web layer list shows."""
    data = node.data
    if not data.base_version_id or data.active_run_id:
        raise ValueError("图层尚未拆分完成")
    raw_parts = [
        (
            data.base_z_index,
            "base",
            "背景",
            data.base_version_id,
            None,
            data.base_visible,
            data.base_locked,
            data.base_offset_x,
            data.base_offset_y,
            data.base_rotation,
            data.base_flip_x,
            data.base_flip_y,
        ),
        *[
            (
                layer.z_index,
                f"layer:{layer.id}",
                layer.name or f"图层 {layer.z_index}",
                layer.version_id,
                layer.bounding_box.absolute,
                layer.visible,
                layer.locked,
                layer.offset_x,
                layer.offset_y,
                layer.rotation,
                layer.flip_x,
                layer.flip_y,
            )
            for layer in data.layers
        ],
    ]
    raw_parts.sort(key=lambda part: part[0])
    key_filter = {item.strip() for item in selected_keys if item.strip()} if selected_keys else None
    canvas_size: tuple[int, int] | None = None
    if data.layout_size is not None:
        canvas_size = (max(1, round(data.layout_size.width)), max(1, round(data.layout_size.height)))
    else:
        base_ver = document.content_versions.get(data.base_version_id)
        if base_ver is not None and base_ver.kind == "image" and base_ver.width and base_ver.height:
            canvas_size = (int(base_ver.width), int(base_ver.height))

    files: list[_LayerFile] = []
    for (
        _, key, name, version_id, bounds, visible, locked,
        offset_x, offset_y, rotation, flip_x, flip_y,
    ) in raw_parts:
        if key_filter is not None and key not in key_filter:
            continue
        version = document.content_versions.get(version_id)
        if version is None or version.kind != "image":
            raise FileNotFoundError("图层图片不可用")
        path, version = _resolve_canvas_media_version(project_id, version)
        canvas_media_response_metadata(version)
        files.append(_LayerFile(
            key=key,
            name=name,
            path=path,
            bounds=bounds,
            visible=visible,
            locked=locked,
            offset_x=offset_x,
            offset_y=offset_y,
            rotation=rotation,
            flip_x=flip_x,
            flip_y=flip_y,
        ))
    if key_filter is not None and not files:
        raise ValueError("未选择有效的图层")
    return files, canvas_size


def _read_layer_stack(project_id: str, node_id: str) -> tuple[CanvasDocument, CanvasLayerStackNode]:
    document = _read_canvas_document_unlocked(project_id)
    node = next((item for item in document.nodes if item.id == node_id), None)
    if node is None or node.type != "layer_stack":
        raise KeyError(node_id)
    return document, node


def _temp_target(suffix: str) -> Path:
    with tempfile.NamedTemporaryFile(prefix="atelier-layers-", suffix=suffix, delete=False) as temp:
        return Path(temp.name)


def _render_transformed_layer(
    file: _LayerFile,
    canvas_size: tuple[int, int] | None = None,
) -> tuple[bytes, tuple[int, int]]:
    """Apply flip + clockwise rotation around box center and compute new (left, top)."""
    from PIL import Image, ImageOps

    with Image.open(file.path) as opened:
        pixels = opened.convert("RGBA")
    if file.bounds is not None:
        left, top, right, bottom = file.bounds
        target_w, target_h = max(1, right - left), max(1, bottom - top)
        if pixels.size != (target_w, target_h):
            pixels = pixels.resize((target_w, target_h), Image.Resampling.LANCZOS)
    else:
        left, top = 0, 0
        if canvas_size is not None and pixels.size != canvas_size:
            pixels = pixels.resize(canvas_size, Image.Resampling.LANCZOS)

    cx = left + pixels.width / 2.0 + file.offset_x
    cy = top + pixels.height / 2.0 + file.offset_y

    if file.flip_x:
        pixels = ImageOps.mirror(pixels)
    if file.flip_y:
        pixels = ImageOps.flip(pixels)
    angle = file.rotation % 360
    if angle != 0:
        # CSS rotates clockwise; PIL rotates counter-clockwise.
        pixels = pixels.rotate(-angle, resample=Image.Resampling.BICUBIC, expand=True)

    new_left = round(cx - pixels.width / 2.0)
    new_top = round(cy - pixels.height / 2.0)
    buf = io.BytesIO()
    pixels.save(buf, format="PNG")
    return buf.getvalue(), (new_left, new_top)


def export_canvas_layers(
    project_id: str,
    node_id: str,
    *,
    selected_keys: Sequence[str] | None = None,
) -> tuple[Path, str]:
    # Hold the project lock through packaging so deletion cannot remove media halfway through.
    with file_lock(canvas_project_lock_path(project_id)):
        document, node = _read_layer_stack(project_id, node_id)
        files, canvas_size = _collect_layer_files(project_id, document, node, selected_keys)
        target = _temp_target(".zip")
        try:
            with ZipFile(target, "w", compression=ZIP_STORED) as archive:
                for index, file in enumerate(files):
                    # Sequence prefixes preserve panel order and avoid duplicate names.
                    if file.has_pixel_transform:
                        png_bytes, _ = _render_transformed_layer(file, canvas_size)
                        archive.writestr(f"{index + 1:03d}-{_filename_stem(file.name)}.png", png_bytes)
                    else:
                        archive.write(
                            file.path,
                            f"{index + 1:03d}-{_filename_stem(file.name)}{file.path.suffix.lower()}",
                        )
        except BaseException:
            target.unlink(missing_ok=True)
            raise
    suffix = f"已选{len(files)}层" if selected_keys else "全部图层"
    return target, f"{_filename_stem(node.title)}-{suffix}.zip"


def export_canvas_single_layer(
    project_id: str,
    node_id: str,
    layer_key: str,
) -> tuple[Path, str]:
    with file_lock(canvas_project_lock_path(project_id)):
        document, node = _read_layer_stack(project_id, node_id)
        files, canvas_size = _collect_layer_files(project_id, document, node, [layer_key])
        file = files[0]
        if file.has_pixel_transform:
            png_bytes, _ = _render_transformed_layer(file, canvas_size)
            target = _temp_target(".png")
            try:
                target.write_bytes(png_bytes)
            except BaseException:
                target.unlink(missing_ok=True)
                raise
            return target, f"{_filename_stem(file.name)}.png"
        ext = file.path.suffix.lower() or ".png"
        target = _temp_target(ext)
        try:
            shutil.copy2(file.path, target)
        except BaseException:
            target.unlink(missing_ok=True)
            raise
        return target, f"{_filename_stem(file.name)}{ext}"


def _write_psd(
    files: list[_LayerFile],
    target: Path,
    canvas_size: tuple[int, int] | None = None,
) -> None:
    from PIL import Image, ImageOps
    from psd_tools import PSDImage
    from psd_tools.constants import Tag
    from psd_tools.psd.tagged_blocks import ProtectedSetting

    if canvas_size is None:
        base = next((file for file in files if file.bounds is None), files[0])
        with Image.open(base.path) as base_image:
            canvas_size = base_image.size
    psd = PSDImage.new("RGBA", canvas_size)
    for index, file in enumerate(files):
        with Image.open(file.path) as image:
            pixels = image.convert("RGBA")
        left, top = 0, 0
        if file.bounds is not None:
            left, top, right, bottom = file.bounds
            target_w, target_h = max(1, right - left), max(1, bottom - top)
            # Layers are placed by their bounding box, the same way the Web preview draws them.
            if pixels.size != (target_w, target_h):
                pixels = pixels.resize((target_w, target_h), Image.Resampling.LANCZOS)
        elif pixels.size != canvas_size:
            pixels = pixels.resize(canvas_size, Image.Resampling.LANCZOS)

        cx = left + pixels.width / 2.0 + file.offset_x
        cy = top + pixels.height / 2.0 + file.offset_y
        if file.flip_x:
            pixels = ImageOps.mirror(pixels)
        if file.flip_y:
            pixels = ImageOps.flip(pixels)
        angle = file.rotation % 360
        if angle != 0:
            pixels = pixels.rotate(-angle, resample=Image.Resampling.BICUBIC, expand=True)
        placed_left = round(cx - pixels.width / 2.0)
        placed_top = round(cy - pixels.height / 2.0)

        layer = psd.create_pixel_layer(pixels, name=f"layer{index + 1}", top=placed_top, left=placed_left)
        # The legacy Pascal name field is MacRoman and rejects CJK; Photoshop reads the
        # Unicode name block first, so the real name goes there and the legacy field stays ASCII.
        layer._record.tagged_blocks.set_data(Tag.UNICODE_LAYER_NAME, file.name)
        if file.locked:
            layer._record.tagged_blocks.set_data(Tag.PROTECTED_SETTING, ProtectedSetting(0x1F))
        layer.visible = file.visible
    psd.save(target)


def export_canvas_layers_psd(
    project_id: str,
    node_id: str,
    *,
    selected_keys: Sequence[str] | None = None,
) -> tuple[Path, str]:
    with file_lock(canvas_project_lock_path(project_id)):
        document, node = _read_layer_stack(project_id, node_id)
        files, canvas_size = _collect_layer_files(project_id, document, node, selected_keys)
        target = _temp_target(".psd")
        try:
            _write_psd(files, target, canvas_size)
        except BaseException:
            target.unlink(missing_ok=True)
            raise
    return target, f"{_filename_stem(node.title)}.psd"
