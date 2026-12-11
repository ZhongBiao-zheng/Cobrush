"""Caller dispatch protocol — route render requests by alias to provider impls.

dispatch(prompt, model, alias, **kwargs) looks up the key by alias, then routes
to the appropriate provider's `render()` function. OpenAI-compatible providers
(openai / seedream / custom) go through openai_image; others raise
NotImplementedError until wired up.
"""
from __future__ import annotations

from typing import Any

from character_workflow.lib import keys as _keys

from . import stubs


class NoSuchKeyError(Exception):
    """Raised when dispatch() can't find an alias in keys.json."""


class WrongProviderError(Exception):
    """Raised when a caller is invoked with an alias of the wrong provider."""


def _dispatch_key(alias: str, model: str) -> _keys.KeySpec:
    key = _keys.find_by_alias(alias)
    if key is None:
        raise NoSuchKeyError(alias)
    if not key.enabled:
        raise ValueError("供应商已停用")
    if any(m.retired_interface and m.id == model for m in key.models):
        raise ValueError(_keys.RETIRED_INTERFACE_ERROR)
    return key


def _provider_render(key: _keys.KeySpec, model: str = ""):
    """Resolve provider name → render function, fresh each call.

    Re-read via attribute so monkeypatch on provider `render` takes effect.
    """
    if key.provider == "comfyui":
        from .comfyui import render
        return render
    if key.provider == "jimeng_cli":
        from .jimeng_cli_image import render
        return render
    if key.provider == "chatgpt":
        from .chatgpt_image import render
        return render
    if key.provider == "evolink":
        from .evolink import render
        return render
    if key.provider == "atelier":
        from .atelier_gateway import render
        return render
    # MJ 走任务代理协议（异步 submit + 轮询），判据挂模型族不挂 provider：Tuzi 这类聚合商
    # provider=custom，只按 provider 判会落到 openai_image 的同步 images 端点，打错入口。
    from character_workflow.lib.callers.openai_image import image_family
    if model and image_family(model) == "midjourney":
        return stubs.midjourney_render
    provider = key.provider
    if provider == "openai":
        return stubs.openai_render
    if provider == "midjourney":
        return stubs.midjourney_render
    if provider == "nano_banana":
        return stubs.nano_banana_render
    if provider == "seedream":
        return stubs.seedream_render
    if provider == "tokendance":
        return stubs.tokendance_render
    if provider == "openrouter":
        return stubs.openrouter_render
    if provider == "custom":
        return stubs.custom_render
    return None


