#!/usr/bin/env python3
"""Bootstrap entrypoint for the game-atelier Plugin.

Only stdlib + platformdirs (single pure-Python dep). Runs under system python.
After venv is built, business logic switches to <data_root>/.venv/python.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import os
import queue
import re
import threading
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

try:
    import platformdirs
except ModuleNotFoundError:  # 系统 python 常无 platformdirs，degrade 到逐平台兜底
    platformdirs = None

APP_NAME = "game-atelier"
ENV_VAR = "GAME_ATELIER_DATA_ROOT"
# 首启时 launch 先用默认目录写好指针让服务跑起来，留这个标记等用户在页面上确认存放位置；
# init_data_root（显式选定）删除它。与 character_workflow.lib.data_root.UNCONFIRMED_MARKER 同名。
DATA_ROOT_UNCONFIRMED = "data-root-unconfirmed"

# Plugin directory == repo root (this file lives in scripts/).
PLUGIN_DIR = Path(__file__).resolve().parent.parent
if str(PLUGIN_DIR / "src") not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR / "src"))
from character_workflow.lib.atomic_io import atomic_write_text, read_text_with_retry  # noqa: E402
from character_workflow.lib.win_subprocess import no_window_kwargs  # noqa: E402


def is_bundle() -> bool:
    """只有包内解释器才能启用离线运行路径，目录名或环境变量不能冒充。"""
    return Path(sys.executable).resolve().is_relative_to(PLUGIN_DIR.parent / "python")


def bundle_root() -> Path | None:
    """Only the versioned bundle layout has a stable installation root."""
    payload = PLUGIN_DIR.parent
    if is_bundle() and payload.parent.name == "versions":
        return payload.parent.parent
    return None


def bundle_version(root: Path, version: str) -> Path | None:
    """Do not execute incomplete versions or follow paths outside this installation."""
    if not RELEASE_TAG.fullmatch("v" + version):
        return None
    payload = root / "versions" / version
    python = payload / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    entry = payload / "app/scripts/bootstrap.py"
    try:
        files = (python, entry, payload / "VERSION")
        if not all(p.is_file() and p.resolve().is_relative_to(payload.resolve()) for p in files):
            return None
        if not payload.resolve().is_relative_to((root / "versions").resolve()):
            return None
        if (payload / "VERSION").read_text(encoding="utf-8").strip() != version:
            return None
    except (OSError, UnicodeError):
        return None
    return payload


def select_bundle_version(root: Path) -> Path:
    for pointer in ("current", "last-good"):
        try:
            version = (root / pointer).read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            continue
        payload = bundle_version(root, version)
        if payload is not None:
            if pointer == "last-good":
                atomic_write_text(root / "current", version + "\n")
            return payload
    raise ValueError("安装包版本目录不完整，请重新下载安装包。")


# ---- 常驻看护：只在 --service（Windows 计划任务）路径生效 ----
# 服务进程卡死但没退出时，计划任务实例一直算「在运行」，每分钟的触发被 IgnoreNew 忽略，没有任何东西会重启它。
# 看护每 30 秒探一次本机连接状态（超时 5 秒）；连续 4 次没应答（约 2 分钟）就结束这个子进程并原地重启。
# 子进程自己退出（正常停止、更新执行器停掉旧版本、崩溃）时不重启，照旧把退出码交回计划任务。
WATCH_INTERVAL_SECONDS = 30.0
WATCH_PROBE_TIMEOUT_SECONDS = 5.0
WATCH_FAILURES = 4
WATCH_STARTUP_GRACE_SECONDS = 180.0
WATCH_KILL_WAIT_SECONDS = 30.0


def _service_responds(runtime: Path, pid: int, timeout: float) -> bool | None:
    """True：应答且实例对得上；False：没应答；None：这个子进程还不是记录里的服务（启动中 / 拒绝启动）。"""
    from viewer_server.connection_status import probe_connection_status
    from viewer_server.pid import read_instance, read_pid, read_port

    port, instance = read_port(runtime), read_instance(runtime)
    if read_pid(runtime) != pid or port is None or instance is None:
        return None
    status = probe_connection_status(port, timeout=timeout)
    return status is not None and status.instance_id == instance


def _is_service_process(pid: int) -> bool:
    from viewer_server.pid import is_viewer_server_process

    return is_viewer_server_process(pid) is True


def _record_unresponsive(runtime: Path, pid: int, since: str) -> None:
    from character_workflow.lib import host_lifecycle

    try:
        host_lifecycle.record_stop(reason="unresponsive", pid=pid, source="watchdog",
                                   runtime=runtime, unresponsive_since=since)
    except OSError as error:
        print(f"启停记录写入失败：{error}", file=sys.stderr)


def supervise_service(
    command: list[str], env: dict[str, str], runtime: Path, *,
    interval: float = WATCH_INTERVAL_SECONDS, timeout: float = WATCH_PROBE_TIMEOUT_SECONDS,
    failures: int = WATCH_FAILURES, grace: float = WATCH_STARTUP_GRACE_SECONDS,
    responds=None, updating=None, owned=None, popen=subprocess.Popen,
) -> int:
    """启动服务子进程并看护；返回子进程自己退出时的退出码。

    只结束自己启动的这一个子进程（Popen 句柄，不按进程树、不按 PID 去找），结束前再核对两件事：
    运行记录里的 PID 就是它、命令行是 viewer_server。核对不过就不动它，只记一行。
    """
    from datetime import datetime, timezone

    if responds is None:
        responds = lambda pid: _service_responds(runtime, pid, timeout)  # noqa: E731
    if updating is None:
        def updating():
            from viewer_server import bundle_update
            return bundle_update.update_running(runtime)
    owned = owned or _is_service_process
    while True:
        popen_kwargs = (
            {**no_window_kwargs(), "stdin": subprocess.DEVNULL,
             "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
            if popen is subprocess.Popen and os.name == "nt"
            else (no_window_kwargs() if popen is subprocess.Popen else {})
        )
        child = popen(command, env=env, **popen_kwargs)
        started = time.monotonic()
        misses, since, answered = 0, None, False
        while True:
            try:
                return child.wait(timeout=interval)
            except subprocess.TimeoutExpired:
                pass
            if updating():
                misses, since = 0, None  # 更新执行器在停旧起新，不判
                continue
            if responds(child.pid):
                misses, since, answered = 0, None, True
                continue
            if not answered and time.monotonic() - started < grace:
                continue  # 刚启动，给足时间
            misses += 1
            since = since or datetime.now(timezone.utc).isoformat()
            if misses < failures:
                continue
            if not owned(child.pid):
                print(f"服务无应答，但核对不到 pid={child.pid} 是本服务，未结束它。", file=sys.stderr)
                misses, since = 0, None
                continue
            _record_unresponsive(runtime, child.pid, since)
            print(f"服务自 {since} 起无应答，结束 pid={child.pid} 并重新启动。", file=sys.stderr)
            child.kill()
            try:
                child.wait(timeout=WATCH_KILL_WAIT_SECONDS)
            except subprocess.TimeoutExpired:
                print(f"pid={child.pid} 结束不了，交还计划任务。", file=sys.stderr)
                return 1
            break


def _forward_bytes(stream, data: bytes | str | None) -> None:
    if not data:
        return
    if isinstance(data, str):
        stream.write(data)
    elif hasattr(stream, "buffer"):
        stream.buffer.write(data)
    else:
        stream.write(data.decode("utf-8", errors="replace"))
    stream.flush()


def _after_cold_update(payload: Path, open_browser: bool, desktop: bool) -> int:
    """更新事务已经把服务启动好了，只补上正常启动剩下的那一步。"""
    if desktop:
        print(effective_data_root(), flush=True)
    elif open_browser:
        python = payload / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
        env = {**os.environ, "PYTHONPATH": str(payload / "app/src"), "PYTHONUTF8": "1"}
        subprocess.run([str(python), str(payload / "app/src/viewer_server/server.py"),
                        "open-browser"], env=env, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       **no_window_kwargs())
    return 0


def launch_selected_version(
    *, service: bool = False, to_version: str | None = None,
    update_id: str | None = None, open_browser: bool = True, desktop: bool = False,
) -> int:
    root = bundle_root()
    if root is None:
        print("选版本入口仅适用于新布局安装包。", file=sys.stderr)
        return 1
    sys.path.insert(0, str(PLUGIN_DIR / "src"))
    from viewer_server import bundle_update
    configured_data = resolve_data_root()
    runtime = configured_data / ".runtime" if configured_data is not None else None
    try:
        if runtime is not None:
            bundle_update.recover_pending(root, runtime)
        pending = bundle_update.pending_update(root)
        expected = pending.get("from") if pending.get("phase") == "rollback" else pending.get("to")
        if to_version is not None:
            if (runtime is None or not bundle_update.update_running(runtime)
                    or pending.get("update_id") != update_id or expected != to_version):
                raise ValueError("更新事务不匹配，未启动指定版本。")
            payload = bundle_version(root, to_version)
            if payload is None:
                raise ValueError("安装包版本目录不完整。")
        else:
            if (runtime is not None and not service
                    and bundle_update.apply_downloaded(root, runtime)):
                return _after_cold_update(select_bundle_version(root), open_browser, desktop)
            payload = select_bundle_version(root)
        active = runtime is not None and bundle_update.update_running(runtime)
        if active and (payload.name != expected or (not service and not update_id)):
            raise ValueError("正在更新，请稍后重试。")
        bundle_update.cleanup_versions(root)
    except (ValueError, OSError, RuntimeError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    python = payload / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    env = {**os.environ, "PYTHONPATH": str(payload / "app/src"), "PYTHONUTF8": "1"}
    env.pop("VIRTUAL_ENV", None)
    env.pop("UV_PROJECT_ENVIRONMENT", None)
    env.pop(bundle_update.UPDATE_ENV, None)
    env.pop(bundle_update.ROLLBACK_ENV, None)
    if active and payload.name == expected:
        token_env = (bundle_update.ROLLBACK_ENV if pending.get("phase") == "rollback"
                     else bundle_update.UPDATE_ENV)
        env[token_env] = pending["update_id"]
    if service:
        env["GAME_ATELIER_SERVICE"] = "1"
        env.pop("GAME_ATELIER_NO_UPDATE_CHECK", None)
        command = [str(python), str(payload / "app/src/viewer_server/server.py"),
                   "start", "--no-browser"]
    elif active:
        command = [str(python), str(payload / "app/src/viewer_server/server.py"),
                   "start", "--background", "--no-browser"]
    else:
        command = [str(python), str(payload / "app/scripts/bootstrap.py"), "--launch"]
        if not open_browser:
            command.append("--no-browser")
        if desktop:
            command.append("--desktop")
    # 桌面端冷启动选中当前版本本身时直接进程内调用 launch，省去多派一层 bootstrap.py --launch 子进程。
    if (desktop and not service and not active
            and payload.resolve() == PLUGIN_DIR.parent.resolve()):
        result = launch(open_browser=open_browser, desktop=True)
    elif service and runtime is not None:
        result = supervise_service(command, env, runtime)
    else:
        # Windows 下带 CREATE_NO_WINDOW 且不重定向标准句柄会让无控制台子进程的 stdout/stderr 失效；
        # 显式 capture_output 再转发给父进程，既不弹黑框又完整保留输出与报错。
        proc = subprocess.run(command, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, **no_window_kwargs())
        _forward_bytes(sys.stdout, proc.stdout)
        _forward_bytes(sys.stderr, proc.stderr)
        result = proc.returncode
    if desktop and result == 0:
        # Desktop shell contract: the last stdout line is the data root the server now uses.
        print(effective_data_root(), flush=True)
    return result


def _user_config_dir() -> Path:
    """等价 platformdirs.user_config_dir(APP_NAME)；platformdirs 缺失时逐平台兜底。

    bootstrap 可在系统 python 下跑（Codex 经软链装入、用裸 `python` 跑本脚本时，
    系统 python 常无 platformdirs）。兜底路径必须与 venv python（有 platformdirs）
    写 config 的位置逐字节一致，否则读不到已配置的 data-root。对照 platformdirs 4.x：
      Windows: %LOCALAPPDATA%/<app>/<app>（appauthor 缺省=appname → 双层）
      macOS:   ~/Library/Application Support/<app>
      Linux:   $XDG_CONFIG_HOME/<app> 或 ~/.config/<app>
    """
    if platformdirs is not None:
        return Path(platformdirs.user_config_dir(APP_NAME))
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / APP_NAME / APP_NAME
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / APP_NAME
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / APP_NAME


def global_config_file() -> Path:
    return _user_config_dir() / "data-root"


def resolve_data_root() -> Path | None:
    if env := os.environ.get(ENV_VAR):
        return Path(env).expanduser().resolve()
    try:
        text = read_text_with_retry(global_config_file()).strip()
    except FileNotFoundError:
        return None
    return Path(text).expanduser().resolve() if text else None


def effective_data_root() -> Path:
    """The data root the server will use; the desktop shell reads it only through this."""
    return resolve_data_root() or (Path.home() / APP_NAME).resolve()


def _venv_python(data_root: Path) -> Path:
    if is_bundle():
        return Path(sys.executable)
    if sys.platform == "win32":
        return data_root / ".venv" / "Scripts" / "python.exe"
    return data_root / ".venv" / "bin" / "python"


def _venv_hash_file(data_root: Path) -> Path:
    return data_root / ".config" / "venv-hash"


def _venv_signature() -> str:
    """只在依赖、锁定版本、Python 要求或 editable 源码位置变化时同步环境。"""
    h = hashlib.sha256()
    for name in ("pyproject.toml", "uv.lock", ".python-version"):
        h.update(name.encode("utf-8") + b"\0")
        h.update((PLUGIN_DIR / name).read_bytes())
        h.update(b"\0")
    h.update(str(PLUGIN_DIR).encode("utf-8"))
    return h.hexdigest()


def _venv_is_current(data_root: Path) -> bool:
    if is_bundle():
        return True
    hash_file = _venv_hash_file(data_root)
    return (
        _venv_python(data_root).is_file()
        and hash_file.is_file()
        and hash_file.read_text(encoding="utf-8").strip() == _venv_signature()
    )


# ---------- 版本更新检查 ----------
# 公开发布仓库 Cobrush-releases（ADR-0053）：CNB 的 tag 只随已发布的 Release 镜像过去；GitHub 只读正式 Release。
CNB_URL = "https://cnb.cool/ZhongBiao-zheng/Cobrush-releases.git"
LATEST_RELEASE_URL = "https://api.github.com/repos/ZhongBiao-zheng/Cobrush-releases/releases/latest"
UPDATE_CACHE_CHANNEL = "tag-releases-v1"
RELEASE_TAG = re.compile(r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\Z")
# uv 找不到本机 Python 3.11+ 时要下载一份；默认源是 GitHub，国内基本下不动。
PYTHON_INSTALL_MIRROR = "https://registry.npmmirror.com/-/binary/python-build-standalone"
UPDATE_CACHE_TTL_OK = 24 * 3600  # 拉取成功后 24h 内不再联网
UPDATE_CACHE_TTL_FAIL = 3600  # 拉取失败 1h 内不重试，避免断网时每次 --check 都等超时
UPDATE_FETCH_TIMEOUT = 3  # 秒；应用内提示是顺路的，绝不为它拖慢 skill 启动
UPDATE_CNB_TIMEOUT = 1.5  # 应用内提示里 CNB 的份额，余量留给 GitHub
# 一键启动：更新正是这一步的目的，实测 CNB 列 tag 要 3–9 秒，按 3 秒预算永远查不到新版。
LAUNCH_CNB_TIMEOUT = 8
LAUNCH_FETCH_TIMEOUT = LAUNCH_CNB_TIMEOUT + 3


def _update_cache_file() -> Path:
    # 放 config dir 而非 data_root：data_root 未配置（首启向导前）也要能缓存
    return _user_config_dir() / "update-check.json"


def _current_version() -> str | None:
    try:
        payload = json.loads(
            (PLUGIN_DIR / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8")
        )
        return payload.get("version") or None
    except (OSError, json.JSONDecodeError):
        return None


# 5.x 是退役号段，永久排在 0.5.x 及后续版本之前；旧 tag 保留，见 ADR-0032。
LEGACY_MAJOR = 5


def version_key(v: str) -> tuple[int, ...]:
    parts = tuple(int(p) for p in v.split("."))
    return (0 if parts[0] == LEGACY_MAJOR else 1, *parts)


def _release(tag: str, source: str) -> dict:
    if not isinstance(tag, str) or not RELEASE_TAG.fullmatch(tag):
        raise ValueError("不是正式版本 tag")
    return {"tag": tag, "version": tag[1:], "source": source}


def _query_latest_release(use_git: bool, deadline: float, cnb_timeout: float | None = None) -> dict:
    errors = []
    if use_git:
        try:
            result = subprocess.run(
                ["git", "ls-remote", "--tags", "--refs", CNB_URL],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=min(cnb_timeout or UPDATE_CNB_TIMEOUT, max(0.01, deadline - time.monotonic())),
                env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
                **no_window_kwargs(),
            )
            if result.returncode:
                raise OSError("CNB tag 查询失败")
            tags = [line.split()[1].removeprefix("refs/tags/")
                    for line in result.stdout.splitlines()
                    if len(line.split()) == 2 and line.split()[1].startswith("refs/tags/")]
            tags = [tag for tag in tags if RELEASE_TAG.fullmatch(tag)]
            if not tags:
                raise ValueError("CNB 暂无正式 tag")
            return _release(max(tags, key=lambda tag: version_key(tag[1:])), "cnb")
        except (OSError, ValueError, subprocess.TimeoutExpired) as error:
            errors.append("CNB 查询超时" if isinstance(error, subprocess.TimeoutExpired) else str(error))
    # CNB Release API 实测匿名 401；无 git 的安装包直接查询公开 GitHub Release。
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("更新检查预算已用完")
    try:
        request = urllib.request.Request(LATEST_RELEASE_URL, headers={
            "Accept": "application/vnd.github+json", "User-Agent": "GameAtelier-Updater",
        })
        with urllib.request.urlopen(request, timeout=remaining) as response:
            payload = json.loads(response.read(1024 * 1024).decode("utf-8"))
        if not isinstance(payload, dict) or payload.get("draft") is not False or payload.get("prerelease") is not False or not payload.get("published_at"):
            raise ValueError("没有已发布的正式 Release")
        return _release(payload.get("tag_name"), "github")
    except (OSError, ValueError) as error:
        errors.append(str(error))
        raise OSError("；".join(errors)) from None


def _fetch_latest_release(
    use_git: bool, budget: float | None = None, cnb_timeout: float | None = None,
) -> tuple[dict | None, str | None]:
    # socket timeout 不是总时限（DNS/慢速分块可能拖长）；主线程只等固定预算。
    # worker 不写缓存，超时后的迟到响应不会改变本次判断，也不会阻止进程退出。
    results = queue.Queue(maxsize=1)
    budget = budget or UPDATE_FETCH_TIMEOUT
    deadline = time.monotonic() + budget

    def query():
        try:
            results.put((_query_latest_release(use_git, deadline, cnb_timeout), None))
        except Exception as error:
            results.put((None, str(error)))

    threading.Thread(target=query, daemon=True).start()
    try:
        return results.get(timeout=max(0.001, deadline - time.monotonic()))
    except queue.Empty:
        return None, f"更新检查超过 {budget:g} 秒预算"


def latest_release(*, use_git: bool = False, fresh: bool = False, network: bool = True) -> dict | None:
    """源码与安装包共用发现/缓存；HTTP 模式不读取只被 tag 确认的结果。

    fresh=True 给一键启动：不读缓存、用长预算查一次，结果照样写缓存供应用内提示复用。
    network=False 只读缓存（不论新旧），不联网。"""
    if os.environ.get("GAME_ATELIER_NO_UPDATE_CHECK"):
        return None
    cache = _read_update_cache()
    mode = "git" if use_git else "http"
    now = time.time()
    checked_at = cache.get("checked_at", 0)
    release = cache.get("release")
    valid = cache.get("channel") == UPDATE_CACHE_CHANNEL and cache.get("mode") == mode
    if release is not None:
        try:
            valid = valid and release == _release(release["tag"], release["source"])
            valid = valid and release["source"] in ({"cnb", "github"} if use_git else {"github"})
        except (KeyError, TypeError, ValueError):
            valid = False
    ttl = UPDATE_CACHE_TTL_OK if release else UPDATE_CACHE_TTL_FAIL
    if not fresh and valid and isinstance(checked_at, (int, float)) and 0 <= now - checked_at < ttl:
        return release
    if not network:
        return release if valid else None
    release, error = (_fetch_latest_release(use_git, LAUNCH_FETCH_TIMEOUT, LAUNCH_CNB_TIMEOUT)
                      if fresh else _fetch_latest_release(use_git))
    cache.update({"channel": UPDATE_CACHE_CHANNEL, "mode": mode, "checked_at": now,
                  "release": release, "latest": release["version"] if release else None})
    _write_update_cache(cache)
    if error:
        print(f"无法检查更新：{error}", file=sys.stderr)
    return release


def _read_update_cache() -> dict:
    try:
        data = json.loads(_update_cache_file().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _write_update_cache(cache: dict) -> None:
    try:
        f = _update_cache_file()
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def update_info(*, network: bool = True) -> dict | None:
    """--check 顺路的更新检查。返回 None = 当前版本未知（异常安装），不提更新。

    dismissed=True 表示用户对 latest 这个版本明确说过"这次不更新"（--dismiss-update），
    SKILL.md 据此闭嘴；出了更高版本 dismissed 自动失效。
    """
    # 测试/CI 关网禁写：既不联网也不碰真实用户 config 目录
    if os.environ.get("GAME_ATELIER_NO_UPDATE_CHECK"):
        return None

    current = _current_version()
    if current is None:
        return None

    release = latest_release(use_git=not is_bundle(), network=network)
    latest = release["version"] if release else None
    cache = _read_update_cache()
    info = {"current": current, "latest": latest, "update_available": False, "dismissed": False}
    if not latest:
        return info
    try:
        info["update_available"] = version_key(latest) > version_key(current)
    except ValueError:
        return info
    info["dismissed"] = info["update_available"] and cache.get("dismissed") == latest
    return info


def dismiss_update() -> int:
    """记录"用户拒绝更新到 latest"。同版本不再问，新版本再提。"""
    cache = _read_update_cache()
    latest = cache.get("latest")
    if not latest:
        print(json.dumps({"status": "noop", "reason": "无已知的最新版本可忽略"}, ensure_ascii=False))
        return 0
    cache["dismissed"] = latest
    _write_update_cache(cache)
    print(json.dumps({"status": "ok", "dismissed": latest}, ensure_ascii=False))
    return 0


def _web_dist_ok() -> bool:
    """前端构建产物是否随插件就位。缺失 → viewer-server 无前端可挂、开窗 404。"""
    return (PLUGIN_DIR / "web" / "dist" / "index.html").exists()


def _uv_install_instruction() -> str:
    if sys.platform == "win32":
        return "powershell -c \"irm https://astral.sh/uv/install.ps1 | iex\""
    return "curl -LsSf https://astral.sh/uv/install.sh | sh"


def check() -> dict:
    # 前端产物缺失先于一切：没有 UI，启了 server 也只会开窗 404。
    if not _web_dist_ok():
        return {
            "status": "needs_web_build",
            "data_root": None,
            "uv_path": shutil.which("uv"),
            "venv_python": None,
            "platform": sys.platform,
            "next_action": (
                "前端未构建（缺 web/dist）。开发模式跑 `make build`；"
                "插件用户：安装包缺预构建 UI，请重装插件或反馈打包问题——不要在此状态下开窗。"
            ),
        }

    data_root = resolve_data_root()
    if data_root is None or (data_root / ".runtime" / DATA_ROOT_UNCONFIRMED).exists():
        # 没有指针，或首启用默认目录先跑了起来、用户还没确认存放位置（见 launch）。
        return {
            "status": "needs_data_root",
            "data_root": None if data_root is None else str(data_root),
            "uv_path": shutil.which("uv"),
            "venv_python": None,
            "platform": sys.platform,
            "next_action": "选数据目录（CC 向导问用户）",
        }

    uv_path = shutil.which("uv")
    if uv_path is None and not is_bundle():
        return {
            "status": "needs_uv",
            "data_root": str(data_root),
            "uv_path": None,
            "venv_python": None,
            "platform": sys.platform,
            "next_action": f"安装 uv: {_uv_install_instruction()}",
        }

    venv_py = _venv_python(data_root)
    if not _venv_is_current(data_root):
        return {
            "status": "needs_venv",
            "data_root": str(data_root),
            "uv_path": uv_path,
            "venv_python": str(venv_py),
            "platform": sys.platform,
            "next_action": "运行 bootstrap.py --ensure-venv 安装依赖",
        }

    keys_file = data_root / ".config" / "keys.json"
    try:
        payload = json.loads(read_text_with_retry(keys_file))
    except FileNotFoundError:
        payload = {"keys": []}
    except (json.JSONDecodeError, UnicodeDecodeError):
        payload = None

    keys = payload.get("keys") if isinstance(payload, dict) else None
    if not isinstance(keys, list):
        return {
            "status": "needs_keys_repair",
            "data_root": str(data_root),
            "uv_path": uv_path,
            "venv_python": str(venv_py),
            "platform": sys.platform,
            "next_action": "打开 Cobrush 检查供应商配置",
        }

    if not keys:
        return {
            "status": "needs_first_key",
            "data_root": str(data_root),
            "uv_path": uv_path,
            "venv_python": str(venv_py),
            "platform": sys.platform,
            "next_action": "keys.json 中 'keys' 列表为空，添加第一把 key",
        }

    return {
        "status": "ready",
        "data_root": str(data_root),
        "uv_path": uv_path,
        "venv_python": str(venv_py),
        "platform": sys.platform,
        "next_action": "ready",
    }


def ensure_venv(*, quiet: bool = False) -> int:
    """按签名同步唯一运行环境；普通启动不执行 uv，不访问包源。"""
    if is_bundle():
        return 0
    data_root = resolve_data_root()
    if data_root is None:
        print(json.dumps({
            "status": "error",
            "error": "data_root not configured — run --init-data-root first",
        }, ensure_ascii=False))
        return 1

    if _venv_is_current(data_root):
        if not quiet:
            print(json.dumps({
                "status": "ok",
                "data_root": str(data_root),
                "venv_python": str(_venv_python(data_root)),
                "venv_hash": _venv_signature(),
            }, ensure_ascii=False))
        return 0

    uv_path = shutil.which("uv")
    if uv_path is None:
        print(json.dumps({
            "status": "error",
            "error": f"uv not installed — install via: {_uv_install_instruction()}",
        }, ensure_ascii=False))
        return 2

    # Windows 无法替换仍被服务加载的 .pyd / DLL；只有需要同步时才提前停止占用者。
    if _venv_python(data_root).exists() and (data_root / ".runtime" / "server.pid").exists():
        print("更新运行依赖前停止旧实例…", file=sys.stderr, flush=True)
        # 从新代码路径运行 stop，旧插件缓存可能已移除、editable 尚未重新指向新目录。
        stop_args = [str(PLUGIN_DIR / "src" / "viewer_server" / "server.py"), "stop"]
        if run_in_venv(stop_args, stdout=sys.stderr):
            print("旧实例未停止，未修改运行环境。", file=sys.stderr)
            return 4

    venv = data_root / ".venv"
    venv.parent.mkdir(parents=True, exist_ok=True)
    env = {
        "UV_PYTHON_INSTALL_MIRROR": PYTHON_INSTALL_MIRROR,
        **os.environ,
        "UV_PROJECT_ENVIRONMENT": str(venv),
    }
    # 启动器 / Agent 可能带着另一个 venv；同步目标只由数据目录决定。
    env.pop("VIRTUAL_ENV", None)
    hash_file = _venv_hash_file(data_root)
    hash_file.unlink(missing_ok=True)
    print("正在安装运行依赖…", file=sys.stderr, flush=True)
    proc = subprocess.run(
        [uv_path, "sync", "--locked", "--no-dev", "--project", str(PLUGIN_DIR)],
        env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
        **no_window_kwargs(),
    )
    if proc.returncode != 0:
        if quiet:
            print("运行依赖安装失败，请检查网络后重新启动。", file=sys.stderr)
            print(proc.stderr or proc.stdout or "uv sync failed", file=sys.stderr)
        else:
            print(json.dumps({
                "status": "error",
                "error": "uv sync failed",
                "stderr": proc.stderr or "",
                "stdout": proc.stdout or "",
            }, ensure_ascii=False))
        return 3

    hash_file.parent.mkdir(parents=True, exist_ok=True)
    hash_file.write_text(_venv_signature(), encoding="utf-8")

    if not quiet:
        print(json.dumps({
            "status": "ok",
            "data_root": str(data_root),
            "venv_python": str(_venv_python(data_root)),
            "venv_hash": _venv_signature(),
        }, ensure_ascii=False))
    return 0


_MEMORY_TEMPLATE = """\
# game-atelier MEMORY

