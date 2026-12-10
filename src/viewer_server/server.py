"""Viewer server entry — start/stop/open-browser CLI."""
from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from typing import TYPE_CHECKING

import uvicorn

sys.path.insert(0, str(Path(__file__).parent.parent))

from character_workflow.lib import data_root  # noqa: E402
from character_workflow.lib import net_env  # noqa: E402
from character_workflow.lib.file_lock import try_file_lock  # noqa: E402
from character_workflow.lib.win_subprocess import (  # noqa: E402
    detached_no_window_kwargs, no_window_kwargs,
)
from viewer_server.connection_status import (  # noqa: E402
    INSTANCE_ENV, new_instance_id, probe_connection_status,
)
from viewer_server.pid import (  # noqa: E402
    _is_alive, cleanup_stale_pid, is_viewer_server_process, read_instance, read_pid, read_port,
    write_instance, write_pid, write_port,
)
from viewer_server.server_logging import log_config  # noqa: E402


DEFAULT_PORT = 5174
_BOOTSTRAP = Path(__file__).resolve().parents[2] / "scripts" / "bootstrap.py"

if TYPE_CHECKING:
    from fastapi import FastAPI


def _bootstrap_gate(background: bool) -> bool:
    """Check deps before launching uvicorn. Returns True if ready to start.

    needs_uv      → print install command, exit (cannot auto-install uv).
    needs_venv    → foreground: prompt Y/n; background: auto-install.
    other states  → handled by Web onboarding (data-root, keys); pass through.
    """
    # 必须显式 encoding="utf-8"：bootstrap.py 输出 UTF-8 JSON，但 Windows 父进程
    # 默认按 GBK 解码子进程管道，遇中文/特殊字节 reader 线程会抛 UnicodeDecodeError
    # 致 stdout=None，再 json.loads(None) 崩 TypeError。errors="replace" 再兜一层。
    check = subprocess.run(
        [sys.executable, str(_BOOTSTRAP), "--check"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        **no_window_kwargs(),
    )
    if check.returncode != 0:
        print(f"bootstrap --check failed: {check.stderr}", file=sys.stderr)
        return False
    if not (check.stdout or "").strip():
        print(f"bootstrap --check 无输出，无法判断依赖状态。stderr: {check.stderr}", file=sys.stderr)
        return False
    state = json.loads(check.stdout)
    status = state.get("status")

    if status == "needs_uv":
        print(f"缺少 uv，请先安装：\n  {state['next_action'].removeprefix('安装 uv: ')}")
        return False

    if status == "needs_venv":
        if background:
            print("依赖未安装/已过期，自动运行 bootstrap.py --ensure-venv …")
            ok = _run_ensure_venv()
            if not ok:
                return False
        else:
            print("依赖未安装或已过期 (pyproject.toml 变化)。一键安装？[Y/n] ", end="", flush=True)
            ans = sys.stdin.readline().strip().lower()
            if ans in ("", "y", "yes"):
                ok = _run_ensure_venv()
                if not ok:
                    return False
            else:
                print("已取消。手动安装：uv run python scripts/bootstrap.py --ensure-venv")
                return False

    return True


def _run_ensure_venv() -> bool:
    proc = subprocess.run(
        [sys.executable, str(_BOOTSTRAP), "--ensure-venv"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace",
        **no_window_kwargs(),
    )
    if proc.returncode != 0:
        if proc.stderr:
            print(proc.stderr, file=sys.stderr, end="")
        print(f"bootstrap --ensure-venv 失败 (exit={proc.returncode})", file=sys.stderr)
        return False
    return True


def _spawn_detached(cmd: list[str], *, cwd: str, env: dict[str, str], log_path: Path) -> int:
    """Cross-platform: detach a subprocess so the parent can exit while it keeps running.

    原始 stdout/stderr 保留启动异常；配置成功后的应用日志独立按天轮转，
    避免此父进程传下来的文件句柄阻止 Windows 重命名 server.log。
    """
    log = open(log_path, "wb")  # noqa: SIM115 — 句柄交给子进程，父进程随后退出
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
        cwd=cwd, env=env,
        **detached_no_window_kwargs(),
    )
    log.close()
    return proc.pid


def _terminate(pid: int) -> bool:
    """Send terminate signal cross-platform. Returns True if signal was delivered."""
    if sys.platform == "win32":
        result = subprocess.run(
            ["taskkill", "/F", "/PID", str(pid)],
            capture_output=True,
            **no_window_kwargs(),
        )
        return result.returncode == 0
    try:
        os.kill(pid, signal.SIGTERM)
        return True
    except ProcessLookupError:
        return False


def _find_free_port(start: int) -> int:
    port = start
    while port < start + 100:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            # 刚停掉的服务留下的 TIME_WAIT 会让裸 bind 失败，把端口一路推到 5175/5176；uvicorn 自己
            # 带 SO_REUSEADDR 能绑上，探测要用同样的口径。Windows 上这个选项会放行抢占正在监听的端口，不开。
            if sys.platform != "win32":
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                port += 1
    raise RuntimeError(f"No free port in range {start}-{start+100}")


def _server_responds(port: int, instance_id: str | None) -> bool:
    if instance_id is None:
        return False
    status = probe_connection_status(port)
    return status is not None and status.instance_id == instance_id


STOP_TIMEOUT_SECONDS = 20.0


FORCE_KILL_WAIT_SECONDS = 5.0


def _force_kill(pid: int) -> bool:
    """优雅停止超时后的兜底：SSE 长连接会让 uvicorn 的 graceful shutdown 永远等不完。"""
    if sys.platform == "win32":
        return _terminate(pid)  # taskkill /F 本就是强制
    try:
        os.kill(pid, signal.SIGKILL)
        return True
    except ProcessLookupError:
        return False


def _wait_for_exit(pid: int, *, timeout: float = STOP_TIMEOUT_SECONDS) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _is_alive(pid):
            return True
        time.sleep(0.2)
    return False


def _wait_for_server(port: int, instance_id: str, *, timeout: float = 8.0) -> bool:
    deadline = time.monotonic() + timeout
    backoff = (0.04, 0.06, 0.1, 0.15, 0.2)
    step = 0
    while time.monotonic() < deadline:
        if _server_responds(port, instance_id):
            return True
        time.sleep(backoff[min(step, len(backoff) - 1)])
        step += 1
    return False


def _bundled() -> bool:
    return Path(sys.executable).resolve().is_relative_to(_BOOTSTRAP.parent.parent.parent / "python")


def _recover_data_root_move() -> None:
    """上次更换数据目录在提交窗口里被强退：先补完或退回，再按（可能变了的）数据目录找运行记录。"""
    from character_workflow.lib import data_root_move

    try:
        outcome = data_root_move.recover_interrupted()
    except OSError as error:
        print(f"上次更换数据目录未完成，自动处理失败：{error}", file=sys.stderr)
        return
    if outcome == "rolled_back":
        print(f"上次更换数据目录没有完成，已退回原目录：{data_root.resolve_data_root()}", file=sys.stderr)


def cmd_start(background: bool = False, *, open_browser: bool = True, skip_check: bool = False) -> None:
    from viewer_server.bundle_update import start_allowed
    _recover_data_root_move()
    if not start_allowed(data_root.runtime_dir()):
        print("正在更新，请稍后重试。", file=sys.stderr)
        sys.exit(1)
    bundled = _bundled()
    # Source dependency repair may stop the old server and therefore takes its own lock.
    if not bundled and not _bootstrap_gate(background):
        sys.exit(1)

    # 国产厂商 host 绕过系统/坏代理（NO_PROXY）：覆盖 Studio 后台出图与 models-preview 等服务端调用。
    net_env.configure_proxy_bypass()

    runtime = data_root.runtime_dir()
    runtime.mkdir(parents=True, exist_ok=True)
    # Two launchers must not overwrite each other's PID/port/instance before either server is ready.
    with try_file_lock(runtime / "server.start.lock") as acquired:
        if not acquired:
            print("工坊正在启动或停止，请稍后重试。", file=sys.stderr)
            sys.exit(1)
        if not start_allowed(runtime):
            print("正在更新，请稍后重试。", file=sys.stderr)
            sys.exit(1)
        # Bundle --check may update the shared release cache: keep it inside the start lock.
        # A bundle never needs uv or a venv, so its gate only runs `bootstrap --check` (which also
        # refreshes the release cache). The desktop shell skips it: the page asks for the same
        # check right after it loads (/api/onboarding/status), and the server checks updates itself.
        if bundled and not skip_check and not _bootstrap_gate(background):
            sys.exit(1)
        foreground = _start_locked(runtime, background=background, open_browser=open_browser)
    if foreground is not None:
        app, port = foreground
        uvicorn.run(app, host="127.0.0.1", port=port, log_level="info", log_config=log_config(runtime),
                    proxy_headers=False, timeout_graceful_shutdown=3)


def _start_locked(runtime: Path, *, background: bool, open_browser: bool = True) -> tuple[FastAPI, int] | None:
    cleanup_stale_pid(runtime)

    existing_pid = read_pid(runtime)
    if existing_pid:
        port = read_port(runtime) or DEFAULT_PORT
        instance_id = read_instance(runtime)
        status = probe_connection_status(port)
        if instance_id is not None and status is not None and status.instance_id == instance_id:
            url = f"http://127.0.0.1:{port}/"
            print(f"工坊已在运行，正在打开浏览器：{url}")
            if open_browser:
                cmd_open_browser()
            return None
        # A living but unverified process may still be generating. Never start another writer.
        if status is None and is_viewer_server_process(existing_pid):
            # 自家进程还在但不应答（卡死 / 尚未起完）：stop 会按命令行核对后终止它。
            print(
                f"工坊进程仍在运行但无应答（pid={existing_pid}）。"
                "请先执行 `stop` 子命令停止它，再重新启动。未覆盖记录或启动第二个服务。",
                file=sys.stderr,
            )
        elif instance_id is None:
            # Trigger: 记录来自不写 server.instance 的旧版本，升级后老服务还在跑
            # Why: 旧服务没有 /api/connection/status，永远验不过；用户唯一出口就是这里的 stop
            # Outcome: 指到可执行的 stop，由 stop 按 legacy 规则终止记录里的 PID
            print(
                f"旧版本工坊仍在运行（pid={existing_pid}）。"
                "请先执行 `stop` 子命令停止它，再重新启动。未覆盖记录或启动第二个服务。",
                file=sys.stderr,
            )
        else:
            print(
                "已有存活的工坊启动记录，但无法验证运行实例。"
                "请检查原启动终端，从原入口正常停止后再启动。未覆盖记录或启动第二个服务。",
                file=sys.stderr,
            )
        sys.exit(1)

    port = _find_free_port(DEFAULT_PORT)
    instance_id = new_instance_id()
    write_port(runtime, port)
    write_instance(runtime, instance_id)

    if background:
        # 后台启动（Skill 调用路径）：非阻塞，只在首次启动时开浏览器
        project_root = str(Path(__file__).parent.parent.parent)
        env = os.environ.copy()
        env[INSTANCE_ENV] = instance_id
        src_path = str(Path(__file__).parent.parent)
        env["PYTHONPATH"] = (
            f"{src_path}{os.pathsep}{env['PYTHONPATH']}"
            if env.get("PYTHONPATH") else src_path
        )
        config_path = runtime / "server-logging.json"
        config_path.write_text(json.dumps(log_config(runtime)), encoding="utf-8")
        pid = _spawn_detached(
            [sys.executable, "-m", "uvicorn",
             "viewer_server.server_app:build_app", "--factory",
             "--host", "127.0.0.1", "--port", str(port), "--log-level", "info",
             # 浏览器的 /events SSE 长连接不会自己断，不设上限 SIGTERM 后永远停在
             # "Waiting for connections to close"，一键启动的 stop→start 就卡死。
             "--timeout-graceful-shutdown", "3", "--log-config", str(config_path)],
            cwd=project_root,
            env=env,
            log_path=runtime / "server-startup.log",
        )
        write_pid(runtime, pid)
        if not _wait_for_server(port, instance_id):
            print(
                "工坊启动后尚未通过实例验证，未打开浏览器。"
                "请检查服务启动情况；再次启动不会另开第二个服务。",
                file=sys.stderr,
            )
            sys.exit(1)
        print(f"viewer-server started at http://127.0.0.1:{port}/ (pid={pid})")
        if open_browser:
            cmd_open_browser()
        return None
    else:
        # 前台启动（终端 A 手动路径）：阻塞直到 Ctrl-C
        write_pid(runtime, os.getpid())
        print(f"viewer-server starting at http://127.0.0.1:{port}/")
        from viewer_server.server_app import build_app  # late import
        return build_app(instance_id=instance_id), port


def cmd_stop() -> None:
    runtime = data_root.runtime_dir()
    with try_file_lock(runtime / "server.start.lock") as acquired:
        if not acquired:
            print("工坊正在启动或停止，请稍后重试。", file=sys.stderr)
            sys.exit(1)
        _stop_locked(runtime)


def _stop_locked(runtime: Path, *, reason: str = "normal") -> None:
    cleanup_stale_pid(runtime)
    pid = read_pid(runtime)
    if not pid:
        print("viewer-server not running")
        return
    port = read_port(runtime) or DEFAULT_PORT
    instance_id = read_instance(runtime)
    # 没有 instance 记录 = 旧版本写下的 PID，无法用实例验证；这条记录是本启动器自己写的，照旧发停止信号。
    # 有 instance 记录却验不过：端口无应答且命令行核对是自家 viewer-server（卡死）照常停止；
    # 端口上答的是别的实例、或命令行核对不了，绝不碰记录里的 PID。
    status = probe_connection_status(port) if instance_id is not None else None
    verified = status is not None and status.instance_id == instance_id
    if instance_id is not None and not verified and (
        status is not None or is_viewer_server_process(pid) is not True
    ):
        print("无法验证运行实例，未向该 PID 发送停止信号。请检查原启动终端。", file=sys.stderr)
        sys.exit(1)
    _record_stop(runtime, pid, reason)
    if not _terminate(pid):
        print(f"pid {pid} not found — cleaning stale PID")
        cleanup_stale_pid(runtime)
        return
    print(f"sent terminate signal to pid {pid}")
    # 一键启动脚本是 stop 紧接 start：不等进程真正退出，start 会读到「还活着但已不应答」的
    # 记录并拒绝启动。等到退出再清记录，start 才能干净接手。
    if _wait_for_exit(pid):
        cleanup_stale_pid(runtime)
        return
    # 旧版本服务没有 graceful 上限，SSE 连接会拖住退出；等够优雅期就强制结束，
    # 否则一键启动永远停在这一步。落盘都是原子写 + 锁，强杀不会留半个文件。
    print(f"pid {pid} 在 {STOP_TIMEOUT_SECONDS:.0f} 秒内没有退出，强制结束。", file=sys.stderr)
    if _force_kill(pid) and _wait_for_exit(pid, timeout=FORCE_KILL_WAIT_SECONDS):
        cleanup_stale_pid(runtime)
        return
    print(f"pid {pid} 无法结束，启动记录保留；请手动结束该进程后再启动。", file=sys.stderr)
    sys.exit(1)


def _record_stop(runtime: Path, pid: int, reason: str) -> None:
    """Windows 的停止是 taskkill /F，服务自己记不了：由发起停止的这一方写进启停记录。"""
    from character_workflow.lib import host_lifecycle

    try:
        host_lifecycle.record_stop(reason="update" if reason == "update" else "normal",
                                   pid=pid, source="cli", runtime=runtime)
    except OSError as error:
        print(f"启停记录写入失败：{error}", file=sys.stderr)


def cmd_open_browser() -> None:
    runtime = data_root.runtime_dir()
    port = read_port(runtime) or DEFAULT_PORT
    if not _server_responds(port, read_instance(runtime)):
        print("无法验证本机工坊，未打开浏览器。请先启动服务。", file=sys.stderr)
        sys.exit(1)
    url = f"http://127.0.0.1:{port}/"
    webbrowser.open(url)
    print(url)


def _force_utf8_stdio() -> None:
    """Windows 控制台默认 GBK；强制 stdout/stderr UTF-8，防中文输出 mojibake / WinError 87。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
        except (AttributeError, ValueError):
            pass


if __name__ == "__main__":
    _force_utf8_stdio()
    if len(sys.argv) < 2:
        print("usage: server.py {start [--background]|stop|open-browser}")
        sys.exit(1)
    cmd = sys.argv[1]
    if cmd == "start":
        cmd_start(background="--background" in sys.argv, open_browser="--no-browser" not in sys.argv,
                  skip_check="--skip-check" in sys.argv)
    elif cmd == "stop":
        cmd_stop()
    elif cmd == "open-browser":
        cmd_open_browser()
    else:
        print(f"unknown command: {cmd}")
        sys.exit(1)
