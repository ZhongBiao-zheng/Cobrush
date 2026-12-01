"""Deterministic estimates and request-only compaction of completed user turns."""
import base64
import hashlib
import io
import json
import re
from collections import defaultdict
from dataclasses import dataclass

from character_workflow.lib.agent_context import RECENT_USER_TURNS, MAX_OUTPUT_CHARS, MEDIA_SCHEME, is_user_turn, user_turn_starts
from character_workflow.lib.atomic_io import read_text_with_retry

TOO_LONG = "对话太长，开一个新对话继续"
# 预算窗口，不是厂商标称上限：主流对话模型窗口都 ≥128k；窗口更大的也按这个压缩，
# 让单次请求的输入成本有上界。估算有误差，压缩阈值本身留了 20–40% 余量。
DEFAULT_WINDOW = 128_000
SKILL_LIMIT = 5_000
SKILLS_TOTAL = 25_000


def compact_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def text_tokens(text):
    # UTF-8 bytes / 3: roughly one token per Han character or three ASCII characters.
    return (len(text.encode("utf-8")) + 2) // 3


def image_tokens(url):
    # Same area/750 estimate as the baseline. Only decode the header of local previews.
    from PIL import Image  # 服务启动不加载 Pillow（test_server_startup_imports）

    header = url.find(",") + 1
    for end in (header + 65536, len(url)):
        try:
            with Image.open(io.BytesIO(base64.b64decode(url[header:end]))) as im:
                return (im.width * im.height + 749) // 750
        except (ValueError, OSError):
            if end >= len(url):
                break
    return (1024 * 1024 + 749) // 750


def projected_metadata(items, protocol=None, model="", uncached_calls=None):
    """Estimate only adapter-visible metadata. Leave the SDK input and stored history untouched."""
    from character_workflow.lib import llm_protocols

    native_gemini = protocol == llm_protocols.GEMINI_GENERATE_CONTENT
    named_gemini = "gemini" in model.lower()
    chat_gemini = (llm_protocols.speaks_openai(protocol) and protocol != llm_protocols.OPENAI_RESPONSES
                   and named_gemini)
    result = []
    previous_call = False
    for item in items:
        is_call = isinstance(item, dict) and item.get("type") == "function_call"
        if isinstance(item, dict) and "provider_data" in item:
            metadata = item["provider_data"] or {}
            if protocol == llm_protocols.OPENAI_RESPONSES and item.get("type") == "reasoning" and metadata:
                continue
            item = {k: v for k, v in item.items() if k != "provider_data"}
            # Native Gemini forwards the signature on the first parallel call. Chat
            # Completions replays Google's extension for Gemini-named models only.
            # A renamed native model can only recover signatures produced by this
            # SDK client. Its transport cache starts empty on each run/resume.
            native_signature = native_gemini and not previous_call and (
                named_gemini or (uncached_calls is not None and item.get("call_id") not in uncached_calls))
            if is_call and (chat_gemini or native_signature):
                if signature := metadata.get("thought_signature"):
                    item["thought_signature"] = signature
        result.append(item)
        previous_call = is_call
    return result


def estimate_input(instructions, tools, items, *, protocol=None, model="", uncached_calls=None):
    images = 0
    messages = []
    for item in projected_metadata(items, protocol, model, uncached_calls):
        content = item.get("content") if isinstance(item, dict) else None
        if isinstance(content, list):
            parts = []
            for part in content:
                if isinstance(part, dict) and part.get("type") == "input_image" and isinstance(part.get("image_url"), str):
                    images += image_tokens(part["image_url"])
                    part = {**part, "image_url": ""}
                parts.append(part)
            item = {**item, "content": parts}
        messages.append(item)
    # A small per-message allowance for provider role and tool framing.
    return text_tokens(compact_json([instructions, tools, messages])) + images + 4 * (len(messages) + 1)