## 出图通用

## 开发

<!-- session-count: 0/5 -->
"""


def init_data_root(target: Path) -> int:
    """Create the data-root skeleton and write the global config pointer."""
    resolved = target.expanduser().resolve()
    for sub in (".config", ".runtime", "projects", "characters"):
        (resolved / sub).mkdir(parents=True, exist_ok=True)

    memory_file = resolved / "MEMORY.md"
    if not memory_file.exists():
        memory_file.write_text(_MEMORY_TEMPLATE, encoding="utf-8")

    cfg = global_config_file()
    atomic_write_text(cfg, str(resolved) + "\n")
    (resolved / ".runtime" / DATA_ROOT_UNCONFIRMED).unlink(missing_ok=True)

    print(json.dumps({
        "status": "ok",
        "data_root": str(resolved),
        "config_file": str(cfg),
    }, ensure_ascii=False))
    return 0


def run_in_venv(forward_args: list[str], *, stdout=None) -> int:
    """Forward `forward_args` to <data_root>/.venv/python. Use from SKILL.md so
    installed-Plugin invocations don't depend on system python."""
    data_root = resolve_data_root()
    if data_root is None:
        print(json.dumps({
            "status": "error",
            "error": "data_root not set — run bootstrap.py --init-data-root first",
        }, ensure_ascii=False))
        return 1
    venv_py = _venv_python(data_root)
    if not venv_py.exists():
        print(json.dumps({
            "status": "error",
            "error": "venv not built — run bootstrap.py --ensure-venv",
        }, ensure_ascii=False))
        return 2
    env = {
        **os.environ,
        "VIRTUAL_ENV": str(data_root / ".venv"),
        "UV_PROJECT_ENVIRONMENT": str(data_root / ".venv"),
    }
    if is_bundle():
        env.pop("VIRTUAL_ENV", None)
        env.pop("UV_PROJECT_ENVIRONMENT", None)
        env["PYTHONPATH"] = str(PLUGIN_DIR / "src")
    # 内部服务启停（viewer_server.server）与显式重定向 stdout 时加 CREATE_NO_WINDOW；
    # 通用 `--run` 透传（含 Claude Code MCP stdio 与 CLI 转发）必须保持标准句柄继承，不能在 Windows 下截断 stdout。
    silent = stdout is not None or forward_args[:2] == ["-m", "viewer_server.server"]
    if silent and stdout is None:
        proc = subprocess.run([str(venv_py), *forward_args], env=env,
                              stdin=subprocess.DEVNULL, capture_output=True,
                              **no_window_kwargs())
        _forward_bytes(sys.stdout, proc.stdout)
        _forward_bytes(sys.stderr, proc.stderr)
        return proc.returncode
    if silent:
        proc = subprocess.run([str(venv_py), *forward_args], env=env,
                              stdin=subprocess.DEVNULL, stdout=stdout, stderr=stdout,
                              **no_window_kwargs())
        return proc.returncode
    proc = subprocess.run([str(venv_py), *forward_args], env=env, stdout=stdout)
    return proc.returncode


