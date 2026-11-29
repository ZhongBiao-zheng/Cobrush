"""Agent JPEG previews, shared by Canvas, Studio and their reference libraries."""
from __future__ import annotations

import base64
import hashlib
import io
import os
import threading
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import Future
from pathlib import Path

MAX_CACHE_BYTES = 64 * 1024 * 1024
PREVIEW_EDGE = 512
QUALITY = 75
SHEET_TILE = 256
SHEET_LABEL = 32
Preview = tuple[str, int, int]


class PreviewTooLarge(ValueError):
    pass


class PreviewCache:
    def __init__(self, budget: int):
        self.budget = budget
        self.size = 0
        self.values: OrderedDict[tuple, Preview] = OrderedDict()
        self.lock = threading.Lock()
        self.pending: dict[tuple, Future] = {}

    def get(self, key: tuple, encode: Callable[[], Preview]) -> Preview:
        with self.lock:
            if key in self.values:
                self.values.move_to_end(key)
                return self.values[key]
            pending = self.pending.get(key)
            if pending is None:
                future = self.pending[key] = Future()
        if pending is not None:
            return pending.result()
        try:
            preview = encode()
            size = len(preview[0])
            with self.lock:
                if size <= self.budget:
                    while self.size + size > self.budget:
                        self.size -= len(self.values.popitem(last=False)[1][0])
                    self.values[key] = preview
                    self.size += size
            future.set_result(preview)
            return preview
        except BaseException as error:
            future.set_exception(error)
            raise
        finally:
            with self.lock:
                self.pending.pop(key)


_cache = PreviewCache(MAX_CACHE_BYTES)


def _encode(source, size: int, quality: int, formats=None) -> Preview:
    from PIL import Image, ImageOps
    with Image.open(source, formats=formats) as opened:
        if opened.width * opened.height > 40_000_000:
            raise PreviewTooLarge("图片超过安全预览像素限制")
        rendered = ImageOps.exif_transpose(opened).convert("RGB")
    width, height = rendered.size
    rendered.thumbnail((size, size))
    return _jpeg_url(rendered, quality), width, height


def _jpeg_url(rendered, quality):
    buffer = io.BytesIO()
    rendered.save(buffer, format="JPEG", quality=quality)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


def file_version(path, stat):
    identity = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    # Windows exposes creation time as st_ctime on supported Python versions.
    if os.name == "nt":
        with path.open("rb") as file:
            identity += (hashlib.file_digest(file, "sha256").digest(),)
    return identity


def image_preview(path: Path, size: int = PREVIEW_EDGE, quality: int = QUALITY, *,
                  formats: tuple[str, ...] | None = None) -> Preview:
    stat = path.stat()
    if stat.st_size > 25 * 1024 * 1024:
        raise PreviewTooLarge("图片超过安全预览大小")
    key = (path.absolute(), file_version(path, stat), size, quality, formats)
    return _cache.get(key, lambda: _encode(path, size, quality, formats))


def team_image_preview(mount, entry, size, load_thumbnail):
    def encode():
        data = load_thumbnail(mount, entry, size)
        if data is None:
            raise ValueError("团队资产没有可用缩略图")
        try:
            return _encode(io.BytesIO(data), size, QUALITY)
        except OSError as error:
            raise ValueError("团队资产缩略图不可读") from error

    from character_workflow.lib.team_library_index import thumbnail_version
    key = (mount.mount_path, mount.library_id, entry.id, thumbnail_version(mount, entry), size, QUALITY)
    return _cache.get(key, encode)[0]


def contact_sheet(refs, resolve, assets):
    """Resolve with the caller's access checks first. The digest versions the actual pixels sent."""
    from math import ceil, isqrt
    from PIL import Image, ImageDraw, ImageFont

    previews = [resolve(ref) for ref in refs]
    if not any(previews):
        return None
    revisions = {row["asset_id"]: row.get("version") for row in assets if isinstance(row, dict) and "asset_id" in row}
    versions = tuple((ref, revisions.get(ref.removeprefix("asset:")),
                      hashlib.sha256(url.encode("ascii")).digest() if url else None)
                     for ref, url in zip(refs, previews, strict=True))

    def render():
        columns = isqrt(len(refs) - 1) + 1
        height = SHEET_TILE + SHEET_LABEL
        sheet = Image.new("RGB", (columns * SHEET_TILE, ceil(len(refs) / columns) * height), "#242424")
        draw = ImageDraw.Draw(sheet)
        font = ImageFont.load_default(size=18)
        for index, (ref, url) in enumerate(zip(refs, previews, strict=True)):
            x, y = index % columns * SHEET_TILE, index // columns * height
            if url:
                with Image.open(io.BytesIO(base64.b64decode(url.partition(",")[2]))) as tile:
                    tile.thumbnail((SHEET_TILE, SHEET_TILE))
                    sheet.paste(tile, (x + (SHEET_TILE - tile.width) // 2, y + (SHEET_TILE - tile.height) // 2))
            label = f"{index + 1}   {ref.split('/')[-1].split(':')[-1][-8:]}"
            draw.text((x + 8, y + SHEET_TILE + 3), label, fill="white", font=font)
        return _jpeg_url(sheet, QUALITY), sheet.width, sheet.height

    return _cache.get(("contact-sheet", versions, SHEET_TILE, SHEET_LABEL, QUALITY), render)[0]
