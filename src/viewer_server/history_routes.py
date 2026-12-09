"""Local generation history. Pagination and deletion address stable output slots."""
from __future__ import annotations

import json
import shutil
import tempfile
from pathlib import PureWindowsPath
from typing import Annotated, Literal
from zipfile import ZipFile

from fastapi import APIRouter, Body, HTTPException, Path, Query
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field

from character_workflow.lib import data_root, history_index, trash
from character_workflow.lib.canvas_thumbnails import cached_image_thumbnail, snap_thumbnail_width
from character_workflow.lib.library_subjects import display_prompt
from character_workflow.lib.jobs import output_slots, read_job, trash_studio_job
from character_workflow.lib.schemas import JobStatus
from character_workflow.lib.team_library_share import _media_filename
from viewer_server.routes import _read_gallery_hidden_state

router = APIRouter(prefix="/api/history")
JobId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")]
HISTORY_MEDIA_KINDS = frozenset({"image", "video", "audio"})
Kind = Literal["all", "image", "video", "audio"]


class OutputRef(BaseModel):
    job_id: JobId
    output_index: int = Field(ge=0)


def _visible_job(job, hidden_projects):
    return (job.namespace in {"studio", "canvas"} and job.status in (JobStatus.DONE, JobStatus.PARTIAL)
            and job.canvas_project_id not in hidden_projects)


def _visible_file(raw, hidden_paths):
    root = data_root.resolve_data_root().resolve()
    path = (root / raw).resolve()
    if path.is_relative_to(root) and path.relative_to(root).as_posix() not in hidden_paths and path.is_file():
        return path
    return None


def _lookup(ref, hidden_paths, hidden_projects):
    try:
        job = read_job(ref.job_id)
    except FileNotFoundError:
        raise HTTPException(404, "找不到生成记录") from None
    if _visible_job(job, hidden_projects):
        extra = (
            history_index.cached_canvas_hidden_paths(job.canvas_project_id)
            if job.canvas_project_id
            else set()
        )
        effective_hidden = hidden_paths | extra if extra else hidden_paths
        for slot, raw in output_slots(job):
            if slot == ref.output_index and (path := _visible_file(raw, effective_hidden)):
                return job, path
    raise HTTPException(404, "找不到生成结果")


def output_kind(job, index):
    roles = job.params.output_roles or []
    role = roles[index] if index < len(roles) else job.kind
    return "text" if role in {"subtitle", "subtitle_source"} else role


def output_title(job, slot, path):
    prompt = " ".join(display_prompt(job).split())[:16]
    if not prompt:
        return path.name
    multiple = slot > 0 or len(job.output_paths) > 1 or (job.params.n or 1) > 1
    return f"{prompt} · {slot + 1}" if multiple else prompt


def _download_name(path):
    # Match web/lib/pathName on both hosts, then apply the shared Windows filename rules.
    return _media_filename(PureWindowsPath(path).name)


@router.get("")
def history(kind: Kind = "all", q: str = "", cursor: str | None = None,
            limit: int = Query(60, ge=1, le=200)):
    after = None
    if cursor:
        try:
            stamp, job_id, slot = json.loads(cursor)
            if not isinstance(stamp, str) or not isinstance(job_id, str) or type(slot) is not int:
                raise ValueError
            after = (stamp, job_id, slot)
        except (ValueError, TypeError):
            raise HTTPException(422, "分页位置无效") from None
    return history_index.query_history(kind=kind, q=q, after=after, limit=limit)


def _thumbnail_dir(job_id, slot):
    return data_root.runtime_dir() / "history-thumbnails" / job_id / str(slot)


@router.get("/{job_id}/{output_index}/thumb")
def thumbnail(job_id: JobId, output_index: Annotated[int, Path(ge=0)],
              width: int = Query(256, ge=1), v: str | None = None):
    found = history_index.lookup_output(job_id, output_index)
    if found is None:
        raise HTTPException(404, "找不到生成结果")
    job_kind, path = found
    if job_kind != "image":
        raise HTTPException(404)
    stat = path.stat()
    version = f"{stat.st_mtime_ns}-{stat.st_size}"
    headers = {"Cache-Control": "private, max-age=31536000, immutable" if v == version else "no-store"}
    target = snap_thumbnail_width(width)
    if target is not None:
        cached = _thumbnail_dir(job_id, output_index) / f"{version}-{target}.webp"
        try:
            thumb = cached_image_thumbnail(cached, path, target)
        except OSError:
            thumb = None
        if thumb:
            return FileResponse(thumb, media_type="image/webp", headers=headers)
    return FileResponse(path, headers=headers)


@router.post("/download")
def download(refs: Annotated[list[OutputRef], Body(min_length=1)]):
    resolved = history_index.lookup_outputs([(ref.job_id, ref.output_index) for ref in refs])
    hidden: tuple[set[str], set[str]] | None = None
    paths = []
    for ref, found in zip(refs, resolved):
        if found is not None:
            paths.append(found[1])
            continue
        if hidden is None:
            hidden = tuple(map(set, _read_gallery_hidden_state()))
        paths.append(_lookup(ref, *hidden)[1])
    names = [_download_name(path) for path in paths]
    if len(paths) == 1:
        return FileResponse(paths[0], filename=names[0],
                            media_type="application/x-subrip" if paths[0].suffix.lower() == ".srt" else None)
    archive = tempfile.TemporaryFile()
    used = set()
    try:
        with ZipFile(archive, "w") as zipped:
            for path, name in zip(paths, names):
                candidate = name
                number = 1
                while candidate.casefold() in used:
                    number += 1
                    candidate = _media_filename(f"{number}-{name}")
                zipped.write(path, candidate)
                used.add(candidate.casefold())
        archive.seek(0)
    except BaseException:
        archive.close()
        raise

    def chunks():
        with archive:
            while chunk := archive.read(256 * 1024):
                yield chunk

    return StreamingResponse(chunks(), media_type="application/zip",
                             headers={"Content-Disposition": 'attachment; filename="history.zip"'})


@router.delete("/{job_id}")
def remove(job_id: JobId, slots: Annotated[list[Annotated[int, Field(ge=0)]], Body(min_length=1)]):
    try:
        selected = set(slots)
        trash_id = trash_studio_job(job_id, history_slots=selected)
        history_index.mark_job_dirty(job_id)
        for slot in selected:
            shutil.rmtree(_thumbnail_dir(job_id, slot), ignore_errors=True)
        return {"trash_id": trash_id}
    except (FileNotFoundError, LookupError):
        raise HTTPException(404, "找不到生成结果") from None
    except (ValueError, trash.TrashError) as error:
        raise HTTPException(409, str(error)) from error