def request_segments(instructions, tools, items, *, protocol=None, model="", uncached_calls=None):
    """按发送顺序分段：系统提示与工具定义一段，之后每条消息一段。每段是 (内容摘要, 估算 token)。"""
    head = compact_json([instructions, tools])
    segments = [(hashlib.sha256(head.encode()).digest(), text_tokens(head))]
    for item in projected_metadata(items, protocol, model, uncached_calls):
        segments.append((hashlib.sha256(compact_json(item).encode()).digest(), estimate_input("", [], [item])))
    return segments


def shared_prefix_ratio(previous, current) -> float:
    """本次请求开头与上一次逐段相同的部分占本次估算 token 的比例：厂商前缀缓存最多能命中这么多。"""
    total = sum(tokens for _, tokens in current)
    shared = 0
    for (before, _), (digest, tokens) in zip(previous or (), current):
        if before != digest:
            break
        shared += tokens
    return shared / total if total else 0.0


@dataclass
class ReplayBudget:
    # Counts of completed original user turns. pending_turn records a 60% crossing.
    compacted: int = 0
    summarized: int = 0
    pending_turn: int = 0

    @classmethod
    def load(cls, path):
        try:
            return cls(**json.loads(read_text_with_retry(path)))
        except FileNotFoundError:
            return cls()


def _object(raw):
    try:
        return json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, RecursionError):
        return None


def _references(value):
    """Keep typed IDs and their original order, including keyed Studio wait receipts."""
    fields = defaultdict(dict)

    def add(key, val):
        if isinstance(val, str) and val:
            fields[key][val] = None

    def visit(obj):
        if isinstance(obj, list):
            for row in obj:
                visit(row)
        elif isinstance(obj, dict):
            for key, val in obj.items():
                if key == "nodes" and isinstance(val, list):
                    for node in val:
                        if isinstance(node, dict):
                            add("node_ids", node.get("id"))
                        elif isinstance(node, list) and node:
                            add("node_ids", node[0])
                if key in {"asset_nodes", "node_aliases"} and isinstance(val, dict):
                    for node_id in val.values():
                        add("node_ids", node_id)
                if key == "runs" and isinstance(val, dict):
                    for jid in val:
                        add("job_ids", jid)
                if key == "asset_id" and isinstance(val, str):
                    add("media_refs", val if val.startswith(("asset:", "team:")) else "asset:" + val)
                plural = None
                if key.endswith(("node_id", "node_ids")):
                    plural = "node_ids"
                elif key in {"run_id", "run_ids", "group_run_id", "job_id", "job_ids", "status"}:
                    plural = key if key.endswith("s") else key + "s"
                elif key == "version_id" and obj.get("kind") == "text":
                    plural = "text_version_ids"
                elif key in {"version_id", "version_ids"} or key.endswith("_version_id"):
                    plural = "version_ids"
                elif key in {"media_ref", "media_refs", "attach_images"}:
                    plural = "media_refs"
                if plural:
                    for entry in val if isinstance(val, list) else [val]:
                        add(plural, entry)
                if isinstance(val, (dict, list)):
                    visit(val)
    visit(value)
    return {key: list(values) for key, values in fields.items()}


_SELECTED = re.compile(r"^\[本轮按 Skill「([^」]+)」的说明来做；其中提到的脚本不能执行\]\n")


def _skill_parts(item, tool):
    if item.get("role") == "user" and isinstance(item.get("content"), list):
        for part in item["content"]:
            value = part.get("text", "") if isinstance(part, dict) else ""
            if match := _SELECTED.match(value):
                yield match[1], value[match.end():]
    if tool == "load_skill" and isinstance(value := _object(item.get("output")), dict):
        for row in value.get("skills", []):
            if isinstance(row, dict) and isinstance(row.get("name"), str) and isinstance(row.get("content"), str):
                yield row["name"], row["content"]


def _loads(items):
    calls = {}
    for item in items:
        if item.get("type") == "function_call":
            calls[item.get("call_id")] = item.get("name")
        yield from _skill_parts(item, calls.get(item.get("call_id")))


