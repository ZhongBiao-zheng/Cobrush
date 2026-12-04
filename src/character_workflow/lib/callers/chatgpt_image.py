"""ChatGPT subscription images, using the local Codex login and JSON edits."""
from __future__ import annotations

from functools import lru_cache
import http.client
import logging
from pathlib import Path
import platform
import re
import socket
import subprocess
import time
from uuid import uuid4

import requests
from urllib3 import exceptions as urllib3_exceptions

from character_workflow.lib import chatgpt_auth, keys, net_env
from character_workflow.lib.callers import openai_image
from character_workflow.lib.callers.connect_failure import (
    initial_handshake_eof,
    never_sent,
    tls_failure_details,
    transport_causes,
)

_log = logging.getLogger(__name__)

BASE_URL = "https://chatgpt.com/backend-api/codex"
FORBIDDEN = "ChatGPT 拒绝了这次出图：套餐或工作区可能不支持出图"
# Verified with subscription generation on 2026-12-04. Desktop launchers may lack CLI PATH.
DEFAULT_CODEX_VERSION = "0.166.0"


@lru_cache(maxsize=1)
def _codex_version() -> str:
    try:
        result = subprocess.run(["codex", "--version"], capture_output=True, text=True,
                                timeout=5, check=True)
        match = re.search(r"\d+\.\d+\.\d+", result.stdout)
        if match:
            return match.group()
    except (OSError, subprocess.SubprocessError):
        pass
    return DEFAULT_CODEX_VERSION


def _headers(credentials: chatgpt_auth.Credentials) -> dict[str, str]:
    version = _codex_version()
    return {
        "Authorization": f"Bearer {credentials.access_token}",
        "chatgpt-account-id": credentials.account_id,
        "originator": "codex_cli_rs", "version": version,
        "User-Agent": f"codex_cli_rs/{version} ({platform.system()}; {platform.machine()})",
        "OpenAI-Beta": "responses=experimental", "Accept": "application/json",
        "Content-Type": "application/json",
        "x-codex-imagegen-request-id": str(uuid4()), "x-codex-image-turn-id": str(uuid4()),
    }


def _retry_pause(attempt: int) -> None:
    """退避重试的等待（测试只替换它，不碰全局 time.sleep）。"""
    time.sleep(1 + attempt)


def _safe_network_summary(error: requests.RequestException) -> str:
    """返回不含请求体、响应体或凭据的网络故障类型摘要，供排障日志与技术详情展示。"""
    tls = tls_failure_details(error)
    if tls is not None:
        phase, version = tls
        return f"SSLError stage={phase} tls={version or 'unknown'}"
    if isinstance(error, requests.exceptions.ProxyError):
        return "ProxyError 连接代理失败" if never_sent(error) else "ProxyError 代理隧道异常"
    if isinstance(error, requests.exceptions.ConnectTimeout):
        return "ConnectTimeout"
    if isinstance(error, requests.exceptions.ReadTimeout):
        return "ReadTimeout"
    if isinstance(error, requests.exceptions.Timeout):
        return type(error).__name__
    for cause in transport_causes(error):
        if isinstance(cause, (urllib3_exceptions.NameResolutionError, socket.gaierror)):
            return "ConnectionError DNS 解析失败"
        if isinstance(cause, ConnectionRefusedError):
            return "ConnectionError ConnectionRefused"
        if isinstance(cause, http.client.RemoteDisconnected):
            return "ConnectionError RemoteDisconnected"
        if isinstance(cause, ConnectionResetError):
            return "ConnectionError ConnectionReset"
    return type(error).__name__