def launch(*, open_browser: bool = True, desktop: bool = False) -> int:
    """一键启动：按需准备共享运行环境，再用该环境重启服务。

    desktop=True 是桌面外壳的快速路径（外壳已确认没有可用实例）：不联网检查更新（运行中的服务
    自己会查），没有启动记录时不跑 stop，start 跳过运行包模式下的 bootstrap --check。
    """
    if not _web_dist_ok():
        print("前端文件 web/dist 缺失，请运行一键修复。", file=sys.stderr)
        return 1
    if resolve_data_root() is None:
        # 首启：先按默认目录跑起来，页面再让用户确认或换个位置（GET /api/onboarding/status）。
        fresh = effective_data_root()
        init_data_root(fresh)
        atomic_write_text(fresh / ".runtime" / DATA_ROOT_UNCONFIRMED, "")
    if is_bundle() and not desktop:
        update_info()
    started = time.perf_counter()
    result = ensure_venv(quiet=True)
    print(f"[4/6] 检查依赖 … {time.perf_counter() - started:.1f}s", flush=True)
    if result:
        return result
    started = time.perf_counter()
    data_root = resolve_data_root()
    # 一个 Python 进程约 0.1 秒；记录不存在时 stop 什么也不做，桌面外壳就不付这笔。
    if not desktop or (data_root is not None and (data_root / ".runtime" / "server.pid").exists()):
        result = run_in_venv(["-m", "viewer_server.server", "stop"])
        print(f"[5/6] 停止旧实例 … {time.perf_counter() - started:.1f}s", flush=True)
        if result:
            return result
    started = time.perf_counter()
    start_args = ["-m", "viewer_server.server", "start", "--background"]
    if not open_browser:
        start_args.append("--no-browser")
    if desktop and is_bundle():
        start_args.append("--skip-check")
    result = run_in_venv(start_args)
    print(f"[6/6] 启动工坊 … {time.perf_counter() - started:.1f}s", flush=True)
    return result


