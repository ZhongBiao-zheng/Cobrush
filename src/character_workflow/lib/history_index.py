"""Derived SQLite query index for local generation history.

Filesystem files (.runtime/jobs/*.json, canvases/*/canvas.json, gallery-hidden.json) remain
the sole source of truth. This index lives in .runtime/history-index.sqlite3 and can be
deleted at any time; it is rebuilt or incrementally reconciled automatically on read.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import stat as stat_mod
import threading
import wave
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath
from typing import Any
from urllib.parse import urlencode

from pydantic import ValidationError

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import read_text_with_retry
from character_workflow.lib.canvas_projects import canvas_hidden_media_paths
from character_workflow.lib.jobs import _load_job, output_slots
from character_workflow.lib.library_subjects import display_prompt
from character_workflow.lib.schemas import JobStatus
from character_workflow.lib.team_library_share import _media_filename

logger = logging.getLogger(__name__)

HISTORY_MEDIA_KINDS = frozenset({"image", "video", "audio"})
_SCHEMA_VERSION = "2"
_DB_FILENAME = "history-index.sqlite3"

_DDL = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS indexed_jobs (
    job_id TEXT PRIMARY KEY,
    mtime_ns INTEGER NOT NULL,
    size INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS history_outputs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    output_index INTEGER NOT NULL,
    neg_slot INTEGER NOT NULL,
    kind TEXT NOT NULL,
    job_kind TEXT NOT NULL,
    stamp_utc TEXT NOT NULL,
    submitted_at TEXT NOT NULL,
    raw_path TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    abs_path TEXT NOT NULL,
    url TEXT NOT NULL,
    file_mtime_ns INTEGER NOT NULL DEFAULT -1,
    file_size INTEGER NOT NULL DEFAULT -1,
    width INTEGER,
    height INTEGER,
    duration REAL,
    fallback_duration REAL,
    text_preview TEXT,
    filename TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt_excerpt TEXT NOT NULL,
    prompt_lower TEXT NOT NULL,
    canvas_project_id TEXT,
    is_hidden INTEGER NOT NULL DEFAULT 0,
    UNIQUE(job_id, output_index)
);

CREATE INDEX IF NOT EXISTS idx_history_visible_order
    ON history_outputs(is_hidden, stamp_utc DESC, job_id DESC, neg_slot DESC);

CREATE INDEX IF NOT EXISTS idx_history_visible_kind_order
    ON history_outputs(is_hidden, kind, stamp_utc DESC, job_id DESC, neg_slot DESC);

CREATE INDEX IF NOT EXISTS idx_history_job
    ON history_outputs(job_id);

CREATE INDEX IF NOT EXISTS idx_history_rel_path
    ON history_outputs(rel_path);

CREATE INDEX IF NOT EXISTS idx_history_canvas_project
    ON history_outputs(canvas_project_id);

CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(
    prompt_lower,
    content='history_outputs',
    content_rowid='id',
    tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS history_outputs_ai AFTER INSERT ON history_outputs BEGIN
    INSERT INTO history_fts(rowid, prompt_lower) VALUES (new.id, new.prompt_lower);
END;

CREATE TRIGGER IF NOT EXISTS history_outputs_ad AFTER DELETE ON history_outputs BEGIN
    INSERT INTO history_fts(history_fts, rowid, prompt_lower)
    VALUES ('delete', old.id, old.prompt_lower);
END;

CREATE TRIGGER IF NOT EXISTS history_outputs_au AFTER UPDATE OF prompt_lower ON history_outputs BEGIN
    INSERT INTO history_fts(history_fts, rowid, prompt_lower)
    VALUES ('delete', old.id, old.prompt_lower);
    INSERT INTO history_fts(rowid, prompt_lower) VALUES (new.id, new.prompt_lower);
END;

CREATE TABLE IF NOT EXISTS indexed_canvases (
    project_id TEXT PRIMARY KEY,
    mtime_ns INTEGER NOT NULL,
    size INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_hidden_paths (
    project_id TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    PRIMARY KEY(project_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_canvas_hidden_rel
    ON canvas_hidden_paths(rel_path);

CREATE TABLE IF NOT EXISTS gallery_hidden_paths (
    rel_path TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS gallery_hidden_projects (
    project_id TEXT PRIMARY KEY
);
"""


def _timestamp(value: str) -> str:
    try:
        return datetime.fromisoformat(value).astimezone(timezone.utc).isoformat()
    except ValueError:
        return ""


