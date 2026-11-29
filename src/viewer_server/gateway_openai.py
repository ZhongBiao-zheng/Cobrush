"""OpenAI-compatible text relay, isolated to the authenticated LAN gateway app."""
from __future__ import annotations

import asyncio
import json
from contextlib import AsyncExitStack

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, StreamingResponse

from character_workflow.lib import gateway_access, gateway_tasks, model_routes
from character_workflow.lib.callers.openai_compat import key_api_root
from character_workflow.lib.llm_protocols import ANTHROPIC_MESSAGES, GEMINI_GENERATE_CONTENT, ProtocolError, anthropic, detect, gemini, translated_chunks
from character_workflow.lib.llm_protocols.agent_cache import CachePolicy
from character_workflow.lib.gateway_text import (
    CALL_TAG_HEADER, TextCall, input_tokens_estimate, valid_call_tag,
)

MAX_BODY_BYTES = 32 * 1024 * 1024
_CAPABILITIES = ("supported_parameters", "architecture", "supported_endpoint_types",
                 "supported_protocols")


class _UpstreamFailure(gateway_tasks.GatewayRequestError):
    """The upstream may have executed; clients must not fail over to a local key."""


class _UpstreamsUnavailable(gateway_tasks.GatewayRequestError):
    def __init__(self, refusal: _UpstreamFailure):
        super().__init__(503, f"网关的供应商都不可用：{refusal}")
        self.upstream_status = refusal.status


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=httpx.Timeout(300, connect=30), trust_env=True)


class _RelayStream(StreamingResponse):
    def __init__(self, content, call, stack):
        super().__init__(content, media_type="text/event-stream")
        self.call, self.stack = call, stack

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            # Also covers disconnects before the body iterator starts.
            await _finish(self.call, "failed")
            await asyncio.shield(self.stack.aclose())


def error_response(error: gateway_tasks.GatewayRequestError) -> JSONResponse:
    message = gateway_tasks._safe_error(error)
    kind = "gateway_upstream_error" if isinstance(error, _UpstreamFailure) else (
        "gateway_unavailable" if error.status == 503 else "gateway_error"
    )
    headers = {"Retry-After": str(error.retry_after)} if error.retry_after is not None else None
    detail = {"message": message, "type": kind, "code": error.status}
    if isinstance(error, _UpstreamsUnavailable):
        detail["upstream_status"] = error.upstream_status
    return JSONResponse({"error": detail}, status_code=error.status, headers=headers)


def _pick(owner, route_id, tried, *, endpoint="chat/completions", params=None, route_order=None, freeze_order=None, consume=False):
    gateway_access.check_route(owner, "text", route_id)
    picked = gateway_tasks._pick_member(route_id, tried, owner, "text", params=params,
                                        route_order=route_order, freeze_order=freeze_order,
                                        consume=consume, wire_protocol=("openai-responses" if endpoint == "responses"
                                                                         else "openai-chat"))
    if picked is None:
        raise gateway_tasks.GatewayRequestError(503, "网关的供应商都不可用")
    return picked


def _text_api_error(status, detail):
    if 400 <= status < 500 and "\\u" in detail:
        # A JSON-escaped refusal has the same meaning as its UTF-8 spelling.
        try:
            detail = json.dumps(json.loads(detail), ensure_ascii=False)
        except (ValueError, RecursionError):
            pass
    return RuntimeError(f"text api {status}: {detail}")


def _reason(error):
    if isinstance(error, (httpx.ConnectError, httpx.ConnectTimeout, httpx.ProxyError)):
        return "unreachable"
    return model_routes.failover_reason(error)


