"""局域网网关服务（ADR-0025）：独立端口、只挂 /gateway/v1/*、必须带网关密钥。

这是 viewer-server「只绑 127.0.0.1」的唯一例外，所以 app 里只有网关接口：没有静态文件、
没有 /api/*、不认 cookie。服务在 viewer-server 进程里另起一个 uvicorn 线程，设置页开关即时启停。
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import socket
import threading
from typing import Any

import uvicorn
from fastapi import Depends, FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse

from character_workflow.lib import gateway_access, gateway_keys, gateway_quota, gateway_tasks, model_routes
from character_workflow.lib.gateway_keys import GatewayKeyRecord
from character_workflow.lib.gateway_tasks import GatewayRequestError
from character_workflow.lib.gateway_text import valid_call_tag
from viewer_server import loop_watch

PROTOCOL_VERSION = 2
MAX_BODY_BYTES = 400 * 1024 * 1024
CLEANUP_INTERVAL_SECONDS = 3600
# 看护线程检查网关是否应开未开的间隔（秒）。
SUPERVISE_SECONDS = 10.0

logger = logging.getLogger(__name__)


class _Unauthorized(Exception):
    pass


def _require_key(request: Request) -> GatewayKeyRecord:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    record = gateway_keys.authenticate(token.strip()) if scheme.lower() == "bearer" else None
    if record is None:
        raise _Unauthorized()
    return record


def _task_view(task: gateway_tasks.GatewayTask) -> dict[str, Any]:
    return {
        "kind": task.kind, "output_types": task.output_types,
        "output_roles": task.output_roles, "audio_tracks": task.audio_tracks,
        "extras": [{"role": item.role, "index": i} for i, item in enumerate(task.extras)],
        "layer_result": task.layer_result,
        "task_id": task.task_id, "status": task.status, "phase": task.phase,
        "member_alias": task.member_alias, "member_provider": task.member_provider,
        "member_model_id": task.member_model_id, "route_tried": task.route_tried,
        "warnings": task.warnings, "actual_size": task.actual_size,
        "actual_cost_cny": task.actual_cost_cny, "outputs": len(task.outputs),
        # 成员端估不了中转价，只能用网关扣在密钥上的金额记账。
        "charged_cny": None if task.status not in gateway_tasks.TERMINAL
        or gateway_tasks.is_unpriced(task) else task.charged_cny,
        "error": task.error, "error_kind": task.error_kind,
    }


def _route_view(route: model_routes.ModelRoute, key: GatewayKeyRecord) -> dict[str, Any]:
    members = [m for m in route.members if m.provider != gateway_tasks.GATEWAY_PROVIDER
               and gateway_access.member_in_scope(key, m)
               and gateway_access.member_relayable(route.modality, m)]
    text_protocol = ("openai-responses" if all(m.protocol == "openai-responses" for m in members)
                     else "openai-chat")
    view = {
        "id": route.id, "name": members[0].name, "modality": route.modality,
        "members": [{
            "alias": m.alias, "provider": m.provider,
            "base_url": m.base_url,
            "billing_group": m.billing_group,
            "model_id": m.model_id, "name": m.name, "protocol": text_protocol if route.modality == "text" else m.protocol,
            **({"upstream_protocol": m.protocol} if route.modality == "text" and m.protocol else {}),
            # 只下发内置品牌；上传的图片（file:）是主机本地文件，不经网关。
            **({"icon": m.icon} if m.icon and m.icon.startswith("brand:") else {}),
        } for m in members],
    }
    if route.modality == "text":
        from character_workflow.lib.llm_protocols import detect
        for member, snapshot in zip(members, view["members"]):
            if member.protocol == "gemini-generate-content" and detect.agent_tools_unverified(
                    *model_routes._member_key_and_model(member)):
                snapshot["agent_tools_unverified"] = True
    if members[0].provider == "comfyui":
        from character_workflow.lib.keys import find_by_alias

        provider = find_by_alias(members[0].alias)
        model = next(m for m in provider.models if m.id == members[0].model_id)
        view["workflow_inputs"] = [item.model_dump() for item in model.workflow_inputs or []]
    return view


def _app_version() -> str:
    from viewer_server.connection_status import create_connection_status
    return create_connection_status().app_version


def create_gateway_app() -> FastAPI:
    from viewer_server.gateway_openai import create_router, error_response

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    from viewer_server.update_routes import UpdateAdmissionMiddleware
    app.add_middleware(UpdateAdmissionMiddleware)
    app.include_router(create_router(_require_key))
    from viewer_server.gateway_admin import create_router as admin_router
    app.include_router(admin_router(_require_key))
    from viewer_server.gateway_libraries import create_router as library_router
    app.include_router(library_router(_require_key))
    from viewer_server.gateway_shares import create_router as share_router, install_errors
    app.include_router(share_router(_require_key))
    install_errors(app)

    @app.exception_handler(gateway_keys.GatewayConfigTooLargeError)
    async def config_too_large(_request, error):
        return JSONResponse({"detail": str(error)}, status_code=413)

    @app.exception_handler(gateway_keys.GatewayConfigCorruptError)
    async def config_corrupt(_request, _error):
        # 网关开着时配置被写坏：不给接入端看本机路径，只说暂不可用。
        return JSONResponse({"detail": "网关配置损坏，暂不可用"}, status_code=503)

    @app.exception_handler(gateway_keys.GatewayAdminError)
    async def admin_denied(_request, error):
        return JSONResponse({"detail": str(error)}, status_code=403)

    @app.exception_handler(gateway_keys.NoSuchGatewayKeyError)
    async def member_missing(_request, _error):
        return JSONResponse({"detail": "成员不存在"}, status_code=404)

    from pydantic import ValidationError

    @app.exception_handler(ValidationError)
    async def invalid_member(_request, _error):
        return JSONResponse({"detail": "成员配置不合法"}, status_code=422)

    @app.get("/gateway/v1/health")
    def health() -> dict:
        return {"ok": True, "version": _app_version()}

    @app.exception_handler(_Unauthorized)
    async def _unauthorized(_request: Request, _error: _Unauthorized) -> JSONResponse:
        if _request.url.path.startswith("/gateway/v1/openai/"):
            return error_response(GatewayRequestError(401, "网关密钥无效或已撤销"))
        return JSONResponse({"detail": "网关密钥无效或已撤销"}, status_code=401)

    @app.exception_handler(GatewayRequestError)
    async def _rejected(_request: Request, error: GatewayRequestError) -> JSONResponse:
        from character_workflow.lib.job_runner import _redact_local_paths

        if _request.url.path.startswith("/gateway/v1/openai/"):
            return error_response(error)
        headers = {"Retry-After": str(error.retry_after)} if error.retry_after is not None else None
        return JSONResponse({"detail": _redact_local_paths(error.message)},
                            status_code=error.status, headers=headers)

    @app.get("/gateway/v1/info")
    def info(_key: GatewayKeyRecord = Depends(_require_key)) -> dict[str, Any]:
        return {"name": gateway_keys.read_config().name or socket.gethostname(),
                "version": _app_version(), "protocol": PROTOCOL_VERSION, "features": ["audio_inputs"]}

    @app.get("/gateway/v1/models")
    def models(key: GatewayKeyRecord = Depends(_require_key)) -> dict[str, Any]:
        routes = [route for route in model_routes.list_routes()
                  if gateway_access.route_visible(key, route)]
        return {"models": [_route_view(route, key) for route in routes]}

    @app.get("/gateway/v1/me")
    def me(call_tag: str | None = None, key: GatewayKeyRecord = Depends(_require_key)) -> dict[str, Any]:
        # 格式不对的标记当没带：不报错，也不回 call_tag 字段（成员端据此保持「主机结算」）。
        return gateway_quota.me(key, call_tag=valid_call_tag(call_tag))

    @app.post("/gateway/v1/tasks", status_code=202)
    async def submit(request: Request, key: GatewayKeyRecord = Depends(_require_key)) -> dict:
        length = request.headers.get("content-length")
        if length and length.isdigit() and int(length) > MAX_BODY_BYTES:
            raise GatewayRequestError(413, "请求体过大")
        receive = request._receive
        received = 0

        async def bounded_receive():
            nonlocal received
            message = await receive()
            received += len(message.get("body", b""))
            if received > MAX_BODY_BYTES:
                raise GatewayRequestError(413, "请求体过大")
            return message

        request._receive = bounded_receive
        async with request.form(max_files=49, max_fields=1, max_part_size=1024 * 1024) as form:
            try:
                payload = json.loads(str(form.get("request") or ""))
            except json.JSONDecodeError as error:
                raise GatewayRequestError(422, "request 字段不是合法 JSON") from error
            if not isinstance(payload, dict) or not isinstance(payload.get("params", {}), dict):
                raise GatewayRequestError(422, "request 字段格式不对")
            uploads = {}
            seen = set()
            for name, upload in form.multi_items():
                if name in seen:
                    raise GatewayRequestError(422, "重复的上传字段")
                seen.add(name)
                if name == "request":
                    continue
                group, _, index = name.rpartition("_")
                if name == "mask":
                    group, index = "mask", "0"
                if (group not in gateway_tasks.FILE_GROUPS or (group == "mask" and name != "mask")
                        or not index.isdigit()
                        or str(int(index)) != index
                        or int(index) >= gateway_tasks.group_limit(payload.get("kind"), group)
                        or isinstance(upload, str)):
                    raise GatewayRequestError(422, "上传字段不合法")
                data = await upload.read(gateway_tasks.file_limit(group, payload.get("kind")) + 1)
                uploads.setdefault(group, {})[int(index)] = (upload.filename or "upload.bin", data)
            files = {}
            for group, items in uploads.items():
                if sorted(items) != list(range(len(items))):
                    raise GatewayRequestError(422, "上传文件编号必须连续")
                files[group] = [items[i] for i in sorted(items)]
            n = payload.get("n", 1)
            if type(n) is not int:
                raise GatewayRequestError(422, "张数不对")
            size = payload.get("size")
            task = await asyncio.to_thread(
                gateway_tasks.submit, key,
                idempotency_key=request.headers.get("idempotency-key", ""),
                kind=payload.get("kind", ""),
                model=str(payload.get("model") or ""), prompt=str(payload.get("prompt") or ""),
                n=n, size=str(size) if size is not None else None,
                params=payload.get("params") or {}, files=files,
            )
        return {"task_id": task.task_id}

    @app.get("/gateway/v1/tasks/{task_id}")
    def task_status(task_id: str, key: GatewayKeyRecord = Depends(_require_key)) -> dict:
        return _task_view(gateway_tasks.get_task(key.id, task_id))

    @app.get("/gateway/v1/tasks/{task_id}/outputs/{index}")
    def task_output(task_id: str, index: int,
                    key: GatewayKeyRecord = Depends(_require_key)) -> FileResponse:
        path = gateway_tasks.output_file(key.id, task_id, index)
        task = gateway_tasks.get_task(key.id, task_id)
        return FileResponse(path, media_type=task.output_types[index])

    @app.get("/gateway/v1/tasks/{task_id}/extras/{index}")
    def task_extra(task_id: str, index: int,
                   key: GatewayKeyRecord = Depends(_require_key)) -> FileResponse:
        return FileResponse(gateway_tasks.extra_file(key.id, task_id, index))

    @app.post("/gateway/v1/tasks/{task_id}/cancel")
    def task_cancel(task_id: str, key: GatewayKeyRecord = Depends(_require_key)) -> dict:
        task = gateway_tasks.cancel(key.id, task_id)
        return {**_task_view(task), "cancel_outcome": gateway_tasks.cancel_outcome(task)}

    @app.post("/gateway/v1/tasks/cancel")
    async def task_cancel_by_key(request: Request,
                                 key: GatewayKeyRecord = Depends(_require_key)) -> dict:
        try:
            body = await request.json()
        except ValueError as error:
            raise GatewayRequestError(422, "请求体不是 JSON") from error
        idempotency_key = body.get("idempotency_key") if isinstance(body, dict) else None
        if not isinstance(idempotency_key, str) or not 0 < len(idempotency_key) <= 200:
            raise GatewayRequestError(422, "缺少幂等键")
        task = await asyncio.to_thread(gateway_tasks.cancel_by_key, key, idempotency_key)
        return {**_task_view(task), "cancel_outcome": gateway_tasks.cancel_outcome(task)}

    return app


_LAN_NETWORKS = tuple(ipaddress.ip_network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def lan_addresses() -> list[str]:
    """本机在局域网里的 IPv4 地址，只留 10/8、172.16/12、192.168/16。

    路由表的出口不可靠：开着 Clash TUN 时出口是 198.18.0.1 这类虚拟网卡，同事连不上。
    """
    candidates: list[str] = []
    try:
        candidates += [info[4][0] for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)]
    except OSError:
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("10.255.255.255", 1))  # 不发包，只借路由表选出口
            candidates.append(probe.getsockname()[0])
    except OSError:
        pass
    return [address for address in dict.fromkeys(candidates)
            if any(ipaddress.ip_address(address) in network for network in _LAN_NETWORKS)]


class GatewayServer:
    """在 viewer-server 进程里另起一个 uvicorn；开关即时生效，不需要重启主服务。"""

    def __init__(self, host: str = "0.0.0.0") -> None:
        self.host = host
        self._lock = threading.Lock()
        self._server: uvicorn.Server | None = None
        self._thread: threading.Thread | None = None
        self._cleanup_stop = threading.Event()
        self.port: int | None = None
        self.error: str | None = None
        # 应该开着的端口（设置里开着网关）；看护线程据此把意外退出的网关线程、被占的端口重新拉起。
        self._desired_port: int | None = None
        self._supervisor: threading.Thread | None = None
        self._supervisor_stop = threading.Event()

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def start(self, port: int) -> None:
        with self._lock:
            self._desired_port = port
            self._ensure_supervisor()
            if self.running and self.port == port:
                return
            self._stop_locked()
            self._start_locked(port, recover=True)

    def _start_locked(self, port: int, *, recover: bool) -> bool:
        self.error = None
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                probe.bind((self.host, port))
        except OSError:
            self.error = f"端口 {port} 已被占用"
            return False
        if recover:
            # 只在主服务启动 / 设置里打开网关时做；网关线程意外退出后的重启不做——任务线程还在跑。
            gateway_tasks.recover_after_restart()
        gateway_tasks.cleanup()
        gateway_tasks.pump()  # 重启后继续排队与续查的任务
        config = uvicorn.Config(
            create_gateway_app(), host=self.host, port=port, log_level="warning",
            access_log=False, lifespan="off", ws="none",
        )
        server = uvicorn.Server(config)
        # 主线程以外不能装信号处理器；关闭由 should_exit 控制。
        server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        serve = server.serve

        async def serve_watched(sockets=None):
            # 网关事件循环：延迟超过 200 ms 记告警，卡住 30 秒写所有线程的栈（loop_watch）。
            watch = loop_watch.start("网关", warn_after=0.2)
            try:
                await serve(sockets=sockets)
            finally:
                watch.cancel()

        server.serve = serve_watched  # type: ignore[method-assign]
        thread = threading.Thread(target=server.run, daemon=True, name="lan-gateway")
        thread.start()
        self._server, self._thread, self.port = server, thread, port
        self._cleanup_stop = threading.Event()
        threading.Thread(target=self._cleanup_loop, args=(self._cleanup_stop,),
                         daemon=True, name="lan-gateway-cleanup").start()
        return True

    def stop(self) -> None:
        with self._lock:
            self._desired_port = None
            self._supervisor_stop.set()  # 看护线程立即醒来退出
            self._stop_locked()

    def _ensure_supervisor(self) -> None:
        # 已叫停的看护线程可能还没退出：不能复用它，另起一个。
        if (self._supervisor is None or not self._supervisor.is_alive()
                or self._supervisor_stop.is_set()):
            self._supervisor_stop = threading.Event()
            self._supervisor = threading.Thread(target=self._supervise_loop,
                                                args=(self._supervisor_stop,), daemon=True,
                                                name="lan-gateway-supervisor")
            self._supervisor.start()

    def _supervise_loop(self, stop: threading.Event) -> None:
        # Event 的带超时等待而不是 time.sleep：能被 stop() 立即叫停，也不受测试把 time.sleep 换成空操作影响。
        while not stop.wait(SUPERVISE_SECONDS):
            with self._lock:
                if self._desired_port is None:
                    return  # 网关关了：看护退出，下次打开时再起
            try:
                self.supervise_once()
            except Exception:  # noqa: BLE001 — 看护线程不能因为一次失败退出
                logger.exception("网关看护失败")

    def supervise_once(self) -> None:
        """网关应该开着却没在跑（线程意外退出、启动时端口被占）：重新拉起。"""
        with self._lock:
            port = self._desired_port
            if port is None or self.running:
                return
            died = self._thread is not None
            previous_error = self.error
            if died:
                logger.error("网关线程已退出，正在重新启动 port=%s", port)
                self._stop_locked()
            if self._start_locked(port, recover=False):
                logger.warning("网关已重新启动 port=%s", port)
            elif self.error != previous_error:
                logger.warning("网关端口 %s 被占用，稍后重试", port)

    def _stop_locked(self) -> None:
        self._cleanup_stop.set()
        if self._server is not None:
            self._server.should_exit = True
        if self._thread is not None:
            self._thread.join(timeout=10)
        self._server, self._thread, self.port = None, None, None

    @staticmethod
    def _cleanup_loop(stop: threading.Event) -> None:
        while not stop.wait(CLEANUP_INTERVAL_SECONDS):
            try:
                gateway_tasks.cleanup()
            except Exception:  # noqa: BLE001 —— 一次清理失败不能让后续清理永远停掉
                logger.exception("网关定时清理失败")

    def apply(self, config: gateway_keys.GatewayConfig) -> None:
        if config.enabled:
            self.start(config.port)
        else:
            self.stop()

    def apply_saved(self) -> None:
        """按落盘配置启停（主服务启动时用）；配置读不出时网关保持关闭并记下原因，主服务照常启动。"""
        try:
            config = gateway_keys.read_config()
        except gateway_keys.GatewayConfigCorruptError as error:
            logger.error("%s", error)
            with self._lock:
                self._desired_port = None
                self._supervisor_stop.set()
                self._stop_locked()
                self.error = str(error)
            return
        self.apply(config)

    def status(self) -> dict[str, Any]:
        return {"running": self.running, "port": self.port, "error": self.error,
                "addresses": lan_addresses() if self.running else []}


gateway_server = GatewayServer()
