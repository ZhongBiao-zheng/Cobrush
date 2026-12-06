"""Local bundle update coordinator and atomic admission of new work."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import uuid

from fastapi import APIRouter, HTTPException, Request
from starlette.responses import JSONResponse

from character_workflow.lib import data_root, data_root_move
from character_workflow.lib.atomic_io import atomic_write_json
from character_workflow.lib.file_lock import try_file_lock

WAIT_SECONDS = 600
UPDATING_CODE = "updating"
WORK_READ_SECONDS = 30
CHECK_SECONDS = 3600
MAX_NOTE_VERSIONS = 40
_VERSION_RE = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\Z")
router = APIRouter(prefix="/api/update")


def bootstrap():
    path = Path(__file__).resolve().parents[2] / "scripts/bootstrap.py"
    spec = importlib.util.spec_from_file_location("update_bootstrap", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


class Admission:
    def __init__(self, runtime: Path):
        self.runtime = runtime
        self.lock = threading.RLock()
        self.maintenance = False
        self.requests = 0
        self.initializing = False

    def blocked(self) -> bool:
        return self.maintenance or (self.runtime / "maintenance").exists()


_admissions: dict[Path, Admission] = {}
_admissions_lock = threading.Lock()


def admission() -> Admission:
    runtime = data_root.runtime_dir()
    with _admissions_lock:
        return _admissions.setdefault(runtime, Admission(runtime))


def work_request(path: str, method: str) -> bool:
    if method != "POST":
        return False
    if path in {"/api/studio/jobs", "/api/canvas-agent/run", "/api/canvas-agent/run-batch", "/gateway/v1/tasks",
                "/gateway/v1/openai/chat/completions", "/gateway/v1/openai/responses"}:
        return True
    if re.fullmatch(r"/api/jobs/[^/]+/confirm", path) or re.fullmatch(r"/api/studio/jobs/[^/]+/requery", path):
        return True
    if re.fullmatch(r"/api/studio/agent/sessions(?:/[^/]+/messages)?", path):
        return True
    if re.fullmatch(r"/collab/v1/projects/[^/]+/(?:runs/(?:reserve|borrowed)|media-operations)", path):
        return True
    if re.fullmatch(r"/api/collab/remote/[^/]+/projects/[^/]+/(?:runs/(?:local|borrowed)|media-operations)", path):
        return True
    if path.startswith("/api/canvas/projects/"):
        return bool(re.search(
            r"/(runs(?:/[^/]+)?|agent/sessions(?:/[^/]+/messages)?|"
            r"groups/[^/]+/group-runs|group-runs/[^/]+/resume|classify|media-operations)$", path)) or path.endswith("/resume-mj-edit")
    return False


MOVING_CODE = "moving_data_root"


def move_gated(path: str, method: str) -> bool:
    """受更换数据目录写入门闩管的请求：写方法的 /api/ 与 /gateway/。

    更换请求本身不进门闩（否则排空要等它自己）；连接握手不写业务数据。"""
    if method in {"GET", "HEAD", "OPTIONS"} or path.startswith("/api/connection/"):
        return False
    if path in {"/api/data-root", "/api/onboarding/data-root"}:
        return False
    return path.startswith(("/api/", "/gateway/", "/collab/v1/"))


class UpdateAdmissionMiddleware:
    """Register before dispatch, and retain the admission through BackgroundTasks/streaming."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope["path"]
        if scope["method"] == "GET" and path == "/api/connection/status":
            await self.app(scope, receive, send)
            return
        gate = admission()
        initialization_routes = {
            ("GET", "/api/connection/status"), ("POST", "/api/connection/local-session"),
            ("POST", "/api/connection/editor-lease"), ("DELETE", "/api/connection/editor-lease"),
            ("GET", "/api/update/state"), ("GET", "/api/update/result"),
        }
        if (gate.initializing and path.startswith("/api/")
                and (scope["method"], path) not in initialization_routes):
            await JSONResponse({"detail": "正在更新，请稍后", "code": UPDATING_CODE},
                               status_code=503)(scope, receive, send)
            return
        gated = move_gated(path, scope["method"])
        if gated:
            if not data_root_move.enter_write():
                # 更换数据目录期间的写入只会落进旧目录，复制完就丢了；请求未受理，可原样重发。
                await JSONResponse({"detail": "正在迁移数据目录，完成后再试", "code": MOVING_CODE},
                                   status_code=503)(scope, receive, send)
                return
        try:
            await self._admit(scope, receive, send, gate)
        finally:
            if gated:
                data_root_move.leave_write()

    async def _admit(self, scope, receive, send, gate: Admission):
        path = scope["path"]
        if not work_request(path, scope["method"]):
            await self.app(scope, receive, send)
            return
        with gate.lock:
            blocked = gate.blocked()
            if not blocked:
                gate.requests += 1
        if blocked:
            # code 是结构化标记：请求在受理前就被挡下，没有建任务，调用方可以原样重发。
            await JSONResponse({"detail": "正在更新，请稍后", "reason": "正在更新，请稍后",
                                "code": UPDATING_CODE}, status_code=503)(scope, receive, send)
            return
        try:
            await self.app(scope, receive, send)
        finally:
            with gate.lock:
                gate.requests -= 1


