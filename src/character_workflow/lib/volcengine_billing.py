"""Volcengine Billing read-only balance lookup (`QueryBalanceAcct`, HMAC-SHA256 V4)."""
from __future__ import annotations

import hashlib
import hmac
from datetime import datetime, timezone
from urllib.parse import quote

import requests

BILLING_HOST = "billing.volcengineapi.com"
_REGION = "cn-beijing"
_SERVICE = "billing"
_API_VERSION = "2022-01-01"
_ACTION = "QueryBalanceAcct"
_SIGNED_HEADERS = "host;x-content-sha256;x-date"
_TIMEOUT_SECONDS = 8.0


class VolcengineBillingError(RuntimeError):
    """Volcengine billing query failed with a user-facing Chinese reason."""


def credential_fingerprint(access_key_id: str | None, secret_access_key: str | None) -> str:
    if not access_key_id or not secret_access_key:
        return ""
    raw = f"{access_key_id}\x00{secret_access_key}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def access_key_hint(access_key_id: str | None) -> str | None:
    value = (access_key_id or "").strip()
    if not value:
        return None
    return f"{value[:4]}…{value[-4:]}" if len(value) > 10 else "已绑定"


def signed_balance_request(
    access_key_id: str,
    secret_access_key: str,
    *,
    host: str = BILLING_HOST,
    scheme: str = "https",
    now: datetime | None = None,
) -> tuple[str, dict[str, str]]:
    """Sign a read-only GET `QueryBalanceAcct` request with Volcengine V4 HMAC-SHA256."""
    x_date = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    date = x_date[:8]
    safe = "-_.~"
    query = "&".join(
        f"{quote(name, safe=safe)}={quote(value, safe=safe)}"
        for name, value in sorted({"Action": _ACTION, "Version": _API_VERSION}.items())
    )
    payload_hash = hashlib.sha256(b"").hexdigest()
    canonical_headers = f"host:{host}\nx-content-sha256:{payload_hash}\nx-date:{x_date}\n"
    canonical_request = "\n".join(["GET", "/", query, canonical_headers, _SIGNED_HEADERS, payload_hash])
    scope = f"{date}/{_REGION}/{_SERVICE}/request"
    string_to_sign = "\n".join([
        "HMAC-SHA256",
        x_date,
        scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])
    signing_key = secret_access_key.encode("utf-8")
    for part in (date, _REGION, _SERVICE, "request"):
        signing_key = hmac.new(signing_key, part.encode("utf-8"), hashlib.sha256).digest()
    signature = hmac.new(signing_key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    headers = {
        "Host": host,
        "X-Date": x_date,
        "X-Content-Sha256": payload_hash,
        "Authorization": (
            f"HMAC-SHA256 Credential={access_key_id}/{scope}, "
            f"SignedHeaders={_SIGNED_HEADERS}, Signature={signature}"
        ),
    }
    return f"{scheme}://{host}/?{query}", headers


def _error_message(payload: object, status_code: int) -> str:
    meta = payload.get("ResponseMetadata") if isinstance(payload, dict) else None
    err = meta.get("Error") if isinstance(meta, dict) else None
    code = str(err.get("Code") or "").strip() if isinstance(err, dict) else ""
    message = str(err.get("Message") or "").strip() if isinstance(err, dict) else ""
    low = f"{code} {message}".lower()
    if any(marker in low for marker in ("invalidaccesskey", "signaturedoesnotmatch", "authfailure", "invalidcredential")):
        return "火山 IAM 密钥无效，请检查 Access Key ID 与 Secret Access Key"
    if any(marker in low for marker in ("accessdenied", "unauthorized", "nopermission", "forbidden")) or status_code == 403:
        return "当前 IAM 密钥缺少 billing:QueryBalanceAcct 权限"
    if code:
        return f"火山余额查询失败（{code}）"
    return f"火山余额查询返回 {status_code}"


def query_balance(
    access_key_id: str,
    secret_access_key: str,
    *,
    host: str = BILLING_HOST,
    scheme: str = "https",
    timeout: float = _TIMEOUT_SECONDS,
) -> tuple[float, str, str | None]:
    """Return `(available_balance, unit, detail)` from Volcengine Billing `QueryBalanceAcct`."""
    ak = (access_key_id or "").strip()
    sk = (secret_access_key or "").strip()
    if not ak or not sk:
        raise VolcengineBillingError("请填写 Access Key ID 与 Secret Access Key")
    url, headers = signed_balance_request(ak, sk, host=host, scheme=scheme)
    try:
        resp = requests.get(url, headers=headers, timeout=timeout, allow_redirects=False)
    except requests.Timeout as exc:
        raise TimeoutError from exc
    except requests.RequestException as exc:
        raise VolcengineBillingError("无法连接火山费用中心") from exc
    try:
        body = resp.json()
    except ValueError as exc:
        if resp.status_code != 200:
            raise VolcengineBillingError(f"火山余额查询返回 {resp.status_code}") from exc
        raise VolcengineBillingError("火山余额查询返回了无法识别的内容") from exc
    if resp.status_code != 200:
        raise VolcengineBillingError(_error_message(body, resp.status_code))
    if isinstance(body, dict):
        meta = body.get("ResponseMetadata")
        if isinstance(meta, dict) and isinstance(meta.get("Error"), dict):
            raise VolcengineBillingError(_error_message(body, resp.status_code))
    result = body.get("Result") if isinstance(body, dict) else None
    if not isinstance(result, dict) or result.get("AvailableBalance") is None:
        raise VolcengineBillingError("火山余额查询缺少可用余额字段")
    try:
        amount = float(result["AvailableBalance"])
    except (TypeError, ValueError) as exc:
        raise VolcengineBillingError("火山余额数值格式无效") from exc
    currency = str(result.get("Currency") or "CNY").strip().upper()
    unit = "usd" if currency == "USD" else "cny"
    return amount, unit, None
