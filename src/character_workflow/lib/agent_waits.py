"""Live generation waits. Only the viewer event loop changes their state."""
from __future__ import annotations

import asyncio
from collections import Counter
from contextlib import contextmanager
from contextvars import ContextVar


_available = {}
_tool = ContextVar("generation_wait_tool", default=None)


class TurnWaits:
    def __init__(self, workspace, notify):
        self.workspace = workspace
        self.notify = notify
        self.key = workspace.project_id, workspace.session_id
        self.pending = Counter()
        self.waiting = Counter()
        self.signal = None
        self.closed = False

    @property
    def detached(self):
        return self.signal is not None and self.signal.done()

    def publish(self):
        available = bool(self.waiting) and self.pending <= self.waiting and not (self.detached or self.closed)
        if available == (_available.get(self.key) is self):
            return
        if available:
            _available[self.key] = self
        else:
            _available.pop(self.key)
        self.notify(self.workspace.event, {**self.workspace.address(), "kind": "session",
                                          "detachable": available})

    def answered(self, call_id):
        if self.pending[call_id] > 0:
            self.pending[call_id] -= 1
        self.publish()

    def close(self):
        self.closed = True
        self.publish()


def detachable(project_id, session_id):
    return (project_id, session_id) in _available


def request_detach(project_id, session_id):
    waits = _available.get((project_id, session_id))
    if waits is None:
        return False
    waits.signal.set_result(None)
    waits.publish()
    return True


@contextmanager
def tool(waits, call_id):
    token = _tool.set((waits, call_id) if waits is not None else None)
    try:
        yield
    finally:
        _tool.reset(token)


@contextmanager
def polling():
    current = _tool.get()
    if current is None:
        yield None
        return
    waits, call_id = current
    if waits.signal is None:
        waits.signal = asyncio.get_running_loop().create_future()
    waits.waiting[call_id] += 1
    waits.publish()
    try:
        yield waits.signal
    finally:
        waits.waiting[call_id] -= 1
        if not waits.waiting[call_id]:
            del waits.waiting[call_id]
        waits.publish()


class WaitDetached(Exception):
    def __init__(self, views, id_field):
        runs = {}
        for identifier, view in views.items():
            if "lookup_error" in view:
                runs[identifier] = {"lookup_error": view["lookup_error"]}
            else:
                status = view["status"]
                runs[identifier] = {"status": "running" if status in {"pending", "pending_confirm"} else status}
        self.receipt = {
            "detached": True,
            "note": f"用户发了新消息，这些任务在后台继续生成；需要时用 wait_for_run / get_run 按 {id_field} 查看",
            "runs": runs,
        }
