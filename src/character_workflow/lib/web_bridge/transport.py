from typing import Protocol
from urllib.parse import urlsplit

from .errors import DISCONNECTED, WebBridgeError


class CDPTransport(Protocol):
    def send(self, payload: str) -> None: ...
    def recv(self, timeout: float) -> str | None: ...
    def close(self) -> None: ...


class WebSocketTransport:
    def __init__(self, ws_url: str, *, open_timeout: float = 5):
        from websockets.exceptions import WebSocketException
        from websockets.sync.client import connect

        self._ws_exc = WebSocketException
        url = urlsplit(ws_url)
        if (url.scheme != "ws" or url.hostname not in {"127.0.0.1", "localhost"}
                or url.username is not None or url.password is not None):
            raise ValueError("CDP 只接受本机 WebSocket 地址")
        try:
            self._socket = connect(ws_url, proxy=None, max_size=None, open_timeout=open_timeout,
                                   close_timeout=1)
        except (OSError, WebSocketException):
            raise WebBridgeError(DISCONNECTED, "connect") from None

    def send(self, payload: str) -> None:
        try:
            self._socket.send(payload)
        except (OSError, self._ws_exc):
            raise WebBridgeError(DISCONNECTED) from None

    def recv(self, timeout: float) -> str | None:
        try:
            return self._socket.recv(timeout=timeout, decode=True)
        except TimeoutError:
            return None
        except (OSError, self._ws_exc):
            raise WebBridgeError(DISCONNECTED) from None

    def close(self) -> None:
        self._socket.close()
