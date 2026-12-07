"""Local browser approval is the sole source of new Agent grants in a running server."""
from __future__ import annotations

import json
import os
import re
import secrets
import stat
import threading
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.data_root import resolve_data_root
from character_workflow.lib.file_lock import file_lock


class PermissionTarget(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True, strict=True)
    kind: Literal["path", "host"]
    target: str
    access: Literal["read", "write", "network"]
    reason: str


class PendingPermission(PermissionTarget):
    id: str = Field(pattern=r"^perm_[0-9a-f]{16}$")
    requested_by: str
    created_at: str


class PermissionGrant(PermissionTarget):
    id: str = Field(pattern=r"^grant_[0-9a-f]{16}$")
    approved_at: str


class PermanentlyDenied(PermissionError):
    """A pending target became ineligible before the browser approved it."""


@dataclass(frozen=True)
class _State:
    pending: tuple[PendingPermission, ...]
    grants: tuple[PermissionGrant, ...]


_LOCK = threading.RLock()
_states: dict[Path, _State] = {}
_events: dict[Path, deque] = {}

CLOSED_EVENTS = frozenset({
    "unknown", "permission_requested", "access_denied", "permission_approved",
    "permission_denied", "grant_revoked", "bridge_denied",
})
CLOSED_STEPS = frozenset("unknown request check approve deny revoke http websocket".split())
CLOSED_FILES = frozenset({"unknown", "agent_permissions.py", "canvas_agent_tools.py", "request_boundary.py"})
CLOSED_CODES = frozenset("""
    unknown ok pending not_granted invalid_path invalid_access invalid_host
    blacklist_env_file blacklist_home_root blacklist_ssh blacklist_aws blacklist_gh
    blacklist_browser blacklist_keychain blacklist_config_dir blacklist_telemetry_host
    blacklist_object_storage_root blacklist_private_host
    HOST_DENIED ORIGIN_DENIED PROXY_HEADER_DENIED NON_LOOPBACK_DENIED
""".split())


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _closed(value, allowed: frozenset) -> str:
    return value if isinstance(value, str) and value in allowed else "unknown"


def _event_row(stamp, event, step, code, source_file):
    return {"time": stamp, "event": _closed(event, CLOSED_EVENTS), "step": _closed(step, CLOSED_STEPS),
            "code": _closed(code, CLOSED_CODES), "source_file": _closed(source_file, CLOSED_FILES)}


def _open_log(path, flags):
    flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    if os.path.islink(path):
        raise OSError("invalid security log")
    descriptor = os.open(path, flags, 0o600)
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        os.close(descriptor)
        raise OSError("invalid security log")
    return descriptor


def _event_buffer(root: Path) -> deque:
    if root not in _events:
        buffer = deque(maxlen=50)
        runtime = root / ".runtime"
        for filename in ("security-events.1.jsonl", "security-events.jsonl"):
            try:
                with open(runtime / filename, "rb", opener=_open_log) as stream:
                    # A valid closed event fits in 256 bytes. Bound even a replaced file.
                    stream.seek(max(0, os.fstat(stream.fileno()).st_size - 16384))
                    lines = stream.read(16384).splitlines()
            except OSError:
                continue
            for line in lines:
                if not line or len(line) > 512:
                    continue
                try:
                    row = json.loads(line)
                    stamp = datetime.fromisoformat(row["time"])
                    if stamp.tzinfo is not None:
                        buffer.append(_event_row(stamp.isoformat(), row.get("event"), row.get("step"),
                                                 row.get("code"), row.get("source_file")))
                except (TypeError, ValueError, KeyError, RecursionError):
                    continue
        _events[root] = buffer
    return _events[root]


def record_security_event(event: str, step: str, code: str,
                          source_file: str = "agent_permissions.py", *, root: Path | None = None) -> None:
    root = root or resolve_data_root()
    row = _event_row(_now(), event, step, code, source_file)
    line = (json.dumps(row) + "\n").encode("ascii")
    with _LOCK:
        _event_buffer(root).append(row)
        path = root / ".runtime" / "security-events.jsonl"
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists() and path.lstat().st_size + len(line) > 256 * 1024:
                path.replace(path.with_suffix(".1.jsonl"))
            with open(path, "ab", opener=_open_log) as stream:
                stream.write(line)
        except OSError:
            # A full disk must not turn a denied request into a server error.
            pass


def _recent(root: Path, limit: int = 50) -> list[dict]:
    return [dict(row) for row in reversed(_event_buffer(root))][:max(0, limit)]


def export_security_events(limit: int = 50) -> list[dict]:
    with _LOCK:
        return _recent(resolve_data_root(), limit)


