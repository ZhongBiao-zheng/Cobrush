"""画布 Agent 的对话模型列表：各 Key 里用户启用的文本模型，再用上游 /models 去掉不能调用工具的。

候选只来自 keys.json 里启用的模型（modality=text），上游有几百个模型也不全列。
/models 只用来判「能不能当 Agent」：上游明确判为不能对话 / 不支持 tools 的去掉，
上游没列出或拉取失败的照常保留（能力未知时交给用户试，失败会有明确报错）。
聚合商的 /models 形状各不相同（new-api 的 supported_endpoint_types、OpenRouter 的
architecture + supported_parameters、词元跳动的 supported_protocols），判据按字段有无分流；
都没有时按模型 id 排除明显的出图 / 视频 / 语音 / 向量模型。
"""
from __future__ import annotations

import hashlib
import logging
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import requests

from character_workflow.lib import keys
from character_workflow.lib.callers.openai_compat import key_api_root
from character_workflow.lib.llm_protocols import (
    ANTHROPIC_MESSAGES, GEMINI_GENERATE_CONTENT, TEXT_PROTOCOLS, speaks_openai,
)
from character_workflow.lib.llm_protocols import anthropic, gemini

logger = logging.getLogger(__name__)


def _requests():
    override = globals().get("requests")
    if override is not None:
        return override
    import requests

    return requests


def __getattr__(name: str):
    if name == "requests":
        import requests

        return requests
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

CHAT_PROVIDERS = frozenset({"openai", "openrouter", "custom", "seedream", "tokendance", "atelier"})
CACHE_SECONDS = 600
FAIL_CACHE_SECONDS = 60
FETCH_TIMEOUT = (3, 6)

_NON_CHAT_ID_HINTS = (
    "image", "dall-e", "dalle", "banana", "seedream", "flux", "midjourney", "mj_",
    "video", "sora", "veo", "kling", "seedance", "happyhorse", "hailuo",
    "tts", "whisper", "speech", "audio", "embedding", "rerank", "ocr", "moderation",
)
_NEW_API_CHAT_TYPES = frozenset({"openai", "openai-chat"})
_NEW_API_MEDIA_TYPES = ("image", "video", "generate", "edit", "embedding", "audio", "veo", "sora")


@dataclass(frozen=True)
class _Capabilities:
    models: dict[str, dict]
    error: str | None = None
    expires_at: float = 0.0


@dataclass(frozen=True)
class _Probe:
    signature: bytes
    previous: _Capabilities
    result: Future[_Capabilities]


_cache: dict[str, _Probe] = {}
_cache_lock = threading.Lock()
_workers = ThreadPoolExecutor(max_workers=8, thread_name_prefix="chat-models")


def chat_base_url(key: keys.KeySpec) -> str:
    if key.provider == "chatgpt":
        from .chatgpt_auth import BASE_URL
        return BASE_URL
    return key_api_root(key)


def is_chat_model(item: dict[str, Any]) -> bool:
    model_id = str(item.get("id") or "")
    lowered = model_id.lower()
    if not model_id or lowered.endswith(":batch"):
        return False
    architecture = item.get("architecture")
    if isinstance(architecture, dict):  # OpenRouter：只输出文本，且声明支持 tools
        outputs = architecture.get("output_modalities") or []
        return outputs == ["text"] and "tools" in (item.get("supported_parameters") or [])
    protocols = item.get("supported_protocols")
    if isinstance(protocols, list):  # 词元跳动网关
        return any("chat-completions" in str(p).lower() for p in protocols)
    if any(hint in lowered for hint in _NON_CHAT_ID_HINTS):
        return False
    types = item.get("supported_endpoint_types")
    if isinstance(types, list):  # new-api（Tuzi / OpenAI-HK）
        lowered_types = [str(t).lower() for t in types]
        if any(any(m in t for m in _NEW_API_MEDIA_TYPES) for t in lowered_types):
            return False
        return any(t in _NEW_API_CHAT_TYPES for t in lowered_types)
    return True


