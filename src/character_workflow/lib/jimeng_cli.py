"""Local Dreamina CLI process, account cache and single-flight device authorization."""
from __future__ import annotations

import json
import logging
import math
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from . import jimeng_cli_contract as contract
from . import jimeng_cli_errors as errors
from .net_env import configure_proxy_bypass


def _windows():
    return sys.platform == "win32"


def executable() -> str | None:
    if found := shutil.which("dreamina-canvas"):
        return found
    win = _windows()
    name = "dreamina-canvas.exe" if win else "dreamina-canvas"
    candidates = []
    if install := os.environ.get("DREAMINA_CANVAS_INSTALL_DIR"):
        candidates.append(Path(install) / name)
    # UNVERIFIED: 真机 schema 核对：Windows 安装器的默认目录未公布。
    home = Path(os.environ.get("USERPROFILE") or Path.home()) if win else Path.home()
    candidates.append(home / ".local" / "bin" / name)
    return next((str(p) for p in candidates if p.is_file() and os.access(p, os.X_OK)), None)


@dataclass(frozen=True)
class CliResult:
    exit_code: int
    payload: dict | None
    stderr_tail: str
    command: str = ""

    def checked(self):
        if self.payload and self.payload.get("schemaVersion", "2") != "2":
            raise contract.unreadable(f"{self.command} schemaVersion={self.payload.get('schemaVersion')!r}")
        if self.exit_code or self.payload is None or self.payload.get("ok") is False:
            error = contract.obj(contract.obj(self.payload).get("error"))
            code = error.get("code")
            # 只记子命令、退出码、错误码的原样类型与值、reason：不含提示词、身份与 token。
            logging.getLogger(__name__).warning(
                "即梦 CLI 失败：%s 退出码 %s，error.code=%r（%s），reason=%r", self.command,
                self.exit_code, code, type(code).__name__, error.get("reason"))
            raise errors.translated(self.exit_code, self.payload)
        return self.payload


def _command():
    path = executable()
    if not path:
        raise contract.CliError(errors.NOT_INSTALLED)
    return [path]


def _once(args, deadline, should_cancel):
    if should_cancel and should_cancel():
        raise contract.CliError(errors.CANCELED)
    configure_proxy_bypass(("jimeng.jianying.com", ".jianying.com", ".vlabstatic.com"))
    try:
        proc = subprocess.Popen([*_command(), *args, "--format", "json", "--non-interactive"],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                creationflags=subprocess.CREATE_NO_WINDOW if _windows() else 0)
    except OSError:
        raise contract.CliError(errors.NOT_INSTALLED) from None
    try:
        while True:
            if should_cancel and should_cancel():
                raise contract.CliError(errors.CANCELED)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("即梦 CLI 响应超时")
            try:
                stdout, stderr = proc.communicate(timeout=min(.5, remaining))
                break
            except subprocess.TimeoutExpired:
                continue
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate()
    # CLI 1.5.1 失败时 stdout 为空，错误 JSON 写在 stderr（真机实测 node create 退出码 1）。
    payload = None
    for stream in (stdout, stderr):
        try:
            candidate = json.loads(stream.decode("utf-8", errors="replace"))
        except ValueError:
            continue
        if isinstance(candidate, dict):
            payload = candidate
            break
    # Login diagnostics can echo the device challenge. Never retain those bytes.
    tail = "" if args[0] == "auth" else stderr[-2048:].decode("utf-8", errors="replace")
    return CliResult(proc.returncode, payload, tail, " ".join(args[:2]))


_RETRYABLE = {("auth", "account"), ("model", "ls"), ("operation", "wait"),
              ("operation", "status"), ("resource", "download"), ("node", "quote")}


def run(args, *, timeout, should_cancel=None) -> CliResult:
    deadline = time.monotonic() + timeout
    retry = (tuple(args[:2]) in _RETRYABLE or args[0] == "version"
             or (args[:2] == ["node", "create"] and "--run" not in args))
    for delay in (1, 2, 4, None):
        result = _once(args, deadline, should_cancel)
        if not retry or delay is None or contract.error_code(result.payload) != 40020:
            return result
        time.sleep(min(delay, max(0, deadline - time.monotonic())))


