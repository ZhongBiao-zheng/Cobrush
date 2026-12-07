"""Local asset library. HTTP callers identify sources by stable IDs, never by paths."""
from __future__ import annotations

import mimetypes
import tempfile
from contextlib import contextmanager
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Annotated, Literal
from zipfile import BadZipFile, ZipFile
from zlib import error as ZlibError

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from character_workflow.lib import data_root, library, slug
from character_workflow.lib.canvas_thumbnails import cached_image_thumbnail, snap_thumbnail_width
from character_workflow.lib.canvas_projects import (
    _ACCEPTED_MIMES, _sniff_media_mime, read_canvas_document, resolve_canvas_media, upload_max_bytes,
)
from character_workflow.lib.team_library_share import _media_filename
from viewer_server.history_routes import OutputRef, _lookup, output_kind, output_title
from viewer_server.routes import _read_gallery_hidden_state

router = APIRouter(prefix="/api/library")
Key = Annotated[str, Field(pattern=r"^(?:favorites|(?:itm|sbj|fld)_[a-f0-9]{32})$")]


class Folder(BaseModel):
    name: str
    parent_id: Key | None = None


class Subject(BaseModel):
    name: str
    description: str = Field(default="", max_length=40000)
    handle: str | None = None


class Edit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = None
    title: str | None = None
    handle: str | None = None
    description: str | None = Field(default=None, max_length=40000)
    parent_id: Key | None = None
    cover_item_id: Key | None = None


class Target(BaseModel):
    target: Key | None = None


class CanvasRef(BaseModel):
    project_id: str
    version_id: str


@contextmanager
def errors():
    try:
        yield
    except (FileNotFoundError, KeyError) as e:
        raise HTTPException(404, "找不到素材或原位置") from e
    except library.SubjectConflict as e:
        raise HTTPException(409, str(e)) from e
    except (ValueError, PermissionError) as e:
        raise HTTPException(422, str(e)) from e


@router.get("")
def listing():
    return library.catalog()


@router.get("/handle")
def handle(name: str):
    with errors():
        return {"handle": slug.dedupe(slug.generate(name), {s["handle"] for s in library.catalog()["subjects"]})}


class SubjectPreview(BaseModel):
    prompt: str = Field(max_length=40000)
    model: str = Field(max_length=200)
    explicit: int = Field(ge=0, le=200)
    mode: Literal["image", "video", "text", "audio"] = "image"
    frame_mode: Literal["first", "last", "firstlast", "auto"] | None = None


@router.post("/subject-preview")
def subject_preview(body: SubjectPreview):
    from character_workflow.lib.library_subjects import expand
    from character_workflow.lib.schemas import JobParams
    params = JobParams(reference_images=[""] * body.explicit, frame_mode=body.frame_mode)
    with errors():
        expand(body.prompt, params, body.model, mode=body.mode, preview=True)
    return {"warnings": params.warnings or []}


@router.post("/folders")
def create_folder(body: Folder):
    with errors():
        return library.folder(**body.model_dump())


@router.post("/subjects")
def create_subject(body: Subject):
    with errors():
        return library.subject(**body.model_dump())


@router.post("/{owner}/upload")
def upload(owner: Key, file: UploadFile):
    with errors():
        return library.insert(owner, *_upload_source(file))


def _upload_source(file):
    title = Path((file.filename or "素材").replace("\\", "/")).name
    ext = Path(title).suffix.lower()
    limit = upload_max_bytes(ext)
    body = file.file.read(limit + 1)
    if len(body) > limit:
        raise HTTPException(413, "文件过大")
    kind = _upload_kind(ext, body)
    if not kind:
        raise HTTPException(422, "不支持的素材格式")
    return title, body, kind, ext, {"kind": "upload"}


def _upload_kind(ext, body):
    if ext in {".md", ".txt"}:
        return "text"
    mime = _sniff_media_mime(body)
    if mime and mime in _ACCEPTED_MIMES.get(ext, set()) | ({"image/gif"} if ext == ".gif" else set()):
        return mime.split("/")[0]
    return None


_ZIP_MAX_BYTES = 256 * 1024 * 1024
_ZIP_MAX_FILES = 500