def _supports_reasoning(item: dict[str, Any]) -> bool | None:
    params = item.get("supported_parameters")
    if isinstance(params, list):
        return "reasoning" in params
    return None


def agent_can_use(model: keys.ModelSpec | None) -> bool:
    """Agent 能接的协议与一次性调用相同（ADR-0044）：OpenAI Chat / Responses 原样，Anthropic 经协议转换。
    原样存下的未知标注（如 `anthropic:messages`）不能用。KEY 里没登记的模型按未标注处理（OpenAI 格式）。"""
    return model is None or (not model.retired_interface and model.protocol in TEXT_PROTOCOLS)


def enabled_text_models(key: keys.KeySpec) -> list[keys.ModelSpec]:
    """用户在这把 Key 里启用的文本模型；未标模态的模型只在 Key 只开了 llm 时算文本。"""
    llm_only = set(key.modalities) == {"llm"}
    return [model for model in key.active_models
            if model.modality == "text" or (model.modality is None and llm_only)]


def _model_items(response: requests.Response, field: str) -> list:
    response.raise_for_status()
    body = response.json()
    if not isinstance(body, dict) or not isinstance(body.get(field), list):
        raise ValueError(f"模型列表缺少 {field} 数组")
    return body[field]


def _fetch(key: keys.KeySpec) -> dict[str, dict]:
    """上游 /models 里每个模型的能力：{id: {"agent": bool, "reasoning": bool | None}}。

    按这把 KEY 里文本模型的协议分别拉：OpenAI 格式的用 Bearer 拉 `{root}/models`；Anthropic 的按 Anthropic 的鉴权头
    拉 `{root}/v1/models`；Gemini 的按 `x-goog-api-key` 拉 `{root}/v1beta/models`（ADR-0044）。没有 OpenAI 格式
    模型的 KEY 不发 Bearer 那一次。"""
    from character_workflow.lib.callers.atelier_gateway import DIRECT_PROXIES

    from character_workflow.lib.ollama import is_local_key
    if is_local_key(key):
        # Ollama's enabled chat models and vision capabilities come from /api/show.
        # Its chat catalogue exposes no verified reasoning setting.
        return {}
    requests_mod = _requests()
    models = enabled_text_models(key)
    out: dict[str, dict] = {}
    if any(speaks_openai(model.protocol) for model in models):
        response = requests_mod.get(
            f"{chat_base_url(key)}/models",
            headers={"Authorization": f"Bearer {key.access_key}"},
            timeout=FETCH_TIMEOUT,
            **({"proxies": DIRECT_PROXIES} if key.provider == "atelier" else {}),
        )
        data = _model_items(response, "data")
        out.update({
            str(item["id"]): {"agent": is_chat_model(item), "reasoning": _supports_reasoning(item)}
            for item in data if isinstance(item, dict) and item.get("id")
        })
    if key.base_url and any(model.protocol == ANTHROPIC_MESSAGES for model in models):
        # Anthropic 的对话模型都支持工具；首版不开思考（飙哥定 Q2），思考档位不显示。带密钥不跟随重定向。
        response = requests_mod.get(f"{anthropic.models_url(key.base_url)}?limit=1000",
                                    headers=anthropic.headers(key.base_url, key.access_key),
                                    timeout=FETCH_TIMEOUT, allow_redirects=False)
        data = _model_items(response, "data")
        out.update({str(item["id"]): {"agent": True, "reasoning": False}
                    for item in data if isinstance(item, dict) and item.get("id")})
    if key.base_url and any(model.protocol == GEMINI_GENERATE_CONTENT for model in models):
        # 首版不开思考控制；New API 的 supportedGenerationMethods 是空数组，非空时才要求 generateContent。
        response = requests_mod.get(f"{gemini.models_url(key.base_url)}?pageSize=1000",
                                    headers=gemini.headers(key.access_key),
                                    timeout=FETCH_TIMEOUT, allow_redirects=False)
        for item in _model_items(response, "models"):
            if not isinstance(item, dict) or not item.get("name"):
                continue
            out[str(item["name"]).removeprefix("models/")] = {
                "agent": gemini.can_generate_content(item), "reasoning": False}
    return out


