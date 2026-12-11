"""贞贞工坊（api.seedance.nz）通用上传、轮询与费用解析 helper。

供 zhenzhen_audio.py 与 zhenzhen_video.py 共用：
- 免费素材上传 POST /v1/files/upload（单文件 ≤50 MB，图片/音频/视频通用，返回 24h 公网直链）
- 通用任务轮询 GET /v1/{audio|video}/generations/{task_id}
- 终态实际扣费提取（data.usage / usage，CNY 或 USD 折算）
"""
from __future__ import annotations

import json
import math
import mimetypes
from collections.abc import Callable
from importlib.resources import files
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import requests

from character_workflow.lib import oss_upload, outbound_guard
from character_workflow.lib.callers import task_submission, video_poll

DEFAULT_BASE_URL = "https://api.seedance.nz"
UPLOAD_MAX_MB = 50
_USD_TO_CNY: float = float(
    json.loads(
        files("character_workflow").joinpath("data/generation_prices.json").read_text(encoding="utf-8")
    ).get("GENERATION_USD_TO_CNY", 7.0)
)

_SUCCESS = {"SUCCESS", "SUCCEEDED", "SUCCEED", "COMPLETED", "DONE"}
_FAILURE = {"FAILURE", "FAILED", "FAIL", "ERROR", "CANCELED", "CANCELLED"}


class ZhenzhenError(RuntimeError):
    pass


class ZhenzhenUnconfirmed(ZhenzhenError, task_submission.SubmissionUnconfirmed):
    """提交可能已被上游受理：不重发、不换家。"""


def is_zhenzhen_gateway(base_url: str | None) -> bool:
    host = (urlsplit(str(base_url or "")).hostname or "").lower()
    return host == "seedance.nz" or host.endswith(".seedance.nz")


def api_root(base_url: str | None) -> str:
    raw = str(base_url or "").strip().rstrip("/") or DEFAULT_BASE_URL
    return raw[:-3] if raw.endswith("/v1") else raw


