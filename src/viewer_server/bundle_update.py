"""Detached bundle switch, readiness handshake, and recovery of interrupted switches."""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
import time

from character_workflow.lib.atomic_io import atomic_write_json, atomic_write_text
from character_workflow.lib.file_lock import try_file_lock
from character_workflow.lib.win_subprocess import no_window_kwargs
from viewer_server.connection_status import probe_connection_status
from viewer_server.pid import _is_alive, read_instance, read_pid, read_port

VERSION = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\Z")
# 5.x 是退役号段，永久排在 0.x 之前（与 scripts/bootstrap.py::version_key 一致）。
LEGACY_MAJOR = 5


def version_key(version: str) -> tuple[int, ...]:
    parts = tuple(int(p) for p in version.split("."))
    return (0 if parts[0] == LEGACY_MAJOR else 1, *parts)


UPDATE_ID = re.compile(r"[0-9a-f]{32}\Z")
UPDATE_ENV = "GAME_ATELIER_UPDATE_ID"
ROLLBACK_ENV = "GAME_ATELIER_UPDATE_ROLLBACK_ID"
NORMAL_START_TIMEOUT = 60
SERVICE_START_TIMEOUT = 180
ROLLBACK_TIMEOUT = 180


def read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, UnicodeError, ValueError):
        return {}


def _pointer(root: Path, name: str) -> str:
    try:
        value = (root / name).read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        return ""
    return value if VERSION.fullmatch(value) else ""


def _payload(root: Path, version: str) -> Path:
    if not isinstance(version, str) or not VERSION.fullmatch(version):
        raise ValueError("更新版本号无效")
    folder = root / "versions" / version
    python = folder / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    entry = folder / "app/scripts/bootstrap.py"
    if (folder.is_symlink() or not python.is_file() or not entry.is_file()
            or not python.resolve().is_relative_to(folder.resolve())
            or not entry.resolve().is_relative_to(folder.resolve())):
        raise ValueError("安装包版本目录不完整")
    if (folder / "VERSION").read_text(encoding="utf-8").strip() != version:
        raise ValueError("安装包版本记录不一致")
    return folder


def pending_update(root: Path) -> dict:
    pending = read_json(root / "updates/pending.json")
    if not UPDATE_ID.fullmatch(str(pending.get("update_id", ""))):
        return {}
    if not all(VERSION.fullmatch(str(pending.get(key, ""))) for key in ("from", "to")):
        return {}
    return pending


def update_running(runtime: Path) -> bool:
    with try_file_lock(runtime / "update.lock") as acquired:
        return not acquired


def start_allowed(runtime: Path) -> bool:
    if not update_running(runtime):
        return True
    app = Path(__file__).resolve().parents[2]
    payload = app.parent
    if payload.parent.name != "versions":
        return False
    pending = pending_update(payload.parent.parent)
    rollback = pending.get("phase") == "rollback"
    expected = pending.get("from") if rollback else pending.get("to")
    return (pending.get("update_id") == os.environ.get(ROLLBACK_ENV if rollback else UPDATE_ENV)
            and expected == payload.name)


def _status(runtime: Path):
    port = read_port(runtime)
    return probe_connection_status(port) if port else None


def _server_alive(runtime: Path, instance: str | None) -> bool:
    """The recorded server of `instance` still runs, answering or not (same checks as stop)."""
    from viewer_server.pid import is_viewer_server_process
    if instance is None:
        return False
    status = _status(runtime)
    if status is not None and status.instance_id == instance:
        return True
    pid = read_pid(runtime)
    # A server that is busy or still importing may not answer yet. Unknown command-line access
    # is not evidence that it exited, so it counts as alive.
    return bool(pid is not None and read_instance(runtime) == instance and _is_alive(pid)
                and is_viewer_server_process(pid) is not False)


def _waiting_owner_alive(runtime: Path, pending: dict) -> bool:
    """The drain coordinator lives in the old server, before any executor holds its lock."""
    return _server_alive(runtime, pending.get("from_instance"))


def _stop(runtime: Path, *, expected_instance: str | None = None) -> None:
    from viewer_server.server import _stop_locked
    with try_file_lock(runtime / "server.start.lock") as acquired:
        if not acquired:
            raise RuntimeError("服务正在启动或停止，请稍后重试")
        if read_pid(runtime) and expected_instance and read_instance(runtime) != expected_instance:
            raise RuntimeError("服务实例已改变，未停止其他实例")
        try:
            _stop_locked(runtime, reason="update")
        except SystemExit as exc:
            raise RuntimeError("无法安全停止服务") from exc


