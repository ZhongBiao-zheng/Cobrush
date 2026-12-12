"""EvoLink（api.evolink.ai）公开价格快照，从 `/v1/catalog/pricing-rules` 同步已配置模型。

接口免鉴权，直接返回精确的 `rate.cny`（含图片分辨率分档、参考图单价、视频每秒价、音频每秒价与文本每千 token 价）。
"""
from __future__ import annotations

import json
import logging
import math
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.periodic_sync import PeriodicSync

SYNC_INTERVAL_SECONDS = 6 * 3600
STALE_RETRY_SECONDS = 300
DEFAULT_ORIGIN = "https://api.evolink.ai"
_TIMEOUT = (10, 30)
_log = logging.getLogger(__name__)
_worker = PeriodicSync("evolink-price-sync")
_stale_lock = threading.Lock()
_next_stale_sync_at = 0.0
_cache: tuple[str, float, dict[str, Any]] | None = None
stop_background_sync = _worker.stop


def snapshot_path() -> Path:
    return data_root.runtime_dir() / "prices" / "evolink.json"


def load_snapshot() -> dict[str, Any]:
    global _cache
    path = snapshot_path()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {"synced_at": None, "models": {}}
    key = str(path)
    if _cache is None or _cache[0] != key or _cache[1] != mtime:
        try:
            value = json.loads(read_text_with_retry(path))
        except (OSError, ValueError):
            return {"synced_at": None, "models": {}}
        if not isinstance(value, dict) or not isinstance(value.get("models"), dict):
            return {"synced_at": None, "models": {}}
        _cache = (key, mtime, value)
    return _cache[2]


def _is_evolink_key(key) -> bool:
    if getattr(key, "provider", None) == "evolink":
        return True
    try:
        host = (urlsplit(key.base_url or "").hostname or "").lower()
    except ValueError:
        return False
    return host == "evolink.ai" or host.endswith(".evolink.ai")


def _configured_models() -> tuple[str | None, set[str]]:
    from character_workflow.lib import keys

    origin: str | None = None
    models: set[str] = set()
    for key in keys.read_keys_db().keys:
        if not _is_evolink_key(key):
            continue
        parsed = urlsplit(key.base_url or DEFAULT_ORIGIN)
        origin = origin or f"{parsed.scheme or 'https'}://{parsed.netloc or 'api.evolink.ai'}"
        models.update(model.id for model in key.models)
    return origin, models


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _priced(amount: float) -> float:
    return math.floor(amount * 1_000_000 + 0.5) / 1_000_000


def _compact_component(comp: dict[str, Any]) -> dict[str, Any] | None:
    if comp.get("pricing_status") not in (None, "available"):
        return None
    rate = comp.get("rate") if isinstance(comp.get("rate"), dict) else {}
    cny = _number(rate.get("cny"))
    if cny is None or cny < 0:
        return None
    return {
        "id": str(comp.get("id") or ""),
        "role": str(comp.get("role") or ""),
        "label_key": str(comp.get("label_key") or ""),
        "dimension": str(comp.get("dimension") or ""),
        "unit": str(comp.get("unit") or ""),
        "billing_unit_size": int(comp.get("billing_unit_size") or 1),
        "billing_rule": str(comp.get("billing_rule") or ""),
        "cny": cny,
    }


def sync() -> dict[str, Any]:
    origin, models = _configured_models()
    if not origin or not models:
        return load_snapshot()
    try:
        response = requests.get(f"{origin}/v1/catalog/pricing-rules", timeout=_TIMEOUT)
        response.raise_for_status()
        body = response.json()
        rows = body.get("models") if isinstance(body, dict) else None
        if not isinstance(rows, list):
            raise ValueError("invalid evolink pricing-rules response")
        selected: dict[str, dict[str, Any]] = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            model_id = row.get("model_id")
            if model_id not in models or row.get("pricing_status") != "available":
                continue
            comps = [
                compact for c in (row.get("components") or [])
                if isinstance(c, dict) and (compact := _compact_component(c)) is not None
            ]
            if not comps:
                continue
            selected[model_id] = {
                "modality": row.get("modality"),
                "operation": row.get("operation"),
                "components": comps,
            }
        snapshot = {
            "synced_at": datetime.now(timezone.utc).isoformat(),
            "configured": sorted(models),
            "models": selected,
        }
        atomic_write_json(snapshot_path(), snapshot)
        return snapshot
    except (requests.RequestException, ValueError, TypeError, AttributeError, OSError) as error:
        _log.warning("EvoLink 价格同步失败，保留旧快照：%s", error)
        return load_snapshot()


