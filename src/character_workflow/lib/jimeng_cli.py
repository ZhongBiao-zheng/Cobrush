"""Local Dreamina CLI process, account cache and single-flight device authorization."""
from __future__ import annotations

import logging
import math
import os
import shutil
import subprocess
import sys
import threading
import time
from contextvars import copy_context
from dataclasses import dataclass, field
from pathlib import Path

from . import jimeng_edition as editions
from . import jimeng_cli_contract as contract
from . import jimeng_cli_errors as errors
from .cli_process import run_json
from .net_env import configure_proxy_bypass


def _windows():
    return sys.platform == "win32"


def executable(edition=None) -> str | None:
    edition = edition or editions.current.get()
    win = _windows()
    name = "dreamina-canvas.exe" if win else "dreamina-canvas"
    overseas = editions.INTL.install_dir.resolve()
    if edition == editions.INTL:
        binary = overseas / name
        return str(binary) if binary.is_file() and os.access(binary, os.X_OK) else None
    if found := shutil.which("dreamina-canvas"):
        if not Path(found).resolve().is_relative_to(overseas):
            return found
    candidates = []
    if install := os.environ.get("DREAMINA_CANVAS_INSTALL_DIR"):
        candidates.append(Path(install) / name)
    # UNVERIFIED: 真机 schema 核对：Windows 安装器的默认目录未公布。
    home = Path(os.environ.get("USERPROFILE") or Path.home()) if win else Path.home()
    candidates.append(home / ".local" / "bin" / name)
    return next((str(p) for p in candidates if p.is_file() and os.access(p, os.X_OK)
                 and not p.resolve().is_relative_to(overseas)), None)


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
    edition = editions.current.get()
    if edition.direct_hosts:
        configure_proxy_bypass(edition.direct_hosts)
    profile = ["--profile", edition.profile] if edition.profile else []
    try:
        result = run_json([*_command(), *args, *profile, "--format", "json", "--non-interactive"],
                          deadline=deadline, should_cancel=should_cancel,
                          cancel_error=lambda: contract.CliError(errors.CANCELED),
                          keep_stderr=args[0] != "auth",
                          creationflags=subprocess.CREATE_NO_WINDOW if _windows() else 0)
    except TimeoutError:
        raise TimeoutError("即梦 CLI 响应超时") from None
    except OSError:
        raise contract.CliError(errors.NOT_INSTALLED) from None
    return CliResult(result.exit_code, result.payload, result.stderr_tail, " ".join(args[:2]))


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


@dataclass
class AccountState:
    cache_lock: threading.Lock = field(default_factory=threading.Lock)
    cache: tuple | None = None
    login_lock: threading.Lock = field(default_factory=threading.Lock)
    login: dict = field(default_factory=lambda: {"state": "idle"})
    cancel: threading.Event | None = None


_states = {edition: AccountState() for edition in (editions.CN, editions.INTL)}


def invalidate():
    state = _states[editions.current.get()]
    with state.cache_lock:
        state.cache = None


def query_account(*, timeout):
    result = run(["auth", "account"], timeout=timeout)
    if result.exit_code == 11:
        return None, None
    return contract.account(result.checked())


def status(refresh=False):
    account_state = _states[editions.current.get()]
    with account_state.cache_lock:
        if not refresh and account_state.cache and time.monotonic() < account_state.cache[0]:
            return account_state.cache[1].copy()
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
        if value["error"]:
            value["error"] = editions.localize(value["error"])
        account_state.cache = time.monotonic() + 300, value
        return value.copy()


def cached_account():
    """状态缓存里的账号（不发 CLI 请求）；缓存过期或未登录返回 None。"""
    account_state = _states[editions.current.get()]
    with account_state.cache_lock:
        if account_state.cache and time.monotonic() < account_state.cache[0] and account_state.cache[1].get("logged_in"):
            return dict(account_state.cache[1]["account"] or {})
    return None


def login_state():
    account_state = _states[editions.current.get()]
    with account_state.login_lock:
        return account_state.login.copy()


def cancel_login():
    account_state = _states[editions.current.get()]
    with account_state.login_lock:
        if account_state.cancel:
            account_state.cancel.set()
        account_state.login = {"state": "idle"}
        return account_state.login.copy()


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
        state = {"state": "failed", "error": editions.localize(str(error))}
    if "error" in state:
        state["error"] = editions.localize(state["error"].replace(code, "[redacted]"))
    account_state = _states[editions.current.get()]
    with account_state.login_lock:
        if account_state.cancel is stop and not stop.is_set():
            account_state.login = state


def login():
    account_state = _states[editions.current.get()]
    with account_state.login_lock:
        if account_state.login["state"] == "pending":
            return account_state.login.copy()
        try:
            payload = run(["auth", "login"], timeout=30).checked()
            state = contract.login_status(payload)
            if state in ("reused", "logged_in"):
                invalidate()
                account_state.login = {"state": "logged_in"}
            elif state == "authorization_required":
                code, url, user_code = contract.challenge(payload)
                account_state.cancel = threading.Event()
                account_state.login = dict(state="pending", verification_url=url, user_code=user_code)
                threading.Thread(target=copy_context().run, args=(_wait, code, account_state.cancel), daemon=True).start()
            else:
                raise contract.unreadable("auth login: 未知 status")
        except (contract.CliError, TimeoutError) as error:
            account_state.login = {"state": "failed", "error": editions.localize(str(error))}
        return account_state.login.copy()
