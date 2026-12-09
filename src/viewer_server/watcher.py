"""watchdog FSEvents handler — 监听 .runtime/jobs/ / 画布文档 / 图片目录 → SSE 广播。
macOS 用 FSEvents（默认）；Linux 用 inotify；显式不用 PollingObserver。
"""
from __future__ import annotations

import itertools
import json
import logging
import threading
from pathlib import Path
from typing import TYPE_CHECKING

from watchdog.events import FileSystemEvent, FileSystemEventHandler
from watchdog.observers import Observer

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import read_text_with_retry
from viewer_server.sse import hub

if TYPE_CHECKING:
    from character_workflow.lib.schemas import TeamLibraryIndex, TeamLibraryMount

logger = logging.getLogger(__name__)


class GuardedHandler(FileSystemEventHandler):
    """watchdog 6 的分发线程对处理器异常不设防（observers/api.py：dispatch_events 无 try，
    run() 只接 queue.Empty）：任何一个处理器抛一次，整个 Observer 的分发线程退出，所有监听
    （任务、画布、图片、团队库）永久停推。所有处理器都从这里继承：单次失败记日志，继续分发。"""

    def dispatch(self, event: FileSystemEvent) -> None:
        try:
            super().dispatch(event)
        except Exception:  # noqa: BLE001 —— 不能让一次事件处理失败停掉全部监听
            logger.exception("文件监听处理失败：%s", getattr(event, "src_path", ""))


class JobsHandler(GuardedHandler):
    # jobs 文件全部走 tmp+replace 原子写；inotify（Linux）对 replace 发的是 moved，
    # mac FSEvents 合并成 modified —— 不补 on_moved 在 Linux 上会整体丢推送。
    def on_modified(self, event: FileSystemEvent) -> None:
        self._emit(event.src_path, event.is_directory)

    def on_created(self, event: FileSystemEvent) -> None:
        self._emit(event.src_path, event.is_directory)

    def on_moved(self, event: FileSystemEvent) -> None:
        dest = getattr(event, "dest_path", "") or event.src_path
        self._emit(dest, event.is_directory)

    def on_deleted(self, event: FileSystemEvent) -> None:
        if event.is_directory:
            return
        p = Path(event.src_path)
        if p.suffix == ".json" and not p.name.endswith(".tmp"):
            from character_workflow.lib import history_index
            history_index.mark_job_dirty(p.stem)

    def _emit(self, raw_path: str, is_dir: bool) -> None:
        if is_dir:
            return
        p = Path(raw_path)
        if p.suffix != ".json" or p.name.endswith(".tmp"):
            return
        from character_workflow.lib import history_index
        history_index.mark_job_dirty(p.stem)
        try:
            # 写入方持 job_lock 原子替换；Windows 上替换那一刻打开会 PermissionError，重试越过。
            data = json.loads(read_text_with_retry(p))
        except (FileNotFoundError, json.JSONDecodeError):
            return
        hub.broadcast("job-changed", {
            "job_id": data.get("job_id"),
            "status": data.get("status"),
        })


class CanvasDocumentsHandler(GuardedHandler):
    # 画布文档 canvas.json 也是 tmp+replace 原子写：Linux 发 moved，首次建项目是 created。
    # Agent（canvas_apply_changes / import_media / run）与浏览器都经 save_canvas_document 落盘，
    # 只盯文件就能覆盖全部写入方；浏览器拿到事件后按 revision 决定要不要重载。
    def on_modified(self, event: FileSystemEvent) -> None:
        self._emit(event.src_path, event.is_directory)

    def on_created(self, event: FileSystemEvent) -> None:
        self._emit(event.src_path, event.is_directory)

    def on_deleted(self, event: FileSystemEvent) -> None:
        if not event.is_directory and Path(event.src_path).name == "locks.json":
            self._emit(event.src_path, False)

    def on_moved(self, event: FileSystemEvent) -> None:
        dest = getattr(event, "dest_path", "") or event.src_path
        if Path(event.src_path).name == "locks.json" and dest != event.src_path:
            self.on_deleted(event)
        self._emit(dest, event.is_directory)

    def _emit(self, raw_path: str, is_dir: bool) -> None:
        if is_dir:
            return
        p = Path(raw_path)
        if p.parent.name == "group-runs" and p.suffix == ".json" and p.stem.startswith("grun_"):
            hub.broadcast("canvas-group-run-changed", {"project_id": p.parent.parent.name,
                                                       "run_id": p.stem})
            return
        if p.name == "locks.json" and p.parent.parent == data_root.canvases_dir():
            hub.broadcast("canvas-locks-changed", {"project_id": p.parent.name})
            return
        if p.name != "canvas.json":
            return
        from character_workflow.lib import history_index
        history_index.mark_canvas_dirty(p.parent.name)
        try:
            data = json.loads(read_text_with_retry(p))
        except (OSError, json.JSONDecodeError):
            return
        hub.broadcast("canvas-document-changed", {
            "project_id": p.parent.name,
            "revision": data.get("revision"),
        })


