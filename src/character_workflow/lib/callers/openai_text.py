"""OpenAI-compatible text generation through chat/completions or Responses."""
from __future__ import annotations

import base64
import binascii
from pathlib import Path
from typing import Any

import requests

from character_workflow.lib import llm_protocols, net_env
from character_workflow.lib.callers.openai_compat import key_api_root
from character_workflow.lib.llm_protocols import anthropic, gemini


class OpenAITextError(RuntimeError):
    pass


_IMAGE_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}
_VIDEO_MIME = {
    ".mp4": "video/mp4",
    ".mpeg": "video/mpeg",
    ".mpg": "video/mpeg",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
}
_AUDIO_MIME = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/m4a",
    ".aac": "audio/aac",
}
_AUDIO_FORMAT = {
    ".mp3": "mp3",
    ".wav": "wav",
    ".m4a": "m4a",
    ".aac": "aac",
}
_MAX_INLINE_IMAGE_BYTES = 25 * 1024 * 1024
_MAX_INLINE_AUDIO_BYTES = 25 * 1024 * 1024
_MAX_INLINE_VIDEO_BYTES = 50 * 1024 * 1024
_UNDECLARED_PROVIDERS = {"openai", "openrouter", "seedream", "tokendance", "custom", "atelier"}


def text_callable(provider: str, protocol: str | None) -> bool:
    """文本模型能不能调用的唯一判据（前端读 `text_unsupported`，不另抄一份）。

    协议未标注时只认已知会讲 OpenAI 格式的供应商；明确标注了已实现协议的，任何供应商都可以。"""
    if provider == "workbuddy":
        return protocol == "workbuddy-chat"
    if provider in {"agy_cli", "web_account"}:
        return protocol == provider
    return protocol in llm_protocols.TEXT_PROTOCOLS and (
        protocol is not None or provider in _UNDECLARED_PROVIDERS)


def supports_model(key: Any, model: Any) -> bool:
    return not getattr(model, "retired_interface", False) and text_callable(
        key.provider, model.protocol if model is not None else None)


def supports_input_modality(provider: str, protocol: str | None, modality: str) -> bool:
    """Whether this caller has a wire format for one declared model input."""
    if provider == "workbuddy":
        return modality in {"text", "image"}
    if provider == "agy_cli":
        return modality == "text"
    if protocol in (llm_protocols.ANTHROPIC_MESSAGES, llm_protocols.GEMINI_GENERATE_CONTENT):
        return modality == "image"
    if modality == "image":
        return True
    if protocol == "openai-responses":
        return provider in {"seedream", "tokendance", "custom", "atelier"}
    if modality == "video" and provider == "openai":
        return False
    return modality in {"video", "audio"}


def _media_data_url(
    reference: str,
    *,
    mime_types: dict[str, str],
    max_bytes: int,
    label: str,
) -> str:
    if reference.startswith(("https://", "http://")):
        return reference
    if reference.startswith("data:"):
        header, separator, encoded = reference.partition(",")
        mime_type = header.removeprefix("data:").split(";", 1)[0]
        if not separator or ";base64" not in header or mime_type not in mime_types.values():
            raise OpenAITextError(f"不支持的{label}输入")
        try:
            decoded_size = len(base64.b64decode(encoded, validate=True))
        except (binascii.Error, ValueError) as error:
            raise OpenAITextError(f"{label}输入 Base64 无效") from error
        if decoded_size > max_bytes:
            raise OpenAITextError(f"{label}输入文件过大")
        return reference
    path = Path(reference)
    mime_type = mime_types.get(path.suffix.lower())
    if mime_type is None or not path.is_file():
        raise OpenAITextError(f"不支持的{label}输入")
    if path.stat().st_size > max_bytes:
        raise OpenAITextError(f"{label}输入文件过大")
    encoded = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime_type};base64,{encoded}"


def _image_url(reference: str) -> str:
    return _media_data_url(
        reference,
        mime_types=_IMAGE_MIME,
        max_bytes=_MAX_INLINE_IMAGE_BYTES,
        label="图片",
    )


def _video_url(reference: str) -> str:
    return _media_data_url(
        reference,
        mime_types=_VIDEO_MIME,
        max_bytes=_MAX_INLINE_VIDEO_BYTES,
        label="视频",
    )