class _UsageScanner:
    """Bounded side-channel SSE reader; forwarded bytes are never modified."""
    def __init__(self, call):
        self.call = call
        self.buffer = b""
        self.dropping = False
        self.failed = False

    def feed(self, chunk):
        for segment in chunk.splitlines(keepends=True):
            ended = segment.endswith((b"\n", b"\r"))
            if not self.dropping:
                self.buffer += segment
                if len(self.buffer) > 1024 * 1024:
                    self.buffer = b""
                    self.dropping = True
            if ended:
                if not self.dropping:
                    self.line(self.buffer)
                self.buffer = b""
                self.dropping = False

    def line(self, line):
        if not line.startswith(b"data:"):
            return
        try:
            payload = json.loads(line[5:].strip())
        except (ValueError, UnicodeDecodeError):
            return
        self.call.usage(payload)
        if isinstance(payload, dict) and (payload.get("error") or payload.get("type") in (
            "error", "response.failed", "response.incomplete",
        )):
            self.failed = True


async def _body(request):
    length = request.headers.get("content-length", "")
    if length.isdigit() and int(length) > MAX_BODY_BYTES:
        raise gateway_tasks.GatewayRequestError(413, "请求体过大")
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > MAX_BODY_BYTES:
            raise gateway_tasks.GatewayRequestError(413, "请求体过大")
    try:
        payload = json.loads(data)
    except (ValueError, UnicodeDecodeError) as error:
        raise gateway_tasks.GatewayRequestError(422, "请求体不是合法 JSON") from error
    if not isinstance(payload, dict) or not isinstance(payload.get("model"), str):
        raise gateway_tasks.GatewayRequestError(422, "缺少模型或请求格式不对")
    if "stream" in payload and not isinstance(payload["stream"], bool):
        raise gateway_tasks.GatewayRequestError(422, "stream 必须是布尔值")
    if "stream_options" in payload and not isinstance(payload["stream_options"], dict):
        raise gateway_tasks.GatewayRequestError(422, "stream_options 必须是对象")
    _check_media_urls(payload)
    return payload, len(data)


def _check_media_urls(value):
    # Only API media references, not prompt text or tool-call argument strings.
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("url", "image_url", "video_url", "audio_url", "file_url"):
                if isinstance(item, str) and not item.startswith(("https://", "http://", "data:")):
                    raise gateway_tasks.GatewayRequestError(422, "素材必须内嵌或使用 HTTP 地址，不能传本机路径")
            _check_media_urls(item)
    elif isinstance(value, list):
        for item in value:
            _check_media_urls(item)


async def _finish(call: TextCall, status: str) -> None:
    # 结算持 gateway_tasks._lock 并读写用量文件：放进线程池，网关事件循环不等锁。
    # shield：客户端断开取消了这个协程时，结算照样做完。
    await asyncio.shield(asyncio.to_thread(call.finish, status))