class ImagesHandler(GuardedHandler):
    def __init__(self, character_resolver):
        self._resolve = character_resolver

    def on_created(self, event: FileSystemEvent) -> None:
        if event.is_directory:
            return
        p = Path(event.src_path)
        if p.suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
            return
        cid = self._resolve(p)
        hub.broadcast("image-added", {"character_id": cid, "path": str(p)})


class TeamLibraryHandler(GuardedHandler):
    """挂载目录任何变化 → 防抖后全量重扫 → 按 diff 广播 team-library-changed。

    团队库是活的 SVN / 网盘工作副本：一次 update 会发出成百上千条事件，逐条解析没有意义，
    也测不准（FSEvents 会合并）。这里只把事件当「有动静」的信号，真值永远来自一次全量重扫。
    """

    def __init__(self, mount, delay: float = 2.0):
        self.mount = mount
        self.delay = delay
        self._timer: threading.Timer | None = None
        self._lock = threading.Lock()

    def on_any_event(self, event: FileSystemEvent) -> None:
        # .svn / .git 内部每次同步都在改写，扫描本就剪枝掉了它们，别让它们持续拖住防抖。
        root_parts = len(Path(self.mount.mount_path).parts)
        parts = Path(event.src_path).parts[root_parts:]
        if any(part.startswith(".") for part in parts):
            return
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
            self._timer = threading.Timer(self.delay, self.rescan)
            self._timer.daemon = True
            self._timer.start()

    def cancel(self) -> None:
        """取消还没跑的那次重扫（卸载 / 停服）。"""
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None

    def rescan(self) -> None:
        from character_workflow.lib import team_library as tl

        # 目录掉线不能当成「库空了」：build_index 对不存在的目录不抛 OSError，
        # 它只会返回空索引（is_dir() 假 → 空列表；os.walk 缺目录静默跳过）。
        # 照扫就会把缓存索引清空并广播一整轮 removed，网盘一抖画师的库就「全没了」。
        if not tl.library_reachable(self.mount):
            return
        refresh_team_library(self.mount)


_refresh_guard = threading.Lock()
_refresh_locks: dict[str, threading.Lock] = {}
# 每次刷新开扫前领一张递增票；落盘时只让「开扫更晚」的结果覆盖，见 refresh_team_library。
_scan_tickets = itertools.count()
_committed_tickets: dict[str, int] = {}


def _refresh_lock(library_id: str) -> threading.Lock:
    with _refresh_guard:
        return _refresh_locks.setdefault(library_id, threading.Lock())


def _next_ticket() -> int:
    with _refresh_guard:
        return next(_scan_tickets)


