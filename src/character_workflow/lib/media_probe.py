"""只读盒结构探媒体像素尺寸与时长，不解码。出片（canvas_runs）与画布上传（canvas_projects）共用。"""
from __future__ import annotations

import threading
from pathlib import Path


def _iter_mp4_boxes(data: bytes, start: int, end: int):
    offset = start
    while offset + 8 <= end:
        size = int.from_bytes(data[offset:offset + 4], "big")
        kind = data[offset + 4:offset + 8]
        header = 8
        if size == 1 and offset + 16 <= end:
            size = int.from_bytes(data[offset + 8:offset + 16], "big")
            header = 16
        elif size == 0:
            size = end - offset
        if size < header:
            return
        yield kind, offset + header, min(offset + size, end)
        offset += size


def _find_mp4_boxes(data: bytes, kind: bytes, start: int, end: int):
    for box_kind, body_start, body_end in _iter_mp4_boxes(data, start, end):
        if box_kind == kind:
            yield body_start, body_end


def mp4_track_dimensions(data: bytes) -> tuple[int, int] | None:
    """扫 ISO BMFF（mp4 / mov）的 moov→trak→tkhd，取第一条有像素尺寸的轨。

    tkhd 里宽高是 16.16 定点数；只读盒结构不解码，几十 KB 的头就够（moov 在文件头或尾，
    调用方把整个文件给进来也没事）。认不出返回 None，由调用方按请求的比例兜底。
    """
    for moov_start, moov_end in _find_mp4_boxes(data, b"moov", 0, len(data)):
        for trak_start, trak_end in _find_mp4_boxes(data, b"trak", moov_start, moov_end):
            for tkhd_start, tkhd_end in _find_mp4_boxes(data, b"tkhd", trak_start, trak_end):
                version = data[tkhd_start] if tkhd_start < tkhd_end else 0
                # v0: 4 flags + 4×5 fields + 8 reserved + 2+2 layer/group + 2 volume + 2 reserved + 36 matrix = 76
                # v1: creation/modification/duration 各多 4 字节 = 88
                width_at = tkhd_start + (88 if version == 1 else 76)
                if width_at + 8 > tkhd_end:
                    continue
                width = int.from_bytes(data[width_at:width_at + 4], "big") >> 16
                height = int.from_bytes(data[width_at + 4:width_at + 8], "big") >> 16
                if width > 0 and height > 0:
                    return width, height
    return None


def _mvhd_duration_ms(data: bytes, start: int, end: int) -> int | None:
    if start >= end:
        return None
    version = data[start]
    if version == 0:
        if start + 20 > end:
            return None
        timescale = int.from_bytes(data[start + 12:start + 16], "big")
        duration = int.from_bytes(data[start + 16:start + 20], "big")
    elif version == 1:
        if start + 32 > end:
            return None
        timescale = int.from_bytes(data[start + 20:start + 24], "big")
        duration = int.from_bytes(data[start + 24:start + 32], "big")
    else:
        return None
    if timescale <= 0 or duration <= 0:
        return None
    return max(1, round(duration * 1000 / timescale))


def mp4_duration_ms(data: bytes) -> int | None:
    """扫 ISO BMFF（mp4 / mov）的 moov→mvhd，返回精确毫秒时长，不解码帧。"""
    for moov_start, moov_end in _find_mp4_boxes(data, b"moov", 0, len(data)):
        for mvhd_start, mvhd_end in _find_mp4_boxes(data, b"mvhd", moov_start, moov_end):
            ms = _mvhd_duration_ms(data, mvhd_start, mvhd_end)
            if ms is not None:
                return ms
    return None


def _read_moov_box(path: Path, max_moov_bytes: int = 8 * 1024 * 1024) -> bytes | None:
    """按顶层盒头 seek 跳过 mdat，只读 moov 盒本身，避免把整条几十 MB 视频读进内存。"""
    try:
        total = path.stat().st_size
        if total <= 0:
            return None
        with path.open("rb") as fh:
            offset = 0
            while offset + 8 <= total:
                fh.seek(offset)
                head = fh.read(16)
                if len(head) < 8:
                    return None
                size = int.from_bytes(head[0:4], "big")
                kind = head[4:8]
                header = 8
                if size == 1:
                    if len(head) < 16:
                        return None
                    size = int.from_bytes(head[8:16], "big")
                    header = 16
                elif size == 0:
                    size = total - offset
                if size < header:
                    return None
                if kind == b"moov":
                    body_len = min(size - header, total - offset - header)
                    if body_len <= 0 or body_len > max_moov_bytes:
                        return None
                    fh.seek(offset + header)
                    return fh.read(body_len)
                offset += size
    except OSError:
        return None
    return None


_DURATION_LOCK = threading.Lock()
_DURATION_CACHE: dict[Path, tuple[int, int, int | None]] = {}
_DURATION_CACHE_MAX = 4096


def video_dimensions(path: Path) -> tuple[int, int] | None:
    """mp4 / mov → (宽, 高)；webm 等其它容器返回 None。"""
    moov = _read_moov_box(path)
    if moov is not None:
        for trak_start, trak_end in _find_mp4_boxes(moov, b"trak", 0, len(moov)):
            for tkhd_start, tkhd_end in _find_mp4_boxes(moov, b"tkhd", trak_start, trak_end):
                version = moov[tkhd_start] if tkhd_start < tkhd_end else 0
                width_at = tkhd_start + (88 if version == 1 else 76)
                if width_at + 8 > tkhd_end:
                    continue
                width = int.from_bytes(moov[width_at:width_at + 4], "big") >> 16
                height = int.from_bytes(moov[width_at + 4:width_at + 8], "big") >> 16
                if width > 0 and height > 0:
                    return width, height
    return None


def video_duration_ms(path: Path) -> int | None:
    """mp4 / mov → 毫秒时长（按 (mtime_ns, size) 内存缓存，不读 mdat 载荷）。"""
    try:
        st = path.stat()
    except OSError:
        return None
    if st.st_size <= 0:
        return None
    key = path.resolve()
    mtime_ns, size = st.st_mtime_ns, st.st_size
    with _DURATION_LOCK:
        hit = _DURATION_CACHE.get(key)
        if hit is not None and hit[0] == mtime_ns and hit[1] == size:
            return hit[2]
    duration: int | None = None
    moov = _read_moov_box(path)
    if moov is not None:
        for mvhd_start, mvhd_end in _find_mp4_boxes(moov, b"mvhd", 0, len(moov)):
            duration = _mvhd_duration_ms(moov, mvhd_start, mvhd_end)
            if duration is not None:
                break
    with _DURATION_LOCK:
        if len(_DURATION_CACHE) >= _DURATION_CACHE_MAX:
            _DURATION_CACHE.clear()
        _DURATION_CACHE[key] = (mtime_ns, size, duration)
    return duration
