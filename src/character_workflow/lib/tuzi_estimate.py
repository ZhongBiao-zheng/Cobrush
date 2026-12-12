"""Tuzi estimates use the outbound image model and verified snapshot rules."""
from __future__ import annotations

import math

from character_workflow.lib.callers.openai_image import (
    _image_generation_payload, _normalize_size_for_provider, image_family,
    is_nb3_layer_model, supports_image_quality, tuzi_image_quality, tuzi_outbound_image_model,
)
from character_workflow.lib.image_size_catalog import (
    image_size_options, is_nano_image_size_model,
)
from character_workflow.lib.tuzi_billing_expr import UnsupportedBillingExpr, evaluate
from character_workflow.lib.tuzi_prices import load_snapshot


def request_fields(*, model_id, provider, base_url, billing_group, n, size, quality,
                   resolution=None, reference_image_count=0):
    family = image_family(model_id)
    size = _normalize_size_for_provider(size, family == "seedream", model_id)
    if is_nano_image_size_model(model_id) and size in image_size_options(
        provider or "custom", base_url, model_id,
    )["ratios"]:
        size = str(size).replace(":", "x")
    outbound_quality = quality if supports_image_quality(model_id) and quality in {
        "low", "medium", "high", "xhigh", "max", "auto",
    } else None
    if family == "nano-banana":
        outbound_quality = tuzi_image_quality(model_id, outbound_quality)
    # Reference contents are never needed for supported pricing probes. Only the
    # actual single-string / multi-image-array shape is represented here.
    refs = ["reference"] * reference_image_count
    payload = _image_generation_payload(
        model=tuzi_outbound_image_model(model_id), prompt="", size=size, n=n,
        quality=outbound_quality, image=refs[0] if len(refs) == 1 else refs or None,
        seedream=family == "seedream", seedream_png=False,
    )
    if is_nb3_layer_model(model_id) and resolution:
        payload["generationConfig"] = {"imageConfig": {"imageSize": str(resolution).strip().upper()}}
        if not quality:
            payload.pop("quality", None)
    return payload


_ALLOWED_PROTOCOLS = {None, "openai", "ark", "gemini-generate-content"}
_MIDJOURNEY_PROTOCOLS = _ALLOWED_PROTOCOLS | {"midjourney", "midjourney-v1"}


def _fixed_price_amount(snapshot: dict, group: str, model: str, pricing: dict) -> float | None:
    group_price = snapshot.get("group_model_price", {}).get(group, {}).get(model)
    if (isinstance(group_price, (int, float)) and not isinstance(group_price, bool)
            and math.isfinite(group_price) and group_price > 0):
        mult = snapshot.get("group_price_multiplier", {}).get(group, {}).get(model, 1)
        return group_price * mult
    amount = pricing.get("model_price")
    ratio = snapshot.get("group_ratio", {}).get(group)
    if pricing.get("quota_type") != 0 or any(
        isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0
        for value in (amount, ratio)
    ):
        return None
    return amount * ratio


def is_approximate(*, model_id, billing_group, protocol=None) -> bool:
    """Midjourney 无计费表达式时按 Tuzi 按次模型价作参考估算（标 ≈）；有表达式时切回精确价。"""
    if image_family(model_id) != "midjourney":
        return False
    group = (billing_group or "").strip()
    if not group or protocol not in _MIDJOURNEY_PROTOCOLS:
        return False
    snapshot = load_snapshot()
    rate = snapshot.get("usd_exchange_rate")
    if isinstance(rate, bool) or not isinstance(rate, (int, float)) or rate <= 0:
        return False
    model = tuzi_outbound_image_model(model_id)
    pricing = snapshot.get("models", {}).get(model, {})
    if group not in pricing.get("enable_groups", []):
        return False
    if snapshot.get("billing_expr", {}).get(group, {}).get(model) is not None:
        return False
    return _fixed_price_amount(snapshot, group, model, pricing) is not None