def refresh_team_library(mount: TeamLibraryMount) -> TeamLibraryIndex:
    """全量重扫 → 读旧索引、落盘、按 diff 逐条广播 team-library-changed，返回最新索引。

    扫描在锁外：网盘上整库扫描是秒级甚至更久，持锁扫描会让分享路由写完后的刷新一直排在
    启动补扫 / 防抖重扫后面。锁只护「读旧索引 → 写新索引 → 广播」这一段——同一个库两次刷新
    各自读到同一份旧索引，就会把同一条 added 广播两遍。

    扫描并发之后，先开扫的可能后扫完：它看到的目录更旧，落盘就会把新分享的资产盖掉、
    广播一条假 removed。所以按开扫顺序领票，已经有更晚开扫的结果落盘时，这次结果作废，
    直接返回已落盘的那份（它开扫时本次调用方要看的写入已经完成了）；那份恰好读不到（缓存刚被删）
    就重新刷新一次，绝不把作废的旧结果交给调用方。
    调用方负责先判可达（不可达时扫出的是空索引，见 TeamLibraryHandler.rescan）。
    """
    from character_workflow.lib import team_library_index as idx
    from character_workflow.lib.schemas import TeamLibraryChangeEvent

    ticket = _next_ticket()
    after = idx.build_index(mount)
    with _refresh_lock(mount.library_id):
        superseded = _committed_tickets.get(mount.library_id, -1) > ticket
        if superseded:
            latest = idx.read_index(mount.library_id)
        else:
            before = idx.read_index(mount.library_id)
            idx.write_index(after)
            _committed_tickets[mount.library_id] = ticket
            for change in idx.diff_index(before, after):
                event = TeamLibraryChangeEvent(library_id=mount.library_id, **change)
                hub.broadcast("team-library-changed", event.model_dump(mode="json"))
    if not superseded:
        from character_workflow.lib.gateway_share_publisher import schedule
        schedule(mount.library_id)
        return after
    # 重刷必须在锁外：_refresh_lock 不可重入。
    return latest if latest is not None else refresh_team_library(mount)


_observer: Observer | None = None
# lifespan 起过监听、还没退出：换数据目录时才需要把监听挪过去。
_enabled = False
_team_watches: dict[str, object] = {}
_team_handlers: dict[str, TeamLibraryHandler] = {}


def watch_team_library(mount) -> None:
    """同一 library_id 只监听一条路径；路径变了（重挂到别的画布 / 盘符变了）就换过去。

    schedule 失败（目录此刻不可达）不记录：下次挂载 / rescan / 卸载同步时会再试。
    """
    if _observer is None:
        return
    current = _team_handlers.get(mount.library_id)
    if current is not None and current.mount.mount_path == mount.mount_path:
        return
    if current is not None:
        unwatch_team_library(mount.library_id)
    handler = TeamLibraryHandler(mount)
    try:
        _team_watches[mount.library_id] = _observer.schedule(
            handler, mount.mount_path, recursive=True
        )
        _team_handlers[mount.library_id] = handler
    except OSError:
        pass


def sync_team_library_watch(library_id: str) -> None:
    """按挂载表把某个库的监听对齐到 get_mount 选中的那条；已无挂载就停掉。"""
    from character_workflow.lib import team_library as tl

    try:
        mount = tl.get_mount(library_id)
    except KeyError:
        unwatch_team_library(library_id)
        return
    watch_team_library(mount)


def sync_team_library_watches() -> None:
    """全量对齐：挂载表里的每个库监听 get_mount 选中的路径，已不在表里的停掉。"""
    from character_workflow.lib import team_library as tl

    try:
        mounted = {mount.library_id for mount in tl.list_mounts()}
    except ValueError:
        # 挂载表坏了只影响团队库监听，不该拦住启动 / 删画布（路由层会把它报成 500）。
        return
    for library_id in sorted(mounted | set(_team_handlers)):
        sync_team_library_watch(library_id)


def unwatch_team_library(library_id: str) -> None:
    watch = _team_watches.pop(library_id, None)
    handler = _team_handlers.pop(library_id, None)
    if handler is not None:
        # 先取消待跑的防抖重扫：卸载后再跑一次就是对着一个已经不该看的目录写缓存。
        handler.cancel()
    if _observer is not None and watch is not None:
        try:
            _observer.unschedule(watch)
        except KeyError:
            pass


def stop_team_library_watches() -> None:
    """停服：取消全部待跑重扫，别让 daemon timer 在解释器关闭时才醒。"""
    for handler in list(_team_handlers.values()):
        handler.cancel()
    _team_handlers.clear()
    _team_watches.clear()


