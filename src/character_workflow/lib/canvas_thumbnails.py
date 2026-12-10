"""按需生成、落盘缓存的画布图片缩略图。

节点卡在画布上通常只有两三百像素宽，但一直在下发原图：缩放到能看见几十上百个节点时，
浏览器要同时解码同样多张全分辨率原图——一张 2048² 的 PNG 解出来是 16 MB 位图。

缓存放 `.runtime/canvas-thumbnails/<project_id>/<version_id>-<width>.webp`，不放项目目录：
项目目录的文件会被导出包按 content_versions 逐一核对，多出来的派生文件会让校验失败。
缓存键只有 version_id 和宽度，两者都不可变（Content Version 一经写入不再改动），
所以缓存永不失效，接口也就能发 immutable 的 Cache-Control。
"""
from __future__ import annotations

import hashlib
import re
import shutil
import struct
import threading
import warnings
from io import BytesIO
from pathlib import Path


from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_bytes
from character_workflow.lib.schemas import CanvasMediaVersion


# 固定档位。开放任意宽度等于让调用方无限制地往磁盘上写派生文件，
# 而且每多一个宽度就多一份解码开销——请求的宽度一律向上取到最近的档位。
# 2048：放大看 4K / 8K 结果时也先发缩略图，只有放大到超过 2048 设备像素才发原图（8K 原图解码约 268MB）。
CANVAS_THUMBNAIL_WIDTHS = (256, 512, 1024, 2048)
# 8192²：智能超清 8K 正方形结果（约 6710 万像素）也要能缩略显示、裁剪与标注。
_MAX_PIXELS = 8192 * 8192
_THUMBNAIL_QUALITY = 82
_SAFE_ID = re.compile(r"[^a-zA-Z0-9._-]+")


def snap_thumbnail_width(width: int) -> int | None:
    """向上取到最近的档位；超过最大档位说明要的就是原图。"""
    for candidate in CANVAS_THUMBNAIL_WIDTHS:
        if width <= candidate:
            return candidate
    return None


def canvas_thumbnails_dir(project_id: str) -> Path:
    return data_root.runtime_dir() / "canvas-thumbnails" / _SAFE_ID.sub("-", project_id)


def discard_canvas_thumbnails(project_id: str) -> None:
    """项目被删除时一并丢掉它的缩略图缓存。"""
    shutil.rmtree(canvas_thumbnails_dir(project_id), ignore_errors=True)


def resolve_canvas_thumbnail(
    project_id: str,
    version: CanvasMediaVersion,
    source: Path,
    width: int,
) -> Path | None:
    """返回缓存好的缩略图；返回 None 表示这一份就该发原图。

    发原图的情形：不是图片、原图本来就不比缩略图大、动图（缩了会变成静止的一帧）、
    以及任何解码失败。缩略图是纯优化，失败时退回原图而不是报错——画师看到的还是图。
    """
    if version.kind != "image":
        return None
    target_width = snap_thumbnail_width(width)
    if target_width is None:
        return None
    if version.width is not None and version.width <= target_width:
        return None

    cached = canvas_thumbnails_dir(project_id) / f"{_SAFE_ID.sub('-', version.version_id)}-{target_width}.webp"
    return cached_image_thumbnail(cached, source, target_width)


def resolve_video_contact_sheet(
    project_id: str,
    version: CanvasMediaVersion,
    source: Path,
    count: int = 12,
) -> Path | None:
    """按需生成并缓存视频联系表（4×3 最高 12 帧），失败返回 None。"""
    if version.kind != "video":
        return None
    from character_workflow.lib import canvas_agent_video as video

    clamped = max(1, min(video.MAX_FRAMES, int(count)))
    cached = (
        canvas_thumbnails_dir(project_id)
        / f"{_SAFE_ID.sub('-', version.version_id)}-sheet-{clamped}.jpg"
    )
    if cached.is_file():
        return cached
    try:
        _, _, sheet = video.contact_sheet_for(source, count=clamped)
    except (OSError, ValueError):
        return None
    atomic_write_bytes(cached, sheet)
    return cached


def cached_image_thumbnail(cached: Path, source: Path, target_width: int) -> Path | None:
    """Return the existing rendition or atomically publish it after decoding the source."""
    from PIL import Image, UnidentifiedImageError

    if cached.is_file():
        return cached
    try:
        encoded = _render_thumbnail(source, target_width)
    except (
        OSError,
        UnidentifiedImageError,
        ValueError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ):
        return None
    if encoded is None:
        return None
    atomic_write_bytes(cached, encoded)
    return cached