def _post_with_tls_retry(url: str, *, job_id: str | None = None, **kwargs) -> requests.Response:
    """发 POST 并在握手阶段遇到 SSLEOFError 时补重试一次（与 openai_image 保持一致）。"""
    try:
        return requests.post(url, **kwargs)
    except requests.RequestException as error:
        details = tls_failure_details(error)
        if details is None:
            raise
        phase, version = details
        retry = isinstance(error, requests.exceptions.SSLError) and initial_handshake_eof(error)
        job = f" job={job_id}" if job_id else ""
        prefix = f"ChatGPT 图片 POST TLS [{uuid4().hex[:12]}]{job} stage={phase} tls={version or 'unknown'}"

        def report(outcome: str) -> None:
            _log.warning("%s retry=%d result=%s", prefix, int(retry), outcome)

        report("pending" if retry else "not_retried")
        if not retry:
            raise

    try:
        response = requests.post(url, **kwargs)
    except requests.RequestException as second:
        phase, version = tls_failure_details(second) or ("unknown", None)
        report(f"{type(second).__name__} retry_stage={phase} retry_tls={version or 'unknown'}")
        raise
    report(f"HTTP_{response.status_code}")
    return response


def _post(url: str, payload: dict, timeout, *, job_id: str | None = None) -> dict:
    credentials = chatgpt_auth.get_credentials()
    auth_recovered = False
    for attempt in range(3):
        try:
            while True:
                response = _post_with_tls_retry(
                    url, job_id=job_id, json=payload, headers=_headers(credentials),
                    timeout=timeout, allow_redirects=False,
                )
                if response.status_code != 401:
                    break
                if auth_recovered:
                    raise chatgpt_auth.ChatGPTAuthError(chatgpt_auth.LOGIN_EXPIRED) from RuntimeError(
                        "HTTP 401")
                auth_recovered = True
                try:
                    credentials = chatgpt_auth.get_credentials(
                        rejected_access_token=credentials.access_token)
                except chatgpt_auth.ChatGPTAuthError:
                    raise chatgpt_auth.ChatGPTAuthError(chatgpt_auth.LOGIN_EXPIRED) from RuntimeError(
                        "HTTP 401")
            if response.status_code == 403:
                raise openai_image.OpenAIImageError(FORBIDDEN) from RuntimeError("HTTP 403")
            if response.status_code >= 300:
                if openai_image._is_retryable(response.status_code, response.text) and attempt < 2:
                    _retry_pause(attempt)
                    continue
                # Do not persist upstream bodies that could echo credentials or reference images.
                raise openai_image.OpenAIImageError(f"ChatGPT 出图失败（HTTP {response.status_code}）")
            try:
                result = response.json()
                if not isinstance(result, dict):
                    raise ValueError
                return result
            except ValueError:
                raise openai_image.OpenAIImageError("ChatGPT 出图响应非 JSON") from None
        except requests.RequestException as error:
            if not openai_image._is_pre_flight_failure(error) or attempt >= 2:
                summary = _safe_network_summary(error)
                _log.warning("ChatGPT 出图网络请求失败: %s", summary)
                # Preserve only safe pre-flight classification, never request/response secrets.
                cause = (requests.ConnectTimeout("connection failed")
                         if openai_image._is_pre_flight_failure(error) else None)
                raise openai_image.OpenAIImageError(
                    f"ChatGPT 出图网络请求失败（{summary}），请检查网络或代理设置"
                ) from cause
            _retry_pause(attempt)
    raise openai_image.OpenAIImageError("ChatGPT 出图重试失败")