def _enum_str(value: Any) -> str:
    return value.value if hasattr(value, "value") else str(value)


def _output_kind(job: Any, index: int) -> str:
    roles = job.params.output_roles or []
    role = roles[index] if index < len(roles) else job.kind
    text = _enum_str(role)
    return "text" if text in {"subtitle", "subtitle_source"} else text


def _output_title(job: Any, slot: int, path: Path, prompt: str) -> str:
    compact = " ".join(prompt.split())[:16]
    if not compact:
        return path.name
    multiple = slot > 0 or len(job.output_paths) > 1 or (job.params.n or 1) > 1
    return f"{compact} · {slot + 1}" if multiple else compact


def _download_name(raw: str | Path) -> str:
    return _media_filename(PureWindowsPath(raw).name)


def _visible_job_base(job: Any) -> bool:
    return job.namespace in {"studio", "canvas"} and job.status in (JobStatus.DONE, JobStatus.PARTIAL)


def _probe_metadata(path: Path, kind: str) -> tuple[int | None, int | None, float | None, str | None]:
    from PIL import Image

    try:
        if kind == "image":
            with Image.open(path) as image:
                return image.size[0], image.size[1], None, None
        if kind == "video":
            from character_workflow.lib.canvas_agent_video import probe

            info = probe(path)
            return info["width"], info["height"], info["duration_ms"] / 1000, None
        if kind == "audio" and path.suffix.lower() == ".wav":
            with wave.open(str(path), "rb") as stream:
                return None, None, stream.getnframes() / stream.getframerate(), None
        if kind == "text":
            with path.open(encoding="utf-8", errors="replace") as file:
                return None, None, None, file.read(1024)
    except (OSError, ValueError, EOFError, wave.Error, Image.DecompressionBombError):
        pass
    return None, None, None, None


def _dir_sig(path: Path) -> tuple[int, int] | None:
    try:
        st = os.stat(path)
        return (st.st_ino, st.st_mtime_ns)
    except OSError:
        return None