async def _relay(request, owner, endpoint):
    payload, body_size = await _body(request)
    route_id, streaming = payload["model"], payload.get("stream", False)
    route_order: list[str] = []
    # 选成员（读 KEY 文件、路由锁）与受理（持 gateway_tasks._lock、读用量算预占）都是同步阻塞调用，
    # 不能在网关事件循环里做：锁被图片任务的调度 / 结算占着时，整个网关端口（轮询、健康检查）一起停。
    picked = await asyncio.to_thread(_pick, owner, route_id, [], params=payload,
                                     freeze_order=route_order, consume=True, endpoint=endpoint)
    call_tag = valid_call_tag(request.headers.get(CALL_TAG_HEADER))
    session_id, _, revision = (call_tag or "").removeprefix("studio:").rpartition(":")
    agent_session = session_id if revision.isdecimal() else ""
    call = await asyncio.to_thread(TextCall, owner, route_id, picked,
                                   input_tokens_estimate(payload, body_size), streaming,
                                   route_order=route_order,
                                   call_tag=call_tag)
    if streaming and endpoint == "chat/completions":
        payload["stream_options"] = {"include_usage": True, **payload.get("stream_options", {})}
    handed_off = False
    try:
        while True:
            key, model = picked
            call.member(key, model)
            stack = AsyncExitStack()
            try:
                client = await stack.enter_async_context(_client())
                body = {**payload, "model": model.id}
                adapter = {ANTHROPIC_MESSAGES: anthropic, GEMINI_GENERATE_CONTENT: gemini}.get(model.protocol)
                if adapter is anthropic:
                    url, auth = anthropic.messages_url(key.base_url), anthropic.headers(key.base_url, key.access_key)
                elif adapter is gemini:
                    url = gemini.generate_url(key.base_url, model.id, stream=streaming)
                    auth = gemini.headers(key.access_key)
                else:
                    url, auth = f"{key_api_root(key)}/{endpoint}", {"Authorization": f"Bearer {key.access_key}"}
                inserted_paths = set()
                policy = CachePolicy(key.provider, key_api_root(key), model.id, model.protocol)
                if agent_session and body.get("tools") and policy.capabilities.parallel:
                    body.setdefault("parallel_tool_calls", True)
                if adapter:
                    body = adapter.to_upstream(body)
                if agent_session:
                    body, inserted_paths = policy.apply(body, agent_session)
                response = await stack.enter_async_context(client.stream(
                    "POST", url, headers={**auth, "Content-Type": "application/json",
                                         "Accept": "text/event-stream" if streaming else "application/json"},
                    json=body,
                ))
                if not 200 <= response.status_code < 300:
                    detail = bytearray()
                    async for chunk in response.aiter_bytes():
                        detail.extend(chunk[:65536 - len(detail)])
                        if len(detail) >= 65536:
                            break
                    if policy.reject(response.status_code, bytes(detail), inserted_paths):
                        await stack.aclose()
                        continue  # Same admitted call and member; retry without the rejected markers.
                    body_text = detail.decode("utf-8", errors="replace")
                    if adapter:
                        # The member must never mistake a provider's error for host admission (updating).
                        raise _UpstreamFailure(response.status_code, body_text)
                    raise _text_api_error(response.status_code, body_text)
                call.accepted = True
                if not streaming:
                    raw = await response.aread()
                    result = json.loads(raw)
                    if adapter is anthropic:
                        result = anthropic.from_upstream(result)
                    elif adapter is gemini:
                        result = gemini.from_upstream(result, model.id)
                    if not isinstance(result, dict):
                        raise ValueError("上游响应格式不对")
                    call.usage(result)
                    if result.get("error"):
                        raise ValueError("上游返回错误响应")
                    result["model"] = route_id
                    model_routes.mark_healthy("text", key.alias)
                    await _finish(call, "done")
                    await stack.aclose()
                    return JSONResponse(result)
                # Prime before sending headers: connection failures before any byte may fail over.
                iterator = response.aiter_bytes()
                if adapter:
                    iterator = translated_chunks(iterator, adapter.StreamTranslator(model=route_id))
                first = await anext(iterator, None)
                if first is None:
                    raise ValueError("上游返回空流")
            except Exception as error:
                await stack.aclose()
                if isinstance(error, ProtocolError) and not call.accepted:
                    raise gateway_tasks.GatewayRequestError(422, str(error)) from error
                if isinstance(error, _UpstreamFailure):
                    # Only an explicit refusal can move a request to a different authorized member.
                    # Never probe a different endpoint on this member after a native failure.
                    if not 400 <= error.status < 500:
                        raise
                    reason = _reason(_text_api_error(error.status, error.message))
                    if reason is None:
                        raise
                else:
                    reason = None if call.accepted else _reason(error)
                if reason is None:
                    raise _UpstreamFailure(
                        503, gateway_tasks._safe_error(error),
                    ) from error
                model_routes.cool_down("text", key.alias, reason)
                try:
                    picked = await asyncio.to_thread(_pick, owner, route_id, call.task.route_tried,
                                                     route_order=route_order, params=payload, endpoint=endpoint)
                except gateway_tasks.GatewayRequestError as unavailable:
                    if isinstance(error, _UpstreamFailure) and unavailable.status == 503:
                        raise _UpstreamsUnavailable(error) from error
                    raise
                continue
            except BaseException:
                await stack.aclose()
                raise
            if streaming:
                handed_off = True

                async def stream():
                    scanner = _UsageScanner(call)
                    status = "failed"
                    try:
                        scanner.feed(first)
                        yield first
                        async for chunk in iterator:
                            scanner.feed(chunk)
                            yield chunk
                        if scanner.buffer:
                            scanner.line(scanner.buffer)
                        if not scanner.failed:
                            status = "done"
                            model_routes.mark_healthy("text", key.alias)
                    except (httpx.HTTPError, OSError):
                        # Headers/bytes are already sent. Do not retry or inject a fake SSE event.
                        pass
                    finally:
                        await _finish(call, status)
                        await asyncio.shield(stack.aclose())

                return _RelayStream(stream(), call, stack)
            await stack.aclose()
    finally:
        if not handed_off:
            await _finish(call, "failed")