def selected_body_resident(history, name, body, compacted):
    """只在原边界及本轮可推进的新边界都保留同一正文时省略重复点选。"""
    items = [*history, {"role": "user", "content": []}]
    starts = user_turn_starts(items)
    furthest = max(0, len(starts) - RECENT_USER_TURNS)
    # 最近一轮在本轮的两种预算边界下都原样投递，连续点选无需重放早期历史。
    protected = dict(_loads(items[starts[furthest]:]))
    if name in protected:
        return protected[name] == body
    for boundary in {compacted, furthest}:
        prefix, offset, _ = compact_prefix(items, boundary, boundary)
        resident = None
        if prefix:
            resident = json.loads(prefix[0]["content"]).get("会话技能", {}).get(name)
        for skill, content in _loads(items[offset:]):
            if skill == name:
                resident = content
        if resident != body:
            return False
    return True


def skill_overflow(resident_sizes, eligible, protected):
    sizes = [*resident_sizes, *(text_tokens(body) for _, body in _loads(eligible))]
    return bool(sizes) and (max(sizes) > SKILL_LIMIT or
                            sum(sizes) + sum(text_tokens(body) for _, body in _loads(protected)) > SKILLS_TOTAL)


def _failed_parts(value):
    """Keep failed rows verbatim, with their batch keys and enclosing retry instructions."""
    if isinstance(value, list):
        return [part for row in value if (part := _failed_parts(row)) is not None] or None
    if not isinstance(value, dict):
        return None

    failed = (value.get("error") or value.get("lookup_error") or value.get("ok") is False
              or value.get("status") in ("error", "failed", "rejected", "interrupted", "stopped", "lookup_error"))
    nested = {key: part for key, child in value.items() if isinstance(child, (dict, list))
              and (part := _failed_parts(child)) is not None}
    if not nested:
        return value if failed else None
    if failed and all(nested.get(key) == child for key, child in value.items() if isinstance(child, (dict, list))):
        return value
    context_fields = ("index", "name", "status", "ok", "error", "lookup_error", "note", "warning", "message")
    envelope = {key: child for key, child in value.items() if key.endswith("_id") or key in context_fields}
    return {**envelope, **nested}


def _receipt_refs(name, body, args):
    if name == "get_canvas" and isinstance(body, dict) and ("nodes" in body or "media_versions" in body):
        return {"note": "早期画布快照，需要时重新 get_canvas"}
    if name == "apply_changes" and isinstance(body, dict) and "version_ids" in body:
        # apply_changes creates versions only for add_text and set_text.
        refs = _references({k: v for k, v in body.items() if k != "version_ids"})
        if body["version_ids"]:
            refs["text_version_ids"] = body["version_ids"]
    else:
        refs = _references(body)
    if not isinstance(args, dict):
        return refs
    if name in {"read_media", "read_video_frames"} and not refs.get("text_version_ids"):
        refs.update({key: value for key, value in _references(args).items() if key not in refs})
    if name in {"load_skill", "read_skill_file"}:
        refs["skills"] = args.get("names") or [args.get("name")]
        if "path" in args:
            refs["path"] = args["path"]
    if name == "apply_changes" and isinstance(body, dict) and "revision" in body:
        changed = _references(args.get("changes")).get("node_ids", [])
        refs["node_ids"] = list(dict.fromkeys([*refs.get("node_ids", []), *changed]))
    if isinstance(body, dict) and name in {"run_generations", "wait_for_run", "wait_for_runs"}:
        rows = body.get("items", body.get("runs"))
        if isinstance(rows, dict):
            rows = [{**row, "job_id": jid} for jid, row in rows.items() if isinstance(row, dict)]
        if isinstance(rows, list):
            refs = {"runs": [_references(row) for row in rows]}
    return refs


def _user_parts(item):
    content = item.get("content", "")
    return [{"type": "input_text", "text": content}] if isinstance(content, str) else content


