"""Synchronous CNY estimates, kept in parity with web/lib/generationCost.ts.

Unknown channels/models remain unpriced. Prices are packaged resources shared
with the frontend; never infer a price from a similarly named model.
"""
from __future__ import annotations

import json
import math
import re
from importlib.resources import files
from typing import Any, Literal
from urllib.parse import urlsplit

from typing_extensions import NotRequired, TypedDict

_PRICES = json.loads(
    files("character_workflow").joinpath("data/generation_prices.json").read_text(encoding="utf-8")
)

_MODERN_DIMENSIONS = {
    "480p": [(864, 496), (752, 560), (640, 640), (560, 752), (496, 864), (992, 432)],
    "720p": [(1280, 720), (1112, 834), (960, 960), (834, 1112), (720, 1280), (1470, 630)],
    "1080p": [(1920, 1080), (1664, 1248), (1440, 1440), (1248, 1664), (1080, 1920), (2206, 946)],
}
_LEGACY_DIMENSIONS = {
    "480p": [(864, 480), (736, 544), (640, 640), (544, 736), (480, 864), (960, 416)],
    "720p": [(1248, 704), (1120, 832), (960, 960), (832, 1120), (704, 1248), (1504, 640)],
    "1080p": [(1920, 1088), (1664, 1248), (1440, 1440), (1248, 1664), (1088, 1920), (2176, 928)],
}
_RATIOS = ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"]


def _normalize(value: str | None) -> str:
    return re.sub(r"[._]", "-", (value or "").strip().lower())


def _hostname(base_url: str | None) -> str:
    try:
        parsed = urlsplit(base_url or "")
        return (parsed.hostname or "").lower() if parsed.scheme else ""
    except ValueError:
        return ""