def gateway_work(*, update_drain: bool) -> int:
    """进行中的网关工作数（含文本中转）。

    update_drain=True：只数「执行中且重启后不能续查」的任务——排队中的重启后保持排队，能续查的重启后
    凭已存订单接着查（A1 / A2），都不必拦着应用内更新。False：全部非终态任务（桌面外壳退出确认用：
    退出后不会自动重启，排队任务要等下次打开才跑）。
    """
    from character_workflow.lib import gateway_tasks, gateway_live

    with gateway_tasks._lock:
        tasks = gateway_tasks._all_tasks()
        if update_drain:
            count = sum(t.status == "running" and not gateway_tasks.resumable(t) for t in tasks)
        else:
            count = sum(t.status not in gateway_tasks.TERMINAL for t in tasks)
    return count + len(gateway_live.active())


def data_root_move_work() -> dict[str, int]:
    """拦着更换数据目录的进行中工作：与外壳退出同口径，排队中、能续查的网关任务也算——切走后旧目录里的
    任务没人接着跑，新目录里又找不到它们的在途状态。"""
    return {**active_work(), "gateway": gateway_work(update_drain=False)}


def active_work() -> dict[str, int]:
    """拦着应用内更新的进行中工作。"""
    from character_workflow.lib.jobs import list_jobs
    from character_workflow.lib.canvas_group_runs import active_step_jobs
    from character_workflow.lib.canvas_projects import list_canvas_projects
    from character_workflow.lib.canvas_agent_sessions import list_canvas_agent_sessions
    from character_workflow.lib.studio_agent_sessions import summaries as studio_sessions
    # Read producers before their jobs: an agent may schedule a job and become idle
    # between reads. The inverse order can miss both sides of that handoff.
    sessions = [s for p in list_canvas_projects()
                for s in list_canvas_agent_sessions(p.project_id).sessions]
    statuses = [s.status for s in sessions] + [s["status"] for s in studio_sessions()]
    gateway = gateway_work(update_drain=True)
    group_steps = active_step_jobs()
    jobs = [j for j in list_jobs() if j.status.value in {"pending", "running"}]
    between_steps = sum(not any(j.job_id == step for j in jobs) for step in group_steps)
    return {"jobs": len(jobs) + between_steps, "agents": statuses.count("running"),
            "approvals": statuses.count("awaiting_approval"),
            "gateway": gateway}


