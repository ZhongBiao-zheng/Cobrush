"""正向识别「连接建立阶段就失败、请求确定没发出」的网络异常。

只有明确认出来的才算没送达；认不出的一律当成「可能已送达」（调用方按未确认处理，不换家、不重发）。
默认方向是保守的：把一次已送达的请求误判成没送达，会换家重提或自动重试，可能两家各下一单、重复计费；
反过来误判只是让用户手动重试一次。

识别以类型为主，沿 `__cause__` / `__context__` / `args` / urllib3 `MaxRetryError.reason` 找：

- `requests.ConnectTimeout`；urllib3 `NewConnectionError`（含 `NameResolutionError`）、`ConnectTimeoutError`；
- `socket.gaierror`（解析失败）、`ConnectionRefusedError`、`OSError` 的 `ECONNREFUSED`。

类型一个都拿不到时（只有报错文本），才看报文，且只收几种明确的说法。

代理（`ProxyError`）只认一个子情况为没送达：链上是到代理本身的 `NewConnectionError` / `ConnectTimeoutError` /
`NameResolutionError`——连代理都没连上，请求没离开本机（本机代理挂掉，出图失败的常见原因）。代理连上之后的任何失败
（隧道 4xx / 5xx、代理断开）都算可能已送达：请求体可能已经交给代理，本机无从知道代理有没有发往上游。
实测形状：代理端口关着 → ProxyError → MaxRetryError → ProxyError → NewConnectionError → ConnectionRefusedError；
代理回 502 → ProxyError → MaxRetryError → ProxyError → OSError('Tunnel connection failed: 502 Bad Gateway')。

`SSLError` 一律算可能已送达：握手失败多半发生在发请求之前，但证书校验失败与握手后被掐在 requests 里是同一个类型，
分不开。
"""
from __future__ import annotations

import errno
import http.client
import socket
import ssl
import traceback
from functools import lru_cache
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import requests

_MARKERS = (
    "connection refused",
    "failed to establish a new connection",
    "name resolution",
    "failed to resolve",
    "name or service not known",
    "nodename nor servname provided",
    "getaddrinfo failed",
)


@lru_cache(maxsize=1)
def _transport_types():
    import requests
    from urllib3 import exceptions as urllib3_exceptions

    return (
        requests,
        urllib3_exceptions,
        (
            urllib3_exceptions.NewConnectionError,  # NameResolutionError 是它的子类
            urllib3_exceptions.ConnectTimeoutError,
            socket.gaierror,
            ConnectionRefusedError,
        ),
        (requests.exceptions.SSLError, urllib3_exceptions.SSLError),
        (requests.exceptions.ProxyError, urllib3_exceptions.ProxyError),
        (urllib3_exceptions.NewConnectionError, urllib3_exceptions.ConnectTimeoutError),
    )


def _related(error: BaseException) -> list[BaseException]:
    items = (error.__cause__, error.__context__, getattr(error, "reason", None), *error.args)
    return [item for item in items if isinstance(item, BaseException)]


def _walk(error: BaseException) -> list[BaseException]:
    seen: list[BaseException] = []
    pending = [error]
    while pending and len(seen) < 32:
        current = pending.pop()
        if any(current is item for item in seen):
            continue
        seen.append(current)
        pending.extend(_related(current))
    return seen