def _start(root: Path, runtime: Path, version: str, *, service: bool, update_id: str = "") -> None:
    folder = _payload(root, version)
    if service:
        # The scheduler can retain Running briefly after the old child exits. Its next trigger
        # is the recovery mechanism; do not create a service outside the task's process tree.
        try:
            subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                 "Start-ScheduledTask -TaskName GameAtelier"],
                timeout=15, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                **no_window_kwargs(),
            )
        except (OSError, subprocess.SubprocessError):
            pass
        return
    python = folder / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    env = {**os.environ, "GAME_ATELIER_DATA_ROOT": str(runtime.parent),
           "PYTHONPATH": str(folder / "app/src"), "PYTHONUTF8": "1"}
    env.pop("VIRTUAL_ENV", None)
    env.pop("UV_PROJECT_ENVIRONMENT", None)
    env.pop(UPDATE_ENV, None)
    env.pop(ROLLBACK_ENV, None)
    command = [str(python), str(folder / "app/scripts/bootstrap.py"), "--select-version"]
    if update_id:
        command += ["--to", version, "--update-id", update_id]
    else:
        command += ["--no-browser"]
    # --select-version for a transaction starts directly without launch()'s stop/restart.
    # Windows 下带 CREATE_NO_WINDOW 必须显式提供标准句柄，防止无控制台子进程写 stdout/stderr 时报句柄无效。
    result = subprocess.run(command, env=env, timeout=40, check=False,
                            stdin=subprocess.DEVNULL, capture_output=True,
                            **no_window_kwargs())
    for stream in (result.stdout, result.stderr):
        if stream:
            text = stream.decode("utf-8", errors="replace") if isinstance(stream, bytes) else stream
            print(text, end="" if text.endswith("\n") else "\n", file=sys.stderr, flush=True)
    if not result.returncode:
        return
    # The start command gives up after its own short instance check but leaves the process
    # running. _stop cleared the records beforehand, so a recorded live server is the one just
    # started: a freshly unpacked version may still be importing. The readiness handshake and
    # its deadline decide; a server that never started still fails here at once.
    if not _server_alive(runtime, read_instance(runtime)):
        raise RuntimeError("服务启动命令失败")
    print("启动命令未在时限内确认实例，候选进程仍在运行，按报到预算继续等待。",
          file=sys.stderr, flush=True)


def _wait_ready(
    runtime: Path, version: str, *, update_id: str = "", timeout: float, ready: bool = False,
) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if update_id and (runtime / f"update-start-failed-{update_id}").exists():
            return False
        pid = read_pid(runtime)
        if pid is not None and not _is_alive(pid):
            return False
        status = _status(runtime)
        if status and status.app_version == version and status.instance_id == read_instance(runtime):
            if not update_id:
                return True
            try:
                phase = "ready" if ready else "started"
                reported = (runtime / f"update-{phase}-{update_id}").read_text().strip()
            except OSError:
                reported = ""
            if reported == status.instance_id:
                return True
        time.sleep(0.2)
    return False


def _finish(root: Path, runtime: Path, pending: dict, status: str, reason: str = "") -> None:
    atomic_write_json(runtime / "update-result.json", {
        "update_id": pending["update_id"], "status": status,
        "from": pending["from"], "to": pending["to"], "reason": reason,
        "finished_at": datetime.now(timezone.utc).isoformat(),
    })
    (root / "updates/pending.json").unlink(missing_ok=True)
    (runtime / "maintenance").unlink(missing_ok=True)
    # 结果已落盘，握手文件不再有读者；不清理会每次更新留下三四个。
    for phase in ("started", "activate", "ready", "start-failed"):
        (runtime / f"update-{phase}-{pending['update_id']}").unlink(missing_ok=True)


def _block(root: Path, version: str, reason: str) -> None:
    from viewer_server.bundle_download import block_version
    block_version(root, version, reason)
    # 保留下载器确认过的最新版与丢弃记录：丢了 latest，删不掉的旧版本会重新成为候选。
    from character_workflow.lib.atomic_io import read_text_with_retry
    try:
        previous = json.loads(read_text_with_retry(root / "updates/state.json"))
    except (OSError, ValueError):
        previous = {}
    previous = previous if isinstance(previous, dict) else {}
    kept = {key: previous[key] for key in ("latest", "discarded") if key in previous}
    atomic_write_json(root / "updates/state.json", {
        "status": "blocked", "to": version, "version": version, "reason": reason, **kept,
    })