def compact_prefix(items, compacted, summarized, turn_attachments=()):
    """Produce a stable prefix from canonical receipts, before normal four-turn folding."""
    if not compacted:
        return [], 0, []
    starts = user_turn_starts(items)
    end = starts[compacted]
    calls = {}
    loaded = {}
    facts = []
    replay = []
    turn = -1
    for item in items[:end]:
        kind = item.get("type")
        cid = item.get("call_id")
        name, args = calls.get(cid, ("", {}))
        if is_user_turn(item):
            turn += 1
            parts = []
            refs = list(turn_attachments[turn]) if turn < len(turn_attachments) else []
            selected = []
            request = ""
            for part in _user_parts(item):
                if part.get("type") == "input_image":
                    ref = part["image_url"].removeprefix(MEDIA_SCHEME)
                    if ref not in refs:
                        refs.append(ref)
                    part = {"type": "input_text", "text": f"media_ref={ref}，需要时调用 read_media"}
                elif part.get("type") == "input_text":
                    if _SELECTED.match(part["text"]):
                        continue
                    if match := re.match(r"^\[引用节点 (.+?)「", part["text"]):
                        selected.append(match[1])
                    if not request:
                        sentence = re.split(r"[。！？!?\n]", part["text"].strip(), maxsplit=1)[0]
                        request = sentence if len(sentence) <= 240 else sentence[:239] + "…"
                parts.append(part)
            if turn < len(turn_attachments) and turn_attachments[turn]:
                parts.append({"type": "input_text", "text": "本轮附件引用：" + "、".join(turn_attachments[turn])})
            facts.append({"turn": turn + 1, "request": request})
            if selected:
                facts[-1]["node_ids"] = selected
            if refs:
                facts[-1]["media_refs"] = refs
            for skill, body in _skill_parts(item, ""):
                loaded.pop(skill, None)
                loaded[skill] = body
            item = {**item, "content": parts or [{"type": "input_text", "text": "按已选技能执行"}]}
        elif kind == "function_call":
            calls[cid] = item.get("name"), _object(item.get("arguments")) or {}
        elif kind == "function_call_output":
            body = _object(item.get("output"))
            refs = _receipt_refs(name, body, args)
            for skill, content in _skill_parts(item, name):
                loaded.pop(skill, None)
                loaded[skill] = content
            raw = item.get("output", "")
            snapshot = name == "get_canvas" and "note" in refs and not body.get("error")
            failures = None if snapshot else _failed_parts(body)
            whole_error = ((not isinstance(body, dict) and failures is None)
                           or (failures is not None and failures == body))
            if failures is not None and not whole_error:
                refs["failed_items"] = failures
            # Non-JSON outcomes distinguish refusal, interruption and errors. Keep
            # their original wording. Short successful receipts are already compact.
            if snapshot:
                item = {**item, "output": refs["note"]}
            elif not whole_error and (failures is not None or name == "load_skill" or len(raw) > MAX_OUTPUT_CHARS):
                item = {**item, "output": compact_json({"tool": name, **refs})}
            if 0 <= turn < summarized:
                if whole_error:
                    refs = {**refs, "output": raw, "input_refs": _references(args)}
                if refs:
                    facts[-1].setdefault("results", []).append({"tool": name, **refs})
        if turn >= summarized:
            replay.append(item)

    remaining = SKILLS_TOTAL
    skills = {}
    # Newest loads take priority. Protected turns remain verbatim and reserve their bodies first.
    protected = list(_loads(items[end:starts[compacted + 1] + 1]))
    remaining -= sum(text_tokens(body) for _, body in protected)
    protected_names = {name for name, _ in protected}
    resident_sizes = []
    for name, body in reversed(loaded.items()):
        size = text_tokens(body)
        if name not in protected_names and size <= SKILL_LIMIT and size > remaining:
            remaining = 0  # Evict this load and every earlier load.
        if name not in protected_names and size <= min(SKILL_LIMIT, remaining):
            resident_sizes.append(size)
            skills[name] = body
            remaining -= size
        else:
            skills[name] = f"已加载技能 {name}，需要时 load_skill"
    prefix = []
    if summarized or skills:
        memory = {}
        if summarized:
            memory["早期轮次"] = facts[:summarized]
        if skills:
            memory["会话技能"] = skills
        prefix.append({"role": "user", "content": compact_json(memory)})
    return [*prefix, *replay], end, resident_sizes