def dispatch(
    *,
    prompt: str,
    model: str,
    alias: str,
    **kwargs: Any,
) -> list[str]:
    """Look up `alias` in keys.json, route to that provider's render().

    Returns list[str] of generated output paths. Each provider's render is
    responsible for normalising its own response shape into list[str].

    Raises:
        NoSuchKeyError: alias not present in keys.json.
        NotImplementedError: provider stub not yet wired.
        ValueError / WrongProviderError: provider mismatch handled by render().
    """
    from character_workflow.lib.smart_upscale import is_smart_upscale_model

    if is_smart_upscale_model(model):
        # 智能超清不走供应商 KEY：密钥是 keys.json 的 jimeng，任务记在固定名字下。
        from .jimeng_upscale import render as smart_upscale

        return smart_upscale(prompt=prompt, model=model, alias=alias, **kwargs)
    key = _dispatch_key(alias, model)
    from .image_registry import IMAGE_ADAPTERS

    protocol = next((m.protocol for m in key.models if m.id == model), None)
    resume = kwargs.get("params") or {}
    if resume.get("provider_task_ids") and resume.get("provider_task_protocol") == "modelscope-image" and (
        protocol != "modelscope-image" or key.provider == "atelier"
    ):
        raise WrongProviderError("原 ModelScope 图片订单需要使用原协议续查")
    if resume.get("provider_task_protocol") == "pippit_cli" and (key.provider != "pippit_cli" or protocol != "pippit_cli"):
        raise WrongProviderError("请恢复原小云雀任务后续查")
    fn_override = None
    if resume.get("image_task") == "upscale" and key.provider not in {"atelier", "evolink", "openrouter"}:
        from .openai_image import _effective_image_protocol, _google_image_channel, normalized_model_id
        if normalized_model_id(model) == "gemini-nano-banana-3" and _google_image_channel(
            _effective_image_protocol(key, model), key.base_url
        ):
            protocol = "gemini-interactions"
    elif resume.get("layer_decomposition") and key.provider not in {"atelier", "evolink", "openrouter"}:
        from .openai_image import (
            _effective_image_protocol, _google_image_channel, is_nb3_layer_model, supports_layer_decomposition,
        )
        if is_nb3_layer_model(model) and supports_layer_decomposition(key, model):
            if _google_image_channel(_effective_image_protocol(key, model), key.base_url):
                protocol = "gemini-interactions"
            else:
                from .gemini_interactions import render_generate_content_layers
                fn_override = render_generate_content_layers
    elif key.provider not in {"atelier", "evolink", "openrouter"}:
        from .openai_image import _effective_image_protocol, is_tuzi_nb3_channel
        if is_tuzi_nb3_channel(
            key.provider, model, protocol=_effective_image_protocol(key, model), base_url=key.base_url,
        ):
            from .gemini_interactions import render_generate_content_image
            fn_override = render_generate_content_image
    adapter = IMAGE_ADAPTERS.get(protocol) if protocol else None
    fn = fn_override or (adapter.render if adapter else _provider_render(key, model))
    if fn is None:
        raise WrongProviderError(f"unknown provider {key.provider!r}")
    params = kwargs.get("params")
    if isinstance(params, dict) and params.get("size_mode") is not None:
        from character_workflow.lib.image_size import normalize_image_size_params

        normalized = normalize_image_size_params(key, model, params)
        # Preserve the shared dictionary used by caller lifecycle callbacks.
        params.clear()
        params.update(normalized)
        kwargs["size"] = params.get("size")
    return fn(prompt=prompt, model=model, alias=alias, **kwargs)


def _effective_protocol(key: _keys.KeySpec, model: str) -> str | None:
    """优先用模型已存 protocol（迁移回填 / 用户显式选），未注册模型回退到同一启发式。"""
    from .video_registry import resolve_protocol
    spec = next((m for m in key.models if m.id == model), None)
    if spec and spec.protocol:
        return spec.protocol
    return resolve_protocol(key.provider, key.base_url, model)


