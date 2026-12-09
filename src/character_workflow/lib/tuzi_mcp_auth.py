"""Tuzi MCP OAuth 2.1 (PKCE + DCR) account login and read-only balance lookup."""
from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import logging
import re
import secrets
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

from . import data_root
from .file_lock import file_lock
from .private_json import read_private_json, write_private_json

_log = logging.getLogger(__name__)

TUZI_ISSUER = "https://api.tu-zi.com"
TUZI_MCP_RESOURCE = "https://api.tu-zi.com/mcp"
AUTHORIZE_ENDPOINT = f"{TUZI_ISSUER}/mcp/authorize"
REGISTER_ENDPOINT = f"{TUZI_ISSUER}/mcp/oauth/register"
TOKEN_ENDPOINT = f"{TUZI_ISSUER}/mcp/oauth/token"
REVOKE_ENDPOINT = f"{TUZI_ISSUER}/mcp/oauth/revoke"
MCP_ENDPOINT = TUZI_MCP_RESOURCE
SCOPES = "account:read offline_access"
CALLBACK_PATH = "/callback"
CLIENT_NAME = "Cobrush"
LOGIN_TIMEOUT_SECONDS = 600
HTTP_TIMEOUT_SECONDS = 12
MCP_PROTOCOL_VERSION = "2025-03-26"
_DEFAULT_QUOTA_PER_UNIT = 500_000.0


class TuziAuthError(Exception):
    """Tuzi MCP OAuth or account lookup error with a user-facing Chinese message."""


class TuziAuthExpired(TuziAuthError):
    """Stored OAuth token is expired or revoked and requires re-login."""


def is_tuzi_url(base_url: str | None) -> bool:
    host = (urlsplit((base_url or "").strip()).hostname or "").lower()
    return host == "tu-zi.com" or host.endswith(".tu-zi.com")


def _auth_path(root: Path | None = None) -> Path:
    base = root if root is not None else data_root.resolve_data_root()
    return base / ".config" / "tuzi-mcp-auth.json"


def _auth_lock_path(root: Path | None = None) -> Path:
    return _auth_path(root).with_suffix(".lock")


def credential_fingerprint() -> str:
    """Return a non-secret fingerprint of stored Tuzi OAuth state for balance cache keys."""
    path = _auth_path()
    try:
        st = path.stat()
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return ""


def _read_stored(root: Path | None = None) -> dict[str, Any] | None:
    path = _auth_path(root)
    if not path.exists():
        return None
    try:
        data = read_private_json(path, max_bytes=32 * 1024)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, ImportError) as error:
        _log.warning("无法读取 Tuzi 账号凭据（%s）", type(error).__name__)
        return None


def _write_stored(payload: dict[str, Any], root: Path | None = None) -> None:
    write_private_json(_auth_path(root), payload)


def _delete_stored(root: Path | None = None) -> None:
    path = _auth_path(root)
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def has_credentials() -> bool:
    stored = _read_stored()
    return bool(stored and (stored.get("access_token") or stored.get("refresh_token")))


def _pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


@dataclass
class _PendingLogin:
    root: Path
    state: str
    verifier: str
    client_id: str
    redirect_uri: str
    authorize_url: str
    server: ThreadingHTTPServer
    thread: threading.Thread
    timer: threading.Timer
    done: bool = False
    error: str | None = None
    closed: threading.Event = field(default_factory=threading.Event)

    def shutdown(self) -> None:
        if self.closed.is_set():
            return
        self.closed.set()
        self.timer.cancel()

        def _stop() -> None:
            try:
                self.server.shutdown()
            except Exception:
                pass
            try:
                self.server.server_close()
            except Exception:
                pass

        # shutdown() cannot be called from inside the handler thread itself.
        if threading.current_thread() is self.thread:
            threading.Thread(target=_stop, daemon=True).start()
        else:
            _stop()


_state_lock = threading.Lock()
_pending_by_root: dict[Path, _PendingLogin] = {}
_last_error_by_root: dict[Path, str] = {}


def _clear_balance_cache() -> None:
    from . import provider_balance
    with provider_balance._lock:
        provider_balance._cache.clear()


