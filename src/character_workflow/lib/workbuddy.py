"""WorkBuddy's manually issued API Key / Token connection."""
from __future__ import annotations

import json
import re
from urllib.parse import quote, quote_plus

import requests

from . import net_env
from .callers.openai_text import OpenAITextError, _image_url
from .keys import KeySpec, ModelSpec

BASE_URL = "https://copilot.tencent.com"
PROTOCOL = "workbuddy-chat"


class WorkBuddyError(OpenAITextError):
    def __init__(self, message: str, *, status: int = 502):
        super().__init__(message)
        self.status = status


_CREDENTIAL_VALUE = re.compile(
    r'("(?:access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|token)"\s*:\s*)"(?:[^"\\]|\\.)*"',
    re.IGNORECASE,
)


def _redact(value: str, access_key: str) -> str:
    secrets = {access_key, quote(access_key, safe=""), quote_plus(access_key),
               json.dumps(access_key, ensure_ascii=True)[1:-1],
               json.dumps(access_key, ensure_ascii=False)[1:-1]} - {""}
    for secret in sorted(secrets, key=len, reverse=True):
        value = value.replace(secret, "[已隐藏]")
    return _CREDENTIAL_VALUE.sub(r'\1"[已隐藏]"', value)[:500].strip()


def catalog_headers(access_key: str) -> dict[str, str]:
    return {"X-API-Key": access_key, "X-Product": "SaaS"}


def chat_headers(access_key: str) -> dict[str, str]:
    return {**catalog_headers(access_key), "Authorization": f"Bearer {access_key}"}


def chat_url() -> str:
    return f"{BASE_URL}/v2/chat/completions"


def response_error(status: int, detail: str, access_key: str) -> str:
    if status == 401:
        return "Key 无效或已过期"
    if 300 <= status < 400:
        return "WorkBuddy 请求地址返回重定向"
    return _redact(detail, access_key) or f"WorkBuddy 请求失败（HTTP {status}）"


def _model_rows(value: object):
    if isinstance(value, dict):
        for item in value.values():
            yield from _model_rows(item)
    elif isinstance(value, list):
        # The nesting is undocumented. Only recognize an unambiguous list of model descriptors.
        if value and all(isinstance(row, dict) and isinstance(row.get("id"), str)
                         and row["id"].strip() and isinstance(row.get("name"), str)
                         and row["name"].strip() and type(row.get("supportsImages")) is bool
                         for row in value):
            yield value
        else:
            for item in value:
                yield from _model_rows(item)


def discover(access_key: str) -> list[ModelSpec]:
    access_key = access_key.strip()
    if not access_key:
        raise WorkBuddyError("填写密钥")
    try:
        with requests.get(f"{BASE_URL}/v3/config", headers=catalog_headers(access_key),
                          allow_redirects=False, timeout=(10, 15)) as response:
            if not 200 <= response.status_code < 300:
                status = response.status_code
                raise WorkBuddyError(response_error(status, response.text, access_key), status=status)
            try:
                matches = list(_model_rows(response.json()))
            except (ValueError, RecursionError):
                matches = []
            if len(matches) != 1:
                detail = _redact(response.text, access_key)
                raise WorkBuddyError(f"无法识别 WorkBuddy 模型目录：{detail}".rstrip("："))
    except requests.RequestException:
        raise WorkBuddyError("无法连接 WorkBuddy") from None
    models: dict[str, ModelSpec] = {}
    for row in matches[0]:
        model_id, name = row["id"].strip(), row["name"].strip()
        if any(_redact(value, access_key) != value for value in (model_id, name)) or model_id in models:
            raise WorkBuddyError("WorkBuddy 模型目录包含无效或重复的模型")
        models[model_id] = ModelSpec(id=model_id, name=name, modality="text", protocol=PROTOCOL,
                                   input_modalities=["text", "image"] if row["supportsImages"] else ["text"])
    return list(models.values())


def _read_stream(response: requests.Response, access_key: str) -> tuple[str, dict | None]:
    parts: list[str] = []
    usage = None
    for line in response.iter_lines(chunk_size=1024):
        if not line.startswith(b"data:"):
            continue
        data = line[5:].strip()
        if data == b"[DONE]":
            text = "".join(parts)
            if not text.strip():
                raise WorkBuddyError("WorkBuddy 没有返回文本")
            return text, usage
        try:
            event = json.loads(data)
        except (ValueError, UnicodeDecodeError):
            raise WorkBuddyError("WorkBuddy 返回了无效的流式响应") from None
        if not isinstance(event, dict):
            raise WorkBuddyError("WorkBuddy 返回了无效的流式响应")
        if event.get("error"):
            detail = _redact(json.dumps(event["error"], ensure_ascii=False), access_key)
            raise WorkBuddyError(detail or "WorkBuddy 对话失败")
        if isinstance(event.get("usage"), dict):
            usage = event["usage"]
        choices = event.get("choices")
        if choices is not None and not isinstance(choices, list):
            raise WorkBuddyError("WorkBuddy 返回了无效的流式响应")
        for choice in choices or []:
            delta = choice.get("delta") if isinstance(choice, dict) else None
            content = delta.get("content") if isinstance(delta, dict) else None
            if isinstance(content, str):
                parts.append(content)
    raise WorkBuddyError("WorkBuddy 响应中断")


def generate(*, key: KeySpec, prompt: str, model: str, n: int = 1, params: dict | None = None,
             timeout=net_env.DEFAULT_TIMEOUT, on_text_usage=None, **_kwargs) -> list[str]:
    if not key.enabled or key.auth_mode != "key" or not key.access_key.strip():
        raise WorkBuddyError("WorkBuddy 连接不可用")
    spec = next((item for item in key.active_models if item.id == model and item.protocol == PROTOCOL), None)
    if spec is None:
        raise WorkBuddyError("请先从 WorkBuddy 模型目录添加此模型")
    options = params or {}
    images = options.get("reference_images") or []
    if images and "image" not in spec.input_modalities:
        raise WorkBuddyError("当前 WorkBuddy 模型不支持图片输入")
    if options.get("reference_videos") or options.get("reference_audios"):
        raise WorkBuddyError("WorkBuddy 仅支持文本和图片输入")
    content = prompt
    if images:
        urls = [_image_url(str(image)) for image in images]
        if any(not url.startswith("data:") for url in urls):
            raise WorkBuddyError("WorkBuddy 识图仅支持本地图片")
        content = [{"type": "text", "text": prompt}, *[
            {"type": "image_url", "image_url": {"url": url}} for url in urls
        ]]
    payload = {"model": model, "messages": [{"role": "user", "content": content}], "stream": True}
    if options.get("max_tokens") is not None:
        payload["max_tokens"] = int(options["max_tokens"])
    access_key = key.access_key.strip()
    outputs = []
    try:
        for _ in range(max(1, int(n))):
            with requests.post(chat_url(), headers=chat_headers(access_key), json=payload, stream=True,
                               allow_redirects=False, timeout=timeout) as response:
                if not 200 <= response.status_code < 300:
                    status = response.status_code
                    raise WorkBuddyError(response_error(status, response.text, access_key), status=status)
                text, usage = _read_stream(response, access_key)
            if on_text_usage:
                on_text_usage(key, usage)
            outputs.append(text)
    except requests.RequestException:
        raise WorkBuddyError("无法连接 WorkBuddy，或响应已中断") from None
    return outputs