def _force_utf8_stdio() -> None:
    """Windows 控制台默认 GBK；强制 stdout/stderr UTF-8，防中文 next_action / JSON mojibake。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
        except (AttributeError, ValueError):
            pass


def main() -> int:
    _force_utf8_stdio()
    # Handle --run before argparse so the remaining args pass through unparsed.
    if len(sys.argv) >= 2 and sys.argv[1] == "--run":
        return run_in_venv(sys.argv[2:])

    parser = argparse.ArgumentParser(description="Bootstrap the game-atelier plugin.")
    parser.add_argument("--select-version", action="store_true",
                        help="Launch the selected version from a versioned bundle.")
    parser.add_argument("--desktop-start", action="store_true",
                        help="Desktop shell fast path; prints the data root as the last line.")
    parser.add_argument("--desktop", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--service", action="store_true",
                        help="Run the selected bundle in the foreground for Task Scheduler.")
    parser.add_argument("--apply-update", action="store_true")
    parser.add_argument("--to", dest="to_version")
    parser.add_argument("--update-id")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--check", action="store_true", help="Report current bootstrap state.")
    parser.add_argument("--cached-update", action="store_true",
                        help="With --check: read the update cache only, never wait for the network.")
    parser.add_argument("--print-data-root", action="store_true",
                        help="Print the data root the server uses (desktop shell contract).")
    parser.add_argument(
        "--launch", action="store_true", help="Prepare the shared runtime and launch the viewer.",
    )
    parser.add_argument(
        "--init-data-root",
        metavar="PATH",
        help="Create data-root skeleton at PATH and write global config pointer.",
    )
    parser.add_argument(
        "--ensure-venv",
        action="store_true",
        help="Sync <data_root>/.venv only when its dependency signature changes.",
    )
    parser.add_argument(
        "--dismiss-update",
        action="store_true",
        help="Record that the user declined updating to the latest known version.",
    )
    parser.add_argument(
        "--run",
        action="store_true",
        help="Forward remaining args to <data_root>/.venv/python (handled before argparse).",
    )
    args = parser.parse_args()

    if args.apply_update:
        root = bundle_root()
        data = resolve_data_root()
        if root is None or data is None or not args.to_version or not args.update_id:
            parser.error("--apply-update requires a configured bundle, --to and --update-id")
        sys.path.insert(0, str(PLUGIN_DIR / "src"))
        from viewer_server.bundle_update import apply_update
        return apply_update(root, data / ".runtime", args.to_version, args.update_id)
    if args.select_version:
        return launch_selected_version(service=args.service, to_version=args.to_version,
                                       update_id=args.update_id, open_browser=not args.no_browser)
    if args.desktop_start:
        return launch_selected_version(open_browser=False, desktop=True)
    if args.to_version or args.update_id:
        parser.error("--to and --update-id require --select-version or --apply-update")
    if args.service:
        parser.error("--service requires --select-version")

    if args.print_data_root:
        print(effective_data_root())
        return 0

    if args.check:
        result = check()
        # 页面首屏要等这个结果。运行包的更新由服务端自己检查（UpdateService），这里只读缓存，
        # 不让首屏等最多 3 秒的联网（GitHub 连不上时失败缓存 1 小时，之后每次都要等）。
        result["update"] = update_info(network=not is_bundle() and not args.cached_update)
        result["runtime_mode"] = "bundle" if is_bundle() else "source"
        print(json.dumps(result, ensure_ascii=False))
        return 0

    if args.dismiss_update:
        return dismiss_update()

    if args.init_data_root:
        return init_data_root(Path(args.init_data_root))

    if args.ensure_venv:
        return ensure_venv()

    if args.launch:
        return launch(open_browser=not args.no_browser, desktop=args.desktop)

    parser.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main())