def apply_update(root: Path, runtime: Path, to: str, update_id: str) -> int:
    """Only mutate the transaction created by the authenticated local controller."""
    with try_file_lock(runtime / "update.lock") as acquired:
        if not acquired:
            return 1
        pending = pending_update(root)
        if pending.get("update_id") != update_id or pending.get("to") != to:
            return 1
        old = pending["from"]
        service = bool(pending.get("service_mode"))
        stopped = False
        try:
            _payload(root, old)
            _payload(root, to)
            if _pointer(root, "last-good") != old:
                raise ValueError("已确认版本发生变化，请重新检查更新")
            for phase in ("started", "activate", "ready", "start-failed"):
                (runtime / f"update-{phase}-{update_id}").unlink(missing_ok=True)
            # Freeze the restart deadline separately from any preceding drain period.
            pending["restart_started_at"] = time.time()
            pending["phase"] = "restarting"
            atomic_write_json(root / "updates/pending.json", pending, durable=True)
            if service:
                atomic_write_text(root / "current", to + "\n", durable=True)
            _stop(runtime, expected_instance=pending.get("from_instance"))
            stopped = True
            timeout = SERVICE_START_TIMEOUT if service else NORMAL_START_TIMEOUT
            deadline = time.monotonic() + timeout
            _start(root, runtime, to, service=service, update_id=update_id)
            if not _wait_ready(runtime, to, update_id=update_id,
                               timeout=max(0, deadline - time.monotonic())):
                raise RuntimeError("新版未能在时限内启动")
            # The first handshake proves the new process can listen without modifying user
            # data. Activate its normal lifespan, then require full initialization before
            # moving the durable rollback pointer. Both handshakes share one deadline.
            atomic_write_text(runtime / f"update-activate-{update_id}", update_id)
            if not _wait_ready(runtime, to, update_id=update_id, ready=True,
                               timeout=max(0, deadline - time.monotonic())):
                raise RuntimeError("新版初始化失败或超时")
            atomic_write_text(root / "previous", old + "\n", durable=True)
            # last-good is the commit point. Recovery recognizes it even if the executor
            # exits before writing the result or removing pending.json.
            atomic_write_text(root / "current", to + "\n", durable=True)
            atomic_write_text(root / "last-good", to + "\n", durable=True)
            _finish(root, runtime, pending, "succeeded")
            return 0
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
            if _pointer(root, "last-good") == to:
                # The commit point was durable, so recovery must finish this success rather
                # than start an old runtime while last-good already names the new version.
                print("新版已确认，更新结果记录待下次启动恢复。", file=sys.stderr)
                return 0
            reason = str(exc)
            if stopped:
                try:
                    pending["phase"] = "rollback"
                    atomic_write_json(root / "updates/pending.json", pending, durable=True)
                    atomic_write_text(root / "current", old + "\n", durable=True)
                    _stop(runtime)
                    _start(root, runtime, old, service=service, update_id=update_id)
                    if not _wait_ready(runtime, old, timeout=ROLLBACK_TIMEOUT):
                        raise RuntimeError("旧版尚未恢复，请双击启动器")
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as rollback:
                    reason += "；" + str(rollback)
            elif _pointer(root, "last-good") == old:
                atomic_write_text(root / "current", old + "\n", durable=True)
            _block(root, to, reason)
            _finish(root, runtime, pending, "failed", reason)
            return 1


COLD_UPDATE_RECORD = "updates/cold-update.json"


def _read_blocked(root: Path) -> dict:
    """黑名单不存在算空；存在却读不出时报错，不能当成「没有拉黑」去切一个坏版本。"""
    path = root / "updates/blocked.json"
    if not path.exists():
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError) as exc:
        raise ValueError("黑名单 blocked.json 读不出") from exc
    if not isinstance(value, dict):
        raise ValueError("黑名单 blocked.json 格式不对")
    return value


SELECT_LOCK = "updates/select.lock"