def dispatch_video(
    *,
    prompt: str,
    model: str,
    alias: str,
    output_dir: Any,
    params: dict[str, Any] | None = None,
    **kwargs: Any,
) -> list[str]:
    """视频派发 —— 按模型协议从注册表路由到对应视频 caller。

    协议来源：模型已存 protocol（read_keys_db 读时回填，或用户在 KeyForm 显式选）
    优先；未注册到 key.models 的模型回退 resolve_protocol 计算（同一启发式）。
    无可解析协议 → 诚实报错指向修复路径，绝不再沉到 caller 才崩。

    Returns list[str] of generated .mp4 paths.
    """
    from .video_registry import VIDEO_ADAPTERS

    key = _dispatch_key(alias, model)
    if params and params.get("provider_task_protocol") == "pippit_cli" and (
        key.provider != "pippit_cli" or _effective_protocol(key, model) != "pippit_cli"
    ):
        raise WrongProviderError("请恢复原小云雀任务后续查")
    if (params and params.get("provider_task_protocol") == "xai-video" and params.get("provider_task_ids")
            and (key.provider == "atelier" or _effective_protocol(key, model) != "xai-video")):
        raise WrongProviderError("原 xAI 视频订单需要使用原协议续查")
    if (params and params.get("provider_task_protocol") == "minimax-video" and params.get("provider_task_ids")
            and (key.provider == "atelier" or _effective_protocol(key, model) != "minimax-video")):
        raise WrongProviderError("原 MiniMax 视频订单需要使用原协议续查")
    if (params and params.get("provider_task_protocol") == "agnes-video" and params.get("provider_task_ids")
            and (key.provider == "atelier" or _effective_protocol(key, model) != "agnes-video")):
        raise WrongProviderError("原 Agnes 视频订单需要使用原协议续查")
    if (params and params.get("provider_task_protocol") == "modelscope-video" and params.get("provider_task_ids")
            and (key.provider == "atelier" or _effective_protocol(key, model) != "modelscope-video")):
        raise WrongProviderError("原 ModelScope 视频订单需要使用原协议续查")
    if key.provider == "atelier":
        from .atelier_gateway import render_video
        return render_video(prompt=prompt, model=model, alias=alias,
                            output_dir=output_dir, params=params, **kwargs)
    protocol = _effective_protocol(key, model)
    if not protocol:
        raise WrongProviderError(
            f"无法识别视频模型 {model!r} 的接口协议（支持 seedance / kling / klingai / vidu / dashscope 系），"
            "请确认模型 id 与供应商配置"
        )
    adapter = VIDEO_ADAPTERS.get(protocol)
    if adapter is None:
        raise WrongProviderError(f"未知视频协议 {protocol!r}（模型 {model!r}）")
    seed = (params or {}).get("seed")
    if seed is not None and int(seed) >= 0 and protocol not in {
        "seedance", "dashscope", "openrouter", "vidu", "magi", "zhenzhen-video",
        "agnes-video", "modelscope-video",
    }:
        raise ValueError("当前视频接口不支持固定种子，请清除种子或更换模型")
    return adapter.render(
        prompt=prompt, model=model, alias=alias,
        output_dir=output_dir, params=params, **kwargs,
    )


def dispatch_text(
    *,
    prompt: str,
    model: str,
    alias: str,
    n: int = 1,
    params: dict[str, Any] | None = None,
    **kwargs: Any,
) -> list[str]:
    key = _keys.find_by_alias(alias)
    if key and key.provider == "web_account":
        from .web_account import generate
    elif key and key.provider == "agy_cli":
        from ..agy_cli import generate
    else:
        from .openai_text import generate

    return generate(
        prompt=prompt, model=model, alias=alias, n=n, params=params, **kwargs
    )


def dispatch_audio(
    *,
    prompt: str,
    model: str,
    alias: str,
    output_dir: Any,
    params: dict[str, Any] | None = None,
    **kwargs: Any,
) -> list[str]:
    key = _dispatch_key(alias, model)
    if key.provider == "atelier":
        from .atelier_gateway import render_audio as render
    else:
        # 按模型的音频协议分派；认不出的协议诚实报错，不再默认打到 OpenAI 的 audio/speech。
        from character_workflow.lib.audio_caps import audio_protocol

        spec = next((item for item in key.models if item.id == model), None)
        protocol = audio_protocol(key, spec)
        if protocol == "openai-speech":
            from .openai_audio import render
        elif protocol == "minimax-t2a":
            from .minimax_speech import render
        elif protocol == "yinchao-song":
            from .yinchao_music import render
        elif protocol == "dashscope-tts":
            from .dashscope_speech import render
        elif protocol == "ark-tts":
            from .ark_speech import render
        elif protocol == "ark-audio":
            from .ark_audio import render
        elif protocol == "evolink-seed-audio":
            from .evolink_audio import render
        elif protocol == "zhenzhen-seed-audio":
            from .zhenzhen_audio import render
        elif protocol == "openrouter-seed-audio":
            from .openrouter_audio import render
        else:
            raise ValueError(f"音频模型 {model} 没有可用的生成协议")

    return render(
        prompt=prompt, model=model, alias=alias, output_dir=output_dir,
        params=params, **kwargs,
    )


__all__ = [
    "dispatch",
    "dispatch_text",
    "dispatch_video",
    "dispatch_audio",
    "stubs",
    "NoSuchKeyError",
    "WrongProviderError",
]