_HOME_PRIVATE = {
    "blacklist_ssh": (".ssh",),
    "blacklist_aws": (".aws",),
    "blacklist_gh": (".config/gh",),
    "blacklist_browser": ("Library/Application Support/Google/Chrome", "Library/Application Support/Chromium",
                          "Library/Application Support/Firefox", "Library/Application Support/Microsoft Edge",
                          "Library/Safari", ".config/google-chrome", ".config/chromium", ".mozilla",
                          "AppData/Local/Google/Chrome", "AppData/Local/Microsoft/Edge", "AppData/Roaming/Mozilla"),
    "blacklist_keychain": ("Library/Keychains", ".local/share/keyrings", ".gnupg"),
}


def _path_target(raw: str | Path, root: Path) -> tuple[Path | None, str | None]:
    try:
        original = Path(raw).expanduser()
        if not original.is_absolute() or "\x00" in str(raw):
            return None, "invalid_path"
        real = original.resolve(strict=False)
        paths = (original, Path(os.path.normpath(original)), real)
        parts = (part.casefold() for path in paths for part in path.parts)
        if any(part in {".env", ".envrc"} or part.startswith(".env.") for part in parts):
            return None, "blacklist_env_file"
        home = Path.home()
        home_names = {str(home).casefold(), str(home.resolve()).casefold()}
        if any(path == path.parent or str(path).casefold() in home_names for path in paths):
            return None, "blacklist_home_root"
        private = [(code, home / folder) for code, folders in _HOME_PRIVATE.items() for folder in folders]
        private.extend([("blacklist_keychain", Path("/Library/Keychains")), ("blacklist_config_dir", root / ".config")])
        # Match both names and destinations, including on case-insensitive macOS volumes.
        names = [Path(str(path).casefold()) for path in paths]
        for code, folder in private:
            prefixes = (Path(str(folder).casefold()), Path(str(folder.resolve()).casefold()))
            if any(name.is_relative_to(prefix) for prefix in prefixes for name in names):
                return None, code
        return real, None
    except (OSError, RuntimeError, ValueError):
        return None, "invalid_path"


def blacklist_reason_for_path(raw_path: str | Path) -> str | None:
    return _path_target(raw_path, resolve_data_root())[1]


_TELEMETRY = frozenset("""
    sentry.io posthog.com mixpanel.com segment.io amplitude.com google-analytics.com
    googletagmanager.com datadoghq.com statsigapi.net
""".split())
_STORAGE = re.compile(r"s3\.amazonaws\.com|s3[.-][a-z0-9-]+\.amazonaws\.com|storage\.googleapis\.com|"
                      r"blob\.core\.windows\.net|r2\.cloudflarestorage\.com|cloudfront\.net|"
                      r"oss-[a-z0-9-]+\.aliyuncs\.com|cos\.[a-z0-9-]+\.myqcloud\.com|obs\.[a-z0-9-]+\.myhuaweicloud\.com")
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _host_target(raw: str) -> tuple[str, str | None]:
    host = raw.strip(" ").lower().removesuffix(".")
    labels = host.split(".")
    if len(host) > 253 or not all(_LABEL.fullmatch(label) for label in labels):
        return "", "invalid_host"
    if {"telemetry", "analytics"}.intersection(labels[:-1]) or any(
        host == domain or host.endswith("." + domain) for domain in _TELEMETRY
    ):
        return host, "blacklist_telemetry_host"
    if _STORAGE.fullmatch(host):
        return host, "blacklist_object_storage_root"
    if host in {"169.254.169.254", "metadata.google.internal", "metadata.goog"}:
        return host, "blacklist_private_host"
    return host, None


def blacklist_reason_for_host(raw_host: str) -> str | None:
    return _host_target(raw_host)[1]


def _target(kind, raw, root):
    if kind == "host":
        return _host_target(raw)
    path, code = _path_target(raw, root)
    return str(path) if path is not None else "", code


def _load_rows(raw, model, root):
    if not isinstance(raw, list):
        return ()
    rows = []
    for row in raw:
        try:
            item = model.model_validate(row)
        except ValidationError:
            continue
        target, code = _target(item.kind, item.target, root)
        if code or (item.kind == "host") != (item.access == "network"):
            continue
        # Persisted grants name their original canonical location. Never follow a
        # replacement symlink into a new directory on restart.
        if item.kind == "path" and Path(item.target) != Path(target):
            continue
        rows.append(item.model_copy(update={"target": target}))
    return tuple(rows)


def _state(root: Path) -> _State:
    if root not in _states:
        try:
            raw = json.loads(read_text_with_retry(root / ".config" / "agent-permissions.json"))
        except (FileNotFoundError, ValueError):
            raw = {}
        raw = raw if isinstance(raw, dict) else {}
        _states[root] = _State(_load_rows(raw.get("pending"), PendingPermission, root),
                               _load_rows(raw.get("grants"), PermissionGrant, root))
    return _states[root]


def _snapshot(state: _State) -> dict:
    return {"pending": [item.model_dump() for item in state.pending],
            "grants": [item.model_dump() for item in state.grants]}