def _domain(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def _priced(amount: float) -> float:
    # JS Math.round (positive money), rather than Python's ties-to-even round.
    return math.floor(amount * 1_000_000 + 0.5) / 1_000_000


_TOKENDANCE_AUDIO_MODE = {
    "generate": "generation",
    "generate_video": "reference_video",
    "dub": "dubbing_video",
    "separate": "separate_audio",
}


def ark_audio_cost_cny(*, provider: str | None, base_url: str | None, model_id: str,
                       task: str, duration_ms: int) -> float | None:
    if duration_ms < 0:
        return None
    if _normalize(provider) == "tokendance" or "tokendance" in _hostname(base_url):
        mode = _TOKENDANCE_AUDIO_MODE.get(task)
        if not mode:
            return None
        from character_workflow.lib.tokendance_prices import model_pricing

        items = [item for item in (model_pricing(model_id) or {}).get("items") or []
                 if isinstance(item, dict)]
        for item in items:
            if not str(item.get("id", "")).endswith(":reported_seconds"):
                continue
            for sku in item.get("skus") or []:
                if not isinstance(sku, dict) or sku.get("unit") != "seconds":
                    continue
                specs = sku.get("specs") or {}
                if specs.get("mode") == mode:
                    rate = _rate(sku.get("rate"))
                    return None if rate is None else _priced(rate * duration_ms / 1000)
        return None
    if _normalize(provider) == "evolink" or _domain(_hostname(base_url), "evolink.ai"):
        from character_workflow.lib.evolink_prices import estimate_audio as evolink_audio

        return evolink_audio(model_id=model_id, duration_ms=duration_ms)
    official = (_hostname(base_url) == "ark.cn-beijing.volces.com" if (base_url or "").strip()
                else provider == "seedream")
    rates = _PRICES["ARK_SEED_AUDIO_YUAN_PER_MINUTE"].get(re.sub(r"-\d{6}$", "", model_id), {})
    if not official or task not in rates:
        return None
    return _priced(rates[task] * duration_ms / 60000)


def _pixels(size: str | None) -> tuple[int, int] | None:
    match = re.fullmatch(r"([0-9]+)x([0-9]+)", (size or "").strip())
    return (int(match[1]), int(match[2])) if match else None




def _ark_seedream_rate(entry: Any, size: str | None) -> float | None:
    """火山直连 Seedream 单价：数字为单一价；`[[像素上限, 单价], ...]` 按输出总像素选档（上限含）。"""
    if not isinstance(entry, list):
        return entry
    pixels = _pixels(size)
    if pixels is None:
        return None
    total = pixels[0] * pixels[1]
    return next((rate for upper, rate in entry if total <= upper), None)


def _rate(value: Any) -> float | None:
    try:
        rate = float(value)
    except (TypeError, ValueError):
        return None
    return rate if math.isfinite(rate) and rate >= 0 else None


def _pricing_item(items: list[dict], suffixes: tuple[str, ...]) -> dict | None:
    return next((item for item in items if str(item.get("id", "")).endswith(suffixes)), None)


def _plan_rate(item: dict | None, dimensions: tuple[int, int] | None) -> float | None:
    """按张计价项的单价；带 `range` 的按输出千像素分段。不知道尺寸时只有各档同价才能定价。"""
    plans = [plan for plan in (item or {}).get("plans") or []
             if isinstance(plan, dict) and plan.get("unit") == "images"]
    kpixels = dimensions[0] * dimensions[1] / 1000 if dimensions else None

    def fits(plan: dict) -> bool:
        bounds = plan.get("range")
        if not isinstance(bounds, dict) or kpixels is None:
            return True
        return (float(bounds.get("lower", 0)) <= kpixels
                and ("upper" not in bounds or kpixels < float(bounds["upper"])))

    rates = {_rate(plan.get("rate")) for plan in plans if fits(plan)}
    return rates.pop() if len(rates) == 1 and None not in rates else None


def gemini_image_cost_cny(model_id: str, resolution: str, image_count: int) -> float | None:
    rate = _PRICES["GEMINI_IMAGE_USD"].get(model_id.removeprefix("models/"), {}).get(resolution)
    return None if rate is None else _priced(rate * image_count * _PRICES["GENERATION_USD_TO_CNY"])


def layer_decomposition_cost_cny(provider: str | None, model_id: str, result: dict) -> float | None:
    """图层拆分完成后按厂商回传结算：每层按其输出尺寸计一张生成图，另加输入图费用。

    拆分前不知道层数，只能事后算。目前只有 TokenDance 有可核对的价格快照，其他渠道返回 None。
    """
    if _normalize(provider) != "tokendance":
        return None
    from character_workflow.lib.tokendance_prices import model_pricing

    items = [item for item in (model_pricing(model_id) or {}).get("items") or []
             if isinstance(item, dict)]
    outputs = result.get("outputs") or []
    usage = result.get("usage") or {}
    if not outputs or usage.get("generated_images") not in (None, len(outputs)):
        return None
    generated = _pricing_item(items, ("generated_images", ":images"))
    total = 0.0
    for output in outputs:
        rate = _plan_rate(generated, _pixels(output.get("size")))
        if rate is None or _pixels(output.get("size")) is None:
            return None
        total += rate
    inputs = usage.get("input_images") or 0
    if inputs:
        rate = _plan_rate(_pricing_item(items, ("input_images",)), None)
        if rate is None:
            return None
        total += rate * inputs
    return _priced(total)


def _tokendance(*, kind, model_id, n, size, duration, resolution, ratio, has_reference_video,
                generate_audio=False):
    """按 TokenDance 价格快照估价：图片按张（可按输出千像素分段），视频按输出 token 或按秒。"""
    from character_workflow.lib.tokendance_prices import model_pricing

    pricing = model_pricing(model_id)
    items = [item for item in (pricing or {}).get("items") or [] if isinstance(item, dict)]
    if kind == "image":
        rate = _plan_rate(_pricing_item(items, ("generated_images", ":images")), _pixels(size))
        return None if rate is None else _priced(rate * n)
    if duration is None or not math.isfinite(duration) or duration <= 0:
        return None
    res = (resolution or "").strip().lower()
    video = "true" if has_reference_video else "false"
    # 可灵 / HappyWan 按「输入视频秒 + 输出秒」两段计费：带参考视频时拿不到输入时长，不估。
    if has_reference_video and any(
        str(item.get("id", "")).endswith((":video_input_seconds", ":input_video_seconds"))
        for item in items
    ):
        return None
    feature = "video_reference" if has_reference_video else (
        "sound" if generate_audio else "silent")
    candidates = []
    for item in items:
        item_id = str(item.get("id", ""))
        # 输入视频计费与动作控制是另外的计费项，不是这次生成的单价。
        if item_id.endswith((":video_input_seconds", ":input_video_seconds")) or "motion-control" in item_id:
            continue
        for sku in item.get("skus") or []:
            specs = sku.get("specs") or {} if isinstance(sku, dict) else {}
            sku_res = str(specs.get("resolution", "*")).lower()
            if sku_res not in ("*", res) or specs.get("has_video", video) != video:
                continue
            if specs.get("feature", feature) != feature:
                continue
            candidates.append(((sku_res != "*") + ("feature" in specs), sku))
    if not candidates:
        return None
    sku = max(candidates, key=lambda pair: pair[0])[1]  # 指定分辨率 / 特性的价格优先于通配
    rate = _rate(sku.get("rate"))
    if rate is None:
        return None
    if sku.get("unit") == "seconds":
        return _priced(rate * duration * n)
    if sku.get("unit") == "millionTokens":
        aspect = (ratio or "").strip()
        if res not in _MODERN_DIMENSIONS or aspect not in _RATIOS:
            return None
        width, height = _MODERN_DIMENSIONS[res][_RATIOS.index(aspect)]
        return _priced(duration * width * height * 24 / 1024 * rate * n / 1_000_000)
    return None


def _tokendance_character_rate(model_id: str) -> float | None:
    """TokenDance 语音的「元 / 千字」单价：同步接口的按字符计费项；流式与音色复刻不算。"""
    from character_workflow.lib.tokendance_prices import model_pricing

    items = [item for item in (model_pricing(model_id) or {}).get("items") or []
             if isinstance(item, dict)]
    rates = {
        _rate(plan.get("rate"))
        for item in items
        if str(item.get("id", "")).endswith(":characters")
        and "_ws:" not in str(item.get("id", "")) and "voice_clone" not in str(item.get("id", ""))
        for plan in item.get("plans") or []
        if isinstance(plan, dict) and plan.get("unit") == "kCharacters"
    }
    return rates.pop() if len(rates) == 1 and None not in rates else None


def speech_cost_cny(*, provider: str | None, model_id: str, characters: int) -> float | None:
    """按字符计费的语音：预估用朗读文本字数，实付用上游回报的计费字数。只认有价格快照的渠道。"""
    if _normalize(provider) != "tokendance" or characters < 0:
        return None
    rate = _tokendance_character_rate(model_id)
    return None if rate is None else _priced(rate * characters / 1000)


def music_cost_cny(*, provider: str | None, model_id: str, songs: int) -> float | None:
    """按首计费的音乐（TokenDance `songs`）：预估按请求首数，实付按成功下载的首数。"""
    if _normalize(provider) != "tokendance" or songs < 0:
        return None
    from character_workflow.lib.tokendance_prices import model_pricing

    items = [item for item in (model_pricing(model_id) or {}).get("items") or []
             if isinstance(item, dict)]
    rates = {
        _rate(plan.get("rate"))
        for item in items
        if str(item.get("id", "")).endswith(":song:songs")
        for plan in item.get("plans") or []
        if isinstance(plan, dict) and plan.get("unit") == "songs"
    }
    rate = rates.pop() if len(rates) == 1 and None not in rates else None
    return None if rate is None else _priced(rate * songs)


def estimate_cost_cny(
    *, kind: str, provider: str | None = None, base_url: str | None = None,
    billing_group: str | None = None, model_id: str | None = None,
    protocol: str | None = None, n: float | None = 1, size: str | None = None,
    size_mode: str | None = None, quality: str | None = None, duration: float | None = None,
    resolution: str | None = None, ratio: str | None = None, generate_audio: bool = False,
    has_reference_video: bool = False, image_edit: bool = False,
    reference_image_count: int = 0, layer_decomposition: bool = False, output_format: str | None = None,
    text_length: int | None = None,
) -> float | None:
    """Estimate one generation request; None means no verified price."""
    if provider in {"jimeng_cli", "pippit_cli"} or not model_id:
        return None
    if kind == "audio":
        from character_workflow.lib.audio_caps import AUDIO_CAPS

        caps = AUDIO_CAPS.get(protocol or "")
        if caps is not None and caps.price_unit == "minute":
            return None
        if caps is not None and caps.family == "music":
            songs = max(1, min(caps.max_count, math.floor(n))) if n is not None and math.isfinite(n) else 1
            return music_cost_cny(provider=provider, model_id=model_id, songs=songs)
        return None if text_length is None else speech_cost_cny(
            provider=provider, model_id=model_id, characters=text_length)
    if provider == "comfyui":
        return 0.0 if kind == "image" else None
    if provider == "chatgpt":
        return 0.0 if kind == "text" or (kind == "image" and model_id == "gpt-image-2") else None
    count = max(1, math.floor(n)) if n is not None and math.isfinite(n) else 1
    model = _normalize(model_id)
    host = _hostname(base_url)
    proto = _normalize(protocol)
    p = _PRICES
    if host == "api.x.ai":
        if kind == "image" and proto == "xai-image":
            rate = p["XAI_IMAGE_USD"].get(model_id)
            units = 2 if image_edit or reference_image_count > 0 else 1
            return None if rate is None else _priced(rate * units * count * p["GENERATION_USD_TO_CNY"])
        if kind == "video" and proto == "xai-video":
            rate = p["XAI_VIDEO_USD_PER_SECOND"].get(model_id)
            seconds = 8 if duration is None else duration
            return None if rate is None or not 1 <= seconds <= 15 else _priced(
                rate * seconds * count * p["GENERATION_USD_TO_CNY"])
    if host == "apihub.agnes-ai.com" and proto == f"agnes-{kind}" and model_id.startswith(f"agnes-{kind}-"):
        if model_id in p["AGNES_TRIAL_USD"]:
            return p["AGNES_TRIAL_USD"][model_id]
        if kind == "video" and model_id == "agnes-video-2.5":
            rate = p["AGNES_VIDEO_25_USD_PER_SECOND"].get((resolution or "720P").upper())
            seconds = 5 if duration is None else duration
            return None if rate is None or not 4 <= seconds <= 12 else _priced(
                rate * seconds * count * p["GENERATION_USD_TO_CNY"])
    if proto in {"modelscope-image", "modelscope-video"}:
        return None
    if host == "generativelanguage.googleapis.com":
        bare = model_id.removeprefix("models/")
        if kind == "image" and (proto == "gemini-interactions" or (not proto and bare in p["GEMINI_IMAGE_USD"])):
            return None if layer_decomposition else gemini_image_cost_cny(bare, resolution or "1K", count)
        if kind == "video" and (proto == "gemini-omni" or not proto) and bare == "gemini-omni-1.2-flash":
            rate = p["GEMINI_OMNI_1_2_USD_PER_SECOND"].get((resolution or "720p").lower())
            seconds = 10 if duration is None else duration
            return None if rate is None or seconds <= 0 else _priced(rate * seconds * count * p["GENERATION_USD_TO_CNY"])
    ark = host == "ark.cn-beijing.volces.com" if (base_url or "").strip() else (
        _normalize(provider) in ("seedream", "seedance", "volces", "volcengine-video")
    )
    if kind == "image":
        from character_workflow.lib.smart_upscale import SMART_UPSCALE_HOST, is_smart_upscale_model

        if is_smart_upscale_model(model_id):
            # 即梦智能超清：按次计费、4K / 8K 同价，只认官方 API Key 入口。
            if host != SMART_UPSCALE_HOST:
                return None
            return _priced(p["JIMENG_SMART_UPSCALE_YUAN_PER_IMAGE"] * count)
        if provider == "evolink" or _domain(host, "evolink.ai"):
            if (host and not _domain(host, "evolink.ai")) or layer_decomposition:
                return None
            if provider == "evolink" and model_id == "mj-v8.2" and (not proto or proto == "evolink"):
                route = "imageEdit" if image_edit else "generation"
                return _priced(p["EVOLINK_MIDJOURNEY_USD_PER_REQUEST"][route]
                               * p["GENERATION_USD_TO_CNY"])
            from character_workflow.lib.evolink_prices import estimate_image as evolink_image

            return evolink_image(
                model_id=model_id, n=count, resolution=resolution, quality=quality,
                size=size, reference_image_count=reference_image_count,
            )
        if provider == "openrouter" or _domain(host, "openrouter.ai"):
            if layer_decomposition:
                return None
            from character_workflow.lib.openrouter_prices import estimate_image as openrouter_image

            return openrouter_image(
                model_id=model_id, n=count, size=size, resolution=resolution, quality=quality,
                reference_image_count=reference_image_count,
            )
        if _domain(host, "tu-zi.com"):
            from character_workflow.lib.tuzi_estimate import estimate

            return estimate(model_id=model_id, provider=provider, base_url=base_url,
                            billing_group=billing_group, protocol=protocol, n=count,
                            size=size, quality=quality, resolution=resolution,
                            output_format=output_format,
                            reference_image_count=reference_image_count,
                            layer_decomposition=layer_decomposition)
        if _domain(host, "seedance.nz"):
            if layer_decomposition:
                return None
            from character_workflow.lib.zhenzhen_prices import estimate_image as zhenzhen_image

            return zhenzhen_image(model_id=model_id, n=count, size=size, resolution=resolution)
        if _domain(host, "openai-hk.com") and proto in ("", "openai", "gemini-generate-content"):
            from character_workflow.lib.openai_hk_prices import estimate

            return None if layer_decomposition else estimate(
                model_id=model_id, n=count, billing_group=billing_group,
            )
        elif _normalize(provider) == "tokendance":
            return _tokendance(kind=kind, model_id=model_id, n=count, size=size, duration=duration,
                               resolution=resolution, ratio=ratio,
                               has_reference_video=has_reference_video)
        elif ark and proto in ("", "ark"):
            rate = _ark_seedream_rate(p["ARK_SEEDREAM_YUAN_PER_IMAGE"].get(model), size)
        else:
            return None
        return None if rate is None else _priced(rate * count)
    if kind != "video" or duration is None or not math.isfinite(duration) or duration <= 0:
        return None
    res = _normalize(resolution)
    if _normalize(provider) == "tokendance":
        return _tokendance(kind=kind, model_id=model_id, n=count, size=size, duration=duration,
                           resolution=resolution, ratio=ratio,
                           has_reference_video=has_reference_video,
                           generate_audio=generate_audio)
    if provider == "evolink" or _domain(host, "evolink.ai"):
        from character_workflow.lib.evolink_prices import estimate_video as evolink_video

        return evolink_video(
            model_id=model_id, n=count, duration=duration, resolution=resolution,
            generate_audio=generate_audio, has_reference_video=has_reference_video,
        )
    if provider == "openrouter" or _domain(host, "openrouter.ai"):
        from character_workflow.lib.openrouter_prices import estimate_video as openrouter_video

        return openrouter_video(
            model_id=model_id, n=count, duration=duration, resolution=resolution, ratio=ratio,
            generate_audio=generate_audio, has_reference_video=has_reference_video,
        )
    if _domain(host, "seedance.nz"):
        from character_workflow.lib.zhenzhen_prices import estimate_video as zhenzhen_video

        return zhenzhen_video(
            model_id=model_id, n=count, duration=duration, resolution=resolution,
            generate_audio=generate_audio,
        )
    if ark and proto in ("", "seedance"):
        if has_reference_video:
            return None
        aspect = (ratio or "").strip()
        table = _LEGACY_DIMENSIONS if model == "doubao-seedance-1-0-pro-250528" else (
            _MODERN_DIMENSIONS
        )
        if res not in table or aspect not in _RATIOS:
            return None
        width, height = table[res][_RATIOS.index(aspect)]
        rate = p["ARK_SEEDANCE_YUAN_PER_MILLION_TOKENS"].get(model)
        if model == "doubao-seedance-2-0-260128":
            rate = rate["1080p" if res == "1080p" else "standard"]
        elif model == "doubao-seedance-1-5-pro-260428":
            rate = rate["audio" if generate_audio else "silent"]
        if rate is None:
            return None
        return _priced(duration * width * height * 24 / 1024 * rate * count / 1_000_000)
    if host == "dashscope.aliyuncs.com" and proto in ("", "dashscope"):
        for version in ("1-0", "1-1"):
            if model in {f"happyhorse-{version}-{mode}" for mode in ("t2v", "i2v", "r2v")}:
                rate = p[f"HAPPYHORSE_{version.replace('-', '_')}_YUAN_PER_SECOND"].get(res)
                return None if rate is None else _priced(rate * duration * count)
    return None


def _token_tier_fits(plan: dict, prompt_tokens: int) -> bool:
    bounds = plan.get("range")
    if bounds is None:
        return True
    if not isinstance(bounds, dict) or bounds.get("unit") != "kTokens" or not str(
            bounds.get("item", "")).endswith("prompt_tokens"):
        return False
    ktokens = prompt_tokens / 1000
    return (float(bounds.get("lower", 0)) <= ktokens
            and ("upper" not in bounds or ktokens < float(bounds["upper"])))


def _tokendance_text(model_id: str, input_tokens: int, output_tokens: int,
                     cached_tokens: int, cache_write_tokens: int) -> float | None:
    """TokenDance 公开价：元 / 百万 token，按本次 prompt 长度分档（2026-11-18 付费小测逐位对上）。"""
    from character_workflow.lib.tokendance_prices import model_pricing

    items = (model_pricing(model_id) or {}).get("items") or []

    def rate(name: str) -> float | None:
        item = next((entry for entry in items if isinstance(entry, dict)
                     and entry.get("id") == f"openai:chat-completions:{name}"), None)
        rates = {_rate(plan.get("rate")) for plan in (item or {}).get("plans") or []
                 if isinstance(plan, dict) and plan.get("unit") == "millionTokens"
                 and _token_tier_fits(plan, input_tokens)}
        return rates.pop() if len(rates) == 1 and None not in rates else None

    cached = min(max(0, cached_tokens), input_tokens)
    input_rate, output_rate = rate("input_tokens"), rate("completion_tokens")
    cached_rate = rate("cached_tokens") if cached else 0
    if input_rate is None or output_rate is None or cached_rate is None:
        return None
    write_rate = rate("cache_write_tokens") if cache_write_tokens else None
    # Input totals already include cache writes. Using the input rate when no write rate
    # is published underestimates Anthropic cache creation; do not add those tokens twice.
    write_delta = cache_write_tokens * (write_rate - input_rate) if write_rate is not None else 0
    return _priced(((input_tokens - cached) * input_rate + cached * cached_rate + write_delta
                    + output_tokens * output_rate) / 1_000_000)


def estimate_text_cost_cny(
    model_id: str, input_tokens: int, output_tokens: int, *, key: Any = None,
    cached_tokens: int = 0, cache_write_tokens: int = 0, manual: bool = True,
) -> float | None:
    """文本按 token 估价；None 表示未计价。

    传了 key 时按供应商的同步价：Tuzi、TokenDance 已用付费小测核对；OpenAI-HK 用控制台账单核对，
    只认 default 分组。其余渠道只认打包价格表里的精确模型 ID（目前为空）。
    拿不到同步价时，用主机手设的输入 / 输出单价（`ModelSpec.input_cny_per_m` / `output_cny_per_m`，
    元 / 百万 token，两个都填才生效）；同步价优先。网关受理、结算与本机花费显示都经过这里。
    """
    from character_workflow.lib.ollama import is_local_key
    if getattr(key, "provider", None) in {"agy_cli", "chatgpt", "workbuddy"} or is_local_key(key):
        return 0.0
    cache_write_tokens = min(max(0, cache_write_tokens), max(0, input_tokens - max(0, cached_tokens)))
    synced = _synced_text_cost(model_id, input_tokens, output_tokens, key=key,
                               cached_tokens=cached_tokens, cache_write_tokens=cache_write_tokens)
    if synced is not None or not manual or key is None:
        return synced
    spec = next((item for item in getattr(key, "models", None) or [] if item.id == model_id), None)
    rate_in = getattr(spec, "input_cny_per_m", None)
    rate_out = getattr(spec, "output_cny_per_m", None)
    if rate_in is None or rate_out is None:
        return None
    return _priced((input_tokens * rate_in + output_tokens * rate_out) / 1_000_000)


def _rate_table_text_cost(rate: dict, input_tokens: int, output_tokens: int,
                          cached_tokens: int, cache_write_tokens: int,
                          *, multiplier: float = 1.0) -> float:
    cached = min(max(0, cached_tokens), input_tokens)
    write = min(max(0, cache_write_tokens), max(0, input_tokens - cached))
    in_rate = float(rate["input"])
    out_rate = float(rate["output"])
    read_rate = float(rate.get("cache_read", in_rate))
    write_rate = float(rate.get("cache_write", in_rate))
    normal_in = max(0, input_tokens - cached - write)
    total = (normal_in * in_rate + cached * read_rate + write * write_rate
             + output_tokens * out_rate) / 1_000_000
    return _priced(total * multiplier)


def _official_text_cost(model_id: str, input_tokens: int, output_tokens: int, *,
                        key: Any, cached_tokens: int, cache_write_tokens: int) -> float | None:
    if key is None or input_tokens < 0 or output_tokens < 0:
        return None
    host = _hostname(getattr(key, "base_url", None))
    provider = _normalize(getattr(key, "provider", None))
    usd_to_cny = float(_PRICES["GENERATION_USD_TO_CNY"])

    # 火山方舟直连（支持去掉 6 位日期后缀，并按输入长度分档）
    if host == "ark.cn-beijing.volces.com" or (not host and provider == "seedream"):
        bare = re.sub(r"-\d{6}$", "", model_id.strip().lower())
        entry = (_PRICES.get("ARK_TEXT_YUAN_PER_MILLION_TOKENS") or {}).get(bare)
        if isinstance(entry, list):
            tier = next((row for upper, row in entry if input_tokens <= upper), entry[-1][1] if entry else None)
            if isinstance(tier, dict):
                return _rate_table_text_cost(tier, input_tokens, output_tokens, cached_tokens, cache_write_tokens)
        elif isinstance(entry, dict):
            return _rate_table_text_cost(entry, input_tokens, output_tokens, cached_tokens, cache_write_tokens)

    # Google Gemini 直连（兼容 models/ 前缀）
    if host == "generativelanguage.googleapis.com":
        bare = model_id.strip().removeprefix("models/").lower()
        rate = (_PRICES.get("GEMINI_TEXT_USD_PER_MILLION_TOKENS") or {}).get(bare)
        if isinstance(rate, dict):
            return _rate_table_text_cost(
                rate, input_tokens, output_tokens, cached_tokens, cache_write_tokens,
                multiplier=usd_to_cny,
            )

    # 其余官方直连按域名严格隔离（绝不套用到第三方中转站）
    eff_host = host or ("api.openai.com" if provider == "openai" else "")
    bare = model_id.strip().lower()
    cny_table = (_PRICES.get("OFFICIAL_TEXT_YUAN_PER_MILLION_TOKENS") or {}).get(eff_host)
    if isinstance(cny_table, dict) and isinstance(cny_table.get(bare), dict):
        return _rate_table_text_cost(cny_table[bare], input_tokens, output_tokens, cached_tokens, cache_write_tokens)
    usd_table = (_PRICES.get("OFFICIAL_TEXT_USD_PER_MILLION_TOKENS") or {}).get(eff_host)
    if isinstance(usd_table, dict) and isinstance(usd_table.get(bare), dict):
        return _rate_table_text_cost(
            usd_table[bare], input_tokens, output_tokens, cached_tokens, cache_write_tokens,
            multiplier=usd_to_cny,
        )
    return None


def _synced_text_cost(model_id: str, input_tokens: int, output_tokens: int, *, key: Any,
                      cached_tokens: int, cache_write_tokens: int) -> float | None:
    if key is not None:
        host = _hostname(key.base_url)
        if _domain(host, "tu-zi.com"):
            from character_workflow.lib.tuzi_estimate import text_cost_cny

            return text_cost_cny(billing_group=key.billing_group, model_id=model_id,
                                 input_tokens=input_tokens, output_tokens=output_tokens,
                                 cached_tokens=cached_tokens)
        if key.provider == "tokendance":
            return _tokendance_text(model_id, input_tokens, output_tokens, cached_tokens, cache_write_tokens)
        if _domain(host, "openai-hk.com"):
            from character_workflow.lib.openai_hk_prices import text_cost_cny as hk_text_cost

            return hk_text_cost(model_id=model_id, input_tokens=input_tokens,
                                output_tokens=output_tokens, billing_group=key.billing_group)
        if _domain(host, "seedance.nz"):
            from character_workflow.lib.zhenzhen_prices import text_cost_cny as zz_text_cost

            return zz_text_cost(model_id=model_id, input_tokens=input_tokens,
                                output_tokens=output_tokens, cached_tokens=cached_tokens,
                                cache_write_tokens=cache_write_tokens)
        if key.provider == "evolink" or _domain(host, "evolink.ai"):
            from character_workflow.lib.evolink_prices import text_cost_cny as evo_text_cost

            return evo_text_cost(model_id=model_id, input_tokens=input_tokens,
                                 output_tokens=output_tokens, cached_tokens=cached_tokens)
        if key.provider == "openrouter" or _domain(host, "openrouter.ai"):
            from character_workflow.lib.openrouter_prices import text_cost_cny as or_text_cost

            return or_text_cost(model_id=model_id, input_tokens=input_tokens,
                                output_tokens=output_tokens, cached_tokens=cached_tokens,
                                cache_write_tokens=cache_write_tokens)
        official = _official_text_cost(
            model_id, input_tokens, output_tokens, key=key,
            cached_tokens=cached_tokens, cache_write_tokens=cache_write_tokens,
        )
        if official is not None:
            return official
    rate = _PRICES["text_yuan_per_million_tokens"].get(model_id)
    if rate is None:
        return None
    write_rate = rate.get("cache_write", rate["input"])
    return _priced(((input_tokens - cache_write_tokens) * rate["input"] + cache_write_tokens * write_rate
                    + output_tokens * rate["output"]) / 1_000_000)


AUDIO_UNIT_CHARACTERS = 1000


def with_manual_price(estimate: float | None, model, *, kind: str,
                      duration: float | None = None, n: int = 1) -> float | None:
    """没有同步价时用主机手设价：视频按 `per_second_cny × 时长 × 条数`，其他按 `per_call_cny`（元 / 次）。"""
    if estimate is not None or model is None:
        return estimate
    if kind == "video":
        from character_workflow.lib.video_caps import KLING_DEFAULT_DURATION

        if duration is None and model.protocol == "kling":
            duration = KLING_DEFAULT_DURATION
        if (model.per_second_cny is None or duration is None
                or not math.isfinite(duration) or duration <= 0):
            return None
        return _priced(model.per_second_cny * duration * max(1, n))
    return getattr(model, "per_call_cny", None)


def audio_unit_cost_cny(key, model, *, manual: bool = True) -> float | None:
    """模型菜单与「最便宜」排序用的单价，按协议取每千字、每首或每分钟。"""
    from character_workflow.lib.audio_caps import audio_caps

    caps = audio_caps(key, model)
    if caps is None:
        return with_manual_price(None, model, kind="audio") if manual else None
    common = {"kind": "audio", "provider": key.provider, "base_url": key.base_url,
              "model_id": model.id, "protocol": model.protocol}
    if caps.price_unit == "minute":
        synced = ark_audio_cost_cny(provider=key.provider, base_url=key.base_url, model_id=model.id,
                                    task="generate", duration_ms=60000)
    elif caps.family == "music":
        synced = estimate_cost_cny(**common, n=1)
    else:
        synced = estimate_cost_cny(**common, text_length=AUDIO_UNIT_CHARACTERS)
    return with_manual_price(synced, model, kind="audio") if manual else synced


_VIDEO_RESOLUTIONS = ("480p", "720p", "768p", "1080p", "2k", "4k")
# 文本按 1000 / 1000 token 估一次。
_TEXT_PROBE_TOKENS = 1000


def _image_probe_variants(key, model) -> list[dict]:
    # 用代表性默认比例探测，避免按像素分段计价的模型（如 Seedream 5.0 Pro / 5.5）因缺尺寸被误标未计价；
    # 图层拆分因输出层数不定本就不做事前估价，不纳入「模型是否已计价」判定。
    base = {"size_mode": "ratio", "ratio": "1:1"}
    variants: list[dict] = [dict(base), {**base, "reference_images": ["probe.png"]}]
    if key.provider != "chatgpt":
        variants.append({**base, "image_edit": {"mode": "inpaint"}, "reference_images": ["probe.png"]})
    return variants


class ResolutionRate(TypedDict):
    resolution: str
    silent: float | None
    sound: float | None


class VideoRate(TypedDict):
    default_resolution: str
    per_second: float
    per_second_sound: bool
    by_resolution: list[ResolutionRate]
    source: Literal["manual", "synced"]
    approximate: NotRequired[bool]


def _is_synced_price_approximate(channel, member, *, kind: str) -> bool:
    host = _hostname(getattr(channel, "base_url", None))
    provider = _normalize(getattr(channel, "provider", None))
    if kind == "image":
        if _domain(host, "tu-zi.com"):
            from character_workflow.lib.tuzi_estimate import is_approximate as tuzi_approx

            return tuzi_approx(
                model_id=member.id, billing_group=getattr(channel, "billing_group", None),
                protocol=getattr(member, "protocol", None),
            )
        if provider == "openrouter" or _domain(host, "openrouter.ai"):
            from character_workflow.lib.openrouter_prices import is_approximate_image

            return is_approximate_image(member.id)
        if provider == "evolink" or _domain(host, "evolink.ai"):
            if host and not _domain(host, "evolink.ai"):
                return False
            from character_workflow.lib.evolink_prices import is_approximate_image as evolink_approx

            return evolink_approx(member.id)
        return False
    if kind == "video":
        if provider == "openrouter" or _domain(host, "openrouter.ai"):
            from character_workflow.lib.openrouter_prices import is_approximate_video

            return is_approximate_video(member.id)
    return False


def is_price_approximate(key, model) -> bool:
    """该模型当前展示/预估的价是否来自参考估算（标 ≈）；用户手填修正或上游转精确价后返回 False。"""
    from character_workflow.lib.keys import model_modality, size_channel

    if model.uses_retired_interface or key.provider in {"atelier", "jimeng_cli", "pippit_cli"}:
        return False
    modality = model_modality(model, key)
    if modality == "video" and getattr(model, "per_second_cny", None) is not None:
        return False
    if modality in ("image", "audio") and getattr(model, "per_call_cny", None) is not None:
        return False
    if modality == "text" and (
        getattr(model, "input_cny_per_m", None) is not None
        and getattr(model, "output_cny_per_m", None) is not None
    ):
        return False
    channel, member = size_channel(key, model)
    return _is_synced_price_approximate(channel, member, kind=modality)


def video_rate(key, model) -> VideoRate | None:
    from character_workflow.lib.keys import model_modality, size_channel

    if model.uses_retired_interface or model_modality(model, key) != "video":
        return None
    channel, member = size_channel(key, model)
    approx = _is_synced_price_approximate(channel, member, kind="video")
    if approx and model.per_second_cny is not None:
        return {"default_resolution": "720p", "per_second": model.per_second_cny,
                "per_second_sound": False, "source": "manual", "by_resolution": [
                    {"resolution": "720p", "silent": model.per_second_cny, "sound": None}]}
    rows: list[ResolutionRate] = []
    for resolution in _VIDEO_RESOLUTIONS:
        silent, sound = (estimate_cost_cny(
            kind="video", provider=channel.provider, base_url=channel.base_url,
            billing_group=channel.billing_group, model_id=member.id, protocol=member.protocol,
            ratio="16:9", duration=1, n=1, resolution=resolution, generate_audio=audio,
        ) for audio in (False, True))
        if silent is not None or sound is not None:
            rows.append({"resolution": resolution, "silent": silent, "sound": sound})
    if not rows:
        if model.per_second_cny is None:
            return None
        return {"default_resolution": "720p", "per_second": model.per_second_cny,
                "per_second_sound": False, "source": "manual", "by_resolution": [
                    {"resolution": "720p", "silent": model.per_second_cny, "sound": None}]}
    default = next((row for row in rows if row["resolution"] == "720p"), rows[0])
    sound_only = default["silent"] is None
    price = default["sound"] if sound_only else default["silent"]
    assert price is not None
    result: VideoRate = {"default_resolution": default["resolution"], "per_second_sound": sound_only,
                         "per_second": price, "by_resolution": rows, "source": "synced"}
    if approx:
        result["approximate"] = True
    return result


def has_no_synced_price(key, model) -> bool | None:
    """视频按可展示的每秒价格判断；其他模态按代表性参数判断同步价。"""
    from character_workflow.lib.keys import model_modality

    modality = model_modality(model, key)
    # 局域网 Atelier 供应商的价格在主机那边，即梦/小云雀 CLI 按积分实时报价，不给人民币未计价标记。
    if key.provider in {"atelier", "jimeng_cli", "pippit_cli"} or modality not in ("image", "video", "audio", "text"):
        return None
    if modality == "video":
        return video_rate(key, model) is None
    if modality == "audio":
        return audio_unit_cost_cny(key, model, manual=False) is None
    if modality == "text":
        return estimate_text_cost_cny(model.id, _TEXT_PROBE_TOKENS, _TEXT_PROBE_TOKENS, key=key,
                                      manual=False) is None
    return any(estimate_submission(key, model.id, modality, params, manual=False) is None
               for params in _image_probe_variants(key, model))


def estimate_submission(key, model_id: str, kind: str, params: dict, *,
                        manual: bool = True) -> float | None:
    """Use the same frozen size intent as submission, without creating a job.

    音频没有文本就没有总价，这里返回单价（见 audio_unit_cost_cny）。
    """
    from character_workflow.lib.image_size import normalize_image_size_params
    from character_workflow.lib.keys import size_channel

    model = next((item for item in key.models if item.id == model_id), None)
    if model is None or model.retired_interface:
        return None
    if kind == "audio":
        return audio_unit_cost_cny(key, model, manual=manual)
    if key.provider in {"jimeng_cli", "pippit_cli"}:
        return None
    priced_model = model
    key, model = size_channel(key, model)
    model_id = model.id
    try:
        values = normalize_image_size_params(key, model_id, params) if kind == "image" else params
    except ValueError:
        return None
    approx = _is_synced_price_approximate(key, model, kind=kind)
    if manual and approx and not values.get("layer_decomposition"):
        override = with_manual_price(None, priced_model, kind=kind,
                                     duration=values.get("duration"), n=values.get("n") or 1)
        if override is not None:
            return override
    synced = estimate_cost_cny(
        kind=kind, provider=key.provider, base_url=key.base_url, billing_group=key.billing_group,
        model_id=model_id, protocol=model.protocol, n=values.get("n") or 1,
        size=values.get("size"), size_mode=values.get("size_mode"), quality=values.get("quality"),
        output_format=values.get("output_format"),
        resolution=values.get("resolution"), duration=values.get("duration"), ratio=values.get("ratio"),
        generate_audio=bool(values.get("generate_audio")),
        has_reference_video=bool(values.get("reference_videos")),
        image_edit=bool(values.get("image_edit")),
        reference_image_count=max(len(values.get("reference_images") or []),
                                  1 if values.get("image_edit") else 0),
        layer_decomposition=bool(values.get("layer_decomposition")),
    )
    return with_manual_price(synced, priced_model, kind=kind, duration=values.get("duration"),
                             n=values.get("n") or 1) if manual else synced