def _stage_zip(upload, staged):
    entries = []
    skipped = 0
    total = 0
    with ZipFile(upload) as archive:
        for info in archive.infolist():
            path = PurePosixPath(info.orig_filename.replace("\\", "/"))
            if path.is_absolute() or PureWindowsPath(path).drive or ".." in path.parts:
                raise HTTPException(422, "压缩包包含不安全的路径")
            if info.is_dir() or "__MACOSX" in path.parts or path.name == ".DS_Store" or path.name.startswith("._"):
                continue
            total += info.file_size
            if total > _ZIP_MAX_BYTES:
                raise HTTPException(413, "压缩包解压后超过 256 MiB")
            ext = path.suffix.lower()
            if ext not in _ACCEPTED_MIMES and ext not in {".md", ".txt", ".gif"}:
                skipped += 1
                continue
            if info.file_size > upload_max_bytes(ext):
                raise HTTPException(413, "文件过大")
            with archive.open(info) as member:
                body = member.read(info.file_size + 1)
            if len(body) != info.file_size:
                raise BadZipFile("素材大小与压缩包目录不符")
            kind = _upload_kind(ext, body)
            if not kind:
                skipped += 1
                continue
            if len(entries) >= _ZIP_MAX_FILES:
                raise HTTPException(413, "最多导入 500 个文件")
            entries.append((path, len(body), kind))
            staged.write(body)
    return entries, skipped


@router.post("/import-zip")
def import_zip(file: UploadFile, name: Annotated[str | None, Form()] = None):
    with tempfile.TemporaryFile() as staged:
        try:
            entries, skipped = _stage_zip(file.file, staged)
        except (BadZipFile, RuntimeError, EOFError, ZlibError, UnicodeDecodeError) as exc:
            raise HTTPException(422, "无法读取压缩包") from exc
        if not entries:
            raise HTTPException(422, "压缩包里没有可导入的素材")
        wrapper = entries[0][0].parts[0]
        if not all(len(path.parts) > 1 and path.parts[0] == wrapper for path, _, _ in entries):
            wrapper = None
        filename = PureWindowsPath(file.filename or "").name
        basename = filename[:-4] if filename.lower().endswith(".zip") else filename
        title = (name or "").strip() or wrapper or basename.strip() or "导入的资产库"
        staged.seek(0)
        with errors(), library.transaction() as tx:
            def folder_id(label, parent=None):
                return tx.put(dict(id=library._new("fld"), name=library._title(label),
                                   parent_id=parent, item_ids=[]))["id"]

            root = folder_id(title)
            children = {}
            for path, size, kind in entries:
                parts = path.parts[1:] if wrapper else path.parts
                owner = root
                if len(parts) > 1:
                    if parts[0] not in children:
                        children[parts[0]] = folder_id(parts[0], root)
                    owner = children[parts[0]]
                library._insert(tx, owner, path.name, staged.read(size), kind,
                                path.suffix.lower(), {"kind": "import_zip"})
            return {"folder": tx.get(root), "imported": len(entries), "skipped": skipped}


@router.post("/{owner}/history")
def from_history(owner: Key, ref: OutputRef):
    with errors():
        return library.insert(owner, *_history_source(ref))


def _history_source(ref):
    job, path = _lookup(ref, *map(set, _read_gallery_hidden_state()))
    from character_workflow.lib.jobs import output_slots
    index = (ref.output_index if job.namespace == "canvas" else
             next(index for index, (slot, _) in enumerate(output_slots(job)) if slot == ref.output_index))
    return (output_title(job, ref.output_index, path), path.read_bytes(), output_kind(job, index),
            path.suffix.lower(), {"kind": "history", **ref.model_dump()})


@router.post("/{owner}/canvas")
def from_canvas(owner: Key, ref: CanvasRef):
    with errors():
        return library.insert(owner, *_canvas_source(ref))


def _canvas_source(ref):
    document = read_canvas_document(ref.project_id)
    version = document.content_versions[ref.version_id]
    node = next((n for n in document.nodes if getattr(n.data, "current_version_id", None) == ref.version_id), None)
    title = getattr(node, "title", None) or version.version_id
    source = dict(kind="canvas", canvas_project_id=ref.project_id, version_id=ref.version_id,
                  node_id=node.id if node else None)
    if version.kind == "text":
        return title, version.text.encode(), "text", ".md", source
    path, _ = resolve_canvas_media(ref.project_id, ref.version_id)
    return title, path.read_bytes(), version.kind, path.suffix.lower(), source


