"""Import editable raster layers while keeping the uploaded Photoshop document intact."""
from __future__ import annotations

import io
import secrets
from dataclasses import dataclass
from math import ceil
from pathlib import Path

from PIL import Image
from psd_tools import PSDImage
from psd_tools.api.layers import Layer

from character_workflow.lib import canvas_layer_exports
from character_workflow.lib.atomic_io import atomic_write_bytes
from character_workflow.lib.canvas_projects import (
    _new_upload_version, _now, _read_canvas_document_unlocked,
    _recover_canvas_transactions_unlocked, _write_canvas_document_unlocked,
    canvas_project_dir, canvas_project_lock_path,
)
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.schemas import (
    LAYER_DECOMPOSITION_MAX_OUTPUTS, CanvasDocument, CanvasLayerStackData, CanvasLayerStackLayer,
    CanvasLayerStackNode, CanvasMediaVersion, CanvasPoint, LayerDecompositionBoundingBox,
)

PSD_UPLOAD_MAX_BYTES = 100 * 1024 * 1024
PSD_MAX_DIMENSION = 16384


@dataclass
class _RasterLayer:
    name: str
    visible: bool
    locked: bool
    bounds: LayerDecompositionBoundingBox
    png: bytes


def _is_layer_locked(layer: Layer) -> bool:
    from psd_tools.constants import Tag
    try:
        protected = layer.tagged_blocks.get_data(Tag.PROTECTED_SETTING)
        return bool(protected)
    except Exception:  # noqa: BLE001
        return False


def _png(image: Image.Image) -> bytes:
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


def _leaf_pixels(layer: Layer, bounds: tuple[int, int, int, int]) -> Image.Image:
    # Render hidden pixels for later toggling. psd-tools skips standalone clipping
    # layers unless the flag is cleared on this in-memory copy.
    if layer.clipping:
        layer.clipping = False
    pixels = layer.composite(viewport=bounds, layer_filter=lambda item: item is layer)
    if pixels is None:
        raise ValueError("图层没有可解码的图像")
    return pixels.convert("RGBA")


def _source_layers(psd: PSDImage) -> tuple[list[tuple[Layer, tuple[int, int, int, int]]], int]:
    width, height = psd.size
    leaves = []
    for layer in psd.descendants():  # psd-tools walks each group bottom to top.
        if layer.is_group() or layer.width <= 0 or layer.height <= 0:
            continue
        left, top = max(0, layer.left), max(0, layer.top)
        right, bottom = min(width, layer.right), min(height, layer.bottom)
        if left < right and top < bottom:
            leaves.append((layer, (left, top, right, bottom)))
    base_count = max(0, len(leaves) - (LAYER_DECOMPOSITION_MAX_OUTPUTS - 1))
    if leaves and base_count == 0 and leaves[0][1] == (0, 0, width, height):
        base_count = 1
    return leaves, base_count


def _matches_source_layers(data: CanvasLayerStackData, path: Path) -> bool:
    # Imported locks and hidden layers are part of the original, not local edits.
    # Compare metadata only: rendering again would flatten groups and text unnecessarily.
    try:
        leaves, base_count = _source_layers(PSDImage.open(path))
    except Exception as error:
        raise ValueError("无法读取 PSD，请检查文件格式或文件是否损坏") from error
    if data.base_z_index or len(data.layers) != len(leaves) - base_count:
        return False
    base = leaves[0][0] if base_count == 1 else None
    if data.base_visible != (base is None or base.is_visible()):
        return False
    if data.base_locked != (base is not None and _is_layer_locked(base)):
        return False
    for z, item in enumerate(data.layers, start=1):
        layer, bounds = leaves[base_count + z - 1]
        if (item.z_index != z or item.bounding_box.absolute != bounds
                or item.name != (layer.name or f"图层 {base_count + z}")[:200]
                or item.visible != layer.is_visible() or item.locked != _is_layer_locked(layer)):
            return False
    return True


def _rasterize(psd: PSDImage) -> tuple[bytes, bytes | None, bool, bool, list[_RasterLayer]]:
    width, height = psd.size
    source = _png(psd.composite().convert("RGBA"))
    leaves, base_count = _source_layers(psd)
    if not leaves:
        return source, None, True, False, []
    full_bounds = (0, 0, width, height)
    base_visible = True
    base_locked = False
    if base_count > 1:
        # Let Photoshop blend modes, masks and group opacity participate in the merged base.
        included = set()
        for leaf, _ in leaves[:base_count]:
            item = leaf
            while item is not psd and item not in included:
                included.add(item)
                item = item.parent
        base = psd.composite(layer_filter=lambda item: item in included and item.is_visible())
        base_png = _png(base.convert("RGBA"))
    elif base_count == 1:
        leaf, bounds = leaves[0]
        base_visible = leaf.is_visible()
        base_locked = _is_layer_locked(leaf)
        base = _leaf_pixels(leaf, bounds)
        if bounds != full_bounds:
            padded = Image.new("RGBA", psd.size)
            padded.paste(base, bounds[:2])
            base = padded
        base_png = _png(base)
    else:
        base_png = _png(Image.new("RGBA", psd.size))

    foreground = []
    for index, (layer, bounds) in enumerate(leaves[base_count:], start=base_count + 1):
        left, top, right, bottom = bounds
        # Round outwards so a one-pixel sliver still occupies a valid normalized box.
        box = LayerDecompositionBoundingBox(absolute=bounds, normalized=(
            left * 1000 // width, top * 1000 // height,
            ceil(right * 1000 / width), ceil(bottom * 1000 / height),
        ))
        foreground.append(_RasterLayer(
            (layer.name or f"图层 {index}")[:200], layer.is_visible(), _is_layer_locked(layer), box,
            _png(_leaf_pixels(layer, bounds)),
        ))
    return source, base_png, base_visible, base_locked, foreground


