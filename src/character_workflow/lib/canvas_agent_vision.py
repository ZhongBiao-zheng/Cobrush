"""画布 Agent 看图：等生成结果、把图片放到模型眼前。

Chat Completions 的工具结果只收文本（SDK 默认丢掉图片），各家对「工具消息带图」支持不一。
所以工具结果里只写 `attach_images: [version_id]` 标记，每次调模型前由 call_model_input_filter
在那批工具结果后面插一条带缩略图的 user 消息。插入只影响这一次请求，不进会话历史；
本轮按出现顺序分配图片额度，早期轮次和超额批次只保留引用。
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import json
import re
import sys
import threading
import time
import uuid
from typing import Any, Callable

from character_workflow.lib import agent_context, agent_waits, data_root

ATTACH_KEY = "attach_images"
# 插件工具返回的预览图（不是画布版本）存这里，attach_images 里写 PREVIEW_PREFIX + 文件名（ADR-0043）。
PREVIEW_PREFIX = "agent-image:"
# 只存工具结果里带回来的图（文件名由这里生成，不接受外部给的名字），24 小时后清理，
# 总量超过 MAX_PREVIEWS 张或 MAX_PREVIEW_TOTAL 字节时先删最旧的。会话历史里只留 agent-image: 引用，不落 data URL。
PREVIEW_TTL_S = 24 * 3600
MAX_PREVIEW_BYTES = 2 * 1024 * 1024
MAX_PREVIEWS = 200
MAX_PREVIEW_TOTAL = 64 * 1024 * 1024
_PREVIEW_TYPES = {"image/jpeg": "jpg", "image/png": "png"}
# 文件名 = 20 位写入序号 + 随机后缀：序号是进程内严格递增的纳秒时间，清理按文件名排序、过期按序号判断，
# 不依赖文件系统时间戳的分辨率（Windows 上连续写入的几张 mtime 可能相同）。
_PREVIEW_NAME = re.compile(r"^(\d{20})-[0-9a-f]{12}\.(jpg|png)$")
_preview_seq_lock = threading.Lock()
_last_preview_seq = 0


def _next_preview_seq() -> int:
    global _last_preview_seq
    with _preview_seq_lock:
        _last_preview_seq = max(time.time_ns(), _last_preview_seq + 1)
        return _last_preview_seq


MAX_TURN_IMAGES = 24
MAX_ATTACH_IMAGES = 4
WAIT_SECONDS = 240
POLL_SECONDS = 3
TERMINAL_STATUSES = frozenset({"done", "partial", "failed", "canceled"})


def succeeded_version_ids(run_view: dict) -> list[str]:
    return [candidate["version_id"] for candidate in run_view.get("candidates") or []
            if candidate.get("version_id") and candidate.get("status") == "succeeded"]


async def wait_for_run(get_run: Callable[[], dict], image_versions: Callable[[list[str]], list[str]],
                       *, run_id="") -> dict:
    """Poll a run until it reaches a terminal status or WAIT_SECONDS pass."""
    view = (await _poll({run_id: get_run}, (), "run_id"))[run_id]
    if view.get("status") not in TERMINAL_STATUSES:
        view = {**view, "note": "还在生成，稍后可再次调用 wait_for_run"}
    ids = succeeded_version_ids(view)
    images = (await asyncio.to_thread(image_versions, ids))[:MAX_ATTACH_IMAGES] if ids else []
    return {**view, ATTACH_KEY: images} if images else view


async def wait_for_runs(get_runs: dict[str, Callable[[], dict]], *, wake_on=(), id_field="run_id") -> dict[str, dict]:
    """一起等多个 run 到终态，最长 WAIT_SECONDS；查询出错的 run（带 lookup_error）不再查。"""
    views = await _poll(get_runs, wake_on, id_field)
    return {run_id: view if "lookup_error" in view or view.get("status") in TERMINAL_STATUSES
            else {**view, "note": "还在生成，稍后可再次调用 wait_for_runs"} for run_id, view in views.items()}


async def _poll(get_runs, wake_on, id_field):
    deadline = time.monotonic() + WAIT_SECONDS
    def done(view: dict) -> bool:
        return "lookup_error" in view or view.get("status") in TERMINAL_STATUSES

    views = {run_id: await asyncio.to_thread(get) for run_id, get in get_runs.items()}
    runners = set(wake_on)
    if all(done(view) for view in views.values()):
        return views
    with agent_waits.polling() as signal:
        if signal is not None:
            runners.add(signal)
        while time.monotonic() < deadline:
            if runners:
                _, runners = await asyncio.wait(runners, timeout=POLL_SECONDS, return_when=asyncio.FIRST_COMPLETED)
            else:
                await asyncio.sleep(POLL_SECONDS)
            for run_id, get in get_runs.items():
                if not done(views[run_id]):
                    views[run_id] = await asyncio.to_thread(get)
            if signal is not None and signal.done():
                raise agent_waits.WaitDetached(views, id_field)
            if all(done(view) for view in views.values()):
                break
    return views


def pick_attachments(per_run: dict[str, list[str]]) -> tuple[list[str], list[str]]:
    """多个 run 的附图：总数不超过 MAX_ATTACH_IMAGES 时全附；超过时每个 run 只附第一张，
    仍超出就按顺序取前 MAX_ATTACH_IMAGES 个 run。返回 (附上的图, 一张都没附上的 run)。"""
    if sum(len(refs) for refs in per_run.values()) <= MAX_ATTACH_IMAGES:
        return [ref for refs in per_run.values() for ref in refs], []
    firsts = [(run_id, refs[0]) for run_id, refs in per_run.items() if refs]
    chosen = firsts[:MAX_ATTACH_IMAGES]
    return [ref for _, ref in chosen], [run_id for run_id, _ in firsts[MAX_ATTACH_IMAGES:]]


def attached_ids(item: Any) -> list[str]:
    if not isinstance(item, dict) or item.get("type") != "function_call_output":
        return []
    output = item.get("output")
    if not isinstance(output, str) or ATTACH_KEY not in output:
        return []
    try:
        value = json.loads(output)
    except json.JSONDecodeError:
        return []
    ids = value.get(ATTACH_KEY) if isinstance(value, dict) else None
    return [str(v) for v in ids] if isinstance(ids, list) else []


# Ordinary tools and user images have separate allowances; explicit reads can use remaining wire space.
# At most half the tool bytes can be spent on searches. The rest of the envelope
# is available for tool definitions, system instructions, history and JSON framing.
USER_IMAGE_BYTES = 8 * 1024 * 1024
TOOL_IMAGE_BYTES = 12 * 1024 * 1024
SEARCH_IMAGE_BYTES = TOOL_IMAGE_BYTES // 2
WIRE_LIMIT = 32 * 1024 * 1024
WIRE_HEADROOM = 1024 * 1024  # SDK message wrappers, reference labels, and protocol-specific fields.
SINGLE_READ_BYTES = 4 * 1024 * 1024  # Includes a 2 MiB plugin image after base64 encoding.



def _omitted(refs):
    media_refs = [ref for ref in refs if not ref.startswith("frames:")]
    instructions = ["read_media：" + "、".join(media_refs)] if media_refs else []
    instructions.extend("read_video_frames " + ref.removeprefix("frames:")
                        for ref in refs if ref.startswith("frames:"))
    return {"type": "input_text", "text": "未附图，需要时 " + "；".join(instructions)}


class TurnMedia:
    """Frozen positive and negative resolutions for one user turn, including approval resumes."""
    def __init__(self):
        self.reset()

    def reset(self):
        self.pinned = {}
        self.batches = {}
        self.user_slots = {}
        self.user_bytes = 0
        self.read_bytes = 0
        self.image_limit = WIRE_LIMIT - WIRE_HEADROOM
        self.attached = {True: set(), False: set()}
        self.bytes = {True: 0, False: 0}

    @property
    def remaining(self):
        return self.image_limit - self.user_bytes - self.read_bytes - sum(self.bytes.values())

    @property
    def ordinary_remaining(self):
        # Keep space for one explicit read when ordinary previews fill the packet.
        return self.remaining - min(SINGLE_READ_BYTES, max(0, self.image_limit // 4))

    def snapshot_size(self):
        # Data URLs can be shared by several slots and batches; count their storage once.
        seen = set()
        def size(value):
            if id(value) in seen:
                return 0
            seen.add(id(value))
            total = sys.getsizeof(value)
            if isinstance(value, dict):
                total += sum(size(k) + size(v) for k, v in value.items())
            elif isinstance(value, (list, set, tuple)):
                total += sum(size(v) for v in value)
            return total
        return size(vars(self))

    def resolve(self, ref, load):
        if ref in self.pinned:
            return self.pinned[ref]
        url = load(ref)
        if not url:
            self.pinned[ref] = None
        return url

    def hydrate(self, items, load, missing, *, boundary=None):
        ordinal = 0

        def resolve(ref):
            nonlocal ordinal
            slot = (ordinal, ref)
            ordinal += 1
            if slot not in self.user_slots:
                url = self.resolve(ref, load)
                if url and len(url) <= min(self.ordinary_remaining, USER_IMAGE_BYTES - self.user_bytes):
                    self.user_bytes += len(url)
                    self.pinned[ref] = url
                    self.user_slots[slot] = url
                else:
                    self.user_slots[slot] = _omitted([ref]) if url else None
            return self.user_slots[slot]

        return agent_context.hydrate_user_images(items, resolve, missing, boundary=boundary)

    def search_sheet(self, key, refs, load, assets):
        from character_workflow.lib.agent_thumbnails import contact_sheet
        if key not in self.batches:
            resolved = {ref: self.resolve(ref, load) for ref in refs}
            visible = {ref for ref, url in resolved.items() if url}
            sheet = None
            if len(self.attached[True] | visible) <= MAX_TURN_IMAGES:
                sheet = contact_sheet(refs, resolved.get, assets)
            available = min(self.ordinary_remaining, SEARCH_IMAGE_BYTES - self.bytes[True],
                            TOOL_IMAGE_BYTES - sum(self.bytes.values()))
            if sheet and len(sheet) <= available:
                self.bytes[True] += len(sheet)
                self.attached[True].update(visible)
                self.pinned.update(resolved)
                self.batches[key] = [{"type": "input_text", "text": "编号对应搜索结果，需要细看时用 read_media。"},
                                     {"type": "input_image", "detail": "auto", "image_url": sheet}]
            else:
                self.batches[key] = [_omitted(refs)]
        return self.batches[key]

    def batch(self, key, refs, search, load, *, explicit=False):
        if key in self.batches:
            return self.batches[key]
        available = self.remaining
        if not explicit:
            available = min(self.ordinary_remaining, TOOL_IMAGE_BYTES - sum(self.bytes.values()))
        if search:
            available = min(available, SEARCH_IMAGE_BYTES - self.bytes[True])
        slots = MAX_TURN_IMAGES - len(self.attached[search])
        new_refs = set()
        images = []
        size = 0
        for ref in refs:
            url = self.resolve(ref, load)
            if url:
                size += len(url)
                images.append((ref, url))
                if ref not in self.attached[search]:
                    new_refs.add(ref)
                if explicit and len(url) > SINGLE_READ_BYTES:
                    self.batches[key] = [{"type": "input_text", "text": "单张预览过大，请缩小图片：" + ref}]
                    return self.batches[key]
                if explicit and size > available:
                    self.batches[key] = [{"type": "input_text", "text":
                        "当前请求没有足够空间显示原图，请在新一轮用 read_media 读取：" + ref}]
                    return self.batches[key]
                if size > available or (not explicit and len(new_refs) > slots):
                    self.batches[key] = [_omitted(refs)]
                    return self.batches[key]
        parts = []
        for ref, url in images:
            self.pinned[ref] = url
            parts.extend([{"type": "input_text", "text": ref},
                          {"type": "input_image", "detail": "auto", "image_url": url}])
        if explicit:
            self.read_bytes += size
        else:
            self.attached[search].update(new_refs)
            self.bytes[search] += size
        self.batches[key] = parts
        return parts


def with_attached_images(items: list[Any], data_url: Callable[[str], str | None], *,
                         attachment_source: list[Any] | None = None, media: TurnMedia | None = None) -> list[Any]:
    """Append previews after complete tool-result blocks, before the next assistant step."""
    source = items if attachment_source is None else attachment_source
    turns = agent_context.user_turn_starts(source)
    last_turn = turns[-1] if turns else 0
    media = media or TurnMedia()
    calls = {}
    result = []
    content = []
    for index, item in enumerate(items):
        result.append(item)
        original = source[index]
        if isinstance(original, dict) and original.get("type") == "function_call":
            calls[original.get("call_id")] = original.get("name")
        refs = list(dict.fromkeys(attached_ids(original)))
        if refs:
            call_id = original.get("call_id")
            name = calls.get(call_id)
            search = name in {"search_library", "search_team", "search_history"} or (
                name is None and all(ref.startswith(("asset:", "team:")) for ref in refs))
            refs = refs[:12 if search else MAX_ATTACH_IMAGES]
            if index < last_turn:
                content.append(_omitted(refs))
            elif search and isinstance(assets := json.loads(original["output"]).get(
                "jobs" if name == "search_history" else "assets"
            ), list):
                content.extend(media.search_sheet((index, call_id), refs, data_url, assets))
            else:
                content.extend(media.batch((index, call_id), refs, search, data_url, explicit=name == "read_media"))
        following = items[index + 1] if index + 1 < len(items) else None
        if content and not (isinstance(following, dict) and following.get("type") == "function_call_output"):
            result.append({"role": "user", "content": [
                {"type": "input_text", "text": "上面工具结果里的图片："}, *content]})
            content = []
    return items if len(result) == len(items) else result


def _previews_dir():
    return data_root.runtime_dir() / "agent-images"


def store_preview(preview: Any) -> str | None:
    """把 {mime_type, data_base64} 存成临时图片，返回可放进 attach_images 的引用；格式不对返回 None。"""
    if not isinstance(preview, dict) or preview.get("mime_type") not in _PREVIEW_TYPES:
        return None
    try:
        data = base64.b64decode(str(preview.get("data_base64", "")), validate=True)
    except (binascii.Error, ValueError):
        return None
    if not data or len(data) > MAX_PREVIEW_BYTES:
        return None
    directory = _previews_dir()
    directory.mkdir(parents=True, exist_ok=True)
    _prune_previews(directory, incoming=len(data))
    name = f"{_next_preview_seq():020d}-{uuid.uuid4().hex[:12]}.{_PREVIEW_TYPES[preview['mime_type']]}"
    (directory / name).write_bytes(data)
    return PREVIEW_PREFIX + name


def _prune_previews(directory, incoming: int) -> None:
    """删过期的；再按写入序号从旧到新删，直到加上这一张后不超过张数与总量上限。"""
    cutoff = time.time_ns() - PREVIEW_TTL_S * 1_000_000_000
    kept = []
    for path in directory.iterdir():
        match = _PREVIEW_NAME.fullmatch(path.name)
        try:
            if match is None or int(match.group(1)) < cutoff:
                path.unlink()
            else:
                kept.append((path.name, path.stat().st_size, path))
        except OSError:
            continue
    kept.sort()
    total = sum(size for _, size, _ in kept) + incoming
    while kept and (len(kept) + 1 > MAX_PREVIEWS or total > MAX_PREVIEW_TOTAL):
        _, size, path = kept.pop(0)
        try:
            path.unlink()
        except OSError:
            pass
        total -= size


def preview_data_url(ref: str) -> str | None:
    """attach_images 里的预览引用 → data URL；过期、被清掉或名字不合规时为 None。"""
    name = ref.removeprefix(PREVIEW_PREFIX)
    if not _PREVIEW_NAME.fullmatch(name):
        return None
    try:
        data = (_previews_dir() / name).read_bytes()
    except OSError:
        return None
    mime = "image/png" if name.endswith(".png") else "image/jpeg"
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"