def _rescan_one(library_id: str) -> None:
    from character_workflow.lib import team_library as tl

    try:
        mount = tl.get_mount(library_id)
        # 不可达时 build_index 扫出空索引：照扫就是广播一整轮 removed（见 TeamLibraryHandler）。
        if tl.library_reachable(mount):
            refresh_team_library(mount)
    except Exception:
        logger.exception("团队库 %s 启动补扫失败", library_id)


def rescan_team_libraries() -> list[threading.Thread]:
    """启动补扫：每个库在自己的 daemon 线程里重扫一次，按 diff 广播停服期间的变化。

    有旧索引只发增量（diff_index），没有就静默建索引——不会把整库当新分享刷一遍。顺带让 P3 之前
    的老缓存补上 input_sha256。每个库单独一条线程且不 join：死掉的网盘上连 library_reachable
    的 is_dir() 都可能挂住，串行就会让后面的库全部等它。任何一个库失败只记日志。
    返回启动的线程，只给测试 join 用。
    """
    from character_workflow.lib import team_library as tl

    try:
        library_ids = sorted({mount.library_id for mount in tl.list_mounts()})
    except (ValueError, OSError) as error:
        logger.warning("团队库启动补扫跳过：读不了挂载记录（%s）", error)
        return []
    threads = [
        threading.Thread(
            target=_rescan_one, args=(library_id,),
            name=f"team-library-rescan-{library_id}", daemon=True,
        )
        for library_id in library_ids
    ]
    for thread in threads:
        thread.start()
    return threads


def start_watchers() -> Observer:
    runtime = data_root.runtime_dir()

    observer = Observer()

    jobs_dir = runtime / "jobs"
    jobs_dir.mkdir(parents=True, exist_ok=True)
    observer.schedule(JobsHandler(), str(jobs_dir), recursive=False)
    canvases_dir = data_root.canvases_dir()
    canvases_dir.mkdir(parents=True, exist_ok=True)
    # recursive=True：canvas.json 在 canvases/<project_id>/ 下；媒体文件也在里面，靠文件名过滤。
    observer.schedule(CanvasDocumentsHandler(), str(canvases_dir), recursive=True)

    cfg_path = runtime / "config.json"
    if cfg_path.exists():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        image_root = cfg.get("image_storage_root", "")
        if image_root:
            try:
                Path(image_root).mkdir(parents=True, exist_ok=True)
                observer.schedule(
                    ImagesHandler(lambda p: p.parent.name),
                    image_root, recursive=True,
                )
            except OSError:
                # config 里的路径建不出来（权限/挂载盘掉了）→ 跳过该 watcher，不拦启动。
                pass

    global _observer, _enabled
    _observer = observer
    stop_team_library_watches()
    try:
        sync_team_library_watches()
        observer.start()
    except BaseException:
        _observer = None
        stop_team_library_watches()
        raise
    _enabled = True
    # 监听建好之后再补扫：补扫期间库里的新变化由监听接住，不会漏在两者之间。
    # 这里只读挂载表、每个库起一条 daemon 线程就返回，不会拖住 server 启动。
    rescan_team_libraries()
    return observer


def _halt_observer() -> None:
    global _observer
    observer, _observer = _observer, None
    stop_team_library_watches()
    if observer is not None and observer.is_alive():
        observer.stop()
        observer.join(timeout=2)


def stop_watchers() -> None:
    """服务退出：停掉当前那个 observer（换过数据目录后已不是启动时那个）。"""
    global _enabled
    _enabled = False
    _halt_observer()


def restart_watchers() -> None:
    """更换数据目录后把文件监听挪到当前目录，并让页面重拉一次任务列表。

    新监听起不来就抛错：调用方据此把切换判失败并退回原目录（退回时再调一次，把监听挪回去）。
    服务还没开始监听（未进 lifespan）时什么都不做。"""
    if not _enabled:
        return
    _halt_observer()
    start_watchers()
    # 新目录里的任务与旧目录不同：job_id 为空的 job-changed 让页面整体重拉，不逐条比对。
    hub.broadcast("job-changed", {"job_id": None, "status": None})