def auth_headers(api_key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {api_key}"}


def json_body(resp: Any) -> dict[str, Any]:
    try:
        payload = resp.json()
    except Exception as exc:  # noqa: BLE001
        raise ZhenzhenError(f"贞贞工坊响应非 JSON: {getattr(resp, 'text', '')[:300]}") from exc
    if not isinstance(payload, dict):
        raise ZhenzhenError(f"贞贞工坊响应结构无效: {str(payload)[:300]}")
    return payload


def error_message(payload: dict[str, Any], status_code: int) -> str:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    err = payload.get("error") or data.get("error")
    if isinstance(err, dict):
        err = err.get("message") or err.get("code")
    msg = (
        data.get("fail_reason")
        or payload.get("fail_reason")
        or err
        or payload.get("message")
        or data.get("message")
    )
    return str(msg or f"贞贞工坊 HTTP {status_code}")[:500]


def extract_task_id(payload: dict[str, Any]) -> str | None:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    for candidate in (
        payload.get("task_id"),
        payload.get("id"),
        data.get("task_id"),
        data.get("id"),
    ):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return None


def extract_usage_cny(payload: dict[str, Any]) -> float | None:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else payload.get("usage")
    if not isinstance(usage, dict):
        return None
    amount = usage.get("amount")
    if isinstance(amount, bool) or not isinstance(amount, (int, float)):
        return None
    val = float(amount)
    if not math.isfinite(val) or val < 0:
        return None
    currency = str(usage.get("currency") or "CNY").upper()
    if currency == "USD":
        val *= _USD_TO_CNY
    return round(val, 6)


def upload_file(path: str | Path, *, base_url: str | None, api_key: str,
                max_mb: int = UPLOAD_MAX_MB) -> str:
    """上传本地文件至贞贞工坊免费中转接口，超 50 MB 时回退到本机 OSS。"""
    file_path = Path(path)
    if not file_path.is_file():
        raise ZhenzhenError(f"找不到本地参考素材：{file_path}")
    size_bytes = file_path.stat().st_size
    if size_bytes > max_mb * 1024 * 1024:
        try:
            return oss_upload.upload_for_url(str(file_path))
        except oss_upload.OssNotConfiguredError as exc:
            raise ZhenzhenError(
                f"素材超过贞贞工坊免费上传上限（{max_mb} MB），且未配置对象存储（OSS）"
            ) from exc
    root = api_root(base_url)
    mime = mimetypes.guess_type(file_path.name.lower())[0] or "application/octet-stream"
    try:
        with file_path.open("rb") as handle:
            resp = requests.post(
                f"{root}/v1/files/upload",
                headers=auth_headers(api_key),
                files={"file": (file_path.name, handle, mime)},
                timeout=(15, 180),
                allow_redirects=False,
            )
    except requests.RequestException as exc:
        raise ZhenzhenError(f"贞贞工坊素材上传失败：{exc}") from exc
    if resp.status_code >= 400:
        try:
            detail = error_message(resp.json(), resp.status_code)
        except Exception:  # noqa: BLE001
            detail = resp.text[:300]
        raise ZhenzhenError(f"贞贞工坊素材上传被拒（HTTP {resp.status_code}）：{detail}")
    payload = json_body(resp)
    url = payload.get("url") or (payload.get("data") or {}).get("url") if isinstance(payload.get("data"), dict) else payload.get("url")
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        raise ZhenzhenError("贞贞工坊素材上传未返回有效直链")
    return url


def ensure_public_url(
    source: str,
    *,
    base_url: str | None,
    api_key: str,
    allowed_exts: set[str] | None = None,
    kind_label: str = "素材",
) -> str:
    raw = str(source).strip()
    if raw.startswith(("http://", "https://")):
        if allowed_exts:
            suffix = Path(urlsplit(raw).path).suffix.lower()
            if suffix and suffix not in allowed_exts:
                raise ZhenzhenError(f"不支持的{kind_label}格式：{suffix}")
        return raw
    if raw.startswith("data:"):
        raise ZhenzhenError(f"贞贞工坊{kind_label}需要公网直链或本地文件，不支持内联 data URI")
    file_path = Path(raw)
    if allowed_exts and file_path.suffix.lower() not in allowed_exts:
        raise ZhenzhenError(f"不支持的{kind_label}格式：{file_path.suffix or '未知'}")
    return upload_file(file_path, base_url=base_url, api_key=api_key)


def submit_generation(
    *,
    base_url: str | None,
    api_key: str,
    endpoint_path: str,
    body: dict[str, Any],
    attempt: int,
    on_submission: Callable[[dict[str, Any]], None] | None,
    noun: str,
) -> str:
    root = api_root(base_url)
    submitted = task_submission.submit_task(
        url=f"{root}{endpoint_path}",
        headers={**auth_headers(api_key), "Content-Type": "application/json"},
        body=body,
        attempt=attempt,
        on_submission=on_submission,
        rejected=ZhenzhenError,
        unconfirmed=ZhenzhenUnconfirmed,
        noun=noun,
        reject_message=error_message,
        timeout=(15, 120),
        allow_redirects=False,
    )
    task_id = extract_task_id(submitted.payload)
    if not task_id:
        raise submitted.unconfirmed(task_submission.MISSING_ID_UNCONFIRMED.format(noun=noun))
    return task_id


def poll_task(
    *,
    base_url: str | None,
    api_key: str,
    endpoint_path: str,
    task_id: str,
    max_polls: int,
    poll_interval: float,
    should_cancel: Callable[[], bool] | None,
) -> dict[str, Any]:
    root = api_root(base_url)
    url = f"{root}{endpoint_path}/{quote(task_id, safe='')}"
    for resp in video_poll.poll_responses(
        url=url,
        headers=auth_headers(api_key),
        timeout=60,
        max_polls=max_polls,
        poll_interval=poll_interval,
        task_ref=task_id,
        error_cls=ZhenzhenError,
        should_cancel=should_cancel,
    ):
        payload = json_body(resp)
        if not resp.ok:
            raise ZhenzhenError(video_poll.with_task_ref(error_message(payload, resp.status_code), task_id))
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        status = str(data.get("status") or payload.get("status") or "").upper()
        if status in _FAILURE:
            raise ZhenzhenError(video_poll.with_task_ref(error_message(payload, 200), task_id))
        if status in _SUCCESS:
            return payload
    raise ZhenzhenError(f"贞贞工坊任务轮询超时: {task_id}")


def download_bytes(url: str, *, base_url: str | None, max_mb: int = 256,
                   response_headers: dict[str, str] | None = None) -> bytes:
    trusted = outbound_guard.origin(urlsplit(api_root(base_url)))
    try:
        return outbound_guard.fetch(
            url,
            trusted=trusted,
            max_bytes=max_mb * 1024 * 1024,
            **({"response_headers": response_headers} if response_headers is not None else {}),
        )
    except (requests.RequestException, outbound_guard.OutboundError) as exc:
        raise ZhenzhenError(f"下载贞贞工坊产物失败（源地址 {url}）：{exc}") from exc
