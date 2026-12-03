"""Latest connection test or completed generation for each provider alias."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, ConfigDict, StrictBool, ValidationError

from . import data_root, keys
from .atomic_io import atomic_write_json, read_text_with_retry
from .file_lock import file_lock


class HealthRecord(BaseModel):
    # 读旧版或新版写下的记录：不认识的字段丢掉，记录照常可用；写入边界在路由的请求模型上收紧。
    model_config = ConfigDict(extra="ignore")
    at: datetime
    ok: StrictBool
    source: Literal["job", "test"]
    error: str | None


def read_all() -> dict[str, dict]:
    path = data_root.runtime_dir() / "provider-health.json"
    try:
        rows = json.loads(read_text_with_retry(path))
    except (FileNotFoundError, ValueError, RecursionError):
        return {}
    records = {}
    if isinstance(rows, dict):
        for alias, row in rows.items():
            try:
                records[alias] = HealthRecord.model_validate(row).model_dump(mode="json")
            except ValidationError:
                continue
    return records


def record(alias: str, ok: bool, source: Literal["job", "test"], error: str | None) -> dict:
    path = data_root.runtime_dir() / "provider-health.json"
    with file_lock(path.with_suffix(".lock")):
        records = read_all()
        row = HealthRecord(at=datetime.now(timezone.utc), ok=ok, source=source,
                           error=error[:300] if error and not ok else None).model_dump(mode="json")
        records[alias] = row
        atomic_write_json(path, records)
        return row


def record_if_configured(alias: str, ok: bool, source: Literal["job", "test"],
                         error: str | None) -> dict | None:
    # Serialize with delete_key so a late report cannot resurrect a deleted provider.
    with keys.keys_lock():
        if not any(key.alias == alias for key in keys.read_keys_db().keys):
            return None
        return record(alias, ok, source, error)


def remove(alias: str) -> None:
    path = data_root.runtime_dir() / "provider-health.json"
    with file_lock(path.with_suffix(".lock")):
        records = read_all()
        if records.pop(alias, None) is not None:
            atomic_write_json(path, records)