def _latest(root: Path) -> str | None:
    """下载器确认过的最新版。state.json 下载时反复原子替换，Windows 上会短暂读不到：重试着读，
    读不出时宁可不提供任何版本，也不把比最新版旧的版本当成可切换。"""
    from character_workflow.lib.atomic_io import read_text_with_retry
    path = root / "updates/state.json"
    try:
        value = json.loads(read_text_with_retry(path)).get("latest")
    except FileNotFoundError:
        return None
    except (OSError, UnicodeError, ValueError, AttributeError):
        raise ValueError("更新状态 state.json 读不出") from None
    return value if isinstance(value, str) and VERSION.fullmatch(value) else None


def downloaded_version(root: Path, old: str) -> str | None:
    """比 `old` 新、没被拉黑、目录完整的最新已下载版本。

    下载器只在校验和启动探测都通过后才把版本目录移进 versions/，所以目录本身就是「已就绪」的
    凭据；state.json 只读下载器确认过的最新版 `latest`：比它旧的版本不再提供（只追最新版，旧目录
    由下载器删掉，删不掉时也不会被切上去）。
    """
    blocked = _read_blocked(root)
    latest = _latest(root)
    floor = latest
    try:
        names = [folder.name for folder in (root / "versions").iterdir()]
    except OSError:
        return None
    best = None
    for name in names:
        if not VERSION.fullmatch(name) or name in blocked or version_key(name) <= version_key(old):
            continue
        if floor and version_key(name) < version_key(floor):
            continue
        try:
            _payload(root, name)
        except (OSError, ValueError):
            continue
        if best is None or version_key(name) > version_key(best):
            best = name
    return best


def _record_cold(root: Path, result: str, old: str, to: str | None, reason: str = "") -> None:
    """每次冷启动判定都落盘：没有新版、没切（原因）、切成功、切失败可以区分开。

    记录写不进去（只读安装目录、输出流已关）不影响启动。"""
    try:
        atomic_write_json(root / COLD_UPDATE_RECORD, {
            "checked_at": time.time(), "result": result, "from": old, "to": to, "reason": reason,
        })
    except OSError:
        pass
    if result in {"skipped", "failed"}:
        try:
            print(f"已下载的新版 {to or ''} 未切换：{reason}", file=sys.stderr)
        except (OSError, ValueError):
            pass


def apply_downloaded(root: Path, runtime: Path) -> bool:
    """冷启动时把已下载好的新版切上去：没有在跑的服务，就没有要等的任务和要打断的人。

    走与应用内更新同一个事务（两段报到都通过才确认，否则回到原版本并拉黑该版本）。
    返回 True 表示事务已经让某个版本的服务跑起来了。判定结果写在 updates/cold-update.json。
    """
    import uuid

    old = _pointer(root, "last-good")
    if not old:
        _record_cold(root, "skipped", old, None, "last-good 无效")
        return False
    # 选版本与登记事务在同一把锁里，与下载器丢弃旧版本目录互斥（见 SELECT_LOCK）。
    try:
        with try_file_lock(root / SELECT_LOCK) as selectable:
            if not selectable:
                _record_cold(root, "skipped", old, None, "下载器正在整理新版，下次启动再切换")
                return False
            try:
                to = downloaded_version(root, old)
            except ValueError as exc:
                _record_cold(root, "skipped", old, None, str(exc))
                return False
            if to is None:
                _record_cold(root, "none", old, None)
                return False
            if pending_update(root):
                _record_cold(root, "skipped", old, to, "有未完成的更新事务")
                return False
            pid = read_pid(runtime)
            if pid is not None and _is_alive(pid):
                _record_cold(root, "skipped", old, to, f"服务进程 {pid} 仍在运行")
                return False
            if update_running(runtime):
                _record_cold(root, "skipped", old, to, "另一个更新正在执行")
                return False
            update_id = uuid.uuid4().hex
            try:
                atomic_write_json(root / "updates/pending.json", {
                    "update_id": update_id, "from": old, "to": to, "started_at": time.time(),
                    "from_instance": None, "service_mode": False,
                }, durable=True)
            except OSError as exc:
                # 事务还没建立：照常启动已确认的版本。
                _record_cold(root, "skipped", old, to, f"写不进更新事务：{exc}")
                return False
    except OSError as exc:
        # 锁文件建不了（只读安装目录等）：照常启动已确认的版本，原因落盘。
        _record_cold(root, "skipped", old, None, f"拿不到选版本锁：{exc}")
        return False
    code = apply_update(root, runtime, to, update_id)
    if pending_update(root).get("update_id") == update_id and _pointer(root, "last-good") == old:
        # 没拿到执行锁，什么也没切；撤掉这条事务，交给正常启动。
        # last-good 已是新版时事务已提交、只差收尾，pending 留给 recover_pending。
        (root / "updates/pending.json").unlink(missing_ok=True)
        _record_cold(root, "skipped", old, to, "没拿到更新执行锁")
        return False
    if code == 0:
        _record_cold(root, "applied", old, to)
    else:
        result = read_json(runtime / "update-result.json")
        reason = str(result.get("reason") or "") if result.get("update_id") == update_id else ""
        _record_cold(root, "failed", old, to, reason or "新版未能启动，已回到原版本")
    return _server_alive(runtime, read_instance(runtime))