def _audio_url(reference: str) -> str:
    return _media_data_url(
        reference,
        mime_types=_AUDIO_MIME,
        max_bytes=_MAX_INLINE_AUDIO_BYTES,
        label="音频",
    )


def _chat_audio(reference: str) -> dict[str, str]:
    if reference.startswith(("https://", "http://")):
        suffix = Path(reference.split("?", 1)[0]).suffix.lower()
        audio_format = _AUDIO_FORMAT.get(suffix)
        if audio_format is None:
            raise OpenAITextError("无法识别音频格式")
        return {"url": reference, "format": audio_format}

    data_url = _audio_url(reference)
    header, separator, encoded = data_url.partition(",")
    if not separator or ";base64" not in header:
        raise OpenAITextError("音频输入必须使用 Base64")
    mime_type = header.removeprefix("data:").split(";", 1)[0]
    audio_format = next(
        (value for suffix, value in _AUDIO_FORMAT.items() if _AUDIO_MIME[suffix] == mime_type),
        None,
    )
    if audio_format is None:
        raise OpenAITextError("无法识别音频格式")
    return {"data": encoded, "format": audio_format}


def _content_text(choice: object) -> str | None:
    if not isinstance(choice, dict):
        return None
    message = choice.get("message")
    content = message.get("content") if isinstance(message, dict) else choice.get("text")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = [
            str(item.get("text"))
            for item in content
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        ]
        return "".join(parts).strip() or None
    return None


def _response_text(body: object) -> str | None:
    if not isinstance(body, dict):
        return None
    direct = body.get("output_text")
    if isinstance(direct, str):
        return direct.strip() or None
    output = body.get("output")
    if not isinstance(output, list):
        return None
    parts: list[str] = []
    for item in output:
        if not isinstance(item, dict):
            continue
        content = item.get("content")
        if not isinstance(content, list):
            continue
        parts.extend(
            str(part.get("text"))
            for part in content
            if isinstance(part, dict)
            and part.get("type") in {"output_text", "text"}
            and isinstance(part.get("text"), str)
        )
    return "".join(parts).strip() or None


def _post_json(
    *,
    url: str,
    access_key: str,
    payload: dict[str, Any],
    timeout: float | tuple[float, float],
    gateway_alias: str | None = None,
    gateway_wait: Any = None,
    headers: dict[str, str] | None = None,
) -> object:
    """`headers` 不传时用 OpenAI 的 Bearer 鉴权；其他协议由适配器给（例如 Anthropic 的 x-api-key）。

    自定义鉴权头的请求不跟随重定向：requests 跨主机只去掉 `Authorization`，`x-api-key` / `x-goog-api-key`
    会原样带到第二跳。3xx 当错误报。

    `gateway_wait`（`gateway_text_wait.Waiting`）：经局域网网关、主机正在更新时等待重发；
    不传就直接报「网关正在更新，请稍后重试」（没有进度位置的入口不让用户干等）。"""
    from character_workflow.lib import direct_text_retry, gateway_text_wait

    from .atelier_gateway import DIRECT_PROXIES
    from .openai_image import _is_pre_flight_failure

    def send() -> requests.Response:
        return requests.post(
            url,
            headers=headers or {
                **({"Authorization": f"Bearer {access_key}"} if access_key.strip() else {}),
                "Content-Type": "application/json",
            },
            json=payload,
            timeout=timeout,
            **({"allow_redirects": False} if headers else {}),
            # 局域网网关不走本机代理（Clash / VPN 会拖死 192.168.x.x），与图片 caller 一致。
            **({"proxies": DIRECT_PROXIES} if gateway_alias else {}),
        )

    try:
        if gateway_alias:
            response = gateway_text_wait.send_sync(
                send, status_of=lambda r: r.status_code, body_of=lambda r: r.content,
                pre_flight=_is_pre_flight_failure, network_errors=(requests.RequestException,),
                waiting=gateway_wait)
        else:
            proxy = requests.utils.select_proxy(url, requests.utils.get_environ_proxies(url))
            if proxy and proxy.lower().startswith("socks://"):
                raise OpenAITextError(net_env.SOCKS_PROXY_MESSAGE)
            response = direct_text_retry.send_sync(send)
    except (gateway_text_wait.GatewayTextUpdating, direct_text_retry.TextInterrupted) as error:
        raise OpenAITextError(str(error)) from error
    except requests.RequestException as error:
        raise OpenAITextError(str(error)) from error
    if gateway_alias and response.status_code == 429:
        from .atelier_gateway import GatewayError, _raise_for_status
        from character_workflow.lib import model_routes
        try:
            _raise_for_status(response)
        except GatewayError as error:
            model_routes.cool_down("text", gateway_alias, "rate_limited", seconds=error.retry_after)
            raise
    if response.status_code >= 400:
        raise OpenAITextError(f"text api {response.status_code}: {response.text[:500]}")
    if headers and 300 <= response.status_code < 400:
        raise OpenAITextError(f"text api {response.status_code}: 上游要求跳转到 "
                              f"{response.headers.get('Location') or '别的地址'}，带密钥的请求不跟随")
    try:
        return response.json()
    except ValueError as error:
        raise OpenAITextError(f"text api response is not JSON: {error}") from error