class UpdateController:
    def __init__(self, instance_id: str):
        boot = bootstrap()
        self.root = boot.bundle_root()
        self.current = boot._current_version() or ""
        self.mode = "bundle" if self.root else "legacy_bundle" if boot.is_bundle() else "source"
        self.instance_id = instance_id
        self.phase = "idle"
        self.update_id = None
        self.target: str | None = None
        self.restart_started_at = None
        self.waiting = 0
        self.counts: dict[str, int] = {}
        self.task: asyncio.Task | None = None
        self.check_task: asyncio.Task | None = None
        self.cancelled = asyncio.Event()
        self.downloader = None
        if self.root:
            from viewer_server.bundle_download import BundleDownloader
            self.downloader = BundleDownloader(self.root, self.current)

    @property
    def gate(self) -> Admission:
        # Discovery must work even when the user's data-root configuration is broken.
        return admission()

    def ready_version(self) -> str | None:
        """versions/ 里比当前新、可以直接切换的版本；和下载进度分开，下一版在下载时照样能先装上它。"""
        if not self.root:
            return None
        from viewer_server.bundle_update import downloaded_version
        try:
            return downloaded_version(self.root, self.current)
        except ValueError:
            return None

    def notes(self, target: str | None = None) -> dict:
        """从已下载的新版包里读 (current, target] 区间的更新日志，不依赖外网。"""
        version = target or self.ready_version()
        empty = {
            "available": False, "from": self.current, "to": version,
            "total_versions": 0, "shown_versions": 0, "entries": [],
        }
        if not self.root or not version or not _VERSION_RE.fullmatch(version):
            return empty
        path = self.root / "versions" / version / "app" / "web" / "dist" / "changelog.json"
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return empty
        if not isinstance(raw, list):
            return empty
        from viewer_server.bundle_update import version_key
        target_key = version_key(version)
        current_key = version_key(self.current) if _VERSION_RE.fullmatch(self.current) else None
        matched: list[dict] = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            item_version = item.get("version")
            if not isinstance(item_version, str) or not _VERSION_RE.fullmatch(item_version):
                continue
            key = version_key(item_version)
            if key > target_key:
                continue
            if current_key is not None and key <= current_key:
                continue
            raw_changes = item.get("changes")
            changes = [
                {"kind": change["kind"], "text": change["text"].strip()}
                for change in (raw_changes if isinstance(raw_changes, list) else [])
                if isinstance(change, dict)
                and change.get("kind") in {"feat", "fix"}
                and isinstance(change.get("text"), str) and change["text"].strip()
            ]
            if not changes:
                continue
            matched.append({
                "version": item_version,
                "date": item.get("date") if isinstance(item.get("date"), str) else "",
                "headline": item.get("headline") if isinstance(item.get("headline"), str) else "",
                "changes": changes,
            })
        if not matched:
            return empty
        shown = matched[:MAX_NOTE_VERSIONS]
        return {
            "available": True,
            "from": self.current,
            "to": version,
            "total_versions": len(matched),
            "shown_versions": len(shown),
            "entries": shown,
        }

    def state(self) -> dict:
        state = self.downloader.state() if self.downloader else {"status": "idle"}
        if state.get("to") == self.current:
            state = {"status": "idle"}
        running = self.check_task is not None and not self.check_task.done()
        if state.get("status") in {"checking", "downloading"} and not running:
            # 上次运行中途停下留下的进度：这个进程没在下载，不显示成「下载中」。
            state = {"status": "idle"}
        return {**state, "ready": self.ready_version(),
                "runtime_mode": self.mode, "current": self.current,
                "maintenance": self.gate.blocked(), "initializing": self.gate.initializing,
                "waiting": self.waiting,
                "waiting_counts": self.counts, "phase": self.phase,
                "update_id": self.update_id, "restart_started_at": self.restart_started_at,
                "service_mode": os.environ.get("GAME_ATELIER_SERVICE") == "1"}

    async def checking(self, retry: bool = False):
        if not self.downloader:
            return
        if not self.gate.blocked():
            # 每轮一个新的取消信号，在事件循环里与维护检查同一步换上：重启前置的信号不会被线程清掉。
            self.downloader.cancel = threading.Event()
            await asyncio.to_thread(self.downloader.check, retry_blocked=retry)

    async def auto_check(self):
        while True:
            self.start_check()
            await asyncio.sleep(CHECK_SECONDS)

    def start_check(self, retry: bool = False):
        if self.downloader and (self.check_task is None or self.check_task.done()):
            self.check_task = asyncio.create_task(self.checking(retry))

    def finish(self, status: str, reason: str = ""):
        atomic_write_json(self.gate.runtime / "update-result.json", {
            "update_id": self.update_id, "status": status, "from": self.current,
            "to": self.target, "reason": reason,
            "finished_at": datetime.now(timezone.utc).isoformat(),
        })
        if self.root:
            pending = self.root / "updates/pending.json"
            if read_json(pending).get("update_id") == self.update_id:
                pending.unlink(missing_ok=True)
        with self.gate.lock:
            self.gate.maintenance = False
            (self.gate.runtime / "maintenance").unlink(missing_ok=True)
            self.phase = "idle"
            self.waiting = 0
        # 更新期间排队的网关任务没启动；更新取消或失败、留在原进程时接着调度（不在事件循环里扫盘）。
        from character_workflow.lib import gateway_tasks

        threading.Thread(target=gateway_tasks.pump, daemon=True,
                         name="gateway-pump-after-update").start()

    def begin(self, confirmed: str | None = None) -> str:
        if not self.downloader:
            raise HTTPException(400, "请通过启动器或下载新安装包更新")
        with self.gate.lock:
            if self.gate.blocked():
                raise HTTPException(409, "正在更新")
            with try_file_lock(self.gate.runtime / "update.lock") as acquired:
                if not acquired:
                    raise HTTPException(409, "正在更新")
            from viewer_server.bundle_update import SELECT_LOCK
            # 选版本与登记事务在同一把锁里：下载器丢弃旧版本目录时也拿这把锁，看到 pending.json
            # 就不动目录，不会删掉用户刚点了「更新」的那个版本。
            with try_file_lock(self.root / SELECT_LOCK) as selectable:
                if not selectable:
                    # 下载器正在清理旧版本（很短）：不在事件循环里等锁。
                    raise HTTPException(409, "正在整理新版，请稍后重试")
                ready = self.ready_version()
                if ready is None:
                    raise HTTPException(409, "新版尚未准备好")
                if confirmed is not None and confirmed != ready:
                    # 确认框打开后后台又准备好了更新的版本：不替用户换版本，让界面按新状态重新确认。
                    raise HTTPException(409, "新版本已更新，请重新确认")
                state = {"to": ready}
                self.target = ready
                self.update_id = uuid.uuid4().hex
                self.cancelled = asyncio.Event()
                self.restart_started_at = None
                atomic_write_json(self.root / "updates/pending.json", {
                    "update_id": self.update_id, "from": self.current, "to": state["to"],
                    "started_at": time.time(), "phase": "waiting", "from_instance": self.instance_id,
                    "service_mode": os.environ.get("GAME_ATELIER_SERVICE") == "1",
                })
            atomic_write_json(self.gate.runtime / "maintenance", {"update_id": self.update_id})
            self.gate.maintenance = True
            self.phase = "waiting"
            self.task = asyncio.create_task(self.wait_and_launch(state["to"]))
            return self.update_id

    async def wait_and_launch(self, version: str):
        deadline = time.monotonic() + WAIT_SECONDS
        try:
            while True:
                if self.cancelled.is_set():
                    self.finish("cancelled")
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.finish("failed", "等待任务完成超时，已取消更新")
                    return
                snapshot = asyncio.create_task(asyncio.to_thread(self.snapshot_work))
                cancellation = asyncio.create_task(self.cancelled.wait())
                try:
                    done, _ = await asyncio.wait(
                        (snapshot, cancellation), timeout=min(WORK_READ_SECONDS, remaining),
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if self.cancelled.is_set():
                        self.finish("cancelled")
                        return
                    if snapshot not in done:
                        self.finish("failed", "读取任务状态超时，已取消更新")
                        return
                    self.counts, self.waiting = snapshot.result()
                finally:
                    snapshot.cancel()
                    cancellation.cancel()
                if self.cancelled.is_set():
                    self.finish("cancelled")
                    return
                if self.waiting == 0:
                    self.phase = "restarting"
                    self.restart_started_at = time.time()
                    break
                if time.monotonic() >= deadline:
                    self.finish("failed", "等待任务完成超时，已取消更新")
                    return
                await asyncio.sleep(0.5)
            if self.downloader:
                self.downloader.cancel.set()
            pending = {"update_id": self.update_id, "from": self.current, "to": version,
                       "started_at": self.restart_started_at, "from_instance": self.instance_id,
                       "service_mode": os.environ.get("GAME_ATELIER_SERVICE") == "1"}
            atomic_write_json(self.root / "updates/pending.json", pending)
            log = self.gate.runtime / "update.log"
            command = [sys.executable, str(Path(__file__).resolve().parents[2] / "scripts/bootstrap.py"),
                       "--apply-update", "--to", version, "--update-id", self.update_id]
            options = ({"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
                       if os.name == "nt" else {"start_new_session": True})
            with log.open("ab") as output:
                process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=output,
                                           stderr=output, env=dict(os.environ), **options)
            while True:
                if process.poll() is not None:
                    result = read_json(self.gate.runtime / "update-result.json")
                    if result.get("update_id") != self.update_id:
                        raise RuntimeError("更新执行器未能启动，请重新尝试")
                    self.finish(result["status"], result.get("reason", ""))
                    return
                await asyncio.sleep(0.1)
        except Exception as exc:
            # No provider calls happen here; never include environment/credentials in results.
            self.finish("failed", "无法启动更新，请检查 update.log 后重试")
            import logging
            logging.getLogger(__name__).warning("update coordinator failed: %s", type(exc).__name__)
            if self.root:
                (self.root / "updates/pending.json").unlink(missing_ok=True)

    def snapshot_work(self):
        # Maintenance prevents new admissions. Taking requests first can only overcount
        # requests that finish during the read, never miss work they create afterward.
        # Persistent file locks may block: never hold admission or mutate state here.
        with self.gate.lock:
            requests = self.gate.requests
        counts = active_work()
        return counts, sum(counts.values()) + requests

    async def close(self):
        if self.downloader:
            self.downloader.cancel.set()
        for task in (self.task, self.check_task):
            if task and not task.done():
                task.cancel()


def controller(request: Request) -> UpdateController:
    return request.app.state.update_controller


@router.get("/state")
def state(request: Request):
    return controller(request).state()


@router.get("/notes")
def notes(request: Request, to: str | None = None):
    return controller(request).notes(to)


@router.post("/check")
async def check(request: Request):
    service = controller(request)
    if not service.downloader:
        raise HTTPException(400, "请通过启动器或下载新安装包更新")
    if service.gate.blocked():
        raise HTTPException(409, "正在更新")
    service.start_check(retry=True)
    return service.state()


@router.post("/apply", status_code=202)
async def apply(request: Request):
    try:
        body = await request.json()
    except ValueError:
        body = {}
    confirmed = body.get("to") if isinstance(body, dict) else None
    service = controller(request)
    update_id = service.begin(confirmed if isinstance(confirmed, str) else None)
    return {"update_id": update_id, "to": service.target}


@router.post("/cancel")
async def cancel(request: Request):
    service = controller(request)
    if service.phase != "waiting":
        raise HTTPException(409, "已开始重启，无法取消")
    service.cancelled.set()
    if service.task:
        await service.task
    return {"status": "cancelled"}


@router.get("/result")
def result(request: Request, id: str):
    payload = read_json(controller(request).gate.runtime / "update-result.json")
    return payload if payload.get("update_id") == id else None
