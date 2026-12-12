"""Tuzi public pricing snapshots, restricted to configured models and billing groups."""
from __future__ import annotations

import json
import logging
import math
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests

from character_workflow.lib.periodic_sync import PeriodicSync
from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry

SYNC_INTERVAL_SECONDS = 6 * 3600
# 新加的模型或新填的分组不等下一轮全量同步；补拉失败后这段时间内不再等外网。
STALE_RETRY_SECONDS = 300
_ORIGIN = "https://api.tu-zi.com"
_log = logging.getLogger(__name__)
_worker = PeriodicSync("tuzi-price-sync")
_stale_lock = threading.Lock()
# monotonic 时间：早于它不发起补拉。测试夹具把它设成无穷大，保证测试不联外网。
_next_stale_sync_at = 0.0
stop_background_sync = _worker.stop


def snapshot_path() -> Path:
    return data_root.runtime_dir() / "prices" / "tuzi.json"


def load_snapshot() -> dict[str, Any]:
    try:
        value = json.loads(read_text_with_retry(snapshot_path()))
        if isinstance(value, dict) and isinstance(value.get("models"), dict):
            return value
    except (OSError, ValueError):
        pass
    return {"synced_at": None, "models": {}, "billing_expr": {}, "group_ratio": {}}


def _configured_models() -> dict[str, set[str]]:
    from character_workflow.lib import keys
    from character_workflow.lib.callers.openai_image import tuzi_outbound_image_model

    configured: dict[str, set[str]] = {}
    for key in keys.read_keys_db().keys:
        try:
            parsed = urlsplit(key.base_url or "")
            host = (parsed.hostname or "").lower() if parsed.scheme else ""
        except ValueError:
            continue
        if host != "tu-zi.com" and not host.endswith(".tu-zi.com"):
            continue
        group = (key.billing_group or "").strip()
        if group:
            ids = configured.setdefault(group, set())
            for model in key.models:
                ids.add(model.id)
                if keys.model_modality(model, key) == "image":
                    ids.add(tuzi_outbound_image_model(model.id))
    return configured


def _expression_multipliers(
    group_prices: dict[str, Any], ratios: dict[str, Any], expressions: dict[str, str],
) -> dict[str, float]:
    """表达式结果还要乘的分组倍率，按 (分组, 模型) 取。

    Tuzi 账单（2026-11-13 只读核对）：`pricing_source=group_override` 的表达式结果就是最终
    美元额（nano-banana / gpt-image 系 group_ratio=1）；`global_fallback` 的结果要再乘
    「生效分组」（effective_group）的倍率 —— Seedream 5.5 在 default 分组下生效「官方优惠」，
    表达式写成 `0.13 / 7`，账单按 ×7 扣成 $0.13。只记不为 1 的倍率。
    """
    sources = group_prices.get("pricing_source") or {}
    effective = group_prices.get("effective_group") or {}
    multipliers: dict[str, float] = {}
    for model_id in expressions:
        if not isinstance(sources, dict) or sources.get(model_id) != "global_fallback":
            continue
        ratio = ratios.get(effective.get(model_id)) if isinstance(effective, dict) else None
        if isinstance(ratio, bool) or not isinstance(ratio, (int, float)) or ratio <= 0:
            continue
        if ratio != 1:
            multipliers[model_id] = ratio
    return multipliers


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def _group_model_prices(
    group_prices: dict[str, Any], ratios: dict[str, Any], ids: set[str], expressions: dict[str, str],
) -> tuple[dict[str, float], dict[str, float]]:
    """分组表里按次定价的 `model_price`（无 billing_expr 时生效，如 flux-3-image）。"""
    prices_table = group_prices.get("model_price") or {}
    sources = group_prices.get("pricing_source") or {}
    effective = group_prices.get("effective_group") or {}
    if not isinstance(prices_table, dict):
        return {}, {}
    prices: dict[str, float] = {}
    multipliers: dict[str, float] = {}
    for model_id in ids:
        if model_id in expressions:
            continue
        amount = _number(prices_table.get(model_id))
        if amount is None or amount <= 0:
            continue
        prices[model_id] = amount
        if isinstance(sources, dict) and sources.get(model_id) == "global_fallback":
            eff_group = effective.get(model_id) if isinstance(effective, dict) else None
            ratio = _number(ratios.get(eff_group)) if eff_group else None
            if ratio is not None and ratio > 0 and ratio != 1:
                multipliers[model_id] = ratio
    return prices, multipliers


def _text_ratios(
    group_prices: dict[str, Any], rows: dict[str, dict], ratios: dict[str, Any], ids: set[str],
) -> dict[str, dict[str, Any]]:
    """按 token 计费的模型在这个分组下的倍率（2026-11-18 付费小测核对的口径）。

    分组表里有 `model_ratio`、又没有表达式的模型才算按 token 计费；Tuzi 这类模型的 `quota_type`
    也是 1，不能拿它判断。分组表缺补全倍率时用模型行的（账单：gpt-4.1-nano 用了行里的 4）。
    """
    def field(name: str, model_id: str) -> Any:
        table = group_prices.get(name)
        return table.get(model_id) if isinstance(table, dict) else None

    expressions = group_prices.get("billing_expr") or {}
    result: dict[str, dict[str, Any]] = {}
    for model_id in ids:
        ratio = _number(field("model_ratio", model_id))
        if ratio is None or ratio <= 0 or model_id in expressions:
            continue
        completion = _number(field("model_completion_ratio", model_id))
        if completion is None:
            completion = _number((rows.get(model_id) or {}).get("completion_ratio"))
        effective = field("effective_group", model_id)
        result[model_id] = {
            "model_ratio": ratio,
            "completion_ratio": completion,
            "cache_ratio": _number(field("model_cache_ratio", model_id)),
            "pricing_source": field("pricing_source", model_id),
            "effective_group_ratio": _number(ratios.get(effective)) if effective else None,
            "model_multiplier": _number(field("model_multiplier", model_id)),
        }
    return result