def initial_handshake_eof(error: requests.exceptions.SSLError) -> bool:
    """Only replay a POST if its original hop failed before urllib3 called conn.request."""
    import requests
    from urllib3 import exceptions as urllib3_exceptions
    from urllib3.connection import HTTPSConnection
    from urllib3.connectionpool import HTTPSConnectionPool

    # Each redirect creates a new PreparedRequest. Replaying the original URL
    # after a later hop failed could submit an already accepted order twice.
    first_send = next((
        frame for frame, _ in traceback.walk_tb(error.__traceback__)
        if frame.f_code is requests.Session.send.__code__
    ), None)
    if (first_send is None or error.request is None
            or first_send.f_locals.get("request") is not error.request):
        return False

    # Follow only the active transport error, never an earlier exception's context.
    outer = error.args[0] if error.args else None
    if not isinstance(outer, urllib3_exceptions.MaxRetryError):
        return False
    cause = outer.reason
    if not isinstance(cause, urllib3_exceptions.SSLError) or not cause.args:
        return False
    eof = cause.args[0]
    if not isinstance(eof, ssl.SSLEOFError):
        return False
    frames = {frame.f_code for frame, _ in traceback.walk_tb(eof.__traceback__)}
    if ssl.SSLSocket.do_handshake.__code__ not in frames:
        return False
    # urlopen establishes the CONNECT tunnel before _make_request. On that path
    # TLS to the origin runs inside _prepare_proxy, before _validate_conn is reached.
    return (HTTPSConnectionPool._validate_conn.__code__ in frames or
            {HTTPSConnectionPool._prepare_proxy.__code__, HTTPSConnection.connect.__code__} <= frames)


def transport_causes(error: BaseException):
    """Walk explicit transport causes. Ignore ambient exceptions from earlier attempts."""
    pending = [error]
    seen = set()
    while pending:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        yield current
        pending.extend(child for child in (current.__cause__, getattr(current, "reason", None),
                                           *current.args) if isinstance(child, BaseException))


def tls_failure_details(error: BaseException) -> tuple[str, str | None] | None:
    """Describe the failing TLS operation for diagnostics only, never for retry decisions."""
    _, _, _, ssl_types, _, _ = _transport_types()
    phase, version = "unknown", None
    is_tls = False
    for cause in transport_causes(error):
        if isinstance(cause, ssl_types):
            is_tls = True
        if not isinstance(cause, ssl.SSLError):
            continue
        is_tls = True
        frames = list(traceback.walk_tb(cause.__traceback__))
        codes = {frame.f_code for frame, _ in frames}
        if ssl.SSLSocket.do_handshake.__code__ in codes:
            phase = "handshake"
        elif http.client.HTTPResponse._read_status.__code__ in codes:
            phase = "read_status"
        elif ssl.SSLSocket.read.__code__ in codes:
            phase = "read"
        elif ssl.SSLSocket.send.__code__ in codes or ssl.SSLSocket.write.__code__ in codes:
            phase = "send"
        for frame, _ in reversed(frames):
            sock = frame.f_locals.get("self")
            if isinstance(sock, ssl.SSLSocket):
                try:
                    version = sock.version()
                except (OSError, ValueError):
                    pass  # The transport may already have closed the failing socket.
                break
        break
    return (phase, version) if is_tls else None


def never_sent(error: BaseException) -> bool:
    """这次失败是不是「连接建立阶段失败、请求确定没发出」。认不出的返回 False。"""
    return _never_sent(error, frozenset())


def _never_sent(error: BaseException, parent_groups: frozenset[int]) -> bool:
    requests_mod, _, connect_types, ssl_types, proxy_types, connect_to_proxy = _transport_types()
    chain = _walk(error)
    groups = [item for item in chain if isinstance(item, BaseExceptionGroup)]
    for group in groups:
        # 不同地址是独立的连接尝试。任何一条可能送达，都不能重发。
        if id(group) in parent_groups or len(parent_groups) >= 32:
            return False
        ancestors = parent_groups | {id(group)}
        if not all(_never_sent(child, ancestors) for child in group.exceptions):
            return False
    if any(isinstance(item, ssl_types) for item in chain):
        return False
    if any(isinstance(item, proxy_types) for item in chain):
        # 经代理：只有连代理本身都没连上才算没送达（NameResolutionError 是 NewConnectionError 的子类）。
        return any(isinstance(item, connect_to_proxy) for item in chain)
    if groups or isinstance(error, requests_mod.exceptions.ConnectTimeout):
        return True
    for item in chain:
        if isinstance(item, connect_types):
            return True
        if isinstance(item, OSError) and item.errno == errno.ECONNREFUSED:
            return True
    # 拿到了别的异常对象（ProtocolError、RemoteDisconnected、ReadTimeoutError……）：按类型就是认不出。
    if len(chain) > 1:
        return False
    text = str(error).lower()
    return any(marker in text for marker in _MARKERS)