def test_connection(*, timeout: tuple[float, float] = (10.0, 15.0)) -> dict:
    """只读连通性测试：验证本机 Codex 登录、token 刷新及到 ChatGPT 后端的网络与代理通路。"""
    started = time.perf_counter()
    status = chatgpt_auth.get_auth_status()
    if not status["available"]:
        return {
            "ok": False, "available": False, "email": None, "plan": None,
            "latency_ms": None, "error": chatgpt_auth.LOGIN_REQUIRED, "detail": None,
        }
    try:
        credentials = chatgpt_auth.get_credentials()
    except chatgpt_auth.ChatGPTAuthError as error:
        return {
            "ok": False, "available": True, "email": status["email"], "plan": status["plan"],
            "latency_ms": None, "error": str(error), "detail": None,
        }
    version = _codex_version()
    url = f"{BASE_URL}/models?client_version={version}"
    auth_recovered = False
    while True:
        try:
            response = requests.get(url, headers=_headers(credentials), timeout=timeout,
                                    allow_redirects=False)
        except requests.RequestException as error:
            summary = _safe_network_summary(error)
            _log.warning("ChatGPT 订阅测试连接失败: %s", summary)
            return {
                "ok": False, "available": True, "email": status["email"], "plan": status["plan"],
                "latency_ms": None, "error": "无法连接 ChatGPT，请检查网络或代理设置",
                "detail": summary,
            }
        if response.status_code == 401 and not auth_recovered:
            auth_recovered = True
            try:
                credentials = chatgpt_auth.get_credentials(
                    rejected_access_token=credentials.access_token)
            except chatgpt_auth.ChatGPTAuthError as error:
                return {
                    "ok": False, "available": True, "email": status["email"],
                    "plan": status["plan"], "latency_ms": None, "error": str(error),
                    "detail": "HTTP 401",
                }
            continue
        break
    latency_ms = max(1, round((time.perf_counter() - started) * 1000))
    latest = chatgpt_auth.get_auth_status()
    if response.status_code == 200:
        return {
            "ok": True, "available": True, "email": latest["email"], "plan": latest["plan"],
            "latency_ms": latency_ms, "error": None, "detail": None,
        }
    if response.status_code == 401:
        return {
            "ok": False, "available": True, "email": latest["email"], "plan": latest["plan"],
            "latency_ms": latency_ms, "error": chatgpt_auth.LOGIN_EXPIRED, "detail": "HTTP 401",
        }
    if response.status_code == 403:
        return {
            "ok": False, "available": True, "email": latest["email"], "plan": latest["plan"],
            "latency_ms": latency_ms,
            "error": "ChatGPT 拒绝访问（HTTP 403）：当前账号或套餐可能不可用",
            "detail": "HTTP 403",
        }
    return {
        "ok": False, "available": True, "email": latest["email"], "plan": latest["plan"],
        "latency_ms": latency_ms,
        "error": f"ChatGPT 服务异常（HTTP {response.status_code}）",
        "detail": f"HTTP {response.status_code}",
    }


def render(*, prompt: str, model: str, alias: str, output_dir: Path | str,
           n: int = 1, timeout=net_env.DEFAULT_TIMEOUT, **kwargs) -> list[str]:
    key = keys.find_by_alias(alias)
    if key is None or key.provider != "chatgpt":
        raise ValueError("需要 ChatGPT 订阅供应商")
    if model != "gpt-image-2":
        raise ValueError("ChatGPT 订阅仅支持 GPT Image")
    if n != 1:
        raise ValueError("ChatGPT 订阅每次生成 1 张图片")
    params = kwargs.get("params") or {}
    if params.get("image_edit") or params.get("layer_decomposition"):
        raise ValueError("ChatGPT 订阅尚未开放此编辑操作")
    payload = {"model": model, "prompt": prompt, "n": 1}
    refs = openai_image._collect_ref_paths(kwargs, "chatgpt", model)
    if len(refs) > 1:
        raise ValueError("ChatGPT 订阅每次支持 1 张参考图")
    mask = kwargs.get("mask_image") or (kwargs.get("params") or {}).get("mask_image")
    if mask:
        raise ValueError("ChatGPT 订阅尚未开放蒙版编辑")
    if kwargs.get("markup_image") or params.get("markup_image"):
        raise ValueError("ChatGPT 订阅尚未开放标注层编辑")
    if refs:
        payload["images"] = [{"image_url": openai_image._image_data_url(p)} for p in refs]
    # size/quality/background remain absent until real-account probes establish support.
    endpoint = "/images/edits" if refs else "/images/generations"
    result = _post(BASE_URL + endpoint, payload, timeout, job_id=kwargs.get("job_id"))
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    return openai_image._write_outputs(result, directory)
