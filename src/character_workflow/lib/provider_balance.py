"""Read-only balance probes for verified provider integrations."""
from __future__ import annotations

import hashlib
import logging
import math
import threading
from datetime import datetime, timedelta, timezone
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


def _request_json(method: str, url: str, access_key: str | None = None, *, json_body: dict | None = None):
    import requests

    headers = {"Authorization": f"Bearer {access_key}"} if access_key else {}
    target = url
    # 最多跟随一次同源路径重定向（如 New API 的 /api/usage/token → /api/usage/token/），
    # 绝不跨源转发 Bearer 密钥。
    for hop in range(2):
        try:
            resp = requests.request(
                method, target, headers=headers, json=json_body,
                timeout=_TIMEOUT_SECONDS, allow_redirects=False,
            )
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


def _get_json(url: str, access_key: str | None = None):
    return _request_json("GET", url, access_key)


def _post_json(url: str, json_body: dict, access_key: str | None = None):
    return _request_json("POST", url, access_key, json_body=json_body)


def _origin(base_url: str) -> str:
    parts = urlsplit(base_url)
    return f"{parts.scheme}://{parts.netloc}"


def _host(base_url: str | None) -> str:
    try:
        parsed = urlsplit(base_url or "")
        return (parsed.hostname or "").lower() if parsed.scheme else ""
    except ValueError:
        return ""


def _domain(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def _parse_float(value) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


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


def _evolink(key: KeySpec):
    """EvoLink（api.evolink.ai）积分余额：GET /v1/credits（Bearer API Key，2026-12-12 实测）。"""
    origin = _origin(key.base_url or "https://api.evolink.ai")
    body = _get_json(f"{origin}/v1/credits", key.access_key)
    data = body.get("data") if isinstance(body, dict) and body.get("success") is not False else None
    user = data.get("user") if isinstance(data, dict) else None
    remaining = _parse_float(user.get("remaining_credits")) if isinstance(user, dict) else None
    if remaining is None:
        raise BalanceUnavailable("额度查询缺少字段")
    detail = None
    token = data.get("token") if isinstance(data, dict) else None
    if isinstance(token, dict) and token.get("unlimited_credits") is False:
        tok_rem = _parse_float(token.get("remaining_credits"))
        if tok_rem is not None and tok_rem < remaining:
            detail = f"当前令牌剩余 {round(tok_rem, 2):g} 积分"
    return round(remaining, 2), "credits", detail


def _deepseek(key: KeySpec):
    """DeepSeek（api.deepseek.com）账户余额：GET /user/balance（官方文档）。"""
    origin = _origin(key.base_url or "https://api.deepseek.com")
    body = _get_json(f"{origin}/user/balance", key.access_key)
    infos = body.get("balance_infos") if isinstance(body, dict) else None
    if not isinstance(infos, list) or not infos:
        raise BalanceUnavailable("额度查询缺少字段")
    chosen = next(
        (row for row in infos if isinstance(row, dict) and str(row.get("currency") or "").upper() == "CNY"),
        next((row for row in infos if isinstance(row, dict)), None),
    )
    amount = _parse_float(chosen.get("total_balance")) if isinstance(chosen, dict) else None
    if amount is None:
        raise BalanceUnavailable("额度查询缺少字段")
    currency = str(chosen.get("currency") or "CNY").strip().upper()
    return amount, ("usd" if currency == "USD" else "cny"), None


def _kimi(key: KeySpec, *, host: str):
    """Kimi / Moonshot（api.moonshot.cn / .ai）余额：GET /v1/users/me/balance（官方文档）。"""
    origin = _origin(key.base_url or "https://api.moonshot.cn")
    body = _get_json(f"{origin}/v1/users/me/balance", key.access_key)
    data = body.get("data") if isinstance(body, dict) else None
    amount = _parse_float(data.get("available_balance")) if isinstance(data, dict) else None
    if amount is None:
        raise BalanceUnavailable("额度查询缺少字段")
    unit = "usd" if _domain(host, "moonshot.ai") else "cny"
    return amount, unit, None


def _siliconflow(key: KeySpec, *, host: str):
    """硅基流动（api.siliconflow.cn / .com）账户余额：GET /v1/user/info（官方文档）。"""
    origin = _origin(key.base_url or "https://api.siliconflow.cn")
    body = _get_json(f"{origin}/v1/user/info", key.access_key)
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, dict):
        raise BalanceUnavailable("额度查询缺少字段")
    amount = _parse_float(data.get("totalBalance"))
    if amount is None:
        amount = _parse_float(data.get("balance"))
    if amount is None:
        raise BalanceUnavailable("额度查询缺少字段")
    unit = "usd" if _domain(host, "siliconflow.com") else "cny"
    return amount, unit, None