def import_canvas_psd(
    project_id: str, psd_bytes: bytes, *, filename: str, title: str | None = None,
    position: dict[str, float] | None = None, replace_node_id: str | None = None,
) -> tuple[CanvasDocument, CanvasLayerStackNode]:
    if not psd_bytes:
        raise ValueError("PSD 文件为空")
    if len(psd_bytes) > PSD_UPLOAD_MAX_BYTES:
        raise ValueError("PSD 文件超过 100 MiB 上限")
    lock = canvas_project_lock_path(project_id)
    try:
        psd = PSDImage.open(io.BytesIO(psd_bytes))
    except Exception as error:
        raise ValueError("无法读取 PSD，请检查文件格式或文件是否损坏") from error
    if not all(1 <= value <= PSD_MAX_DIMENSION for value in psd.size):
        raise ValueError(f"PSD 宽高必须在 1 到 {PSD_MAX_DIMENSION} 像素之间")
    try:
        source, base, base_visible, base_locked, foreground = _rasterize(psd)
    except Exception as error:
        raise ValueError("无法合成 PSD 图像或解码图层") from error

    timestamp = _now()
    project_dir = canvas_project_dir(project_id)
    psd_path = f"uploads/{secrets.token_hex(16)}.psd"
    files = {project_dir / psd_path: psd_bytes}
    versions: dict[str, CanvasMediaVersion] = {}

    def register(png: bytes, size: tuple[int, int]) -> str:
        version, path = _new_upload_version(project_id, ".png", png, "image", timestamp, image_size=size)
        versions[version.version_id] = version
        files[path] = png
        return version.version_id

    source_id = register(source, psd.size)
    base_id = register(base, psd.size) if base is not None else source_id
    layers = []
    for z, layer in enumerate(foreground, start=1):
        left, top, right, bottom = layer.bounds.absolute
        layers.append(CanvasLayerStackLayer(
            id=f"layer_{secrets.token_hex(8)}", z_index=z, name=layer.name,
            visible=layer.visible, locked=layer.locked, bounding_box=layer.bounds,
            version_id=register(layer.png, (right - left, bottom - top)),
        ))
    data = CanvasLayerStackData(
        source_version_id=source_id, source_psd_path=psd_path, base_version_id=base_id,
        base_visible=base_visible, base_locked=base_locked, layers=layers,
    )

    with file_lock(lock):
        _recover_canvas_transactions_unlocked(project_id)
        document = _read_canvas_document_unlocked(project_id)
        if replace_node_id is None:
            stem = Path(filename.replace("\\", "/")).stem.strip()[:120] or "PSD"
            node = CanvasLayerStackNode(
                type="layer_stack", id=f"node_{secrets.token_hex(8)}",
                title=title if title is not None else stem, data=data,
                position=CanvasPoint.model_validate(position if position is not None else {"x": 0, "y": 0}),
                z_index=max((item.z_index for item in document.nodes), default=-1) + 1,
            )
            document.nodes.append(node)
        else:
            node = next((item for item in document.nodes if item.id == replace_node_id), None)
            if node is None:
                raise KeyError(replace_node_id)
            if not isinstance(node, CanvasLayerStackNode):
                raise ValueError("只能替换拆分图层节点")
            node.data = data
            if title is not None:
                node.title = title
        document.content_versions.update(versions)
        document.revision += 1
        document.updated_at = _now()
        document = CanvasDocument.model_validate(document.model_dump(mode="json"))

        resolved_project = project_dir.resolve()
        uploads_dir = (project_dir / "uploads").resolve()
        if not uploads_dir.is_relative_to(resolved_project) or (project_dir / "uploads").is_symlink():
            raise PermissionError("上传目录不属于这个画布项目")
        written: list[Path] = []

        def write_files() -> None:
            for path, content in files.items():
                atomic_write_bytes(path, content)
                written.append(path)

        try:
            _write_canvas_document_unlocked(
                project_id, document, timestamp=document.updated_at, before_write=write_files,
            )
        except BaseException:
            for path in written:
                path.unlink(missing_ok=True)
            raise
    return document, node


def resolve_canvas_node_source_psd(project_id: str, node_id: str) -> tuple[Path, str, bool]:
    with file_lock(canvas_project_lock_path(project_id)):
        _, node = canvas_layer_exports._read_layer_stack(project_id, node_id)
        if node.data.source_psd_path and not canvas_layer_exports.has_local_layer_transforms(node):
            project_dir = canvas_project_dir(project_id)
            uploads_dir = (project_dir / "uploads").resolve()
            target = (project_dir / node.data.source_psd_path).resolve()
            if not uploads_dir.is_relative_to(project_dir.resolve()) or target.parent != uploads_dir:
                raise PermissionError("PSD 文件不属于这个画布项目的上传目录")
            if not target.is_file():
                raise FileNotFoundError(target)
            if _matches_source_layers(node.data, target):
                return target, f"{canvas_layer_exports._filename_stem(node.title)}.psd", False
    # The exporter acquires the project lock itself and bakes all transforms/order/visibility/locks.
    target, filename = canvas_layer_exports.export_canvas_layers_psd(project_id, node_id)
    return target, filename, True