def chat_completion(
    key: Any,
    protocol: str | None,
    payload: dict[str, Any],
    *,
    timeout: float | tuple[float, float],
    gateway_alias: str | None = None,
    gateway_wait: Any = None,
) -> object:
    """按模型协议发一次 Chat Completions 形状的请求，返回 Chat 形状的响应（用量已归一）。

    Anthropic 走 `/v1/messages`、Gemini 走 `:generateContent`，都在这里转换；其余按 OpenAI Chat 原样发。
    这两种不带 `n`：一次只出一条，要多条由调用方循环。"""
    if protocol == llm_protocols.ANTHROPIC_MESSAGES:
        base_url = (key.base_url or "").strip()
        if not base_url:
            raise OpenAITextError("text provider requires base_url")
        try:
            upstream = anthropic.to_upstream(payload)
        except llm_protocols.ProtocolError as error:
            raise OpenAITextError(str(error)) from error
        body = _post_json(url=anthropic.messages_url(base_url), access_key=key.access_key,
                          payload=upstream, timeout=timeout,
                          headers=anthropic.headers(base_url, key.access_key))
        try:
            return anthropic.from_upstream(body)
        except llm_protocols.ProtocolError as error:
            raise OpenAITextError(f"text api returned no text: {error}") from error
    if protocol == llm_protocols.GEMINI_GENERATE_CONTENT:
        base_url = (key.base_url or "").strip()
        if not base_url:
            raise OpenAITextError("text provider requires base_url")
        try:
            upstream = gemini.to_upstream(payload)
        except llm_protocols.ProtocolError as error:
            raise OpenAITextError(str(error)) from error
        model = str(payload.get("model") or "")
        body = _post_json(url=gemini.generate_url(base_url, model), access_key=key.access_key,
                          payload=upstream, timeout=timeout, headers=gemini.headers(key.access_key))
        try:
            return gemini.from_upstream(body, model)
        except llm_protocols.ProtocolError as error:
            raise OpenAITextError(f"text api returned no text: {error}") from error
    return _post_json(url=f"{key_api_root(key)}/chat/completions", access_key=key.access_key,
                      payload=payload, timeout=timeout, gateway_alias=gateway_alias,
                      gateway_wait=gateway_wait)