def _runninghub(key: KeySpec):
    """RunningHub（runninghub.ai / .cn）RH 币余额：POST /uc/openapi/accountStatus（OpenAPI 文档）。"""
    origin = _origin(key.base_url or "https://www.runninghub.ai")
    body = _post_json(f"{origin}/uc/openapi/accountStatus", {"apikey": key.access_key}, key.access_key)
    if not isinstance(body, dict):
        raise BalanceUnavailable("额度查询缺少字段")
    code = body.get("code")
    if code not in (0, None):
        raise BalanceUnavailable(str(body.get("msg") or f"额度查询失败（code={code}）"))
    data = body.get("data") if isinstance(body.get("data"), dict) else None
    coins = _parse_float(data.get("remainCoins")) if isinstance(data, dict) else None
    if coins is None:
        raise BalanceUnavailable("额度查询缺少字段")
    return coins, "credits", None


def _302ai(key: KeySpec):
    """302.AI（api.302.ai）余额：GET /dashboard/balance（1 PTC = 1 USD，需开启余额查询权限）。"""
    origin = _origin(key.base_url or "https://api.302.ai")
    try:
        body = _get_json(f"{origin}/dashboard/balance", key.access_key)
    except BalanceUnavailable as error:
        if "403" in str(error):
            return None, None, "需在 302.AI 控制台开启余额查询权限"
        raise
    data = body.get("data") if isinstance(body, dict) else None
    amount = _parse_float(data.get("balance")) if isinstance(data, dict) else None
    if amount is None:
        err = body.get("error") if isinstance(body, dict) else None
        if isinstance(err, dict) and err.get("message"):
            return None, None, str(err["message"])
        raise BalanceUnavailable("额度查询缺少字段")
    return amount, "usd", None


def _ppio(key: KeySpec):
    """派欧云（api.ppio.com）账户余额：GET /openapi/v1/billing/balance/detail（1/10000 元）。"""
    origin = _origin(key.base_url or "https://api.ppio.com")
    body = _get_json(f"{origin}/openapi/v1/billing/balance/detail", key.access_key)
    if not isinstance(body, dict):
        raise BalanceUnavailable("额度查询缺少字段")
    raw = _parse_float(body.get("availableBalance"))
    if raw is None:
        raise BalanceUnavailable("额度查询缺少字段")
    return raw / 10_000.0, "cny", None


def _openai_hk(key: KeySpec):
    """OpenAI-HK（api.openai-hk.com）余额：GET /v1/dashboard/billing/subscription + /usage。

    默认账号未开余额查询时会返回 error=113；此时静默给出提示而不报故障。
    """
    origin = _origin(key.base_url or "https://api.openai-hk.com")
    body = _get_json(f"{origin}/v1/dashboard/billing/subscription", key.access_key)
    if not isinstance(body, dict):
        raise BalanceUnavailable("额度查询缺少字段")
    if body.get("error") == 113:
        return None, None, "需联系 OpenAI-HK 管理员开启余额查询"
    if body.get("error"):
        raise BalanceUnavailable(str(body.get("error_des") or "额度查询失败"))
    direct = _parse_float(body.get("remaining"))
    if direct is not None:
        return direct, "usd", None
    limit = _parse_float(body.get("hard_limit_usd"))
    if limit is None:
        raise BalanceUnavailable("额度查询缺少字段")
    end_date = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%d")
    usage = _get_json(f"{origin}/v1/dashboard/billing/usage?start_date=2020-01-01&end_date={end_date}", key.access_key)
    used_cents = _parse_float(usage.get("total_usage")) if isinstance(usage, dict) else None
    if used_cents is None:
        raise BalanceUnavailable("额度查询缺少字段")
    return max(0.0, limit - used_cents / 100.0), "usd", None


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
    if key.provider == "evolink" and key.access_key:
        return _evolink(key)
    if key.provider == "seedream" and key.billing_access_key and key.billing_secret_key:
        try:
            return volcengine_billing.query_balance(key.billing_access_key, key.billing_secret_key)
        except volcengine_billing.VolcengineBillingError as error:
            raise BalanceUnavailable(str(error)) from error
    # 自定义地址的供应商：按已验证域名走对应官方余额接口，其余按 New API 查令牌额度；
    # 绝不向未识别站点发送带密钥请求，不支持的显示「—」。
    if key.provider == "custom" and (key.base_url or "").startswith(("http://", "https://")):
        if tuzi_mcp_auth.is_tuzi_url(key.base_url) and tuzi_mcp_auth.has_credentials():
            try:
                return tuzi_mcp_auth.query_account_balance()
            except tuzi_mcp_auth.TuziAuthError as error:
                raise BalanceUnavailable(str(error)) from error
        if not key.access_key:
            return None, None, None
        host = _host(key.base_url)
        if zhenzhen_common.is_zhenzhen_gateway(key.base_url):
            return _zhenzhen_wallet(key)
        if _domain(host, "evolink.ai"):
            return _evolink(key)
        if _domain(host, "deepseek.com"):
            return _deepseek(key)
        if _domain(host, "moonshot.cn") or _domain(host, "moonshot.ai"):
            return _kimi(key, host=host)
        if _domain(host, "siliconflow.cn") or _domain(host, "siliconflow.com"):
            return _siliconflow(key, host=host)
        if _domain(host, "runninghub.ai") or _domain(host, "runninghub.cn"):
            return _runninghub(key)
        if _domain(host, "302.ai"):
            return _302ai(key)
        if _domain(host, "ppio.com"):
            return _ppio(key)
        if _domain(host, "openai-hk.com"):
            return _openai_hk(key)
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