def _covers(snapshot: dict[str, Any], configured: set[str]) -> bool:
    covered = snapshot.get("configured")
    return isinstance(covered, list) and configured <= set(covered)


def sync_if_stale() -> dict[str, Any]:
    global _next_stale_sync_at
    _origin, configured = _configured_models()
    snapshot = load_snapshot()
    if not configured or _covers(snapshot, configured):
        return snapshot
    with _stale_lock:
        if time.monotonic() < _next_stale_sync_at:
            return load_snapshot()
        _next_stale_sync_at = time.monotonic() + STALE_RETRY_SECONDS
        snapshot = sync()
    if _covers(snapshot, configured):
        with _stale_lock:
            _next_stale_sync_at = 0.0
    return snapshot


def start_stale_sync() -> None:
    def run() -> None:
        try:
            sync_if_stale()
        except Exception:  # noqa: BLE001
            _log.exception("EvoLink 价格补拉失败")

    threading.Thread(target=run, name="evolink-price-stale", daemon=True).start()


def start_background_sync() -> None:
    _worker.start(sync, SYNC_INTERVAL_SECONDS, _log, "EvoLink 价格同步失败")


def _tier_tag(comp: dict[str, Any]) -> str | None:
    text = f"{comp.get('id', '')} {comp.get('label_key', '')}".lower()
    for tag in ("8k", "4k", "2k", "1.5k", "1k", "1080p", "720p", "480p", "360p"):
        if re.search(rf"(?:^|[_\-\s]){re.escape(tag)}(?:$|[_\-\s])", text):
            return tag
    return None


def _image_tier_hint(resolution: str | None, quality: str | None, size: str | None) -> str | None:
    for raw in (resolution, quality):
        if raw and str(raw).strip().lower() in ("1k", "1.5k", "2k", "4k", "8k"):
            return str(raw).strip().lower()
    if size and re.fullmatch(r"\d+x\d+", str(size).strip()):
        w, h = (int(x) for x in str(size).strip().split("x"))
        longest = max(w, h)
        if longest >= 7680:
            return "8k"
        if longest >= 3840:
            return "4k"
        if longest >= 2048:
            return "2k"
        return "1k"
    return None


_GPT_IMAGE_OUTPUT_TOKENS: dict[str, int] = {
    "low": 400,
    "medium": 1150,
    "auto": 1150,
    "high": 4160,
    "xhigh": 4160,
    "max": 4160,
}


def _image_output_components(comps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        c for c in comps
        if c.get("billing_rule") in ("per_image", "per_call")
        and (c.get("role") in ("output_image", "image_output", "request")
             or c.get("dimension") in ("image_output", "request"))
    ]


def _gpt_image_token_component(model_id: str, comps: list[dict[str, Any]]) -> dict[str, Any] | None:
    if "gpt-image-" not in model_id.strip().lower():
        return None
    for c in comps:
        if c.get("billing_rule") not in ("per_token", "per_1k_tokens", "per_1k"):
            continue
        if (c.get("dimension") == "output_token"
                or c.get("role") in ("output_image", "image_output")
                or "image_output" in str(c.get("id") or "").lower()):
            return c
    return None


def is_approximate_image(model_id: str) -> bool:
    """EvoLink 图片模型走按输出 token 浮动估算分支时返回 True。"""
    entry = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(entry, dict):
        return False
    comps = entry.get("components") or []
    return not _image_output_components(comps) and _gpt_image_token_component(model_id, comps) is not None


