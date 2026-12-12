"""贞贞工坊（api.seedance.nz）公开价格快照，按需同步已配置模型。

价格来源：`GET {origin}/api/pricing`（免鉴权），包含：
- `price_estimates` / `observed_prices`：图片、视频、音频的实测人民币价格（`price_cny`），带分辨率 / 时长 / 模式等参数维度；
- `data[].rh_llm_prices` / `model_ratio` + `completion_ratio`：对话模型的按百万 token 人民币单价。
"""
from __future__ import annotations

import json
import logging
import math
import re
import statistics
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.callers import zhenzhen_common
from character_workflow.lib.periodic_sync import PeriodicSync

SYNC_INTERVAL_SECONDS = 6 * 3600
STALE_RETRY_SECONDS = 300
_TIMEOUT = (10, 30)
_log = logging.getLogger(__name__)
_worker = PeriodicSync("zhenzhen-price-sync")
_stale_lock = threading.Lock()
_next_stale_sync_at = 0.0
_cache: tuple[str, float, dict[str, Any]] | None = None
stop_background_sync = _worker.stop


def snapshot_path() -> Path:
    return data_root.runtime_dir() / "prices" / "zhenzhen.json"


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


def _configured_models() -> tuple[str | None, set[str]]:
    from character_workflow.lib import keys

    origin: str | None = None
    models: set[str] = set()
    for key in keys.read_keys_db().keys:
        if not zhenzhen_common.is_zhenzhen_gateway(key.base_url):
            continue
        parsed = urlsplit(key.base_url or zhenzhen_common.DEFAULT_BASE_URL)
        origin = origin or f"{parsed.scheme or 'https'}://{parsed.netloc or 'api.seedance.nz'}"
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


def _compact_entries(block: Any) -> list[dict[str, Any]]:
    if not isinstance(block, dict):
        return []
    out: list[dict[str, Any]] = []
    for entry in block.get("entries") or []:
        if not isinstance(entry, dict):
            continue
        price = _number(entry.get("price_cny"))
        if price is None or price <= 0:
            continue
        params = entry.get("params") if isinstance(entry.get("params"), dict) else {}
        out.append({"params": params, "price_cny": price})
    return out


def sync() -> dict[str, Any]:
    origin, models = _configured_models()
    if not origin or not models:
        return load_snapshot()
    try:
        response = requests.get(f"{origin}/api/pricing", timeout=_TIMEOUT)
        response.raise_for_status()
        body = response.json()
        if not isinstance(body, dict) or body.get("success") is not True:
            raise ValueError("invalid pricing response")
        rows = body.get("data") or []
        if not isinstance(rows, list):
            raise ValueError("pricing data missing")
        rows_by_id = {
            row["model_name"]: row for row in rows
            if isinstance(row, dict) and isinstance(row.get("model_name"), str)
        }
        pe = body.get("price_estimates") if isinstance(body.get("price_estimates"), dict) else {}
        op = body.get("observed_prices") if isinstance(body.get("observed_prices"), dict) else {}

        selected: dict[str, dict[str, Any]] = {}
        for model_id in sorted(models):
            row = rows_by_id.get(model_id)
            pe_entries = _compact_entries(pe.get(model_id))
            op_entries = _compact_entries(op.get(model_id))
            if row is None and not pe_entries and not op_entries:
                continue
            item: dict[str, Any] = {}
            if row is not None:
                for field in ("quota_type", "model_price", "model_ratio", "completion_ratio",
                              "enable_groups", "billing_basis", "rh_llm_prices"):
                    if row.get(field) is not None:
                        item[field] = row[field]
            if pe_entries:
                item["price_estimates"] = pe_entries
            if op_entries:
                item["observed_prices"] = op_entries
            selected[model_id] = item
        snapshot = {
            "synced_at": datetime.now(timezone.utc).isoformat(),
            "configured": sorted(models),
            "models": selected,
        }
        atomic_write_json(snapshot_path(), snapshot)
        return snapshot
    except (requests.RequestException, ValueError, TypeError, AttributeError, OSError) as error:
        _log.warning("贞贞工坊价格同步失败，保留旧快照：%s", error)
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
            _log.exception("贞贞工坊价格补拉失败")

    threading.Thread(target=run, name="zhenzhen-price-stale", daemon=True).start()