def recover_pending(root: Path, runtime: Path) -> None:
    """A launcher repairs abandoned transactions before selecting a payload."""
    with try_file_lock(runtime / "update.lock") as acquired:
        if not acquired:
            return
        pending = pending_update(root)
        if not pending:
            if (root / "updates/pending.json").exists():
                raise RuntimeError("更新事务记录损坏，未启动未确认的版本")
            (runtime / "maintenance").unlink(missing_ok=True)
            return
        if pending.get("phase") == "waiting":
            if _waiting_owner_alive(runtime, pending):
                raise RuntimeError("正在等待任务完成，请在应用内取消更新后再启动")
            # No payload has been switched and no executor ever stopped the service. End
            # the abandoned drain immediately without blocking a perfectly usable release.
            _finish(root, runtime, pending, "failed", "等待任务期间服务已重启，本次更新已取消")
            return
        if _pointer(root, "last-good") == pending["to"]:
            atomic_write_text(root / "current", pending["to"] + "\n", durable=True)
            _finish(root, runtime, pending, "succeeded")
            return
        start = pending.get("restart_started_at", pending.get("started_at", 0))
        timeout = SERVICE_START_TIMEOUT if pending.get("service_mode") else NORMAL_START_TIMEOUT
        if not isinstance(start, (int, float)) or time.time() - start < timeout:
            raise RuntimeError("更新启动中，请稍后重试")
        old = _pointer(root, "last-good")
        _payload(root, old)
        # A survivor must be stopped using the same verified PID/instance protocol as normal
        # shutdown. Never overwrite the records while another instance is still alive.
        _stop(runtime)
        atomic_write_text(root / "current", old + "\n", durable=True)
        reason = "更新执行器已退出，已恢复上一个可用版本"
        _block(root, pending["to"], reason)
        _finish(root, runtime, pending, "failed", reason)


def report_started(instance_id: str) -> None:
    """Called during lifespan; report only once the loopback identity actually responds."""
    from character_workflow.lib import data_root
    update_id = os.environ.get(UPDATE_ENV, "")
    if not UPDATE_ID.fullmatch(update_id):
        return
    runtime = data_root.runtime_dir()
    def report():
        deadline = time.monotonic() + SERVICE_START_TIMEOUT
        while time.monotonic() < deadline:
            status = _status(runtime)
            if status and status.instance_id == instance_id:
                atomic_write_text(runtime / f"update-started-{update_id}", instance_id)
                return
            time.sleep(0.2)
    threading.Thread(target=report, name="bundle-update-report", daemon=True).start()


def cleanup_versions(root: Path) -> None:
    """Only remove old confirmed payloads; preserve staged/ready and executing runtimes."""
    if (root / "updates/pending.json").exists():
        return
    keep = {_pointer(root, name) for name in ("current", "last-good", "previous")}
    state = read_json(root / "updates/state.json")
    keep.add(str(state.get("to", "")))
    # Do not delete an unconfirmed download merely because it is not selected. Only versions
    # strictly older than the previous confirmed version are candidates for cleanup.
    previous = _pointer(root, "previous")
    if not previous:
        return
    cutoff = version_key(previous)
    for folder in (root / "versions").iterdir():
        if (folder.name in keep or not VERSION.fullmatch(folder.name) or folder.is_symlink()
                or version_key(folder.name) >= cutoff
                or Path(sys.executable).resolve().is_relative_to(folder.resolve())):
            continue
        try:
            shutil.rmtree(folder)
        except OSError:
            pass  # Windows may still hold files from a previous task tree; retry next launch.
