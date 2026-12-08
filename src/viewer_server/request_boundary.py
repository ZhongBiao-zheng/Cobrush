"""Reject foreign browser requests before routing or consuming upload bodies.

This is the local-only transport boundary, not session authentication. Native
clients remain supported until the connection/session slice replaces that path.
"""
from __future__ import annotations

import asyncio
import os
import re
import uuid
from urllib.parse import urlsplit

from starlette.responses import JSONResponse, RedirectResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from character_workflow.lib.agent_permissions import record_security_event
from viewer_server.tailnet_access import is_tailnet_ip

DEV_ORIGIN_ENV = "GAME_ATELIER_DEV_ORIGIN"


def development_origin() -> str | None:
    origin = os.environ.get(DEV_ORIGIN_ENV)
    if origin is None:
        return None
    try:
        url = urlsplit(origin)
        valid = (
            url.scheme == "http"
            and url.hostname in {"localhost", "127.0.0.1"}
            and url.port is not None
            and 1 <= url.port <= 65535
            and origin == f"http://{url.hostname}:{url.port}"
        )
    except ValueError:
        valid = False
    if not valid:
        raise ValueError(f"{DEV_ORIGIN_ENV} must be an exact loopback HTTP origin with a port")
    return origin


def _header(scope: Scope, name: bytes) -> str | None:
    values = [value for key, value in scope.get("headers", []) if key.lower() == name]
    if len(values) > 1:
        raise ValueError("duplicate security header")
    return values[0].decode("latin-1") if values else None


def _authority(scope: Scope) -> str | None:
    # The socket's server address, not Host / Forwarded, is the trust anchor.
    server = scope.get("server")
    if (not server or server[0] not in {"127.0.0.1", "::1"}
            or not isinstance(server[1], int) or not 1 <= server[1] <= 65535):
        return None
    host = "[::1]" if server[0] == "::1" else "127.0.0.1"
    return host if server[1] == 80 else f"{host}:{server[1]}"


_TS_NET_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net")


def _tailnet(scope: Scope) -> bool:
    """Tailscale 远程访问监听器上的连接：服务端与对端地址都在 tailnet 里（ADR-0050）。"""
    server, client = scope.get("server"), scope.get("client")
    return bool(server and client and is_tailnet_ip(server[0]) and is_tailnet_ip(client[0]))


def _tailnet_authority(scope: Scope, host: str | None) -> str | None:
    """tailnet 连接认可的 Host：监听地址本身，或同端口的 MagicDNS 名（*.ts.net）。"""
    server = scope["server"]
    if not isinstance(server[1], int) or not 1 <= server[1] <= 65535 or host is None:
        return None
    name, _, port = host.rpartition(":")
    if port != str(server[1]):
        return None
    return host if name == server[0] or _TS_NET_HOST.fullmatch(name) else None


def _public_navigation(scope: Scope, mode: str | None, dest: str | None) -> bool:
    path = scope.get("path", "")
    private = (
        path == "/api" or path.startswith("/api/")
        or path == "/events" or path.startswith("/events/")
        or path in {"/docs", "/redoc", "/openapi.json"} or path.startswith("/docs/")
    )
    return (
        not private
        and scope.get("method") == "GET"
        and mode == "navigate"
        and dest == "document"
    )


class LocalRequestBoundary:
    def __init__(self, app: ASGIApp, *, dev_origin: str | None = None) -> None:
        self.app = app
        self.dev_origin = dev_origin

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        names = {name.lower() for name, _ in scope.get("headers", [])}
        if any(name.startswith(b"x-forwarded-") or name in {b"forwarded", b"x-real-ip"} for name in names):
            await self._deny(scope, receive, send, "PROXY_HEADER_DENIED", "本机连接禁止代理转发")
            return
        server, client = scope.get("server"), scope.get("client")
        tailnet = _tailnet(scope)
        if not tailnet and (
                (server and server[0] not in {"127.0.0.1", "::1"})
                or (client and client[0] not in {"127.0.0.1", "::1", "::ffff:127.0.0.1", "testclient"})):
            await self._deny(scope, receive, send, "NON_LOOPBACK_DENIED", "此连接需要本机环回地址")
            return
        try:
            host = _header(scope, b"host")
            authority = _tailnet_authority(scope, host) if tailnet else _authority(scope)
            ws = scope["type"] == "websocket"
            navigation = not ws and _public_navigation(
                scope, _header(scope, b"sec-fetch-mode"), _header(scope, b"sec-fetch-dest"))
            redirect = (not tailnet and authority and host != authority and navigation
                        and host == authority.replace("127.0.0.1", "localhost"))
            if authority is None or (host != authority and not redirect):
                await self._deny(scope, receive, send, "HOST_DENIED", "本机服务地址不匹配", 421)
                return
            origin = _header(scope, b"origin")
            allowed_origins = {f"http://{authority}"}
            if self.dev_origin:
                allowed_origins.add(self.dev_origin)
            if (ws or origin is not None) and origin not in allowed_origins:
                await self._deny(scope, receive, send, "ORIGIN_DENIED", "此来源尚未获准连接本机")
                return
            metadata = {name: _header(scope, name) for name in names if name.startswith(b"sec-fetch-")}
            site = metadata.get(b"sec-fetch-site")
            if metadata and site != "same-origin" and not (site == "none" and navigation):
                await self._deny(scope, receive, send, "ORIGIN_DENIED", "请从本机页面访问工坊")
                return
            if redirect:
                target = f"http://{authority}{scope.get('raw_path', b'/').decode('latin-1')}"
                if scope.get("query_string"):
                    target += "?" + scope["query_string"].decode("latin-1")
                await RedirectResponse(target, status_code=307)(scope, receive, send)
                return
            if ws and (_header(scope, b"authorization") is not None or not re.fullmatch(
                r"/api/collab/(?:shares|remote/[0-9a-f]{32}/projects)/canvas-[a-z0-9-]{8,64}/ws",
                scope["path"],
            )):
                await self._deny(scope, receive, send, "ORIGIN_DENIED", "此连接不允许访问")
                return
        except ValueError:
            await self._deny(scope, receive, send, "ORIGIN_DENIED", "请求来源信息无效")
            return
        await self.app(scope, receive, send)

    @staticmethod
    async def _deny(
        scope: Scope, receive: Receive, send: Send, code: str, message: str, status: int = 403,
    ) -> None:
        await asyncio.to_thread(record_security_event, "bridge_denied", scope["type"], code, "request_boundary.py")
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        response = JSONResponse(
            {"error": {"code": code, "message": message, "request_id": uuid.uuid4().hex}},
            status_code=status,
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )
        await response(scope, receive, send)