class ItemSource(BaseModel):
    item_id: Key


class UploadSource(BaseModel):
    upload: int = Field(ge=0, lt=20)


class SubjectForm(Subject):
    id: Key | None = None
    revision: int | None = None
    cover_index: int | None = Field(default=None, ge=0, lt=20)
    removed: list[Key] = Field(default_factory=list, max_length=20)
    additions: list[UploadSource | OutputRef | CanvasRef | ItemSource] = Field(default_factory=list, max_length=20)


@router.post("/subject-editor")
def save_subject(payload: Annotated[str, Form()], files: Annotated[list[UploadFile] | None, File()] = None):
    with errors():
        form = TypeAdapter(SubjectForm).validate_json(payload)
        additions = []
        for source in form.additions:
            if isinstance(source, UploadSource):
                if not files or source.upload >= len(files):
                    raise ValueError("缺少上传的参考素材")
                additions.append(_upload_source(files[source.upload]))
            elif isinstance(source, ItemSource):
                additions.append(source.item_id)
            elif isinstance(source, OutputRef):
                additions.append(_history_source(source))
            else:
                additions.append(_canvas_source(source))
        return library.save_subject(form.id, form.revision, form.name, form.handle,
                                    form.description, additions, form.cover_index, form.removed)


@router.patch("/{key}")
def edit(key: Key, body: Edit):
    fields = body.model_dump(exclude_unset=True)
    if any(value is None and field != "parent_id" for field, value in fields.items()):
        raise HTTPException(422, "字段不能为空")
    with errors():
        return library.update(key, fields)


@router.post("/{key}/{action}")
def transfer(key: Key, action: Literal["copy", "move", "favorite"], body: Target):
    with errors():
        if action == "move":
            if not body.target:
                raise ValueError("请选择目标文件夹")
            return library.move(key, body.target)
        return library.duplicate(key, library.FAVORITES if action == "favorite" else body.target)


@router.delete("/{key}")
def delete(key: Key):
    with errors():
        return {"trash_id": library.remove(key)}


@router.get("/{key}/content")
def content(key: Key, download: bool = False, width: Annotated[int | None, Query(ge=1, le=4096)] = None):
    with errors():
        item, path = library.media(key)
        if width and item["kind"] == "image" and not download:
            size = snap_thumbnail_width(width)
            if size:
                cached = data_root.runtime_dir() / "library-thumbnails" / f"{item['sha256']}-{size}.webp"
                if thumbnail := cached_image_thumbnail(cached, path, size):
                    return FileResponse(thumbnail, media_type="image/webp")
        name = _filename(item, path) if download else None
        mime = "text/plain; charset=utf-8" if item["kind"] == "text" else mimetypes.guess_type(path)[0]
        return FileResponse(path, filename=name, media_type=mime or "application/octet-stream",
                            headers={"X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox"})


def _filename(item, path):
    name = _media_filename(item["title"])
    return name if name.casefold().endswith(path.suffix.casefold()) else name + path.suffix


@router.post("/download")
def download(keys: Annotated[list[Key], Field(min_length=1)]):
    archive = tempfile.TemporaryFile()
    try:
        with errors(), library.transaction() as tx, ZipFile(archive, "w") as zipped:
            used = set()

            def add(key, prefix=""):
                row = tx.get(key)
                if key.startswith("itm_"):
                    item, path = library.media(key)
                    name = _filename(item, path)
                else:
                    name = _media_filename(row["name"])
                candidate = prefix + name
                index = 1
                while candidate.casefold() in used:
                    index += 1
                    candidate = f"{prefix}{index}-{name}"
                used.add(candidate.casefold())
                if key.startswith("itm_"):
                    zipped.write(path, candidate)
                    return
                zipped.writestr(candidate + "/", b"")
                for item in row["item_ids"]:
                    add(item, candidate + "/")
                for child in library._all("folders"):
                    if child["parent_id"] == key:
                        add(child["id"], candidate + "/")

            for key in dict.fromkeys(keys):
                add(key)
        archive.seek(0)
    except BaseException:
        archive.close()
        raise

    def chunks():
        with archive:
            while chunk := archive.read(256 * 1024):
                yield chunk
    return StreamingResponse(chunks(), media_type="application/zip",
                             headers={"Content-Disposition": 'attachment; filename="library.zip"'})