def generate(
    *,
    prompt: str,
    model: str,
    alias: str,
    n: int = 1,
    timeout: float | tuple[float, float] = net_env.DEFAULT_TIMEOUT,
    params: dict[str, Any] | None = None,
    **_kwargs: Any,
) -> list[str]:
    from character_workflow.lib import keys

    key = keys.find_by_alias(alias)
    if key is None:
        raise OpenAITextError(f"alias not found: {alias}")
    if not key.enabled:
        raise OpenAITextError("供应商已停用")
    if key.provider == "workbuddy":
        from .. import workbuddy

        return workbuddy.generate(key=key, prompt=prompt, model=model, n=n, params=params, timeout=timeout, **_kwargs)
    spec = next((item for item in key.models if item.id == model), None)
    protocol = spec.protocol if spec is not None else None
    if not supports_model(key, spec):
        raise OpenAITextError(
            f"provider {key.provider!r} / protocol {protocol!r} does not support text generation"
        )
    base_url = (key.base_url or "").strip()
    if not base_url and key.provider == "openai":
        base_url = "https://api.openai.com/v1"
    if not base_url and key.provider != "chatgpt":
        raise OpenAITextError("text provider requires base_url")
    on_usage = _kwargs.get("on_text_usage")
    options = params or {}
    image_references = [str(value) for value in options.get("reference_images") or []]
    video_references = [str(value) for value in options.get("reference_videos") or []]
    audio_references = [str(value) for value in options.get("reference_audios") or []]
    unsupported = [
        modality
        for modality, references in (
            ("image", image_references),
            ("video", video_references),
            ("audio", audio_references),
        )
        if references and not supports_input_modality(key.provider, protocol, modality)
    ]
    if unsupported:
        labels = {"image": "图片", "video": "视频", "audio": "音频"}
        raise OpenAITextError(
            f"当前模型接口不支持{'、'.join(labels[item] for item in unsupported)}输入"
        )
    has_references = bool(image_references or video_references or audio_references)
    if protocol == "openai-responses":
        response_input: str | list[dict[str, Any]] = prompt
        if has_references:
            response_input = [{
                "role": "user",
                "content": [
                    {"type": "input_text", "text": prompt},
                    *[
                        {"type": "input_image", "image_url": _image_url(reference)}
                        for reference in image_references
                    ],
                    *[
                        {"type": "input_video", "video_url": _video_url(reference)}
                        for reference in video_references
                    ],
                    *[
                        {"type": "input_audio", "audio_url": _audio_url(reference)}
                        for reference in audio_references
                    ],
                ],
            }]
        response_payload: dict[str, Any] = {"model": model, "input": response_input}
        effort = str(options.get("reasoning_effort") or "auto")
        if effort != "auto":
            response_payload["reasoning"] = {"effort": effort}
        if key.provider == "chatgpt":
            from . import chatgpt_text
            response_payload["instructions"] = str(options.get("instructions") or "")
            return chatgpt_text.generate(key, response_payload, n=max(1, int(n)), timeout=timeout,
                                         on_usage=on_usage)
        if options.get("max_tokens") is not None:
            response_payload["max_output_tokens"] = int(options["max_tokens"])
        generated: list[str] = []
        for _ in range(max(1, int(n))):
            body = _post_json(
                url=f"{key_api_root(key)}/responses",
                access_key=key.access_key,
                payload=response_payload,
                timeout=timeout,
                gateway_alias=alias if key.provider == "atelier" else None,
                gateway_wait=_kwargs.get("gateway_wait"),
            )
            if on_usage and isinstance(body, dict):
                on_usage(key, body.get("usage"))
            text = _response_text(body)
            if not text:
                raise OpenAITextError(f"text api returned no text: {body!r}")
            generated.append(text)
        return generated

    content: str | list[dict[str, Any]] = prompt
    if has_references:
        content = [
            {"type": "text", "text": prompt},
            *[
                {"type": "image_url", "image_url": {"url": _image_url(reference)}}
                for reference in image_references
            ],
            *[
                {"type": "video_url", "video_url": {"url": _video_url(reference)}}
                for reference in video_references
            ],
            *[
                {"type": "input_audio", "input_audio": _chat_audio(reference)}
                for reference in audio_references
            ],
        ]
    count = max(1, int(n))
    payload: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": content}],
        "stream": False,
    }
    if options.get("temperature") is not None:
        payload["temperature"] = float(options["temperature"])
    if options.get("max_tokens") is not None:
        payload["max_tokens"] = int(options["max_tokens"])
    # OpenAI Chat 一次请求出 n 条；Anthropic 没有 n，Gemini 的 candidateCount 不是每个模型都支持：按条数循环。
    single = protocol in (llm_protocols.ANTHROPIC_MESSAGES, llm_protocols.GEMINI_GENERATE_CONTENT)
    if not single:
        payload["n"] = count
    generated: list[str] = []
    for _ in range(count if single else 1):
        body = chat_completion(
            key, protocol, payload, timeout=timeout,
            gateway_alias=alias if key.provider == "atelier" else None,
            gateway_wait=_kwargs.get("gateway_wait"),
        )
        if on_usage and isinstance(body, dict):
            on_usage(key, body.get("usage"))
        choices = body.get("choices") if isinstance(body, dict) else None
        outputs = [_content_text(choice) for choice in choices] if isinstance(choices, list) else []
        generated.extend(item for item in outputs if item)
        if not generated:
            raise OpenAITextError(f"text api returned no text: {body!r}")
    return generated[:count]
