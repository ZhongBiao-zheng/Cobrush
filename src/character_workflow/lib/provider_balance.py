"""Read-only balance probes for verified provider integrations."""
from __future__ import annotations

import hashlib
import logging
import threading
from datetime import datetime, timezone
from time import monotonic
from urllib.parse import urljoin, urlsplit

from . import data_root, jimeng_cli, jimeng_cli_errors, tuzi_mcp_auth, volcengine_billing
from .callers import zhenzhen_common
from .jimeng_cli_contract import CliError
from .keys import KeySpec


# 键：供应商额度为 (data_root, alias, provider, created_at, base_url, 密钥指纹)；
# New API 站点状态为 (data_root, "new-api-status", origin)。同一 TTL。
_cache: dict[tuple, tuple[float, dict]] = {}
_lock = threading.Lock()
_TTL_SECONDS = 300


_TIMEOUT_SECONDS = 8


class BalanceUnavailable(Exception):
    """上游没给出可用的额度；消息进 detail。"""


def _get_json(url: str, access_key: str | None = None):
    import requests

    headers = {"Authorization": f"Bearer {access_key}"} if access_key else {}
    target = url
    # 最多跟随一次同源路径重定向（如 New API 的 /api/usage/token → /api/usage/token/），
    # 绝不跨源转发 Bearer 密钥。
    for hop in range(2):
        try:
            resp = requests.get(target, headers=headers, timeout=_TIMEOUT_SECONDS, allow_redirects=False)
        except requests.Timeout as error:
            raise TimeoutError from error
        except requests.RequestException as error:
            raise BalanceUnavailable("无法连接供应商") from error
        if hop == 0 and resp.status_code in (301, 302, 307, 308):
            location = resp.headers.get("Location")
            if location:
                next_url = urljoin(target, location)
                if _origin(next_url) == _origin(target) and next_url != target:
                    target = next_url
                    continue
        break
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


def _tokendance(key: KeySpec):
    """GET /portal/api/v1/user/balance → 账户剩余人民币（单位微元，1 元 = 1,000,000 微元）。"""
    body = _get_json(
        f"{_origin(key.base_url or 'https://tokendance.space')}/portal/api/v1/user/balance",
        key.access_key,
    )
    balance_obj = body.get("balance") if isinstance(body, dict) else None
    raw = balance_obj.get("balance") if isinstance(balance_obj, dict) else None
    if not _number(raw):
        raise BalanceUnavailable("额度查询缺少字段")
    return float(raw) / 1_000_000.0, "cny", None


def _number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _site_status(origin: str) -> dict:
    """不带密钥读 /api/status 并按 origin 缓存 5 分钟（quota_per_unit 与货币符号）。"""
    identity = (data_root.resolve_data_root(), "new-api-status", origin)
    with _lock:
        cached = _cache.get(identity)
        if cached and monotonic() - cached[0] < _TTL_SECONDS:
            return cached[1]
    started = monotonic()
    try:
        status = _get_json(f"{origin}/api/status")
    except (BalanceUnavailable, TimeoutError):
        status = None
    data = status.get("data") if isinstance(status, dict) else None
    per_unit = data.get("quota_per_unit") if isinstance(data, dict) else None
    per_unit = per_unit if _number(per_unit) and per_unit > 0 else None
    symbol = data.get("custom_currency_symbol") if isinstance(data, dict) else None
    symbol = str(symbol).strip() if isinstance(symbol, str) and symbol.strip() else None
    meta = {"quota_per_unit": per_unit, "custom_currency_symbol": symbol}
    with _lock:
        _cache[identity] = (started, meta)
    return meta


def _quota_per_unit(origin: str) -> float | None:
    """不带密钥读 /api/status：data.quota_per_unit 是正数才算 New API 站点。按 origin 缓存。"""
    return _site_status(origin)["quota_per_unit"]