def _file_sig(path: Path) -> tuple[int, int, int] | None:
    try:
        st = os.stat(path)
        if not stat_mod.S_ISREG(st.st_mode):
            return None
        return (st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _read_gallery_hidden_file(runtime_dir: Path) -> tuple[list[str], list[str]]:
    path = runtime_dir / "gallery-hidden.json"
    if not path.is_file():
        return [], []
    try:
        payload = json.loads(read_text_with_retry(path))
    except (OSError, json.JSONDecodeError):
        return [], []
    if not isinstance(payload, dict):
        return [], []
    raw_paths = payload.get("paths")
    raw_canvases = payload.get("canvas_project_ids")
    paths = [v for v in raw_paths if isinstance(v, str)] if isinstance(raw_paths, list) else []
    canvases = [v for v in raw_canvases if isinstance(v, str)] if isinstance(raw_canvases, list) else []
    return paths, canvases


def _fts_phrase(query: str) -> str:
    return '"' + query.replace('"', '""') + '"'


class _HistoryIndex:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._root: Path | None = None
        self._conn: sqlite3.Connection | None = None
        self._jobs_scanned = False
        self._jobs_dir_sig: tuple[int, int] | None = None
        self._canvases_scanned = False
        self._canvases_dir_sig: tuple[int, int] | None = None
        self._gallery_sig: tuple[int, int, int] | None = None
        self._gallery_loaded = False
        self._indexed_jobs: dict[str, tuple[int, int]] = {}
        self._indexed_canvases: dict[str, tuple[int, int]] = {}
        self._dirty_jobs: set[str] = set()
        self._dirty_canvases: set[str] = set()
        self._dirty_gallery = False
        self._dirty_all = False

    def mark_job_dirty(self, job_id: str | None) -> None:
        with self._lock:
            if job_id:
                self._dirty_jobs.add(job_id)
            else:
                self._dirty_all = True

    def mark_canvas_dirty(self, project_id: str | None) -> None:
        with self._lock:
            if project_id:
                self._dirty_canvases.add(project_id)
            else:
                self._canvases_scanned = False

    def mark_gallery_hidden_dirty(self) -> None:
        with self._lock:
            self._dirty_gallery = True

    def mark_all_dirty(self) -> None:
        with self._lock:
            self._dirty_all = True

    def reset_for_tests(self) -> None:
        with self._lock:
            self._close_conn()
            self._root = None

    def _close_conn(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except sqlite3.Error:
                pass
            self._conn = None
        self._jobs_scanned = False
        self._jobs_dir_sig = None
        self._canvases_scanned = False
        self._canvases_dir_sig = None
        self._gallery_sig = None
        self._gallery_loaded = False
        self._indexed_jobs.clear()
        self._indexed_canvases.clear()
        self._dirty_jobs.clear()
        self._dirty_canvases.clear()
        self._dirty_gallery = False
        self._dirty_all = False

    def _db_path(self, root: Path) -> Path:
        return root / ".runtime" / _DB_FILENAME

    def _open_conn(self, root: Path) -> sqlite3.Connection:
        db_path = self._db_path(root)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(db_path), timeout=5.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA cache_size=-8000")
        conn.executescript(_DDL)
        ver = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
        stored_root = conn.execute("SELECT value FROM meta WHERE key = 'data_root'").fetchone()
        root_str = str(root)
        if ver is None or stored_root is None:
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)",
                (_SCHEMA_VERSION,),
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('data_root', ?)",
                (root_str,),
            )
            conn.commit()
        elif ver["value"] != _SCHEMA_VERSION or stored_root["value"] != root_str:
            conn.close()
            for suffix in ("", "-wal", "-shm"):
                Path(str(db_path) + suffix).unlink(missing_ok=True)
            return self._open_conn(root)
        return conn

    def _ensure_conn(self) -> tuple[Path, sqlite3.Connection]:
        root = data_root.resolve_data_root().resolve()
        if self._root != root or self._conn is None or not self._db_path(root).is_file():
            self._close_conn()
            try:
                conn = self._open_conn(root)
            except sqlite3.DatabaseError:
                db_path = self._db_path(root)
                for suffix in ("", "-wal", "-shm"):
                    Path(str(db_path) + suffix).unlink(missing_ok=True)
                conn = self._open_conn(root)
            self._root = root
            self._conn = conn
            self._load_in_memory_maps(conn)
        return self._root, self._conn

    def _load_in_memory_maps(self, conn: sqlite3.Connection) -> None:
        self._indexed_jobs = {
            row["job_id"]: (row["mtime_ns"], row["size"])
            for row in conn.execute("SELECT job_id, mtime_ns, size FROM indexed_jobs")
        }
        self._indexed_canvases = {
            row["project_id"]: (row["mtime_ns"], row["size"])
            for row in conn.execute("SELECT project_id, mtime_ns, size FROM indexed_canvases")
        }

    def _recompute_hidden_flags(self, conn: sqlite3.Connection, job_ids: list[str] | None = None) -> None:
        expr = (
            "CASE WHEN "
            "(canvas_project_id IS NOT NULL AND EXISTS ("
            "SELECT 1 FROM gallery_hidden_projects ghp WHERE ghp.project_id = history_outputs.canvas_project_id)) "
            "OR EXISTS (SELECT 1 FROM gallery_hidden_paths gh WHERE gh.rel_path = history_outputs.rel_path) "
            "OR EXISTS (SELECT 1 FROM canvas_hidden_paths ch WHERE ch.rel_path = history_outputs.rel_path) "
            "THEN 1 ELSE 0 END"
        )
        if job_ids is None:
            conn.execute(f"UPDATE history_outputs SET is_hidden = {expr}")
        elif job_ids:
            placeholders = ",".join("?" for _ in job_ids)
            conn.execute(
                f"UPDATE history_outputs SET is_hidden = {expr} WHERE job_id IN ({placeholders})",
                job_ids,
            )

    def _sync_gallery_hidden(self, root: Path, conn: sqlite3.Connection) -> bool:
        runtime_dir = root / ".runtime"
        sig = _file_sig(runtime_dir / "gallery-hidden.json")
        if self._gallery_loaded and not self._dirty_gallery and sig == self._gallery_sig:
            return False
        self._dirty_gallery = False
        sig_str = f"{sig[0]}:{sig[1]}:{sig[2]}" if sig else "missing"
        stored = conn.execute("SELECT value FROM meta WHERE key = 'gallery_hidden_sig'").fetchone()
        if stored is not None and stored["value"] == sig_str:
            self._gallery_sig = sig
            self._gallery_loaded = True
            return False
        paths, projects = _read_gallery_hidden_file(runtime_dir)
        with conn:
            conn.execute("DELETE FROM gallery_hidden_paths")
            conn.execute("DELETE FROM gallery_hidden_projects")
            if paths:
                conn.executemany(
                    "INSERT OR IGNORE INTO gallery_hidden_paths(rel_path) VALUES (?)",
                    [(p,) for p in set(paths)],
                )
            if projects:
                conn.executemany(
                    "INSERT OR IGNORE INTO gallery_hidden_projects(project_id) VALUES (?)",
                    [(p,) for p in set(projects)],
                )
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('gallery_hidden_sig', ?)",
                (sig_str,),
            )
        self._gallery_sig = sig
        self._gallery_loaded = True
        return True

    def _index_single_job_unlocked(
        self,
        root: Path,
        conn: sqlite3.Connection,
        job_id: str,
        path: Path,
        mtime_ns: int,
        size: int,
    ) -> None:
        conn.execute("DELETE FROM history_outputs WHERE job_id = ?", (job_id,))
        try:
            raw_data = json.loads(read_text_with_retry(path))
            job = _load_job(raw_data)
        except FileNotFoundError:
            conn.execute("DELETE FROM indexed_jobs WHERE job_id = ?", (job_id,))
            self._indexed_jobs.pop(job_id, None)
            return
        except (OSError, json.JSONDecodeError, ValidationError):
            logger.warning("skipping bad job file: %s", path.name)
            conn.execute(
                "INSERT OR REPLACE INTO indexed_jobs(job_id, mtime_ns, size) VALUES (?, ?, ?)",
                (job_id, mtime_ns, size),
            )
            self._indexed_jobs[job_id] = (mtime_ns, size)
            return

        if _visible_job_base(job):
            stamp = _timestamp(job.submitted_at)
            prompt_full = display_prompt(job)
            prompt_lower = prompt_full.casefold()
            prompt_excerpt = prompt_full[:120]
            rows_to_insert = []
            for index, (slot, raw) in enumerate(output_slots(job)):
                media_kind = _output_kind(job, slot if job.namespace == "canvas" else index)
                if media_kind not in HISTORY_MEDIA_KINDS:
                    continue
                try:
                    resolved = (root / raw).resolve()
                    if not resolved.is_relative_to(root):
                        continue
                    rel_path = resolved.relative_to(root).as_posix()
                except (OSError, ValueError, RuntimeError):
                    continue
                rows_to_insert.append((
                    job.job_id,
                    slot,
                    -slot,
                    media_kind,
                    _enum_str(job.kind),
                    stamp,
                    job.submitted_at,
                    raw,
                    rel_path,
                    str(resolved),
                    "/api/raw?" + urlencode({"job_id": job.job_id, "path": raw}),
                    -1,
                    -1,
                    None,
                    None,
                    None,
                    job.params.duration,
                    None,
                    _download_name(raw),
                    _output_title(job, slot, resolved, prompt_full),
                    prompt_excerpt,
                    prompt_lower,
                    job.canvas_project_id,
                ))
            if rows_to_insert:
                conn.executemany(
                    """
                    INSERT INTO history_outputs(
                        job_id, output_index, neg_slot, kind, job_kind,
                        stamp_utc, submitted_at, raw_path, rel_path, abs_path, url,
                        file_mtime_ns, file_size, width, height, duration,
                        fallback_duration, text_preview, filename, title,
                        prompt_excerpt, prompt_lower, canvas_project_id
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    rows_to_insert,
                )

        conn.execute(
            "INSERT OR REPLACE INTO indexed_jobs(job_id, mtime_ns, size) VALUES (?, ?, ?)",
            (job_id, mtime_ns, size),
        )
        self._indexed_jobs[job_id] = (mtime_ns, size)

    def _sync_jobs(self, root: Path, conn: sqlite3.Connection) -> list[str]:
        jobs_dir = root / ".runtime" / "jobs"
        dir_sig = _dir_sig(jobs_dir)

        if self._dirty_all:
            self._dirty_all = False
            self._jobs_scanned = False
            self._canvases_scanned = False
            self._dirty_gallery = True

        # Fast path: directory untouched and no dirty jobs queued.
        if self._jobs_scanned and dir_sig == self._jobs_dir_sig and not self._dirty_jobs:
            return []

        # Narrow path: directory untouched, only specific jobs marked dirty in-process.
        if self._jobs_scanned and dir_sig == self._jobs_dir_sig and self._dirty_jobs:
            dirty = list(self._dirty_jobs)
            self._dirty_jobs.clear()
            updated_ids: list[str] = []
            with conn:
                for job_id in dirty:
                    p = jobs_dir / f"{job_id}.json"
                    sig = _file_sig(p)
                    if sig is None:
                        conn.execute("DELETE FROM history_outputs WHERE job_id = ?", (job_id,))
                        conn.execute("DELETE FROM indexed_jobs WHERE job_id = ?", (job_id,))
                        self._indexed_jobs.pop(job_id, None)
                    else:
                        self._index_single_job_unlocked(root, conn, job_id, p, sig[1], sig[2])
                        updated_ids.append(job_id)
            return updated_ids

        # Directory scan path: stat ONLY .json entries (skipping .lock files without stat()).
        self._dirty_jobs.clear()
        if dir_sig is None:
            if self._indexed_jobs:
                with conn:
                    conn.execute("DELETE FROM history_outputs")
                    conn.execute("DELETE FROM indexed_jobs")
                self._indexed_jobs.clear()
            self._jobs_dir_sig = None
            self._jobs_scanned = True
            return []

        seen: set[str] = set()
        changed: list[tuple[str, Path, int, int]] = []
        try:
            with os.scandir(jobs_dir) as entries:
                for entry in entries:
                    name = entry.name
                    if not name.endswith(".json"):
                        continue
                    job_id = name[:-5]
                    try:
                        st = entry.stat(follow_symlinks=True)
                    except OSError:
                        continue
                    if not stat_mod.S_ISREG(st.st_mode):
                        continue
                    seen.add(job_id)
                    prev = self._indexed_jobs.get(job_id)
                    if prev is None or prev[0] != st.st_mtime_ns or prev[1] != st.st_size:
                        changed.append((job_id, Path(entry.path), st.st_mtime_ns, st.st_size))
        except OSError:
            return []

        removed = [jid for jid in self._indexed_jobs if jid not in seen]
        if changed or removed:
            with conn:
                for jid in removed:
                    conn.execute("DELETE FROM history_outputs WHERE job_id = ?", (jid,))
                    conn.execute("DELETE FROM indexed_jobs WHERE job_id = ?", (jid,))
                    self._indexed_jobs.pop(jid, None)
                for jid, path, mtime_ns, size in changed:
                    self._index_single_job_unlocked(root, conn, jid, path, mtime_ns, size)

        self._jobs_dir_sig = dir_sig
        self._jobs_scanned = True
        return [jid for jid, _, _, _ in changed]

    def _sync_canvases(self, root: Path, conn: sqlite3.Connection) -> bool:
        canvases_dir = root / "canvases"
        dir_sig = _dir_sig(canvases_dir)
        project_ids: set[str]
        any_changed = False

        if not self._canvases_scanned or dir_sig != self._canvases_dir_sig:
            project_ids = set()
            if dir_sig is not None:
                try:
                    with os.scandir(canvases_dir) as entries:
                        for entry in entries:
                            if entry.is_dir(follow_symlinks=True):
                                project_ids.add(entry.name)
                except OSError:
                    pass
            removed = [pid for pid in self._indexed_canvases if pid not in project_ids]
            if removed:
                any_changed = True
                with conn:
                    for pid in removed:
                        conn.execute("DELETE FROM canvas_hidden_paths WHERE project_id = ?", (pid,))
                        conn.execute("DELETE FROM indexed_canvases WHERE project_id = ?", (pid,))
                        self._indexed_canvases.pop(pid, None)
            self._canvases_dir_sig = dir_sig
            self._canvases_scanned = True
        else:
            project_ids = set(self._indexed_canvases.keys()) | self._dirty_canvases

        dirty = set(self._dirty_canvases)
        self._dirty_canvases.clear()

        to_update: list[tuple[str, int, int]] = []
        to_remove: list[str] = []
        for pid in project_ids:
            doc_path = canvases_dir / pid / "canvas.json"
            sig = _file_sig(doc_path)
            if sig is None:
                if pid in self._indexed_canvases:
                    to_remove.append(pid)
                continue
            prev = self._indexed_canvases.get(pid)
            if pid in dirty or prev is None or prev[0] != sig[1] or prev[1] != sig[2]:
                to_update.append((pid, sig[1], sig[2]))

        if not to_update and not to_remove:
            return any_changed

        hidden_by_project: dict[str, set[str]] = {}
        for pid, _, _ in to_update:
            hidden_by_project[pid] = canvas_hidden_media_paths([pid])

        with conn:
            for pid in to_remove:
                conn.execute("DELETE FROM canvas_hidden_paths WHERE project_id = ?", (pid,))
                conn.execute("DELETE FROM indexed_canvases WHERE project_id = ?", (pid,))
                self._indexed_canvases.pop(pid, None)
            for pid, mtime_ns, size in to_update:
                conn.execute("DELETE FROM canvas_hidden_paths WHERE project_id = ?", (pid,))
                paths = hidden_by_project[pid]
                if paths:
                    conn.executemany(
                        "INSERT OR IGNORE INTO canvas_hidden_paths(project_id, rel_path) VALUES (?, ?)",
                        [(pid, rel) for rel in paths],
                    )
                conn.execute(
                    "INSERT OR REPLACE INTO indexed_canvases(project_id, mtime_ns, size) VALUES (?, ?, ?)",
                    (pid, mtime_ns, size),
                )
                self._indexed_canvases[pid] = (mtime_ns, size)
        return True

    def _sync(self) -> tuple[Path, sqlite3.Connection]:
        root, conn = self._ensure_conn()
        changed_jobs = self._sync_jobs(root, conn)
        canvases_changed = self._sync_canvases(root, conn)
        gallery_changed = self._sync_gallery_hidden(root, conn)
        if canvases_changed or gallery_changed:
            with conn:
                self._recompute_hidden_flags(conn, None)
        elif changed_jobs:
            with conn:
                self._recompute_hidden_flags(conn, changed_jobs)
        return root, conn

    def query_history(
        self,
        *,
        kind: str = "all",
        q: str = "",
        after: tuple[str, str, int] | None = None,
        limit: int = 60,
    ) -> dict[str, Any]:
        with self._lock:
            _, conn = self._sync()
            query = q.strip().casefold()

            base_where = ["h.is_hidden = 0"]
            base_params: list[Any] = []
            if kind != "all":
                base_where.append("h.kind = ?")
                base_params.append(kind)
            if query:
                if len(query) >= 3:
                    base_where.append(
                        "h.id IN (SELECT rowid FROM history_fts WHERE history_fts MATCH ?)"
                    )
                    base_params.append(_fts_phrase(query))
                base_where.append("instr(h.prompt_lower, ?) > 0")
                base_params.append(query)

            items: list[dict[str, Any]] = []
            last_key: tuple[str, str, int] | None = None
            cursor_after = after
            metadata_updates: list[tuple[int, int, int | None, int | None, float | None, str | None, int]] = []
            batch_size = max(limit + 8, 32)

            while True:
                where = list(base_where)
                params = list(base_params)
                if cursor_after is not None:
                    where.append("(h.stamp_utc, h.job_id, h.neg_slot) < (?, ?, ?)")
                    params.extend(cursor_after)
                sql = (
                    "SELECT h.id, h.job_id, h.output_index, h.neg_slot, h.kind, h.job_kind, "
                    "h.stamp_utc, h.submitted_at, h.url, h.abs_path, "
                    "h.file_mtime_ns, h.file_size, h.width, h.height, h.duration, "
                    "h.fallback_duration, h.text_preview, h.filename, h.title, h.prompt_excerpt "
                    "FROM history_outputs h WHERE " + " AND ".join(where) +
                    " ORDER BY h.stamp_utc DESC, h.job_id DESC, h.neg_slot DESC LIMIT ?"
                )
                params.append(batch_size)
                rows = conn.execute(sql, params).fetchall()
                if not rows:
                    break

                has_more_valid = False
                for row in rows:
                    key = (row["stamp_utc"], row["job_id"], row["neg_slot"])
                    cursor_after = key
                    abs_path_str = row["abs_path"]
                    try:
                        st = os.stat(abs_path_str)
                    except OSError:
                        continue
                    if not stat_mod.S_ISREG(st.st_mode):
                        continue
                    if len(items) == limit:
                        has_more_valid = True
                        break
                    if st.st_mtime_ns == row["file_mtime_ns"] and st.st_size == row["file_size"]:
                        width, height, duration, preview = (
                            row["width"], row["height"], row["duration"], row["text_preview"]
                        )
                    else:
                        width, height, duration, preview = _probe_metadata(Path(abs_path_str), row["kind"])
                        metadata_updates.append((
                            st.st_mtime_ns, st.st_size, width, height, duration, preview, row["id"],
                        ))
                    job_id = row["job_id"]
                    slot = row["output_index"]
                    url = row["url"]
                    version = f"{st.st_mtime_ns}-{st.st_size}"
                    thumb = f"/api/history/{job_id}/{slot}/thumb?v={version}" if row["job_kind"] == "image" else url
                    items.append(dict(
                        job_id=job_id,
                        output_index=slot,
                        kind=row["kind"],
                        url=url,
                        thumbnail_url=thumb,
                        width=width,
                        height=height,
                        duration=duration if duration is not None else row["fallback_duration"],
                        text_preview=preview,
                        filename=row["filename"],
                        title=row["title"],
                        prompt=row["prompt_excerpt"],
                        submitted_at=row["submitted_at"],
                    ))
                    last_key = key

                if has_more_valid:
                    if metadata_updates:
                        self._flush_metadata(conn, metadata_updates)
                    return {"items": items, "next_cursor": json.dumps(last_key)}
                if len(rows) < batch_size:
                    break

            if metadata_updates:
                self._flush_metadata(conn, metadata_updates)
            return {"items": items, "next_cursor": None}

    def _flush_metadata(
        self,
        conn: sqlite3.Connection,
        updates: list[tuple[int, int, int | None, int | None, float | None, str | None, int]],
    ) -> None:
        with conn:
            conn.executemany(
                """
                UPDATE history_outputs
                SET file_mtime_ns = ?, file_size = ?, width = ?, height = ?,
                    duration = ?, text_preview = ?
                WHERE id = ?
                """,
                updates,
            )

    def lookup_output(self, job_id: str, output_index: int) -> tuple[str, Path] | None:
        """Return (job_kind, resolved_path) if visible and present on disk, else None."""
        with self._lock:
            _, conn = self._sync()
            return self._lookup_one_unlocked(conn, job_id, output_index)

    def lookup_outputs(self, refs: list[tuple[str, int]]) -> list[tuple[str, Path] | None]:
        """Batch lookup under a single sync check (used by multi-item export)."""
        with self._lock:
            _, conn = self._sync()
            return [self._lookup_one_unlocked(conn, jid, slot) for jid, slot in refs]

    def _lookup_one_unlocked(
        self, conn: sqlite3.Connection, job_id: str, output_index: int,
    ) -> tuple[str, Path] | None:
        row = conn.execute(
            """
            SELECT job_kind, abs_path
            FROM history_outputs
            WHERE job_id = ? AND output_index = ? AND is_hidden = 0
            """,
            (job_id, output_index),
        ).fetchone()
        if row is None:
            return None
        path = Path(row["abs_path"])
        try:
            st = os.stat(path)
        except OSError:
            return None
        if not stat_mod.S_ISREG(st.st_mode):
            return None
        return row["job_kind"], path

    def cached_canvas_hidden_paths(self, project_id: str) -> set[str]:
        """Return cached hidden media relative paths for a single canvas project."""
        with self._lock:
            _, conn = self._sync()
            return {
                row["rel_path"]
                for row in conn.execute(
                    "SELECT rel_path FROM canvas_hidden_paths WHERE project_id = ?",
                    (project_id,),
                )
            }


_INDEX = _HistoryIndex()


def query_history(
    *,
    kind: str = "all",
    q: str = "",
    after: tuple[str, str, int] | None = None,
    limit: int = 60,
) -> dict[str, Any]:
    return _INDEX.query_history(kind=kind, q=q, after=after, limit=limit)


def lookup_output(job_id: str, output_index: int) -> tuple[str, Path] | None:
    return _INDEX.lookup_output(job_id, output_index)


def lookup_outputs(refs: list[tuple[str, int]]) -> list[tuple[str, Path] | None]:
    return _INDEX.lookup_outputs(refs)


def cached_canvas_hidden_paths(project_id: str) -> set[str]:
    return _INDEX.cached_canvas_hidden_paths(project_id)


def mark_job_dirty(job_id: str | None) -> None:
    _INDEX.mark_job_dirty(job_id)


def mark_canvas_dirty(project_id: str | None) -> None:
    _INDEX.mark_canvas_dirty(project_id)


def mark_gallery_hidden_dirty() -> None:
    _INDEX.mark_gallery_hidden_dirty()


def mark_all_dirty() -> None:
    _INDEX.mark_all_dirty()


def close() -> None:
    _INDEX.reset_for_tests()


def reset_for_tests() -> None:
    _INDEX.reset_for_tests()