_IMAGE_DIM_LOCK = threading.Lock()
_IMAGE_DIM_CACHE: dict[Path, tuple[int, int, tuple[int, int] | None]] = {}
_IMAGE_DIM_CACHE_MAX = 4096


def _fast_png_dimensions(source: Path) -> tuple[int, int] | None:
    """PNG 宽高就在文件头第 16–24 字节的 IHDR 块里，直接读 24 字节，绝不扫描整张几十 MB 的 IDAT。"""
    try:
        with source.open("rb") as fh:
            header = fh.read(24)
    except OSError:
        return None
    if len(header) >= 24 and header[:8] == b"\x89PNG\r\n\x1a\n" and header[12:16] == b"IHDR":
        w, h = struct.unpack(">II", header[16:24])
        if w > 0 and h > 0:
            return (int(w), int(h))
    return None


def cached_image_dimensions(source: Path) -> tuple[int, int] | None:
    """只读图片文件头（JPEG 读 EXIF 旋转方向，PNG 仅读 24 字节 IHDR），不解码像素；按 (mtime_ns, size) 缓存。"""
    from PIL import Image, UnidentifiedImageError

    try:
        st = source.stat()
    except OSError:
        return None
    mtime_ns, size = st.st_mtime_ns, st.st_size
    with _IMAGE_DIM_LOCK:
        entry = _IMAGE_DIM_CACHE.get(source)
        if entry is not None and entry[0] == mtime_ns and entry[1] == size:
            return entry[2]
    dims: tuple[int, int] | None = None
    suffix = source.suffix.lower()
    if suffix == ".png":
        dims = _fast_png_dimensions(source)
    if dims is None:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(source) as opened:
                    w, h = opened.size
                    if suffix in {".jpg", ".jpeg"} and hasattr(opened, "getexif"):
                        orientation = opened.getexif().get(274)
                        if orientation in (5, 6, 7, 8):
                            w, h = h, w
                    if w > 0 and h > 0:
                        dims = (int(w), int(h))
        except (OSError, UnidentifiedImageError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
            dims = None
    with _IMAGE_DIM_LOCK:
        if len(_IMAGE_DIM_CACHE) >= _IMAGE_DIM_CACHE_MAX:
            _IMAGE_DIM_CACHE.clear()
        _IMAGE_DIM_CACHE[source] = (mtime_ns, size, dims)
    return dims


def gallery_thumbnails_dir() -> Path:
    return data_root.runtime_dir() / "gallery-thumbnails"


def resolve_gallery_thumbnail(
    cache_key: str,
    source: Path,
    version: str,
    width: int,
) -> Path | None:
    """首页 / 创作台等通用图片路由的按需 WebP 缩略图缓存，按路径哈希 + 文件版本 + 档位宽度落盘。"""
    target_width = snap_thumbnail_width(width)
    if target_width is None:
        return None
    dims = cached_image_dimensions(source)
    if dims is not None and dims[0] <= target_width:
        return None
    digest = hashlib.sha256(cache_key.encode("utf-8")).hexdigest()[:24]
    cached = gallery_thumbnails_dir() / f"{digest}-{_SAFE_ID.sub('-', version)}-{target_width}.webp"
    return cached_image_thumbnail(cached, source, target_width)


def _render_thumbnail(source: Path, target_width: int) -> bytes | None:
    from PIL import Image, ImageOps
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(source) as opened:
            if getattr(opened, "is_animated", False) or getattr(opened, "n_frames", 1) != 1:
                return None
            if opened.size[0] * opened.size[1] > _MAX_PIXELS:
                return None
            opened.load()
            oriented = ImageOps.exif_transpose(opened) or opened
            if oriented.width <= target_width:
                return None
            height = max(1, round(oriented.height * target_width / oriented.width))
            has_alpha = "A" in oriented.getbands() or "transparency" in opened.info
            resized = oriented.convert("RGBA" if has_alpha else "RGB").resize(
                (target_width, height), Image.Resampling.LANCZOS
            )
            buffer = BytesIO()
            # method=0 比 method=2 编码快 ~2x，LANCZOS 画质与体积几乎一致，显著降低首次冷出缩略图延迟。
            resized.save(buffer, format="WEBP", quality=_THUMBNAIL_QUALITY, method=0)
            return buffer.getvalue()
