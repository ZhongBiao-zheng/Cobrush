"""Read-only balance probes for verified provider integrations."""
from __future__ import annotations

import hashlib
import logging
import threading
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic
from urllib.parse import urlsplit

from . import data_root, jimeng_cli, jimeng_cli_errors
from .jimeng_cli_contract import CliError
from .keys import KeySpec


_cache: dict[tuple[Path, str, str, str, str, str], tuple[float, dict]] = {}
_lock = threading.Lock()
_TTL_SECONDS = 300


_TIMEOUT_SECONDS = 8


class BalanceUnavailable(Exception):
    """上游没给出可用的额度；消息进 detail。"""


def _get_json(url: str, access_key: str | None = None):
    import requests

    headers = {"Authorization": f"Bearer {access_key}"} if access_key else {}
    try:
        resp = requests.get(url, headers=headers, timeout=_TIMEOUT_SECONDS, allow_redirects=False)
    except requests.Timeout as error:
        raise TimeoutError from error
    except requests.RequestException as error:
        raise BalanceUnavailable("无法连接供应商") from error
    if resp.status_code != 200:
        raise BalanceUnavailable(f"额度查询返回 {resp.status_code}")
    try:
        return resp.json()
    except ValueError as error:
        raise BalanceUnavailable("额度查询返回了无法识别的内容") from error


def _origin(base_url: str) -> str:
    parts = urlsplit(base_url)
    return f"{parts.scheme}://{parts.netloc}"


def _openrouter(key: KeySpec):
    """GET /api/v1/credits → 账号剩余美元（refs/balance-probes.md，2026-12-03 核实）。"""
    body = _get_json(f"{_origin(key.base_url or 'https://openrouter.ai')}/api/v1/credits", key.access_key)
    data = body.get("data") if isinstance(body, dict) else None
    try:
        return float(data["total_credits"]) - float(data["total_usage"]), "usd", None
    except (TypeError, KeyError, ValueError) as error:
        raise BalanceUnavailable("额度查询缺少字段") from error


def _new_api(key: KeySpec):
    """New API 站点的令牌额度：/api/usage/token，按 /api/status 的 quota_per_unit 折成美元。"""
    origin = _origin(key.base_url or "")
    body = _get_json(f"{origin}/api/usage/token", key.access_key)
    data = body.get("data") if isinstance(body, dict) and body.get("code") is True else None
    if not isinstance(data, dict):
        raise BalanceUnavailable("额度查询缺少字段")
    if data.get("unlimited_quota") is True:
        return None, None, "令牌不限额度"
    status = _get_json(f"{origin}/api/status")
    per_unit = status.get("data", {}).get("quota_per_unit") if isinstance(status, dict) else None
    available = data.get("total_available")
    if not isinstance(per_unit, (int, float)) or per_unit <= 0 or not isinstance(available, (int, float)):
        raise BalanceUnavailable("额度查询缺少字段")
    return available / per_unit, "usd", None


def _probe(key: KeySpec):
    if key.provider == "jimeng_cli":
        account, _ = jimeng_cli.query_account(timeout=_TIMEOUT_SECONDS)
        if account is None:
            raise CliError(jimeng_cli_errors.NOT_LOGGED_IN)
        return account["credits"], "credits", account["membership"] or None
    if key.provider == "openrouter" and key.access_key:
        return _openrouter(key)
    # 自定义地址的中转按 New API 查令牌额度；不是 New API 的站点（如 OpenAI-HK）回非 200，显示「—」。
    if key.provider == "custom" and key.access_key and (key.base_url or "").startswith(("http://", "https://")):
        return _new_api(key)
    return None, None, None


def get_balance(key: KeySpec, *, refresh: bool = False) -> dict:
    # 换密钥或地址后立即重新查：身份里带密钥指纹（不存密钥本身）和请求地址。
    fingerprint = hashlib.sha256((key.access_key or "").encode()).hexdigest()[:16]
    identity = (data_root.resolve_data_root(), key.alias, key.provider, key.created_at,
                key.base_url or "", fingerprint)
    started = monotonic()
    with _lock:
        for expired in [k for k, (at, _) in _cache.items() if started - at >= _TTL_SECONDS]:
            del _cache[expired]
        if not refresh and identity in _cache:
            return _cache[identity][1]
    try:
        value, unit, detail = _probe(key)
    except CliError as error:
        value, unit, detail = None, None, str(error)
    except TimeoutError:
        value, unit, detail = None, None, "查询供应商额度超时"
    except BalanceUnavailable as error:
        value, unit, detail = None, None, str(error)
    except Exception as error:
        # CLI replies may change independently of this app. Keep raw account data out of logs.
        logging.getLogger(__name__).warning("无法读取 %s 额度（%s）", key.provider, type(error).__name__)
        value, unit, detail = None, None, "无法读取供应商额度"
    result = dict(value=value, unit=unit, detail=detail, at=datetime.now(timezone.utc).isoformat())
    with _lock:
        # A slow background probe must not replace a newer explicit refresh.
        if identity not in _cache or started >= _cache[identity][0]:
            _cache[identity] = (started, result)
    return result
