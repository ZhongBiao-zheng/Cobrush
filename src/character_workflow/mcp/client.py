"""Bounded, loopback-only HTTP transport; business rules stay in viewer-server."""
from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import requests
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator


from character_workflow.lib.canvas_agent_schema import CANVAS_TOOL_INPUT_MODELS

MAX_RESPONSE_BYTES = 1024 * 1024
# 操作名 → 本机 HTTP 路径。画布操作以 "canvas-" 前缀区分，工具名相应为 canvas_*。
_PS_TOOLS = ("inspect", "import", "place", "preview", "execute")
OPERATIONS: dict[str, str] = {
    **{f"canvas-{name}": f"/api/canvas-agent/{name}" for name in CANVAS_TOOL_INPUT_MODELS},
    # PS 联动插件的工具（ADR-0043），走插件工具接口，请求体为 {project_id, arguments}。
    **{f"ps-{name}": f"/api/canvas-agent/plugin-tools/ps-bridge/{name}" for name in _PS_TOOLS},
}
_ERROR_MESSAGES = {
    "CONNECTION_REQUIRED": "请在本机 Cobrush 管理页重新授权 Agent。",
    "SESSION_REQUIRED": "请在本机 Cobrush 管理页重新授权 Agent。",
    "SESSION_EXPIRED": "画布连接已过期，请重新授权后连接。",
    "SESSION_REVOKED": "画布授权已撤销，请在本机管理页重新授权。",
    "CAPABILITY_DENIED": "当前 Agent 没有此操作的授权。",
    "TARGET_NOT_AUTHORIZED": "目标不在此 Agent 的授权项目范围内。",
    "DOCUMENT_CONFLICT": "文档已更新，请重新读取完整内容后再修改。",
    "REFERENCE_NOT_ALLOWED": "参考素材不属于已授权目标。",
    "MODEL_UNAVAILABLE": "模型不可用，请重新读取画布模型列表。",
    "INVALID_PARAMETERS": "生成参数不符合模型能力，请检查数量、质量、时长和参考素材。",
    "MEDIA_UNREADABLE": "视频无法解码。",
    "INVALID_TARGET": "目标信息无效，请使用已授权项目和工具返回的完整目标。",
    "DOCUMENT_NOT_ALLOWED": "当前目标不支持此文档类型，请核对文档与目标归属。",
    "CONTENT_TOO_LARGE": "内容超过本次操作的大小限制，请缩小范围。",
    "QUEUE_FULL": "执行队列已满，请在本机页面核对已保存请求，不要重新创建付费任务。",
    "APPROVAL_REQUIRED": "请在 Cobrush 页面人工批准本次生成。",
    "REQUEST_EXPIRED": "生成请求已过期，需要重新准备并批准。",
    "IDEMPOTENCY_CONFLICT": "幂等键已用于不同内容，请检查本次操作。",
    "EXECUTION_NEEDS_REVIEW": "生成执行状态不明，请在 Cobrush 人工核对，不要自动重试。",
    "INSTANCE_CHANGED": "本机服务实例已变化，请重新连接。",
    "PROTOCOL_MISMATCH": "本机服务协议不匹配，请更新 Cobrush 后连接。",
    "CONNECTION_RATE_LIMITED": "调用过于频繁，请稍后重试。",
    "REVISION_CONFLICT": "内容修订已变化，请重新读取后再操作。",
}
# 工具结果里不允许出现的字段名（不分大小写）。服务端的干跑校验预览按同一份名单藏字段（canvas_agent_routes）。
PRIVATE_KEYS = frozenset({
    "access_key", "secret_key", "billing_access_key", "billing_secret_key",
    "api_key", "grant_token", "session_token", "authorization",
    "data_root", "output_paths", "source_image", "absolute_path", "credential_path",
})


class AdapterError(Exception):
    def __init__(self, code: str, message: str, request_id: str | None = None):
        self.code = code
        self.message = message
        self.request_id = request_id
        super().__init__(message)

    def payload(self) -> dict:
        result = {"code": self.code, "message": self.message}
        if self.request_id:
            result["request_id"] = self.request_id
        return {"error": result}