def estimate_image(*, model_id: str, n: int = 1, resolution: str | None = None,
                   quality: str | None = None, size: str | None = None,
                   reference_image_count: int = 0) -> float | None:
    entry = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(entry, dict):
        return None
    comps = entry.get("components") or []
    count = max(1, int(n or 1))
    out_comps = _image_output_components(comps)
    if not out_comps:
        tok_comp = _gpt_image_token_component(model_id, comps)
        if tok_comp is None:
            return None
        unit_size = max(1, int(tok_comp.get("billing_unit_size") or (
            1000 if tok_comp.get("billing_rule") in ("per_1k_tokens", "per_1k") else 1
        )))
        q = (quality or "medium").strip().lower()
        tokens = _GPT_IMAGE_OUTPUT_TOKENS.get(q, _GPT_IMAGE_OUTPUT_TOKENS["medium"])
        return _priced(float(tok_comp["cny"]) * tokens / unit_size * count)
    tier_map = {tag: c for c in out_comps if (tag := _tier_tag(c)) is not None}
    chosen: dict[str, Any] | None = None
    if tier_map:
        hint = _image_tier_hint(resolution, quality, size)
        if hint and hint in tier_map:
            chosen = tier_map[hint]
        else:
            # 默认档位优先 2K（如 NB3 默认 2K），其次 1K
            for default_tier in ("2k", "1k", "4k"):
                if default_tier in tier_map:
                    chosen = tier_map[default_tier]
                    break
            chosen = chosen or out_comps[0]
    else:
        chosen = out_comps[0]

    per_unit = float(chosen["cny"])
    total = per_unit * (1 if chosen.get("unit") == "request" else count)
    if reference_image_count > 0:
        in_img = next(
            (c for c in comps if c.get("role") == "input_image" and c.get("billing_rule") == "per_image"),
            None,
        )
        if in_img is not None:
            total += float(in_img["cny"]) * reference_image_count
    return _priced(total)


def estimate_video(*, model_id: str, n: int = 1, duration: float | None = None,
                   resolution: str | None = None, generate_audio: bool = False,
                   has_reference_video: bool = False) -> float | None:
    if duration is None or not math.isfinite(duration) or duration <= 0:
        return None
    entry = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(entry, dict):
        return None
    comps = entry.get("components") or []
    # 按输入视频+输出视频总秒数计费的模型在带参考视频时拿不到输入时长，不事前估算。
    if has_reference_video and any(
        c.get("unit") == "input_plus_output_second" or c.get("id") == "video_input_output"
        for c in comps
    ):
        return None
    vid_comps = [
        c for c in comps
        if c.get("billing_rule") in ("per_second", "per_call")
        and (c.get("dimension") in ("video_output", "output_second", "request")
             or "video" in str(c.get("id") or ""))
        and c.get("unit") not in ("image", "search", "element")
    ]
    if not vid_comps:
        return None
    count = max(1, int(n or 1))
    res = (resolution or "").strip().lower()
    tiered = [c for c in vid_comps if _tier_tag(c) is not None]
    chosen = None
    if tiered and res:
        chosen = next((c for c in tiered if _tier_tag(c) == res), None)
        if chosen is None:
            return None
    else:
        chosen = vid_comps[0]
    rate = float(chosen["cny"])
    if chosen.get("billing_rule") == "per_second":
        return _priced(rate * duration * count)
    return _priced(rate * count)


def estimate_audio(*, model_id: str, duration_ms: int) -> float | None:
    if duration_ms < 0:
        return None
    entry = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(entry, dict):
        return None
    comps = entry.get("components") or []
    sec_comp = next(
        (c for c in comps if c.get("billing_rule") == "per_second" and c.get("unit") == "output_second"),
        None,
    )
    if sec_comp is None:
        return None
    return _priced(float(sec_comp["cny"]) * duration_ms / 1000.0)


def text_cost_cny(*, model_id: str, input_tokens: int, output_tokens: int,
                  cached_tokens: int = 0) -> float | None:
    if input_tokens < 0 or output_tokens < 0:
        return None
    entry = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(entry, dict):
        return None
    comps = entry.get("components") or []

    def pick_dim(dim: str) -> tuple[float, int] | None:
        for c in comps:
            if c.get("dimension") == dim and c.get("billing_rule") in ("per_token", "per_1k_tokens", "per_1k"):
                size = max(1, int(c.get("billing_unit_size") or 1000))
                return float(c["cny"]), size
        return None

    in_pair = pick_dim("input_token")
    out_pair = pick_dim("output_token")
    if in_pair is None or out_pair is None:
        return None
    cache_pair = pick_dim("cache_read_token") or in_pair
    cached = min(max(0, cached_tokens), input_tokens)
    total = (
        (input_tokens - cached) * in_pair[0] / in_pair[1]
        + cached * cache_pair[0] / cache_pair[1]
        + output_tokens * out_pair[0] / out_pair[1]
    )
    return _priced(total)
