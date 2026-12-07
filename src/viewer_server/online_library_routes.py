"""Online asset library. Clients select catalog IDs for every media operation."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field

from character_workflow.lib import library, online_library as online
from viewer_server.library_routes import Key, _filename

router = APIRouter(prefix="/api/online-library")


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    item_ids: list[str] = Field(min_length=1, max_length=100)


class SaveSelection(Selection):
    target: Key


@router.get("/status")
def status():
    return online.status()


@router.post("/sync")
def sync():
    try:
        return online.sync()
    except online.UpstreamError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get("/items")
def items(category: str = "all", q: str = "", subcategory: str = "", subfilter: str = "",
          angle: str = "", group_poses: bool = False, language: str = "", gender: str = "",
          voice_type: str = "", downloaded_only: bool = False,
          offset: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=200)] = 48):
    return online.items(category, q, subcategory, subfilter, angle, group_poses, language,
                        gender, voice_type, downloaded_only, offset, limit)


def _media(item_id, *, thumb=False, download=False):
    item = online.catalog()["items"].get(item_id)
    if item is None or (thumb and item["media_kind"] != "image"):
        raise HTTPException(404, "找不到素材")
    try:
        path, _ = online.cache_media(item, thumb)
    except online.UpstreamError as exc:
        raise HTTPException(502, str(exc)) from exc
    headers = {"X-Content-Type-Options": "nosniff"}
    if thumb:
        headers["Cache-Control"] = "private, max-age=604800"
    return FileResponse(path, filename=_filename(item, path) if download else None, headers=headers)


@router.get("/items/{item_id:path}/thumb")
def thumbnail(item_id: str):
    return _media(item_id, thumb=True)


@router.get("/items/{item_id:path}/content")
def content(item_id: str, download: bool = False):
    return _media(item_id, download=download)


@router.post("/items/download")
def download(body: Selection):
    catalog_items = online.catalog()["items"]
    result = {"downloaded": [], "already_cached": [], "failed": [], "total_bytes": 0}

    def fetch(item_id):
        item = catalog_items.get(item_id)
        if item is None:
            return item_id, "failed", "找不到素材"
        try:
            path, cached = online.cache_media(item)
            return item_id, "already_cached" if cached else "downloaded", path.stat().st_size
        except (online.UpstreamError, OSError) as exc:
            return item_id, "failed", str(exc)

    with ThreadPoolExecutor(max_workers=4) as pool:
        for item_id, outcome, detail in pool.map(fetch, dict.fromkeys(body.item_ids)):
            if outcome == "failed":
                result["failed"].append({"item_id": item_id, "error": detail})
            else:
                result[outcome].append(item_id)
                result["total_bytes"] += detail
    return result


@router.post("/items/save")
def save(body: SaveSelection):
    if body.target.startswith("itm_"):
        raise HTTPException(422, "请选择文件夹或主体")
    catalog_items = online.catalog()["items"]
    saved, failed = [], []
    for item_id in dict.fromkeys(body.item_ids):
        item = catalog_items.get(item_id)
        if item is None:
            failed.append({"item_id": item_id, "error": "找不到素材"})
            continue
        try:
            path, _ = online.cache_media(item)
            inserted = library.insert(body.target, item["title"], path.read_bytes(), item["media_kind"], path.suffix,
                                      {"kind": "online", "provider": item["provider"], "item_id": item_id})
        except (online.UpstreamError, ValueError, OSError) as exc:
            failed.append({"item_id": item_id, "error": str(exc)})
        else:
            saved.append(inserted)
    return {"saved": saved, "failed": failed}