_cache_lock = threading.Lock()
_cache = None


def invalidate():
    global _cache
    with _cache_lock:
        _cache = None


def query_account(*, timeout):
    result = run(["auth", "account"], timeout=timeout)
    if result.exit_code == 11:
        return None, None
    return contract.account(result.checked())


def status(refresh=False):
    global _cache
    with _cache_lock:
        if not refresh and _cache and time.monotonic() < _cache[0]:
            return _cache[1].copy()
        exe = executable()
        value = dict(installed=bool(exe), executable=exe, version=None, logged_in=False,
                     account=None, space=None, error=None, error_action=None)
        if exe:
            try:
                value["version"] = contract.version(run(["version"], timeout=10).checked())
                value["account"], value["space"] = query_account(timeout=20)
                value["logged_in"] = value["account"] is not None
            except (contract.CliError, TimeoutError) as error:
                message = str(error)
                if message == contract.UPDATE:
                    # 设置页本身就是安装方法所在处：只说结论，动作给「安装方法」按钮。
                    value["error"], value["error_action"] = "即梦 CLI 需要更新", "install"
                elif message == contract.UNREADABLE and value["version"]:
                    value["error"] = f"{message}（CLI 版本 {value['version']}）"
                else:
                    value["error"] = message or "检测即梦 CLI 超时"
        _cache = time.monotonic() + 300, value
        return value.copy()


def cached_account():
    """状态缓存里的账号（不发 CLI 请求）；缓存过期或未登录返回 None。"""
    with _cache_lock:
        if _cache and time.monotonic() < _cache[0] and _cache[1].get("logged_in"):
            return dict(_cache[1]["account"] or {})
    return None


_login_lock = threading.Lock()
_login = {"state": "idle"}
_cancel = None


def login_state():
    with _login_lock:
        return _login.copy()


def cancel_login():
    global _login
    with _login_lock:
        if _cancel:
            _cancel.set()
        _login = {"state": "idle"}
        return _login.copy()


def _wait(code, stop):
    deadline = time.monotonic() + 300
    state = {"state": "expired"}
    try:
        while not stop.is_set() and (remaining := deadline - time.monotonic()) > 0:
            seconds = math.ceil(remaining)
            result = run(["auth", "wait", "--device-code", code, "--timeout",
                          "5m" if seconds == 300 else f"{seconds}s"],
                         timeout=remaining, should_cancel=stop.is_set)
            error = contract.error_code(result.payload)
            if error == 40011:
                continue
            if error in (40014, 40015):
                state = {"state": "expired" if error == 40014 else "denied",
                         "error": str(errors.translated(result.exit_code, result.payload))}
            elif contract.login_status(result.checked()) == "logged_in":
                state = {"state": "logged_in"}
                invalidate()
            else:
                raise contract.unreadable("auth wait: 未知 status")
            break
    except TimeoutError:
        pass
    except contract.CliError as error:
        state = {"state": "failed", "error": str(error)}
    if "error" in state:
        state["error"] = state["error"].replace(code, "[redacted]")
    global _login
    with _login_lock:
        if _cancel is stop and not stop.is_set():
            _login = state


def login():
    global _login, _cancel
    with _login_lock:
        if _login["state"] == "pending":
            return _login.copy()
        try:
            payload = run(["auth", "login"], timeout=30).checked()
            state = contract.login_status(payload)
            if state in ("reused", "logged_in"):
                invalidate()
                _login = {"state": "logged_in"}
            elif state == "authorization_required":
                code, url, user_code = contract.challenge(payload)
                _cancel = threading.Event()
                _login = dict(state="pending", verification_url=url, user_code=user_code)
                threading.Thread(target=_wait, args=(code, _cancel), daemon=True).start()
            else:
                raise contract.unreadable("auth login: 未知 status")
        except (contract.CliError, TimeoutError) as error:
            _login = {"state": "failed", "error": str(error)}
        return _login.copy()