def _callback_html(title: str, body: str, *, auto_close: bool = False) -> bytes:
    script = "<script>try{window.close();}catch(e){}</script>" if auto_close else ""
    doc = (
        "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
        f"<title>{html.escape(title)}</title>"
        "<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;"
        "background:#111;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}"
        "main{max-width:360px;padding:28px;border:1px solid #2a2a2a;border-radius:14px;"
        "background:#181818;text-align:center}h1{font-size:16px;margin:0 0 8px}"
        "p{font-size:13px;color:#aaa;margin:0}</style></head><body><main>"
        f"<h1>{html.escape(title)}</h1><p>{html.escape(body)}</p></main>{script}</body></html>"
    )
    return doc.encode("utf-8")


def _register_client(redirect_uri: str) -> str:
    import requests

    payload = {
        "client_name": CLIENT_NAME,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "scope": SCOPES,
    }
    try:
        resp = requests.post(
            REGISTER_ENDPOINT,
            json=payload,
            headers={"Accept": "application/json"},
            timeout=HTTP_TIMEOUT_SECONDS,
            allow_redirects=False,
        )
    except requests.Timeout as error:
        raise TuziAuthError("连接兔子授权服务超时") from error
    except requests.RequestException as error:
        raise TuziAuthError("无法连接兔子授权服务") from error
    if resp.status_code not in (200, 201):
        raise TuziAuthError(f"注册兔子授权客户端失败（HTTP {resp.status_code}）")
    try:
        body = resp.json()
    except ValueError as error:
        raise TuziAuthError("兔子授权服务返回了无法识别的内容") from error
    client_id = body.get("client_id") if isinstance(body, dict) else None
    if not isinstance(client_id, str) or not client_id.strip():
        raise TuziAuthError("兔子授权服务未返回 client_id")
    return client_id.strip()


def _exchange_code(
    *, client_id: str, code: str, redirect_uri: str, code_verifier: str,
) -> dict[str, Any]:
    import requests

    data = {
        "grant_type": "authorization_code",
        "client_id": client_id,
        "code": code,
        "redirect_uri": redirect_uri,
        "code_verifier": code_verifier,
        "resource": TUZI_MCP_RESOURCE,
    }
    try:
        resp = requests.post(
            TOKEN_ENDPOINT,
            data=data,
            headers={"Accept": "application/json"},
            timeout=HTTP_TIMEOUT_SECONDS,
            allow_redirects=False,
        )
    except requests.Timeout as error:
        raise TuziAuthError("换取兔子登录令牌超时") from error
    except requests.RequestException as error:
        raise TuziAuthError("换取兔子登录令牌失败") from error
    if resp.status_code != 200:
        raise TuziAuthError(f"换取兔子登录令牌失败（HTTP {resp.status_code}）")
    try:
        body = resp.json()
    except ValueError as error:
        raise TuziAuthError("兔子令牌响应格式无法识别") from error
    if not isinstance(body, dict) or not isinstance(body.get("access_token"), str):
        raise TuziAuthError("兔子未返回有效的访问令牌")
    return body


def _refresh_token_request(*, client_id: str, refresh_token: str) -> dict[str, Any]:
    import requests

    data = {
        "grant_type": "refresh_token",
        "client_id": client_id,
        "refresh_token": refresh_token,
        "resource": TUZI_MCP_RESOURCE,
    }
    try:
        resp = requests.post(
            TOKEN_ENDPOINT,
            data=data,
            headers={"Accept": "application/json"},
            timeout=HTTP_TIMEOUT_SECONDS,
            allow_redirects=False,
        )
    except requests.Timeout as error:
        raise TimeoutError from error
    except requests.RequestException as error:
        raise TuziAuthError("无法连接兔子刷新授权") from error
    if resp.status_code in (400, 401, 403):
        raise TuziAuthExpired("兔子账号授权已失效，请重新登录")
    if resp.status_code != 200:
        raise TuziAuthError(f"刷新兔子授权返回 {resp.status_code}")
    try:
        body = resp.json()
    except ValueError as error:
        raise TuziAuthError("兔子刷新响应格式无法识别") from error
    if not isinstance(body, dict) or not isinstance(body.get("access_token"), str):
        raise TuziAuthExpired("兔子账号授权已失效，请重新登录")
    return body