def estimate(*, model_id, provider, base_url, billing_group, protocol, n, size, quality,
             resolution=None, reference_image_count=0, layer_decomposition=False, output_format=None):
    group = (billing_group or "").strip()
    allowed = _MIDJOURNEY_PROTOCOLS if image_family(model_id) == "midjourney" else _ALLOWED_PROTOCOLS
    if not group or protocol not in allowed or layer_decomposition:
        return None
    snapshot = load_snapshot()
    try:
        rate = snapshot.get("usd_exchange_rate")
        if isinstance(rate, bool) or not isinstance(rate, (int, float)) or rate <= 0:
            return None
        # GIF 每份独立发一次 chat 请求。按单份求价再乘请求数，避免固定价漏乘、
        # 也避免 output_image_count 表达式重复计数。静图保留原来的批量计价。
        requests = 1
        if output_format == "gif":
            requests, n = max(1, int(n or 1)), 1
            size = quality = resolution = None
        params = request_fields(
            model_id=model_id, provider=provider, base_url=base_url, billing_group=group,
            n=n, size=size, quality=quality, resolution=resolution,
            reference_image_count=reference_image_count,
        )
        model = params["model"]
        pricing = snapshot.get("models", {}).get(model, {})
        if group not in pricing.get("enable_groups", []):
            return None
        expression = snapshot.get("billing_expr", {}).get(group, {}).get(model)
        if expression is not None:
            amount, _tier = evaluate(expression, params=params, variables={
                "output_image_count": n, "input_image_count": reference_image_count,
            })
            amount *= snapshot.get("expr_multiplier", {}).get(group, {}).get(model, 1)
            # Tuzi 按请求扣费（2026-10-25 账单：每次 generations 请求 quantity=1、与张数无关），
            # Nano Banana 一次只回 1 张，caller 补足循环按张再请求：出 n 张 = n 次扣费。
            if image_family(model_id) == "nano-banana" and "output_image_count" not in expression:
                amount *= max(1, int(n or 1))
        else:
            amount = _fixed_price_amount(snapshot, group, model, pricing)
            if amount is None:
                return None
        result = amount * rate * requests
        return math.floor(result * 1_000_000 + 0.5) / 1_000_000 if math.isfinite(result) else None
    except (UnsupportedBillingExpr, ValueError, TypeError, AttributeError, OverflowError):
        return None


# new-api 的额度单位：500000 = 1 美元；倍率 1 = 每百万 token 2 美元。
_QUOTA_PER_USD = 500_000


def _text_factor(entry: dict) -> float | None:
    """账单里乘在 model_ratio 上的倍率；没对过账的组合返回 None。"""
    def ratio(name):
        value = entry.get(name)
        if value is None or value == 1:
            return 1.0
        return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0 else None

    effective, multiplier = ratio("effective_group_ratio"), ratio("model_multiplier")
    if effective is None or multiplier is None:
        return None
    source = entry.get("pricing_source")
    if source == "group_multiplier":
        return multiplier if effective == 1 else None
    if source in ("group_override", "global_fallback"):
        return effective if multiplier == 1 else None
    return None


def text_cost_cny(*, billing_group, model_id, input_tokens, output_tokens, cached_tokens=0):
    """按 token 计费的文本模型；只认付费小测逐位核对过的情形，其余返回 None（未计价）。

    账单公式：quota = (输入 - 缓存命中 + 缓存命中 × cache_ratio + 输出 × completion_ratio)
    × model_ratio × 倍率；再按 500000 quota = 1 美元、乘 usd_exchange_rate 换成人民币。
    倍率（账单日志里记作 group_ratio）：
    - 2026-11-18 核对：用户分组倍率 1、没有生效分组倍率与模型乘数（group_override、global_fallback）→ 1。
    - 2026-11-30 核对：global_fallback 带生效分组（deepseek-v4-flash →「官方优惠」×7，26+2 token 扣 16）
      → 乘生效分组倍率；group_multiplier 带模型乘数（deepseek-chat ×5，25+53 token 扣 593）→ 乘模型乘数。
    两者同时出现、用户分组倍率不为 1 的没对过账，先不计价。缓存命中的折扣没有实测。
    """
    group = (billing_group or "").strip()
    if not group:
        return None
    snapshot = load_snapshot()
    rate = snapshot.get("usd_exchange_rate")
    if isinstance(rate, bool) or not isinstance(rate, (int, float)) or rate <= 0:
        return None
    if group not in snapshot.get("models", {}).get(model_id, {}).get("enable_groups", []):
        return None
    entry = snapshot.get("text_ratio", {}).get(group, {}).get(model_id)
    if not isinstance(entry, dict) or snapshot.get("group_ratio", {}).get(group) != 1:
        return None
    factor = _text_factor(entry)
    if factor is None:
        return None
    ratio, completion = entry.get("model_ratio"), entry.get("completion_ratio")
    cache = entry.get("cache_ratio")
    if not isinstance(ratio, (int, float)) or not isinstance(completion, (int, float)):
        return None
    cached = min(max(0, cached_tokens or 0), input_tokens)
    weighted = (input_tokens - cached + cached * (cache if isinstance(cache, (int, float)) else 1)
                + output_tokens * completion)
    # 账单的 quota 是整数（31.1 记 31）。
    result = math.floor(weighted * ratio * factor + 0.5) / _QUOTA_PER_USD * rate
    return math.floor(result * 1_000_000 + 0.5) / 1_000_000 if math.isfinite(result) else None