def _visible_members(owner):
    """这把网关密钥能看到的文本路由与各自首个可用成员；读 KEY 文件与路由锁，在线程池里调用。"""
    visible = []
    for route in model_routes.list_routes("text"):
        if not gateway_access.route_visible(owner, route):
            continue
        members = [m for m in route.members if m.provider != "atelier"
                   and gateway_access.member_in_scope(owner, m) and gateway_access.member_relayable("text", m)]
        # Mixed routes advertise Chat. Describe a member that this entrance can actually select.
        chat = [model_routes._member_key_and_model(m) for m in members if m.protocol != "openai-responses"]
        if chat:
            key, model = next((pair for pair in chat if not detect.agent_tools_unverified(*pair)), chat[0])
        else:
            key, model = model_routes._member_key_and_model(members[0])
        visible.append((route, key, model))
    return visible


async def _model_capabilities(client, key, protocol):
    if protocol == ANTHROPIC_MESSAGES:
        url = anthropic.models_url(key.base_url) + "?limit=1000"
        headers = anthropic.headers(key.base_url, key.access_key)
    elif protocol == GEMINI_GENERATE_CONTENT:
        url = gemini.models_url(key.base_url) + "?pageSize=1000"
        headers = gemini.headers(key.access_key)
    else:
        url = f"{key_api_root(key)}/models"
        headers = {"Authorization": f"Bearer {key.access_key}"}
    response = await client.get(url, headers=headers, timeout=10, follow_redirects=False)
    response.raise_for_status()
    body = response.json()
    if protocol == GEMINI_GENERATE_CONTENT:
        return {item["name"].removeprefix("models/"): {
                    "architecture": {"output_modalities": ["text"]},
                    "supported_parameters": ["tools"] if gemini.can_generate_content(item) else []}
                for item in body.get("models", []) if isinstance(item, dict) and isinstance(item.get("name"), str)}
    return {item["id"]: ({"supported_parameters": ["tools"]} if protocol == ANTHROPIC_MESSAGES else
                         {name: item[name] for name in _CAPABILITIES if name in item})
            for item in body.get("data", []) if isinstance(item, dict) and item.get("id")}


def create_router(require_key):
    router = APIRouter(prefix="/gateway/v1/openai")

    @router.get("/models")
    async def models(owner=Depends(require_key)):
        rows = []
        upstreams = {}
        visible = await asyncio.to_thread(_visible_members, owner)
        async with _client() as client:
            for route, key, model in visible:
                cache_key = (key.alias, model.protocol)
                if cache_key not in upstreams:
                    try:
                        upstreams[cache_key] = await _model_capabilities(client, key, model.protocol)
                    except (httpx.HTTPError, ValueError, TypeError, AttributeError):
                        upstreams[cache_key] = {}
                capabilities = upstreams[cache_key].get(model.id, {"supported_parameters": ["tools"]})
                if detect.agent_tools_unverified(key, model):
                    capabilities = {"architecture": {"output_modalities": ["text"]}, "supported_parameters": []}
                rows.append({"id": route.id, "object": "model", "owned_by": "atelier",
                             **capabilities})
        return {"object": "list", "data": rows}

    @router.post("/chat/completions")
    async def chat(request: Request, owner=Depends(require_key)):
        return await _relay(request, owner, "chat/completions")

    @router.post("/responses")
    async def responses(request: Request, owner=Depends(require_key)):
        return await _relay(request, owner, "responses")

    return router