def _parse_mcp_body(resp) -> dict[str, Any]:
    ctype = (resp.headers.get("Content-Type") or "").lower()
    if "text/event-stream" in ctype:
        last_msg: dict[str, Any] | None = None
        for raw_line in resp.text.splitlines():
            line = raw_line.strip()
            if not line.startswith("data:"):
                continue
            chunk = line[5:].strip()
            if not chunk or chunk == "[DONE]":
                continue
            try:
                parsed = json.loads(chunk)
            except ValueError:
                continue
            if isinstance(parsed, dict) and ("result" in parsed or "error" in parsed):
                last_msg = parsed
        if last_msg is not None:
            return last_msg
        raise TuziAuthError("兔子 MCP 返回了空的事件流")
    try:
        body = resp.json()
    except ValueError as error:
        raise TuziAuthError("兔子 MCP 返回了无法识别的内容") from error
    if not isinstance(body, dict):
        raise TuziAuthError("兔子 MCP 返回格式异常")
    return body


def _mcp_call_get_account(access_token: str) -> dict[str, Any]:
    import requests

    base_headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }

    def _post(payload: dict[str, Any], extra_headers: dict[str, str] | None = None):
        headers = {**base_headers, **(extra_headers or {})}
        try:
            resp = requests.post(
                MCP_ENDPOINT,
                json=payload,
                headers=headers,
                timeout=HTTP_TIMEOUT_SECONDS,
                allow_redirects=False,
            )
        except requests.Timeout as error:
            raise TimeoutError from error
        except requests.RequestException as error:
            raise TuziAuthError("无法连接兔子 MCP 服务") from error
        if resp.status_code == 401:
            raise TuziAuthExpired("兔子账号授权已失效，请重新登录")
        if resp.status_code == 403:
            raise TuziAuthExpired("兔子账号缺少账户读取权限，请重新登录")
        return resp

    init_resp = _post({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": CLIENT_NAME, "version": "1.0"},
        },
    })
    if init_resp.status_code != 200:
        raise TuziAuthError(f"兔子 MCP 初始化返回 {init_resp.status_code}")
    init_body = _parse_mcp_body(init_resp)
    if "error" in init_body:
        raise TuziAuthError("兔子 MCP 初始化失败")
    session_headers: dict[str, str] = {}
    session_id = init_resp.headers.get("Mcp-Session-Id") or init_resp.headers.get("mcp-session-id")
    if session_id:
        session_headers["Mcp-Session-Id"] = session_id
    negotiated = (init_body.get("result") or {}).get("protocolVersion")
    if isinstance(negotiated, str) and negotiated:
        session_headers["MCP-Protocol-Version"] = negotiated

    # Notification; ignore non-auth status codes (servers return 200/202/204).
    _post({"jsonrpc": "2.0", "method": "notifications/initialized"}, session_headers)

    call_resp = _post(
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "get_account", "arguments": {}}},
        session_headers,
    )
    if call_resp.status_code != 200:
        raise TuziAuthError(f"兔子账户查询返回 {call_resp.status_code}")
    call_body = _parse_mcp_body(call_resp)
    if "error" in call_body:
        raise TuziAuthError("兔子账户查询失败")
    result = call_body.get("result")
    if not isinstance(result, dict):
        raise TuziAuthError("兔子账户查询缺少结果")
    if result.get("isError") is True:
        raise TuziAuthError("兔子账户查询返回错误")
    return result


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _to_float(value: Any) -> float | None:
    if _is_number(value):
        return float(value)
    if isinstance(value, str):
        cleaned = re.sub(r"^[¥$￥\s]+", "", value.strip()).replace(",", "")
        cleaned = re.sub(r"\s*(?:CNY|RMB|USD|元|美元)$", "", cleaned, flags=re.IGNORECASE)
        try:
            return float(cleaned)
        except ValueError:
            return None
    return None


