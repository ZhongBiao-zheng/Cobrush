"""Agent request capabilities at the selected upstream, after wire protocol conversion."""
from __future__ import annotations

import json
import re
import threading
from dataclasses import dataclass
from functools import cached_property
from urllib.parse import urlsplit

from . import ANTHROPIC_MESSAGES, GEMINI_GENERATE_CONTENT, OPENAI_RESPONSES, ProtocolError, speaks_openai
from . import anthropic


@dataclass(frozen=True)
class Capabilities:
    cache_field: str | None = None
    parallel: bool = False


def capabilities(provider: str, base_url: str, model: str, protocol: str | None) -> Capabilities:
    host = urlsplit(base_url).hostname
    model = model.lower()
    router = host == "openrouter.ai" and provider in {"openrouter", "custom", "openai"}
    if protocol == ANTHROPIC_MESSAGES:
        claude = model.split("/")[-1].startswith("claude-")
        if host == "api.anthropic.com" or (router and claude):
            return Capabilities("cache_control", claude)
        return Capabilities()
    if protocol == GEMINI_GENERATE_CONTENT:
        return Capabilities(parallel=model.split("/")[-1].startswith("gemini-"))
    if not speaks_openai(protocol):
        return Capabilities()
    official = host == "api.openai.com"
    if router and protocol != OPENAI_RESPONSES and model.startswith(("anthropic/claude-", "google/gemini-")):
        return Capabilities("cache_control", True)
    if official or (router and model.startswith("openai/")):
        name = model.removeprefix("openai/")
        if name.startswith(("gpt-", "o1", "o3", "o4", "chatgpt-")):
            # o 系列推理模型对并行调用有按型号的限制，只给 gpt- 系列开。
            return Capabilities("prompt_cache_key", name.startswith("gpt-"))
    if host == "tokendance.space" and protocol != OPENAI_RESPONSES and model.startswith("seed-"):
        # 上游只有隐式缓存，按请求落到的实例命中；带上会话键后同一会话的命中才稳定（实测见 api-contract）。
        return Capabilities("prompt_cache_key")
    return Capabilities()


def _count_markers(value):
    if isinstance(value, dict):
        control = value.get("cache_control")
        marker = isinstance(control, dict) and control.get("type") == "ephemeral"
        return int(marker) + sum(_count_markers(v) for v in value.values())
    if isinstance(value, list):
        return sum(_count_markers(v) for v in value)
    return 0


def _usage_evidence(value, usage=False):
    if isinstance(value, list):
        return any(_usage_evidence(item, usage) for item in value)
    if isinstance(value, dict):
        for key, item in value.items():
            if key in {"usage", "usageMetadata", "usage_metadata", "cost_details"}:
                if isinstance(item, dict) and _usage_evidence(item, True):
                    return True
            elif _usage_evidence(item, usage or key in {"cost", "charged_cny"}
                                 or key.endswith(("_tokens", "TokenCount"))):
                return True
    return usage and type(value) in (int, float)


def _path(path):
    return re.sub(r"\[(\d+)\]", r".\1", path)


_disabled: set[tuple] = set()
_lock = threading.Lock()


@dataclass(frozen=True)
class CachePolicy:
    provider: str
    base_url: str
    model: str
    protocol: str | None

    @cached_property
    def capabilities(self):
        return capabilities(self.provider, self.base_url, self.model, self.protocol)

    def cache_field(self):
        with _lock:
            if (self.provider, self.base_url, self.model) in _disabled:
                return None
        return self.capabilities.cache_field

    def apply(self, body: dict, session_id: str) -> tuple[dict, set[str]]:
        field = self.cache_field()
        if field == "prompt_cache_key" and session_id and field not in body:
            return {**body, field: session_id}, {field}
        if field != "cache_control":
            return body, set()
        if self.protocol == ANTHROPIC_MESSAGES:
            return anthropic.cache_breakpoints(body)
        messages = []
        systems = []
        for index, message in enumerate(body.get("messages") or []):
            if message.get("role") in {"system", "developer"}:
                systems.append(index)
            content = message.get("content")
            if isinstance(content, str) and content:
                message = {**message, "content": [{"type": "text", "text": content}]}
            messages.append(message)
        paths = set()
        available = 4 - _count_markers(body)
        if available < 0:
            raise ProtocolError("OpenRouter 每次请求最多支持 4 个 cache_control 断点")
        for i in dict.fromkeys([*systems[-1:], len(messages) - 1]):
            if not messages or len(paths) >= available:
                break
            content = messages[i].get("content")
            if (not isinstance(content, list) or not content or not isinstance(content[-1], dict)
                    or "cache_control" in content[-1]):
                continue
            messages[i] = {**messages[i], "content": [*content[:-1], {
                **content[-1], "cache_control": {"type": "ephemeral"}}]}
            paths.add(f"messages.{i}.content.{len(content)-1}.cache_control")
        return {**body, "messages": messages}, paths

    def reject(self, status: int, raw: bytes, paths: set[str] | None) -> bool:
        if not paths or status not in {400, 422}:
            return False
        try:
            data = json.loads(raw)
        except (ValueError, UnicodeError):
            return False
        if not isinstance(data, dict) or _usage_evidence(data):
            return False
        error = data.get("error", data)
        if not isinstance(error, dict):
            return False
        if isinstance(error.get("metadata"), dict) and isinstance(raw := error["metadata"].get("raw"), str):
            try:
                nested = json.loads(raw)
            except ValueError:
                return False
            if _usage_evidence(nested):
                return False
            if isinstance(nested, dict) and isinstance(nested.get("error"), dict):
                error = nested["error"]
        message = _path(str(error.get("message") or "").lower())
        param = _path(str(error.get("param") or "").lower())
        code = str(error.get("code") or "").lower()
        refusal = r"unknown|unrecognized|unsupported|not supported|not permitted|unexpected|extra inputs|不支持|未知参数"
        if param:
            if param not in paths or not (code in {"unknown_parameter", "unsupported_parameter"}
                                          or re.search(refusal, message)):
                return False
        else:
            path = "(?:" + "|".join(map(re.escape, sorted(paths))) + ")"
            if not re.search(
                rf"(?:{refusal})(?: (?:request |keyword )?(?:parameter|argument|field|key)s?(?: supplied)?)?"
                rf"[\s:=\"'\x60-]+{path}(?![\w.\[])|(?<![\w.\]]){path}[\s:\"'\x60)-]+(?:is |are )?(?:{refusal})",
                message,
            ):
                return False
        with _lock:
            _disabled.add((self.provider, self.base_url, self.model))
        return True