# 每个可执行预置（providerPresets.ts 中 executable !== false）的余额与计价登记表。
# 新增可执行供应商时必须同步核查余额 API 与价目表并登记于此，由 tests/test_architecture_guards.py 守卫。
PROVIDER_BILLING_AUDIT: dict[str, dict[str, str]] = {
    "runninghub": {"balance": "supported", "pricing": "upstream_unsupported",
                   "note": "POST /uc/openapi/accountStatus 查 RH 币；上游未提供公开统一模型价目 API"},
    "runninghub-cn": {"balance": "supported", "pricing": "upstream_unsupported",
                      "note": "POST /uc/openapi/accountStatus 查 RH 币；上游未提供公开统一模型价目 API"},
    "modelscope": {"balance": "upstream_unsupported", "pricing": "upstream_unsupported",
                   "note": "魔搭无通用 API Key 现金余额与统一模型价目接口"},
    "modelscope-global": {"balance": "upstream_unsupported", "pricing": "upstream_unsupported",
                          "note": "ModelScope Global 无通用 API Key 现金余额与统一模型价目接口"},
    "agnes": {"balance": "upstream_unsupported", "pricing": "static_table",
              "note": "Agnes 无公开余额 API；图片试用与视频 2.5 按秒价在 generation_prices.json"},
    "doubao-speech": {"balance": "upstream_unsupported", "pricing": "upstream_unsupported",
                      "note": "豆包语音 AppID/Token 鉴权无独立余额与公开价目接口"},
    "ollama": {"balance": "not_applicable", "pricing": "local_free", "note": "本机推理免费"},
    "comfyui": {"balance": "not_applicable", "pricing": "local_free", "note": "本机工作流免费"},
    "openai": {"balance": "upstream_unsupported", "pricing": "static_table",
               "note": "OpenAI 推理 Key 无余额接口；官方文本模型单价在 generation_prices.json"},
    "anthropic": {"balance": "upstream_unsupported", "pricing": "static_table",
                  "note": "Anthropic 推理 Key 无余额接口；官方文本模型单价在 generation_prices.json"},
    "gemini": {"balance": "upstream_unsupported", "pricing": "static_table",
               "note": "Google AI Studio Key 无余额接口；图片/视频/文本官价在 generation_prices.json"},
    "deepseek": {"balance": "supported", "pricing": "static_table",
                 "note": "GET /user/balance 查余额；官方 V4 文本单价在 generation_prices.json"},
    "kimi": {"balance": "supported", "pricing": "static_table",
             "note": "GET /v1/users/me/balance 查余额；官方 K2 文本单价在 generation_prices.json"},
    "zhipu": {"balance": "upstream_unsupported", "pricing": "static_table",
              "note": "智谱推理 Key 无公开现金余额接口；官方 GLM 文本单价在 generation_prices.json"},
    "qwen": {"balance": "upstream_unsupported", "pricing": "static_table",
             "note": "百炼推理 Key 无余额接口（需阿里云 RAM BSS）；HappyHorse 按秒价在 generation_prices.json"},
    "dashscope-intl": {"balance": "upstream_unsupported", "pricing": "static_table",
                       "note": "百炼新加坡站推理 Key 无余额接口；支持手动填价"},
    "siliconflow": {"balance": "supported", "pricing": "upstream_unsupported",
                    "note": "GET /v1/user/info 查 totalBalance；上游无公开免鉴权价目 JSON"},
    "seedream": {"balance": "supported", "pricing": "static_table",
                 "note": "火山引擎 IAM AK/SK 走 QueryBalanceAcct 查余额；图片/视频/音频/文本官价在 generation_prices.json"},
    "minimax": {"balance": "upstream_unsupported", "pricing": "upstream_unsupported",
                "note": "MiniMax 推理 Key 无公开现金余额与免鉴权价目 API"},
    "xai": {"balance": "upstream_unsupported", "pricing": "static_table",
            "note": "xAI 余额需单独 Management Key；图片/视频官价在 generation_prices.json"},
    "hunyuan": {"balance": "upstream_unsupported", "pricing": "upstream_unsupported",
                "note": "腾讯混元 TokenHub 推理 Key 无余额与免鉴权价目 API"},
    "tokendance": {"balance": "supported", "pricing": "synced",
                   "note": "GET /portal/api/v1/user/balance 查微元余额；tokendance_prices 同步模型价格"},
    "openrouter": {"balance": "supported", "pricing": "synced",
                   "note": "GET /api/v1/credits 查余额；openrouter_prices 同步文本/图片/视频价格"},
    "evolink": {"balance": "supported", "pricing": "synced",
                "note": "GET /v1/credits 查积分；evolink_prices 同步 /v1/catalog/pricing-rules 人民币价"},
    "tuzi": {"balance": "supported", "pricing": "synced",
             "note": "MCP OAuth 查真实余额（回退 New API 令牌额度）；tuzi_prices 同步表达式与分组价"},
    "openai-hk": {"balance": "supported", "pricing": "synced",
                  "note": "GET /v1/dashboard/billing/subscription（默认需联系管理员开启）；openai_hk_prices 同步价目"},
    "zhenzhen": {"balance": "supported", "pricing": "synced",
                 "note": "GET /api/usage/wallet/ 查钱包余额；zhenzhen_prices 同步 /api/pricing 实测与文本价"},
    "dmxapi": {"balance": "supported", "pricing": "upstream_unsupported",
               "note": "New API 站点走 /api/usage/token 查令牌额度；站内价目走手动单价"},
    "302ai": {"balance": "supported", "pricing": "upstream_unsupported",
              "note": "GET /dashboard/balance 查 PTC 美元余额（需在控制台开启余额权限）；无公开免鉴权价目 JSON"},
    "together": {"balance": "upstream_unsupported", "pricing": "upstream_unsupported",
                 "note": "Together AI 推理 Key 无直接余额与统一人民币价目接口"},
    "ppio": {"balance": "supported", "pricing": "upstream_unsupported",
             "note": "GET /openapi/v1/billing/balance/detail 查 1/10000 元余额；无公开免鉴权价目 JSON"},
    "giteeai": {"balance": "upstream_unsupported", "pricing": "upstream_unsupported",
                "note": "模力方舟推理 Key 无公开余额与免鉴权价目接口"},
    "jimeng_cli": {"balance": "supported", "pricing": "credit_quoted",
                   "note": "CLI query_account 查积分；生成按积分实时报价，不按人民币未计价标红"},
    "agy_cli": {"balance": "not_applicable", "pricing": "subscription_free", "note": "本机订阅 CLI 免费"},
    "pippit_cli": {"balance": "supported", "pricing": "credit_quoted",
                   "note": "CLI credit_balance 查积分；生成按积分实时报价"},
    "dreamina-intl": {"balance": "supported", "pricing": "credit_quoted",
                      "note": "Dreamina 海外 CLI 走 query_account 查积分；按积分实时报价"},
    "workbuddy-key": {"balance": "not_applicable", "pricing": "subscription_free", "note": "订阅额度免费"},
    "chatgpt": {"balance": "not_applicable", "pricing": "subscription_free", "note": "ChatGPT 订阅免费"},
    "custom": {"balance": "supported", "pricing": "upstream_unsupported",
               "note": "通用自定义地址先免鉴权识别 New API 再查 /api/usage/token；价格走手动单价"},
    "atelier": {"balance": "not_applicable", "pricing": "delegated", "note": "局域网团队网关由主机结算与定价"},
}