def _currency_unit(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    low = raw.strip().lower()
    if low in {"cny", "rmb", "¥", "￥", "元"}:
        return "cny"
    if low in {"usd", "$", "us$", "美元"}:
        return "usd"
    return None


def _extract_account_dict(result: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
    texts: list[str] = []
    structured = result.get("structuredContent")
    if isinstance(structured, dict):
        for key in ("account", "user", "data"):
            nested = structured.get(key)
            if isinstance(nested, dict):
                return nested, ""
        return structured, ""
    for item in result.get("content") or []:
        if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
            texts.append(item["text"])
            try:
                parsed = json.loads(item["text"])
            except ValueError:
                continue
            if isinstance(parsed, dict):
                for key in ("account", "user", "data"):
                    nested = parsed.get(key)
                    if isinstance(nested, dict):
                        return nested, item["text"]
                return parsed, item["text"]
    return None, "\n".join(texts)


def _extract_username(account: dict[str, Any] | None, raw_text: str) -> str | None:
    if isinstance(account, dict):
        for key in ("display_name", "username", "name", "user_name", "login", "email"):
            value = account.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    if raw_text:
        match = re.search(r"(?:用户名|账号|账户|username)\s*[:：]\s*([^\s,，\n]+)", raw_text, re.IGNORECASE)
        if match:
            return match.group(1).strip()
    return None


def parse_account_balance(result: dict[str, Any]) -> tuple[float | None, str | None, str | None, str | None]:
    """Parse MCP `get_account` result into `(value, unit, detail, username)`."""
    account, raw_text = _extract_account_dict(result)
    username = _extract_username(account, raw_text)
    detail = f"兔子账号 · {username}" if username else "兔子账号"

    if isinstance(account, dict):
        # 1. Explicit CNY fields
        for key in ("balance_cny", "remaining_cny", "quota_cny", "cny_balance", "balance_rmb", "available_cny"):
            val = _to_float(account.get(key))
            if val is not None:
                return val, "cny", detail, username

        # 2. Currency-tagged balance fields
        explicit_unit = None
        for ckey in ("currency", "display_currency", "balance_currency", "unit", "currency_symbol"):
            explicit_unit = _currency_unit(account.get(ckey))
            if explicit_unit:
                break
        if explicit_unit:
            for key in ("balance", "remaining", "remaining_balance", "available", "available_balance",
                        "quota_display", "display_balance", "amount"):
                val = _to_float(account.get(key))
                if val is not None:
                    return val, explicit_unit, detail, username

        # 3. Explicit USD fields
        for key in ("balance_usd", "remaining_usd", "quota_usd", "usd_balance",
                    "remaining_quota_usd", "available_usd"):
            val = _to_float(account.get(key))
            if val is not None:
                return val, "usd", detail, username

        # 4. Formatted string fields containing currency symbols (e.g. "¥12.34" / "$12.34")
        for key in ("balance_formatted", "formatted_balance", "balance_text", "quota_formatted",
                    "balance", "remaining_balance", "quota_display"):
            raw = account.get(key)
            if isinstance(raw, str):
                cny = re.search(r"(?:¥|￥|CNY|RMB)\s*(-?[\d,]+(?:\.\d+)?)", raw, re.IGNORECASE)
                if cny:
                    return float(cny.group(1).replace(",", "")), "cny", detail, username
                usd = re.search(r"(?:US\$|\$|USD)\s*(-?[\d,]+(?:\.\d+)?)", raw, re.IGNORECASE)
                if usd:
                    return float(usd.group(1).replace(",", "")), "usd", detail, username

        # 5. Raw New API integer quota (quota_per_unit default 500,000 = $1)
        quota = account.get("quota")
        if quota is None:
            quota = account.get("remaining_quota")
        if _is_number(quota):
            per_unit = account.get("quota_per_unit")
            divisor = float(per_unit) if _is_number(per_unit) and per_unit > 0 else _DEFAULT_QUOTA_PER_UNIT
            return float(quota) / divisor, "usd", detail, username

        # 6. Plain numeric `balance` without unit -> USD (New API default)
        for key in ("balance", "remaining", "remaining_balance", "available"):
            val = _to_float(account.get(key))
            if val is not None:
                return val, "usd", detail, username

        _log.debug("Tuzi get_account 未命中已知余额字段，顶层键：%s", sorted(account.keys()))

    if raw_text:
        cny = re.search(r"(?:¥|￥|CNY|RMB)\s*(-?[\d,]+(?:\.\d+)?)", raw_text, re.IGNORECASE)
        if cny:
            return float(cny.group(1).replace(",", "")), "cny", detail, username
        usd = re.search(r"(?:US\$|\$|USD)\s*(-?[\d,]+(?:\.\d+)?)", raw_text, re.IGNORECASE)
        if usd:
            return float(usd.group(1).replace(",", "")), "usd", detail, username

    return None, None, "兔子账号未返回余额字段", username


def _ensure_valid_token(root: Path, *, force_refresh: bool = False) -> tuple[str, dict[str, Any]]:
    with file_lock(_auth_lock_path(root)):
        stored = _read_stored(root)
        if not stored:
            raise TuziAuthExpired("未登录兔子账号")
        access = stored.get("access_token")
        expires_at = stored.get("expires_at")
        needs_refresh = force_refresh or not isinstance(access, str) or not access
        if not needs_refresh and _is_number(expires_at) and time.time() >= float(expires_at) - 60:
            needs_refresh = True
        if not needs_refresh:
            return str(access), stored
        refresh_token = stored.get("refresh_token")
        client_id = stored.get("client_id")
        if not isinstance(refresh_token, str) or not refresh_token or not isinstance(client_id, str) or not client_id:
            raise TuziAuthExpired("兔子账号授权已过期，请重新登录")
        token_body = _refresh_token_request(client_id=client_id, refresh_token=refresh_token)
        new_access = str(token_body["access_token"])
        new_refresh = token_body.get("refresh_token")
        expires_in = token_body.get("expires_in")
        updated = {
            **stored,
            "access_token": new_access,
            "refresh_token": str(new_refresh) if isinstance(new_refresh, str) and new_refresh else refresh_token,
            "expires_at": time.time() + float(expires_in) if _is_number(expires_in) else None,
        }
        _write_stored(updated, root)
        return new_access, updated


def query_account_balance() -> tuple[float | None, str | None, str | None]:
    """Query the signed-in Tuzi account balance via MCP `get_account`."""
    root = data_root.resolve_data_root()
    access_token, stored = _ensure_valid_token(root, force_refresh=False)
    try:
        result = _mcp_call_get_account(access_token)
    except TuziAuthExpired:
        access_token, stored = _ensure_valid_token(root, force_refresh=True)
        result = _mcp_call_get_account(access_token)

    value, unit, detail, username = parse_account_balance(result)
    if username and stored.get("username") != username:
        try:
            with file_lock(_auth_lock_path(root)):
                latest = _read_stored(root)
                if latest and latest.get("username") != username:
                    latest["username"] = username
                    _write_stored(latest, root)
        except OSError:
            pass
    return value, unit, detail


def status() -> dict[str, Any]:
    root = data_root.resolve_data_root()
    stored = _read_stored(root)
    with _state_lock:
        pending = _pending_by_root.get(root)
        if pending and (pending.done or pending.closed.is_set()):
            _pending_by_root.pop(root, None)
            pending = None
        last_error = _last_error_by_root.get(root)
    logged_in = bool(stored and (stored.get("access_token") or stored.get("refresh_token")))
    username = stored.get("username") if isinstance(stored, dict) and isinstance(stored.get("username"), str) else None
    return {
        "logged_in": logged_in,
        "pending": pending is not None,
        "authorize_url": pending.authorize_url if pending is not None else None,
        "username": username,
        "error": None if logged_in else last_error,
    }


def start_login() -> dict[str, Any]:
    root = data_root.resolve_data_root()
    cancel_login()

    verifier, challenge = _pkce_pair()
    state = secrets.token_urlsafe(32)
    pending_box: dict[str, _PendingLogin] = {}

    class CallbackHandler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            parts = urlsplit(self.path)
            if parts.path != CALLBACK_PATH:
                self.send_response(404)
                self.end_headers()
                return
            pending = pending_box.get("pending")
            if pending is None or pending.done:
                body = _callback_html("授权已结束", "请返回 Cobrush 查看当前状态。")
                self.send_response(400)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            qs = parse_qs(parts.query)
            got_state = (qs.get("state") or [""])[0]
            if not got_state or not hmac.compare_digest(got_state, pending.state):
                body = _callback_html("授权校验失败", "状态参数不匹配，请回到 Cobrush 重新发起登录。")
                self.send_response(400)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            got_iss = (qs.get("iss") or [None])[0]
            if got_iss is not None and got_iss.rstrip("/") != TUZI_ISSUER:
                self._fail(pending, "授权来源不匹配")
                return

            error_code = (qs.get("error") or [None])[0]
            if error_code:
                msg = "已取消兔子账号授权" if error_code == "access_denied" else f"授权失败：{error_code}"
                self._fail(pending, msg)
                return

            code = (qs.get("code") or [""])[0]
            if not code:
                self._fail(pending, "授权回调缺少授权码")
                return

            try:
                token_body = _exchange_code(
                    client_id=pending.client_id,
                    code=code,
                    redirect_uri=pending.redirect_uri,
                    code_verifier=pending.verifier,
                )
                access_token = str(token_body["access_token"])
                refresh_token = token_body.get("refresh_token")
                expires_in = token_body.get("expires_in")
                username = None
                try:
                    account_res = _mcp_call_get_account(access_token)
                    _, _, _, username = parse_account_balance(account_res)
                except Exception:
                    pass
                record = {
                    "issuer": TUZI_ISSUER,
                    "client_id": pending.client_id,
                    "redirect_uri": pending.redirect_uri,
                    "access_token": access_token,
                    "refresh_token": str(refresh_token) if isinstance(refresh_token, str) and refresh_token else None,
                    "expires_at": time.time() + float(expires_in) if _is_number(expires_in) else None,
                    "scope": str(token_body.get("scope") or SCOPES),
                    "username": username,
                }
                with file_lock(_auth_lock_path(pending.root)):
                    _write_stored(record, pending.root)
                _clear_balance_cache()
            except Exception as exc:
                msg = str(exc) if isinstance(exc, TuziAuthError) else "保存兔子账号授权失败"
                self._fail(pending, msg)
                return

            with _state_lock:
                pending.done = True
                _pending_by_root.pop(pending.root, None)
                _last_error_by_root.pop(pending.root, None)
            body = _callback_html("已登录兔子账号", "授权完成，可以关闭此页面并返回 Cobrush。", auto_close=True)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            pending.shutdown()

        def _fail(self, pending: _PendingLogin, message: str) -> None:
            with _state_lock:
                pending.done = True
                pending.error = message
                _pending_by_root.pop(pending.root, None)
                _last_error_by_root[pending.root] = message
            body = _callback_html("授权未完成", message)
            self.send_response(400)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            pending.shutdown()

    server = ThreadingHTTPServer(("127.0.0.1", 0), CallbackHandler)
    port = server.server_port
    redirect_uri = f"http://127.0.0.1:{port}{CALLBACK_PATH}"
    try:
        client_id = _register_client(redirect_uri)
    except Exception:
        server.server_close()
        raise

    authorize_url = f"{AUTHORIZE_ENDPOINT}?" + urlencode({
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "scope": SCOPES,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": TUZI_MCP_RESOURCE,
    })

    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)

    def _expire() -> None:
        with _state_lock:
            current = _pending_by_root.get(root)
            if current is pending_box.get("pending") and not current.done:
                current.done = True
                _pending_by_root.pop(root, None)
                _last_error_by_root[root] = "兔子授权超时，请重试"
        p = pending_box.get("pending")
        if p is not None:
            p.shutdown()

    timer = threading.Timer(LOGIN_TIMEOUT_SECONDS, _expire)
    timer.daemon = True
    pending = _PendingLogin(
        root=root,
        state=state,
        verifier=verifier,
        client_id=client_id,
        redirect_uri=redirect_uri,
        authorize_url=authorize_url,
        server=server,
        thread=thread,
        timer=timer,
    )
    pending_box["pending"] = pending
    with _state_lock:
        _pending_by_root[root] = pending
        _last_error_by_root.pop(root, None)
    thread.start()
    timer.start()
    return status()


def cancel_login() -> dict[str, Any]:
    root = data_root.resolve_data_root()
    with _state_lock:
        pending = _pending_by_root.pop(root, None)
        _last_error_by_root.pop(root, None)
    if pending is not None:
        pending.done = True
        pending.shutdown()
    return status()


def logout() -> dict[str, Any]:
    root = data_root.resolve_data_root()
    cancel_login()
    with file_lock(_auth_lock_path(root)):
        stored = _read_stored(root)
        _delete_stored(root)
    _clear_balance_cache()
    if stored:
        token = stored.get("refresh_token") or stored.get("access_token")
        client_id = stored.get("client_id")
        if isinstance(token, str) and token and isinstance(client_id, str) and client_id:
            try:
                import requests

                requests.post(
                    REVOKE_ENDPOINT,
                    data={"token": token, "client_id": client_id},
                    timeout=5,
                    allow_redirects=False,
                )
            except Exception:
                pass
    return status()
