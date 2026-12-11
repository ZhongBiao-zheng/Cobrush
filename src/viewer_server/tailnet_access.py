"""Tailscale 远程访问：本人其他设备经 tailnet 打开完整工坊（ADR-0051）。

默认关闭。打开后在主服务的事件循环里加一个只绑本机 Tailscale 地址的监听器，端口与主服务相同，
跑同一个 app；回环监听不变，局域网与公网都连不上。Host / Origin / Fetch Metadata / 会话校验
仍由 request_boundary 与 connection_middleware 执行，只是把 tailnet 地址算作本机地址。
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import socket

import uvicorn
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, StrictBool
from starlette.types import ASGIApp

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry

logger = logging.getLogger(__name__)

TAILNET = ipaddress.IPv4Network("100.64.0.0/10")
# Tailscale 的 MagicDNS 地址；UDP connect 不发包，只借路由表选出口地址。
_TAILSCALE_DNS = ("100.100.100.100", 53)
SUPERVISE_SECONDS = 30


def is_tailnet_ip(host: str | None) -> bool:
    try:
        return ipaddress.IPv4Address(host or "") in TAILNET
    except ValueError:
        return False


def tailnet_address() -> str | None:
    """本机的 Tailscale IPv4；没装、没登录或路由被代理接管时返回 None。"""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(_TAILSCALE_DNS)
            address = probe.getsockname()[0]
    except OSError:
        return None
    return address if is_tailnet_ip(address) else None


def settings_file():
    return data_root.config_dir() / "tailnet-access.json"


def enabled() -> bool:
    try:
        raw = json.loads(read_text_with_retry(settings_file()))
    except (OSError, ValueError):
        return False
    return isinstance(raw, dict) and raw.get("enabled") is True


def set_enabled(value: bool) -> None:
    path = settings_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(path, {"enabled": value})


def main_port() -> int | None:
    from viewer_server.pid import read_port
    return read_port(data_root.runtime_dir())


class TailnetListener:
    """只在主服务事件循环里调用：与回环监听共用 app、SSE hub 与会话存储。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self.lock = asyncio.Lock()
        self.server: uvicorn.Server | None = None
        self.task: asyncio.Task[None] | None = None
        self.address: str | None = None
        self.port: int | None = None
        self.error: str | None = None
        self.pending: asyncio.Task[None] | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def status(self, *, detected: bool | None = None) -> dict:
        is_detected = (tailnet_address() is not None) if detected is None else detected
        return {
            "detected": is_detected,
            "enabled": enabled() and is_detected,
            "url": f"http://{self.address}:{self.port}" if self.running and is_detected else None,
            "error": self.error if is_detected else None,
        }

    async def apply(self) -> None:
        async with self.lock:
            if not enabled():
                self.error = None
                await self._stop()
                return
            address, port = tailnet_address(), main_port()
            if self.running and (address, port) == (self.address, self.port):
                return
            await self._stop()
            if address is None:
                self.error = "Tailscale 未启动"
                return
            if port is None:
                self.error = "未找到主服务端口"
                return
            try:
                await self._start(address, port)
                self.error = None
            except OSError as error:
                logger.warning("tailnet listener failed on %s:%s: %s", address, port, error)
                self.error = "无法监听 Tailscale 地址"

    async def _start(self, address: str, port: int) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if os.name != "nt":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((address, port))
            sock.listen(128)
            sock.setblocking(False)
            config = uvicorn.Config(
                self.app, host=address, port=port, lifespan="off", proxy_headers=False,
                access_log=False, log_level="warning", timeout_graceful_shutdown=3,
            )
            config.load()
            server = uvicorn.Server(config)
            server.lifespan = config.lifespan_class(config)
            await server.startup(sockets=[sock])
        except BaseException:
            sock.close()
            raise

        async def serve() -> None:
            try:
                await server.main_loop()
            finally:
                await server.shutdown(sockets=[sock])

        self.server, self.address, self.port = server, address, port
        self.task = asyncio.create_task(serve(), name="tailnet-listener")

    async def _stop(self) -> None:
        if self.server:
            self.server.should_exit = True
        if self.task:
            await asyncio.gather(self.task, return_exceptions=True)
        self.server = self.task = None
        self.address = self.port = None

    async def stop(self) -> None:
        async with self.lock:
            await self._stop()

    async def supervise(self) -> None:
        """Tailscale 晚于工坊启动、地址变化或监听意外退出时，按设置重新对齐。"""
        while True:
            await asyncio.sleep(SUPERVISE_SECONDS)
            try:
                await self.apply()
            except Exception:  # noqa: BLE001
                logger.exception("Tailscale 远程访问对齐失败")


class RemoteAccessPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool


router = APIRouter(prefix="/api/remote-access")


@router.get("")
async def get_remote_access(request: Request) -> dict:
    listener: TailnetListener = request.app.state.tailnet
    detected = tailnet_address() is not None
    if not detected and enabled():
        # 未检测到 Tailscale 时自动关闭启用，避免设置页停在「已开启 + 报错」的矛盾态。
        await asyncio.to_thread(set_enabled, False)
        await listener.apply()
    return listener.status(detected=detected)


@router.put("")
async def put_remote_access(payload: RemoteAccessPayload, request: Request) -> dict:
    listener: TailnetListener = request.app.state.tailnet
    detected = tailnet_address() is not None
    if payload.enabled and not detected:
        await asyncio.to_thread(set_enabled, False)
        await listener.apply()
        return listener.status(detected=False) | {"error": "Tailscale 未启动"}
    await asyncio.to_thread(set_enabled, payload.enabled)
    if payload.enabled:
        await listener.apply()
    else:
        # 从手机上关掉时，这个请求本身就走在要停的监听器上：停止放到后台，uvicorn 会先写完这个响应。
        listener.pending = asyncio.create_task(listener.apply())
    return listener.status(detected=detected) | {"enabled": payload.enabled and detected}