def _refresh(key: keys.KeySpec, previous: _Capabilities) -> _Capabilities:
    requests_mod = _requests()
    try:
        models = _fetch(key)
    except (requests_mod.RequestException, ValueError, TypeError) as error:
        logger.warning("chat model list failed for %s: %s", key.alias, type(error).__name__)
        return _Capabilities(previous.models, "模型能力获取失败", time.monotonic() + FAIL_CACHE_SECONDS)
    return _Capabilities(models, expires_at=time.monotonic() + CACHE_SECONDS)


def _probe_for(key: keys.KeySpec) -> _Probe:
    # 同一别名换地址、凭证或协议后，不能复用旧能力或仍在执行的旧请求。
    protocols = sorted({model.protocol or "" for model in enabled_text_models(key)})
    identity = "\0".join([key.provider, key.base_url or "", key.access_key, *protocols])
    signature = hashlib.sha256(identity.encode()).digest()
    with _cache_lock:
        probe = _cache.get(key.alias)
        previous = _Capabilities({})
        if probe and probe.signature == signature:
            if not probe.result.done():
                return probe
            if probe.result.exception() is None:
                previous = probe.result.result()
                if time.monotonic() < previous.expires_at:
                    return probe
        probe = _Probe(signature, previous, _workers.submit(_refresh, key, previous))
        _cache[key.alias] = probe
        return probe


def _models_for(key: keys.KeySpec, upstream: dict[str, dict]) -> list[dict]:
    rows = []
    from character_workflow.lib.llm_protocols import detect

    for model in enabled_text_models(key):
        if not agent_can_use(model) or detect.agent_tools_unverified(key, model):
            continue
        info = upstream.get(model.id) or upstream.get(model.id.removeprefix("models/"))
        if info is not None and not info["agent"]:
            continue
        # Anthropic、Gemini 首版不开思考：列表里没拉到也标成不支持，面板不显示思考档位。
        reasoning = (False if model.protocol in (ANTHROPIC_MESSAGES, GEMINI_GENERATE_CONTENT)
                     else (info["reasoning"] if info else None))
        raw_name = model.name or model.id
        display_name = raw_name.removeprefix("models/") if raw_name == model.id else raw_name
        rows.append({
            "alias": key.alias,
            "provider": key.provider,
            "base_url": key.base_url,
            "icon": key.icon,
            "model": model.id,
            "name": display_name,
            "reasoning": reasoning,
            # 只在改过显示名时带：没改的行保持原样。
            **({"display_name": key.display_name} if key.display_name else {}),
        })
    return rows


def list_chat_models(*, wait: bool = True) -> dict:
    """Every configured key's enabled agent-capable text models; failures are reported per key.

    wait=False returns immediately with locally enabled models and cached upstream capabilities,
    warming stale keys in background threads so switching to Agent mode is never blocked by slow
    upstream /models probes.
    """
    candidates = [
        key for key in keys.read_keys_db().keys
        if key.enabled and (key.provider == "chatgpt" or
                            (key.provider in CHAT_PROVIDERS and (key.base_url or key.provider == "openai")))
        and any(agent_can_use(model) for model in enabled_text_models(key))
    ]
    # 先提交所有供应商，再按需等待。前端用 wait=True 跟进快照时，与后台共用同一次探测。
    probes = [None if key.provider == "chatgpt" else _probe_for(key) for key in candidates]
    pending = False
    models: list[dict] = []
    errors: list[dict] = []
    for key, probe in zip(candidates, probes):
        if probe is None:
            models.extend(_models_for(key, {m.id: {"agent": True, "reasoning": bool(m.reasoning_levels)}
                                            for m in enabled_text_models(key)}))
            continue
        if wait or probe.result.done():
            capabilities = probe.result.result()
        else:
            capabilities = probe.previous
            pending = True
        models.extend(_models_for(key, capabilities.models))
        if capabilities.error:
            errors.append({"alias": key.alias, "message": capabilities.error})
    return {"models": models, "errors": errors, "refresh_pending": pending}