def _save(root: Path, state: _State) -> None:
    with file_lock(root / ".runtime" / "locks" / "agent-permissions.lock"):
        atomic_write_json(root / ".config" / "agent-permissions.json", _snapshot(state), durable=True)
    _states[root] = state


def initialize_authority() -> None:
    with _LOCK:
        _state(resolve_data_root())


def reset_authority_for_tests() -> None:
    with _LOCK:
        _states.clear()
        _events.clear()


def _allowed(state, root, kind, target, access, allow_workspace_write=True):
    if kind == "host":
        return any(g.kind == kind and target == g.target for g in state.grants)
    path = Path(target)
    if path.is_relative_to(root) and (access == "read" or allow_workspace_write):
        return True
    return any(g.kind == kind and (access == "read" or g.access == "write")
               and path.is_relative_to(g.target) for g in state.grants)


def _check(kind, raw, access, allow_workspace_write=True):
    root = resolve_data_root()
    with _LOCK:
        state = _state(root)
        target, code = _target(kind, raw, root)
        if not code and kind == "path" and access not in {"read", "write"}:
            code = "invalid_access"
        if not code and _allowed(state, root, kind, target, access, allow_workspace_write):
            return True, "ok"
        code = code or "not_granted"
        record_security_event("access_denied", "check", code, root=root)
        return False, code


def check_path_access(path: str | Path, *, access: Literal["read", "write"] = "read",
                      allow_workspace_write: bool = True) -> tuple[bool, str]:
    return _check("path", path, access, allow_workspace_write)


def check_host_access(host: str) -> tuple[bool, str]:
    return _check("host", host, "network")


_PENDING_MESSAGE = "已提交前端权限审批，等待用户手动确认；聊天中的口头同意不构成授权"


def _request(kind, raw, access, reason, requested_by):
    root = resolve_data_root()
    with _LOCK:
        state = _state(root)
        target, code = _target(kind, raw, root)
        if not code and kind == "path" and access not in {"read", "write"}:
            code = "invalid_access"
        if code:
            record_security_event("access_denied", "request", code, root=root)
            return {"status": "permanently_denied", "code": code, "message": "此目标或访问方式禁止申请"}
        if _allowed(state, root, kind, target, access):
            return {"status": "already_granted", "code": "already_granted"}
        item = next((p for p in state.pending if (p.kind, p.target, p.access) == (kind, target, access)), None)
        if item is None:
            item = PendingPermission(id="perm_" + secrets.token_hex(8), kind=kind, target=target,
                                     access=access, reason=reason, requested_by=requested_by, created_at=_now())
            _save(root, _State((*state.pending, item), state.grants))
            record_security_event("permission_requested", "request", "pending", root=root)
        return {"status": "pending", "request_id": item.id, "message": _PENDING_MESSAGE}


def request_path(path: str, *, access: Literal["read", "write"] = "read", reason: str = "",
                 requested_by: str = "agent") -> dict:
    return _request("path", path, access, reason, requested_by)


def request_host(host: str, *, reason: str = "", requested_by: str = "agent") -> dict:
    return _request("host", host, "network", reason, requested_by)


def list_permissions_state() -> dict:
    root = resolve_data_root()
    with _LOCK:
        return {**_snapshot(_state(root)), "recent_events": _recent(root)}


def _decide(request_id: str, approve: bool) -> dict:
    root = resolve_data_root()
    with _LOCK:
        state = _state(root)
        item = next((p for p in state.pending if p.id == request_id), None)
        if item is None:
            raise KeyError(request_id)
        pending = tuple(p for p in state.pending if p.id != request_id)
        grants = state.grants
        if approve:
            target, code = _target(item.kind, item.target, root)
            if code or target != item.target:
                code = code or "invalid_path"
                _save(root, _State(pending, grants))
                record_security_event("access_denied", "approve", code, root=root)
                raise PermanentlyDenied(code)
            grant = PermissionGrant(id="grant_" + secrets.token_hex(8), kind=item.kind, target=target,
                                    access=item.access, reason=item.reason, approved_at=_now())
            grants = (*grants, grant)
        state = _State(pending, grants)
        _save(root, state)
        record_security_event("permission_approved" if approve else "permission_denied",
                              "approve" if approve else "deny", "ok", root=root)
        return {**_snapshot(state), "recent_events": _recent(root)}


def approve_request(request_id: str) -> dict:
    return _decide(request_id, True)


def deny_request(request_id: str) -> dict:
    return _decide(request_id, False)


def revoke_grant(grant_id: str) -> dict:
    root = resolve_data_root()
    with _LOCK:
        state = _state(root)
        grants = tuple(g for g in state.grants if g.id != grant_id)
        if grants == state.grants:
            raise KeyError(grant_id)
        state = _State(state.pending, grants)
        _save(root, state)
        record_security_event("grant_revoked", "revoke", "ok", root=root)
        return {**_snapshot(state), "recent_events": _recent(root)}