def sync() -> dict[str, Any]:
    """Publish both public responses atomically; failed refreshes keep the old snapshot."""
    configured = _configured_models()
    if not configured:
        return load_snapshot()
    try:
        responses = []
        for endpoint in ("pricing", "status"):
            response = requests.get(f"{_ORIGIN}/api/{endpoint}", timeout=30)
            response.raise_for_status()
            body = response.json()
            if not isinstance(body, dict) or body.get("success") is not True:
                raise ValueError(f"invalid {endpoint} response")
            responses.append(body)
        pricing, status = responses
        rate = status.get("data", {}).get("usd_exchange_rate")
        if (isinstance(rate, bool) or not isinstance(rate, (int, float))
                or not math.isfinite(rate) or rate <= 0):
            raise ValueError("usd_exchange_rate must be positive and finite")
        rows = pricing.get("data")
        groups = pricing.get("group_model_pricing")
        ratios = pricing.get("group_ratio")
        if (not isinstance(rows, list) or not isinstance(groups, dict)
                or not isinstance(ratios, dict)):
            raise ValueError("pricing fields missing")
        model_ids = set().union(*configured.values())
        models = {}
        rows_by_id: dict[str, dict] = {}
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid model pricing row")
            model_id = row.get("model_name")
            if model_id in model_ids:
                rows_by_id[model_id] = row
                models[model_id] = {
                    field: row.get(field)
                    for field in ("quota_type", "model_price", "enable_groups")
                }
        expressions = {}
        multipliers = {}
        group_model_prices = {}
        group_price_multipliers = {}
        text_ratios = {}
        from character_workflow.lib.tuzi_billing_expr import (
            UnsupportedBillingExpr, compile_expression,
        )

        for group, ids in configured.items():
            group_prices = groups.get(group, {})
            if not isinstance(group_prices, dict):
                raise ValueError("invalid group pricing")
            billing = group_prices.get("billing_expr", {})
            if not isinstance(billing, dict):
                raise ValueError("invalid billing expressions")
            expressions[group] = {
                model_id: expression for model_id, expression in billing.items()
                if model_id in ids
            }
            multipliers[group] = _expression_multipliers(group_prices, ratios, expressions[group])
            gmp, gmp_mult = _group_model_prices(group_prices, ratios, ids, expressions[group])
            group_model_prices[group] = gmp
            group_price_multipliers[group] = gmp_mult
            text_ratios[group] = _text_ratios(group_prices, rows_by_id, ratios, ids)
            for model_id, expression in expressions[group].items():
                try:
                    compile_expression(expression)
                except UnsupportedBillingExpr as error:
                    _log.warning("Tuzi 模型暂未计价：%s/%s：%s", group, model_id, error)
        snapshot = {
            "synced_at": datetime.now(timezone.utc).isoformat(),
            # 这次同步覆盖的分组与模型：之后供应商里多出来的，用它判断要不要补拉。
            "configured": {group: sorted(ids) for group, ids in configured.items()},
            "usd_exchange_rate": rate,
            "group_ratio": {group: ratios[group] for group in configured if group in ratios},
            "billing_expr": expressions,
            "expr_multiplier": multipliers,
            "group_model_price": group_model_prices,
            "group_price_multiplier": group_price_multipliers,
            "text_ratio": text_ratios,
            "models": models,
        }
        atomic_write_json(snapshot_path(), snapshot)
        return snapshot
    except (requests.RequestException, ValueError, TypeError, AttributeError, OSError) as error:
        _log.warning("Tuzi 价格同步失败，保留旧快照：%s", error)
        return load_snapshot()


def _covers(snapshot: dict[str, Any], configured: dict[str, set[str]]) -> bool:
    covered = snapshot.get("configured")
    if not isinstance(covered, dict):
        return False
    return all(ids <= set(covered.get(group) or ()) for group, ids in configured.items())


def sync_if_stale() -> dict[str, Any]:
    """冻结预计费用前调用：供应商里有快照没覆盖的分组或模型就当场同步一次。

    只在 6 小时一轮的全量同步里拉价格时，刚加的模型（如公告里一键加入的 Nano Banana 2.1）、
    刚填的计费分组要等到下一轮才有价，期间出的图都显示未计价。
    """
    global _next_stale_sync_at
    configured = _configured_models()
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
    """供应商保存后在后台补拉，不阻塞保存请求。"""
    def run() -> None:
        try:
            sync_if_stale()
        except Exception:  # noqa: BLE001 —— 价格补拉失败只影响估价
            _log.exception("Tuzi 价格补拉失败")

    threading.Thread(target=run, name="tuzi-price-stale", daemon=True).start()


def start_background_sync() -> None:
    _worker.start(sync, SYNC_INTERVAL_SECONDS, _log, "Tuzi 价格同步失败")