def _zhenzhen_wallet(key: KeySpec):
    """贞贞工坊（api.seedance.nz）账户钱包余额：GET /api/usage/wallet/（Bearer API Key）。"""
    origin = _origin(key.base_url or zhenzhen_common.DEFAULT_BASE_URL)
    body = _get_json(f"{origin}/api/usage/wallet/", key.access_key)
    data = body.get("data") if isinstance(body, dict) and body.get("code") is True else None
    if not isinstance(data, dict):
        raise BalanceUnavailable("额度查询缺少字段")
    amount = data.get("amount")
    if not _number(amount):
        raise BalanceUnavailable("额度查询缺少字段")
    display_type = str(data.get("display_type") or "").strip().upper()
    if display_type == "USD":
        unit = "usd"
    elif display_type == "CNY":
        unit = "cny"
    else:
        symbol = _site_status(origin).get("custom_currency_symbol")
        unit = "usd" if symbol == "$" else "cny"
    return float(amount), unit, None


def _new_api(key: KeySpec):
    """New API 站点的令牌额度：先不带密钥认站点，是 New API 才带密钥查 /api/usage/token，
    按 /api/status 的 quota_per_unit 折成美元。不是 New API 的站点不发带密钥的请求。"""
    origin = _origin(key.base_url or "")
    per_unit = _quota_per_unit(origin)
    if per_unit is None:
        return None, None, None
    body = _get_json(f"{origin}/api/usage/token", key.access_key)
    data = body.get("data") if isinstance(body, dict) and body.get("code") is True else None
    if not isinstance(data, dict):
        raise BalanceUnavailable("额度查询缺少字段")
    if data.get("unlimited_quota") is True:
        return None, None, "令牌不限额度"
    available = data.get("total_available")
    if not _number(available):
        raise BalanceUnavailable("额度查询缺少字段")
    return available / per_unit, "usd", None


def _probe(key: KeySpec):
    if key.provider == "pippit_cli":
        from . import pippit_cli
        return pippit_cli.credit_balance(key.access_key), "credits", None
    if key.provider == "jimeng_cli":
        from . import jimeng_edition as editions
        with editions.using(editions.edition_of(key)):
            account, _ = jimeng_cli.query_account(timeout=_TIMEOUT_SECONDS)
            if account is None:
                raise CliError(jimeng_cli_errors.NOT_LOGGED_IN)
        return account["credits"], "credits", account["membership"] or None
    if key.provider == "openrouter" and key.access_key:
        return _openrouter(key)
    if key.provider == "tokendance" and key.access_key:
        return _tokendance(key)
    if key.provider == "seedream" and key.billing_access_key and key.billing_secret_key:
        try:
            return volcengine_billing.query_balance(key.billing_access_key, key.billing_secret_key)
        except volcengine_billing.VolcengineBillingError as error:
            raise BalanceUnavailable(str(error)) from error
    # 自定义地址的中转：Tuzi 登录了 MCP 账号时走 get_account 查账户真实余额，
    # 贞贞工坊走 /api/usage/wallet/ 查账户钱包余额，其余按 New API 查令牌额度；
    # 不是 New API 的不查，显示「—」。
    if key.provider == "custom" and (key.base_url or "").startswith(("http://", "https://")):
        if tuzi_mcp_auth.is_tuzi_url(key.base_url) and tuzi_mcp_auth.has_credentials():
            try:
                return tuzi_mcp_auth.query_account_balance()
            except tuzi_mcp_auth.TuziAuthError as error:
                raise BalanceUnavailable(str(error)) from error
        if key.access_key and zhenzhen_common.is_zhenzhen_gateway(key.base_url):
            return _zhenzhen_wallet(key)
        if key.access_key:
            return _new_api(key)
    return None, None, None


def get_balance(key: KeySpec, *, refresh: bool = False) -> dict:
    # 换密钥、换地址、登录/退出兔子账号或换绑火山余额密钥后立即重新查：身份里带指纹（不存密钥本身）。
    fingerprint = hashlib.sha256((key.access_key or "").encode()).hexdigest()[:16]
    tuzi_fp = tuzi_mcp_auth.credential_fingerprint() if tuzi_mcp_auth.is_tuzi_url(key.base_url) else ""
    billing_fp = volcengine_billing.credential_fingerprint(key.billing_access_key, key.billing_secret_key)
    identity = (data_root.resolve_data_root(), key.alias, key.provider, key.created_at,
                key.base_url or "", fingerprint, tuzi_fp, billing_fp)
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
