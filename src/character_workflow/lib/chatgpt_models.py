"""Refresh and read the local subscription text catalogue without exporting account data."""

import hashlib
import json
from pathlib import Path

from pydantic import ValidationError

from . import chatgpt_auth, data_root, keys
from .atomic_io import atomic_write_json, read_text_with_retry


def cached_models() -> tuple[list[keys.ModelSpec], str | None]:
    cache = chatgpt_auth.auth_path().with_name("models_cache.json")
    try:
        rows = json.loads(read_text_with_retry(cache))["models"]
        if not isinstance(rows, list):
            raise ValueError
    except (OSError, KeyError, ValueError, TypeError):
        return [], "先打开一次 Codex"
    models = {}
    for row in rows:
        if (
            not isinstance(row, dict)
            or row.get("visibility") != "list"
            or row.get("supported_in_api") is not True
        ):
            continue
        slug = row.get("slug")
        if not isinstance(slug, str) or not slug.strip() or slug == "gpt-image-2":
            continue
        inputs = row.get("input_modalities")
        levels = row.get("supported_reasoning_levels")
        efforts = (
            [
                level["effort"]
                for level in levels
                if isinstance(level, dict) and isinstance(level.get("effort"), str)
            ]
            if isinstance(levels, list)
            else []
        )
        name = row.get("display_name")
        models[slug] = keys.ModelSpec(
            id=slug,
            name=name if isinstance(name, str) and name else slug,
            modality="text",
            protocol="openai-responses",
            input_modalities=[
                m for m in ("text", "image") if isinstance(inputs, list) and m in inputs
            ],
            reasoning_levels=list(dict.fromkeys(efforts)),
        )
    return list(models.values()), None


def snapshot_path(alias: str) -> Path:
    digest = hashlib.sha256(alias.encode()).hexdigest()
    return data_root.config_dir() / "chatgpt-text-models" / (digest + ".json")


def merge_snapshot(key):
    try:
        snapshot = json.loads(read_text_with_retry(snapshot_path(key.alias)))
    except (OSError, ValueError):
        return
    if not isinstance(snapshot, dict) or snapshot.get("created_at") != key.created_at:
        return
    rows = snapshot.get("models")
    if not isinstance(rows, list):
        return
    for row in rows:
        try:
            model = keys.ModelSpec.model_validate(row)
        except ValidationError:
            continue
        if (
            model.modality == "text"
            and model.protocol == "openai-responses"
            and model.id != "gpt-image-2"
        ):
            key.models.append(model)
    if len(key.models) > 1:
        key.modalities = ["image", "llm"]


def refresh(alias: str):
    with keys.keys_lock():
        key = keys.find_by_alias(alias)
        if key is None or key.provider != "chatgpt":
            raise keys.NoSuchAliasError(alias)
        models, hint = cached_models()
        if hint is None:
            path = snapshot_path(alias)
            path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_json(
                path, {"created_at": key.created_at, "models": [m.model_dump() for m in models]}
            )
    return {"count": len(models), "hint": hint}