def start_background_sync() -> None:
    _worker.start(sync, SYNC_INTERVAL_SECONDS, _log, "贞贞工坊价格同步失败")


def _resolution_hint(resolution: str | None, size: str | None) -> str | None:
    if resolution and resolution.strip():
        return resolution.strip().lower()
    if size and size.strip():
        text = size.strip().lower()
        if re.fullmatch(r"\d+(?:\.\d+)?k", text):
            return text
        m = re.fullmatch(r"(\d+)x(\d+)", text)
        if m:
            longest = max(int(m[1]), int(m[2]))
            if longest >= 7680:
                return "8k"
            if longest >= 3840:
                return "4k"
            if longest >= 2048:
                return "2k"
            if longest >= 1400:
                return "1.5k"
            return "1k"
    return None


def _entries_of(item: dict[str, Any]) -> list[dict[str, Any]]:
    pe = item.get("price_estimates")
    if isinstance(pe, list) and pe:
        return pe
    op = item.get("observed_prices")
    return op if isinstance(op, list) else []


def estimate_image(*, model_id: str, n: int = 1, size: str | None = None,
                   resolution: str | None = None) -> float | None:
    item = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(item, dict):
        return None
    entries = _entries_of(item)
    # Midjourney 一次提交出四宫格，按请求计费而非按张乘。
    count = 1 if model_id.lower().startswith(("midjourney-", "mj_", "niji-")) else max(1, int(n or 1))
    if entries:
        res_entries = [
            e for e in entries
            if isinstance(e.get("params"), dict) and e["params"].get("resolution")
        ]
        if res_entries:
            hint = _resolution_hint(resolution, size)
            if hint:
                exact = next(
                    (e for e in res_entries if str(e["params"]["resolution"]).strip().lower() == hint),
                    None,
                )
                if exact is not None:
                    return _priced(float(exact["price_cny"]) * count)
            # 未指定或档位不完全重合时，优先 1k / 2k / 最低分辨率档。
            for preferred in ("1k", "2k", "1.5k"):
                match = next(
                    (e for e in res_entries if str(e["params"]["resolution"]).strip().lower() == preferred),
                    None,
                )
                if match is not None:
                    return _priced(float(match["price_cny"]) * count)
            return _priced(float(res_entries[0]["price_cny"]) * count)

        speed_entries = [
            e for e in entries
            if isinstance(e.get("params"), dict) and e["params"].get("speed")
        ]
        if speed_entries:
            fast = next(
                (e for e in speed_entries if str(e["params"]["speed"]).strip().lower() == "fast"),
                speed_entries[0],
            )
            return _priced(float(fast["price_cny"]) * count)

        flat = next((e for e in entries if not e.get("params")), entries[0])
        return _priced(float(flat["price_cny"]) * count)

    if item.get("quota_type") == 1:
        price = _number(item.get("model_price"))
        if price is not None and price > 0:
            return _priced(price * count)
    return None


def _entry_seconds(params: dict[str, Any]) -> float | None:
    for key in ("duration_seconds", "seconds", "duration", "metadata.duration"):
        val = _number(params.get(key))
        if val is not None and val > 0:
            return val
    return None


def _entry_resolution(params: dict[str, Any]) -> str | None:
    for key in ("resolution", "metadata.resolution"):
        raw = params.get(key)
        if isinstance(raw, str) and raw.strip():
            return raw.strip().lower()
    return None


def _entry_audio(params: dict[str, Any]) -> bool | None:
    for key in ("generate_audio", "metadata.generate_audio", "audio"):
        raw = params.get(key)
        if isinstance(raw, bool):
            return raw
        if isinstance(raw, str) and raw.strip().lower() in ("true", "false"):
            return raw.strip().lower() == "true"
    return None