def _parse_expiry(value: str) -> datetime:
    try:
        expiry = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError("expected an ISO timestamp") from None
    if expiry.tzinfo is None:
        raise ValueError("expected a timezone")
    return expiry


class Credentials(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    service: Literal["game-atelier"]
    base_url: str
    grant_id: str = Field(min_length=1, max_length=128)
    grant_token: str = Field(min_length=20, max_length=512, repr=False)

    @field_validator("base_url")
    @classmethod
    def loopback_url(cls, value: str) -> str:
        parsed = urlsplit(value)
        try:
            port = parsed.port
        except ValueError:
            raise ValueError("expected a loopback port") from None
        if (
            parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not port
            or parsed.netloc != f"127.0.0.1:{port}" or parsed.path or parsed.query
            or parsed.fragment or value != f"http://127.0.0.1:{port}"
        ):
            raise ValueError("expected an exact loopback URL")
        return value


class ServiceStatus(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    service: Literal["game-atelier"]
    instance_id: str = Field(min_length=1, max_length=128)
    app_version: str = Field(max_length=128)
    protocol: Literal["atelier-local/2"]


class ToolSession(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    session_token: str = Field(min_length=20, max_length=512, repr=False)
    session_id: str = Field(min_length=1, max_length=128)
    expires_at: str = Field(max_length=64)
    instance_id: str = Field(min_length=1, max_length=128)
    capabilities: list[str] = Field(max_length=16)

    @field_validator("expires_at")
    @classmethod
    def expiry(cls, value: str) -> str:
        _parse_expiry(value)
        return value


def load_credentials(path: Path) -> Credentials:
    # The OS owner/ACL check is shared with the management page's credential writer.
    from character_workflow.lib.private_json import read_private_json

    try:
        return Credentials.model_validate(read_private_json(path))
    except (OSError, ValueError, ValidationError):
        raise AdapterError(
            "CREDENTIALS_INVALID", "无法读取受保护的 Agent 凭据，请在本机管理页重新授权。",
        ) from None


def _server_error(error: dict) -> "AdapterError":
    code = error.get("code")
    message = error.get("message")
    # PS 联动插件的错误（ADR-0043）原话透传：「Photoshop 未启动」「脚本第 3 行出错」是 Agent 要的信息。
    passthrough = (isinstance(code, str) and (code.startswith("PS_") or code == "TOOL_NOT_AVAILABLE")
                   and isinstance(message, str) and bool(message))
    code = code if isinstance(code, str) and (code in _ERROR_MESSAGES or passthrough) else "WORKSHOP_REQUEST_FAILED"
    request_id = error.get("request_id")
    if not (
        isinstance(request_id, str) and len(request_id) <= 128
        and request_id.replace("-", "").replace("_", "").isalnum()
    ):
        request_id = None
    text = message[:500] if passthrough else _ERROR_MESSAGES.get(code, "画布操作失败，请在本机页面检查。")
    return AdapterError(code, text, request_id)


def _request_body(operation: str, payload: BaseModel) -> dict:
    """画布工具的请求体就是参数本身；插件工具（ps-*）包成 {project_id, arguments}。"""
    body = payload.model_dump(mode="json")
    if operation.startswith("ps-"):
        return {"project_id": body.pop("project_id"), "arguments": body}
    return body


def _safe_result(value: object, depth: int = 0) -> bool:
    if depth > 32:
        return False
    if isinstance(value, dict):
        return all(
            key.lower() not in PRIVATE_KEYS and _safe_result(item, depth + 1)
            for key, item in value.items()
        )
    if isinstance(value, list):
        return all(_safe_result(item, depth + 1) for item in value)
    return True


def _runtime_base_url(fallback: str) -> str:
    """服务地址以 <data_root>/.runtime/server.port 为准，凭据里的 base_url 只是签发时的快照。

    端口被占（TIME_WAIT 把 5174 顶到 5175）后服务照常运行，按快照连只会把它误报成「未启动」，
    而 server.port 是本机服务自己维护的运行时约定，不属于「扫描用户目录」。实例是否还是签发时那个
    由 /api/connection/status 的 instance_id 核验，这里只解决「连到哪个端口」。
    """
    from character_workflow.lib import data_root

    try:
        port = int((data_root.runtime_dir() / "server.port").read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return fallback
    if not 1 <= port <= 65535:
        return fallback
    return f"http://127.0.0.1:{port}"


# viewer-server 的默认端口；端口文件也缺失时，报错指引里用它拼管理页地址。
_DEFAULT_BASE_URL = "http://127.0.0.1:5174"


class CanvasClient:
    def __init__(self, credentials_path: Path | None = None, client: str | None = None):
        # None = 默认授权（「连接本机 Agent」写的 agent.json），每次调用按当前 data root 解析。
        self._credentials_path = credentials_path
        # 宿主名（claude-code / codex）随换会话报给本机服务，连接页据此显示谁连着。
        self._client = client
        self._credentials: Credentials | None = None
        self._credentials_key: tuple[int, int, int] | None = None
        self._base_url = _DEFAULT_BASE_URL
        self._http = requests.Session()
        self._http.trust_env = False
        self._http.headers.update({"Accept": "application/json"})
        self._session: ToolSession | None = None
        self._lock = threading.Lock()

    def close(self) -> None:
        self._http.close()

    def _load_credentials(self) -> Credentials:
        """凭据按 (inode, size, mtime) 缓存；重新授权会原子替换文件，下一次调用即换新令牌，不必重开会话。"""
        from character_workflow.lib import data_root

        path = self._credentials_path or data_root.agent_credential_file()
        try:
            info = path.stat()
            key = (info.st_ino, info.st_size, info.st_mtime_ns)
        except OSError:
            key = None
        if key is not None and key == self._credentials_key and self._credentials is not None:
            return self._credentials
        self._credentials, self._credentials_key, self._session = None, None, None
        page = _runtime_base_url(_DEFAULT_BASE_URL) + "/connection"
        hint = (
            f"本机 Agent 还没有连接：打开 {page} 点「连接本机 Agent」后重试。"
            if self._credentials_path is None
            else f"无法读取指定的 Agent 凭据：在 {page} 重新授权并更新 --credentials。"
        )
        if key is None:
            raise AdapterError("CREDENTIALS_INVALID", hint)
        try:
            credentials = load_credentials(path)
        except AdapterError:
            raise AdapterError("CREDENTIALS_INVALID", hint) from None
        self._credentials, self._credentials_key = credentials, key
        return credentials

    def _request(self, method: str, path: str, payload: dict | None = None) -> dict:
        headers = {}
        if self._session is not None and path.startswith(("/api/canvas-agent/",)):
            headers["Authorization"] = f"Bearer {self._session.session_token}"
        return self._send(self._http, self._base_url, method, path, payload, headers)

    @staticmethod
    def _send(http, base_url, method, path, payload, headers):
        from character_workflow.lib.canvas_agent_vision import WAIT_SECONDS

        read_timeout = WAIT_SECONDS + 30 if path == "/api/canvas-agent/wait-for-run" else 30
        try:
            with http.request(
                method, base_url + path, json=payload, headers=headers,
                allow_redirects=False, timeout=(3, read_timeout), stream=True,
            ) as response:
                if 300 <= response.status_code < 400:
                    raise AdapterError("RESPONSE_INVALID", "本机服务返回了不允许的重定向。")
                if response.headers.get("content-type", "").split(";", 1)[0] != "application/json":
                    raise AdapterError("RESPONSE_INVALID", "本机服务返回格式不正确。")
                parts = bytearray()
                for chunk in response.iter_content(chunk_size=8192):
                    parts.extend(chunk)
                    if len(parts) > MAX_RESPONSE_BYTES:
                        raise AdapterError("RESPONSE_TOO_LARGE", "结果过大，请缩小分页或读取范围。")
                try:
                    result = json.loads(parts)
                except (ValueError, RecursionError):
                    raise AdapterError("RESPONSE_INVALID", "本机服务返回格式不正确。") from None
                if not isinstance(result, dict):
                    raise AdapterError("RESPONSE_INVALID", "本机服务返回格式不正确。")
                if response.status_code >= 400:
                    error = result.get("error")
                    raise _server_error(error if isinstance(error, dict) else {})
                return result
        except requests.RequestException:
            # No retry after an ambiguous write: the server may already have committed it.
            raise AdapterError(
                "LOCAL_SERVICE_UNAVAILABLE",
                f"无法连接本机 Cobrush（{base_url}）。请先启动本机服务；"
                "若操作已提交，请查询状态而非重复生成。",
            ) from None

    def _connect(self, credentials: Credentials, status: ServiceStatus) -> None:
        result = self._request("POST", "/api/connection/agent-sessions", {
            "grant_id": credentials.grant_id,
            "grant_token": credentials.grant_token,
            "instance_id": status.instance_id,
            **({"client": self._client} if self._client else {}),
        })
        try:
            session = ToolSession.model_validate(result)
        except ValidationError:
            raise AdapterError("RESPONSE_INVALID", "本机服务返回的会话格式不正确。") from None
        if session.instance_id != status.instance_id:
            raise AdapterError("INSTANCE_CHANGED", _ERROR_MESSAGES["INSTANCE_CHANGED"])
        if _parse_expiry(session.expires_at) <= datetime.now(timezone.utc):
            raise AdapterError("SESSION_EXPIRED", _ERROR_MESSAGES["SESSION_EXPIRED"])
        self._session = session

    def _status(self, credentials: Credentials) -> ServiceStatus:
        # 每次探测都重读端口：服务重启后端口可能漂移，凭据不重签也要能连上。
        self._base_url = _runtime_base_url(credentials.base_url)
        try:
            return ServiceStatus.model_validate(self._request("GET", "/api/connection/status"))
        except ValidationError:
            raise AdapterError("PROTOCOL_MISMATCH", _ERROR_MESSAGES["PROTOCOL_MISMATCH"]) from None

    def warm_up(self) -> None:
        """启动时先换一次会话，连接页立刻显示「已连接」；失败不报，第一次工具调用会带着指引再报。"""
        with self._lock:
            try:
                credentials = self._load_credentials()
                self._connect(credentials, self._status(credentials))
            except AdapterError:
                pass

    def available_plugin_tools(self) -> set[str]:
        """服务端此刻可用的插件工具操作名（ps-*）；连不上、未授权时为空集（列工具时就不显示它们）。"""
        with self._lock:
            try:
                credentials = self._load_credentials()
                status = self._status(credentials)
                if self._session is None or self._session.instance_id != status.instance_id:
                    self._connect(credentials, status)
                result = self._request("POST", "/api/canvas-agent/plugin-tools", {})
            except AdapterError:
                return set()
        tools = result.get("tools") if isinstance(result, dict) else None
        return {f"ps-{item['tool']}" for item in tools or []
                if isinstance(item, dict) and item.get("plugin_id") == "ps-bridge" and f"ps-{item.get('tool')}" in OPERATIONS}

    def _tool_target(self, expired_token=None):
        with self._lock:
            credentials = self._load_credentials()
            status = self._status(credentials)
            if (self._session is None or self._session.instance_id != status.instance_id
                    or self._session.session_token == expired_token
                    or _parse_expiry(self._session.expires_at) <= datetime.now(timezone.utc)):
                self._connect(credentials, status)
            return self._base_url, self._session.session_token

    def call(self, operation: str, payload: BaseModel) -> dict:
        if operation not in OPERATIONS:
            raise AdapterError("TOOL_NOT_ALLOWED", "此操作不属于画布工具。")
        path, body = OPERATIONS[operation], _request_body(operation, payload)
        base_url, token = self._tool_target()
        # Long polls occupy one adapter slot. Session renewal is locked, each tool HTTP call is independent.
        with requests.Session() as http:
            http.trust_env = False
            http.headers.update({"Accept": "application/json"})
            try:
                result = self._send(http, base_url, "POST", path, body, {"Authorization": f"Bearer {token}"})
            except AdapterError as error:
                if error.code != "SESSION_EXPIRED":
                    raise
                # The middleware rejected this session before dispatching the operation.
                base_url, token = self._tool_target(expired_token=token)
                result = self._send(http, base_url, "POST", path, body, {"Authorization": f"Bearer {token}"})
        if not _safe_result(result):
            raise AdapterError("RESPONSE_INVALID", "画布响应包含不允许通过工具返回的字段。")
        return result
