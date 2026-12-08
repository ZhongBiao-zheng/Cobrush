"""Multiplex commands and event subscriptions over one browser connection."""
from __future__ import annotations

from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
import json
import logging
import queue
import threading
import time
from typing import Any

from .errors import CANCELED, CDP_ERROR, DISCONNECTED, TIMEOUT, WebBridgeError
from .transport import CDPTransport

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class CDPEvent:
    method: str
    params: dict[str, Any]
    session_id: str | None


# None is distinct from every CDPEvent, including browser-level events.
END = None


class EventQueue(queue.Queue[CDPEvent | None]):
    dropped = 0

    def deliver(self, event: CDPEvent | None) -> None:
        try:
            self.put_nowait(event)
        except queue.Full:
            try:
                self.get_nowait()
                self.dropped += 1
            except queue.Empty:
                pass  # The consumer won the race.
            self.put_nowait(event)


@dataclass
class _Pending:
    ready: threading.Event = field(default_factory=threading.Event)
    reply: dict | None = None


class CDPClient:
    def __init__(self, transport: CDPTransport):
        self._transport = transport
        self._lock = threading.Lock()
        self._close_lock = threading.Lock()
        self._transport_closed = False
        self._closed = False
        self._next_id = 0
        self._pending: dict[int, _Pending] = {}
        self._subscriptions: dict[EventQueue, tuple[frozenset[str], str | None]] = {}
        self._reader = threading.Thread(target=self._read, name="cdp-reader", daemon=True)
        self._reader.start()

    def _disconnect(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            for pending in self._pending.values():
                pending.ready.set()
            for events in self._subscriptions:
                events.deliver(END)

    def _read(self) -> None:
        try:
            while not self._closed:
                raw = self._transport.recv(.15)
                if raw is None:
                    continue
                message = json.loads(raw)
                with self._lock:
                    if self._closed:
                        return
                    if "id" in message:
                        if pending := self._pending.get(message["id"]):
                            pending.reply = message
                            pending.ready.set()
                    else:
                        event = CDPEvent(message["method"], message.get("params", {}), message.get("sessionId"))
                        for events, (methods, sid) in self._subscriptions.items():
                            if event.method in methods and sid in ("*", event.session_id):
                                events.deliver(event)
        except Exception:
            # Even malformed protocol input ends the connection. Do not log its contents.
            pass
        finally:
            self._disconnect()

    def send(self, method: str, params: dict | None = None, *, session_id: str | None = None,
             timeout: float = 15, cancel: threading.Event | None = None) -> dict:
        started = time.monotonic()
        if cancel and cancel.is_set():
            raise WebBridgeError(CANCELED, method)
        with self._lock:
            if self._closed:
                raise WebBridgeError(DISCONNECTED, method)
            self._next_id += 1
            command_id = self._next_id
            self._pending[command_id] = pending = _Pending()
        message = {"id": command_id, "method": method, "params": params or {}}
        if session_id is not None:
            message["sessionId"] = session_id
        try:
            try:
                self._transport.send(json.dumps(message, ensure_ascii=False))
            except (OSError, WebBridgeError):
                self._disconnect()
                raise WebBridgeError(DISCONNECTED, method) from None
            while not pending.ready.is_set():
                if cancel and cancel.is_set():
                    raise WebBridgeError(CANCELED, method)
                remaining = timeout - (time.monotonic() - started)
                if remaining <= 0:
                    raise WebBridgeError(TIMEOUT, method)
                pending.ready.wait(min(.1, remaining))
            if pending.reply is None:
                raise WebBridgeError(DISCONNECTED, method)
            if "error" in pending.reply:
                raise WebBridgeError(CDP_ERROR, method, pending.reply["error"].get("message"))
            return pending.reply["result"]
        except WebBridgeError as error:
            log.debug("CDP %s %s %.3fs", method, error.code, time.monotonic() - started)
            raise
        finally:
            with self._lock:
                self._pending.pop(command_id, None)

    @contextmanager
    def subscribe(self, methods: Iterable[str], *, session_id: str | None = "*",
                  maxsize: int = 2000) -> Iterator[EventQueue]:
        if maxsize < 1:
            raise ValueError("订阅队列容量必须为正数")
        events = EventQueue(maxsize)
        with self._lock:
            if self._closed:
                raise WebBridgeError(DISCONNECTED)
            self._subscriptions[events] = (frozenset(methods), session_id)
        try:
            yield events
        finally:
            with self._lock:
                self._subscriptions.pop(events, None)

    def close(self) -> None:
        self._disconnect()
        try:
            with self._close_lock:
                if not self._transport_closed:
                    self._transport_closed = True
                    self._transport.close()
        finally:
            self._reader.join(2)