def estimate_video(*, model_id: str, n: int = 1, duration: float | None = None,
                   resolution: str | None = None, generate_audio: bool = False) -> float | None:
    if duration is None or not math.isfinite(duration) or duration <= 0:
        return None
    item = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(item, dict):
        return None
    entries = _entries_of(item)
    if not entries:
        return None
    count = max(1, int(n or 1))
    res = (resolution or "").strip().lower()

    has_res = any(_entry_resolution(e.get("params") or {}) is not None for e in entries)
    has_audio = any(_entry_audio(e.get("params") or {}) is not None for e in entries)

    matched = entries
    if has_res and res:
        by_res = [e for e in matched if _entry_resolution(e.get("params") or {}) == res]
        if not by_res:
            return None
        matched = by_res
    if has_audio:
        by_audio = [e for e in matched if _entry_audio(e.get("params") or {}) is generate_audio]
        if by_audio:
            matched = by_audio

    timed = [(e, _entry_seconds(e.get("params") or {})) for e in matched]
    timed = [(e, sec) for e, sec in timed if sec is not None]
    if timed:
        exact = next((e for e, sec in timed if abs(sec - duration) < 1e-6), None)
        if exact is not None:
            return _priced(float(exact["price_cny"]) * count)
        per_sec = statistics.median(float(e["price_cny"]) / sec for e, sec in timed)
        return _priced(per_sec * duration * count)

    # 非按秒计费（如纯按次视频模型）
    basis = item.get("billing_basis") if isinstance(item.get("billing_basis"), dict) else {}
    if basis.get("unit") != "second":
        flat = next((e for e in matched if not e.get("params")), matched[0])
        return _priced(float(flat["price_cny"]) * count)
    return None


def text_cost_cny(*, model_id: str, input_tokens: int, output_tokens: int,
                  cached_tokens: int = 0, cache_write_tokens: int = 0) -> float | None:
    if input_tokens < 0 or output_tokens < 0:
        return None
    item = load_snapshot().get("models", {}).get(model_id)
    if not isinstance(item, dict):
        return None

    cached = min(max(0, cached_tokens), input_tokens)
    cache_write = min(max(0, cache_write_tokens), max(0, input_tokens - cached))

    rh = item.get("rh_llm_prices")
    if isinstance(rh, dict) and str(rh.get("currency") or "").upper() == "CNY" and isinstance(rh.get("rows"), list):
        def pick(dim: str) -> float | None:
            candidates = [
                (int(row.get("start") or 0), _number(row.get("price")))
                for row in rh["rows"]
                if isinstance(row, dict) and row.get("dimension") == dim and _number(row.get("price")) is not None
            ]
            eligible = [pair for pair in candidates if pair[0] <= input_tokens]
            chosen = max(eligible, key=lambda pair: pair[0]) if eligible else (
                min(candidates, key=lambda pair: pair[0]) if candidates else None
            )
            return chosen[1] if chosen is not None else None

        in_rate, out_rate = pick("input"), pick("output")
        if in_rate is not None and out_rate is not None:
            read_rate = pick("cache_read")
            write_rate = pick("cache_write_5m") or pick("cache_write")
            eff_read = read_rate if read_rate is not None else in_rate
            eff_write = write_rate if write_rate is not None else in_rate
            normal_in = max(0, input_tokens - cached - cache_write)
            total = (
                normal_in * in_rate + cached * eff_read + cache_write * eff_write + output_tokens * out_rate
            ) / 1_000_000
            return _priced(total)

    if item.get("quota_type") == 0:
        ratio = _number(item.get("model_ratio"))
        completion = _number(item.get("completion_ratio"))
        if ratio is not None and ratio > 0 and completion is not None and completion > 0:
            in_rate = ratio * 2.0
            out_rate = in_rate * completion
            return _priced((input_tokens * in_rate + output_tokens * out_rate) / 1_000_000)
    return None
