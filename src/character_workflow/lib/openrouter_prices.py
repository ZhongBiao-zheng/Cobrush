"""OpenRouter（openrouter.ai）公开价格快照，按需同步已配置模型的文本、图片与视频价格。

数据源（全部公开免鉴权）：
- `GET {origin}/api/v1/models`：文本与多模态模型的每 token 美元单价；
- `GET {origin}/api/v1/videos/models`：视频模型的 `pricing_skus` 与 `supported_resolutions`；
- `GET {origin}/api/v1/images/models/{model_id}/endpoints`：仅拉取已配置图片模型的首端点 `pricing`。

美元单价按打包汇率 `GENERATION_USD_TO_CNY` 折算为人民币；按实际输出 token 浮动计费的模型
（如 OpenAI GPT Image 2 系）及暂缺实时视频 SKU 的存量模型使用参考估算价（标 `≈`），完成后由
上游 `usage.cost` 实付回写，或待价格明确后由同步价 / 手动单价覆盖。
"""
from __future__ import annotations

import json
import logging
import math
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from importlib.resources import files
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import requests

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.periodic_sync import PeriodicSync

SYNC_INTERVAL_SECONDS = 6 * 3600
STALE_RETRY_SECONDS = 300
DEFAULT_ORIGIN = "https://openrouter.ai"
_TIMEOUT = (10, 30)
_log = logging.getLogger(__name__)
_worker = PeriodicSync("openrouter-price-sync")
_stale_lock = threading.Lock()
_next_stale_sync_at = 0.0
_cache: tuple[str, float, dict[str, Any]] | None = None
stop_background_sync = _worker.stop

_USD_TO_CNY: float = float(
    json.loads(
        files("character_workflow").joinpath("data/generation_prices.json").read_text(encoding="utf-8")
    )["GENERATION_USD_TO_CNY"]
)

# Google Gemini 图片模型按分辨率档位固定消耗的输出图片 token 数（与 GEMINI_IMAGE_USD 逐项吻合）。
_GEMINI_IMAGE_OUTPUT_TOKENS: dict[str, dict[str, int]] = {
    "google/gemini-nano-banana-3": {"1k": 1120, "2k": 1680, "4k": 3767, "8k": 11340},
    "google/gemini-nano-banana-2.1": {"1k": 1120, "2k": 1680, "4k": 3767},
    "google/gemini-3.1-flash-image": {"512": 750, "1k": 1120, "2k": 1680, "4k": 2520},
    "google/gemini-3.1-flash-lite-image": {"1k": 1120},
    "google/gemini-3-pro-image": {"1k": 1120, "2k": 1120, "4k": 2000},
    "google/gemini-2.5-flash-image": {"1k": 1290},
}

# OpenAI GPT Image 2 系按输出图片 token 浮动计费，按质量档采用典型输出 token 基准作参考估算（标 ≈）；
# 完成后仍由 OpenRouter `usage.cost` 回写实付。
_GPT_IMAGE_OUTPUT_TOKENS: dict[str, int] = {
    "low": 400,
    "medium": 1150,
    "auto": 1150,
    "high": 4160,
    "xhigh": 4160,
    "max": 4160,
}

# OpenRouter `/api/v1/videos/models` 暂未返回公开 SKU 的存量视频模型，按上游官方公开单价（美元/秒）作参考估算（标 ≈）；
# 一旦快照里拉到实时 `pricing_skus`，自动切换为精确同步价并去掉 ≈。
_APPROXIMATE_VIDEO_USD_PER_SECOND: dict[str, dict[str, dict[str, float]]] = {
    "openai/sora-2-pro": {
        "720p": {"silent": 0.30, "sound": 0.30},
        "1080p": {"silent": 0.70, "sound": 0.70},
    },
    "kwaivgi/kling-v3.0-std": {
        "720p": {"silent": 0.084, "sound": 0.126},
    },
}

_SEEDANCE_DIMENSIONS = {
    "480p": {"16:9": (864, 496), "4:3": (752, 560), "1:1": (640, 640),
             "3:4": (560, 752), "9:16": (496, 864), "21:9": (992, 432)},
    "720p": {"16:9": (1280, 720), "4:3": (1112, 834), "1:1": (960, 960),
             "3:4": (834, 1112), "9:16": (720, 1280), "21:9": (1470, 630)},
    "1080p": {"16:9": (1920, 1080), "4:3": (1664, 1248), "1:1": (1440, 1440),
              "3:4": (1248, 1664), "9:16": (1080, 1920), "21:9": (2206, 946)},
}


def snapshot_path() -> Path:
    return data_root.runtime_dir() / "prices" / "openrouter.json"


def load_snapshot() -> dict[str, Any]:
    global _cache
    path = snapshot_path()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {"synced_at": None, "models": {}, "images": {}, "videos": {}}
    key = str(path)
    if _cache is None or _cache[0] != key or _cache[1] != mtime:
        try:
            value = json.loads(read_text_with_retry(path))
        except (OSError, ValueError):
            return {"synced_at": None, "models": {}, "images": {}, "videos": {}}
        if not isinstance(value, dict) or not isinstance(value.get("models"), dict):
            return {"synced_at": None, "models": {}, "images": {}, "videos": {}}
        _cache = (key, mtime, value)
    return _cache[2]


def _is_openrouter_key(key) -> bool:
    if getattr(key, "provider", None) == "openrouter":
        return True
    try:
        host = (urlsplit(key.base_url or "").hostname or "").lower()
    except ValueError:
        return False
    return host == "openrouter.ai" or host.endswith(".openrouter.ai")


def _configured_models() -> tuple[str | None, dict[str, set[str]]]:
    from character_workflow.lib import keys

    origin: str | None = None
    grouped: dict[str, set[str]] = {"text": set(), "image": set(), "video": set()}
    for key in keys.read_keys_db().keys:
        if not _is_openrouter_key(key):
            continue
        parsed = urlsplit(key.base_url or DEFAULT_ORIGIN)
        origin = origin or f"{parsed.scheme or 'https'}://{parsed.netloc or 'openrouter.ai'}"
        for model in key.models:
            mod = keys.model_modality(model, key)
            if mod in grouped:
                grouped[mod].add(model.id)
    return origin, grouped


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


def _fetch_image_endpoint(origin: str, model_id: str) -> list[dict[str, Any]] | None:
    # OpenRouter model id 形如 "google/gemini-nano-banana-3"，斜杠保留在路径段中。
    encoded = "/".join(quote(part, safe="") for part in model_id.split("/"))
    response = requests.get(f"{origin}/api/v1/images/models/{encoded}/endpoints", timeout=(8, 15))
    if response.status_code != 200:
        return None
    body = response.json()
    endpoints = body.get("endpoints") if isinstance(body, dict) else None
    if not isinstance(endpoints, list) or not endpoints:
        return None
    for ep in endpoints:
        pricing = ep.get("pricing") if isinstance(ep, dict) else None
        if isinstance(pricing, list) and pricing:
            cleaned = []
            for row in pricing:
                if not isinstance(row, dict):
                    continue
                cost = _number(row.get("cost_usd"))
                if cost is None or cost < 0:
                    continue
                entry: dict[str, Any] = {
                    "billable": str(row.get("billable") or ""),
                    "unit": str(row.get("unit") or ""),
                    "cost_usd": cost,
                }
                if row.get("variant") is not None:
                    entry["variant"] = str(row["variant"])
                cleaned.append(entry)
            if cleaned:
                return cleaned
    return None


def sync() -> dict[str, Any]:
    origin, grouped = _configured_models()
    all_ids = set().union(*grouped.values())
    if not origin or not all_ids:
        return load_snapshot()
    try:
        previous = load_snapshot()
        text_models: dict[str, dict[str, float]] = {}
        video_models: dict[str, dict[str, Any]] = {}
        image_models: dict[str, list[dict[str, Any]]] = {}

        if grouped["text"]:
            resp = requests.get(f"{origin}/api/v1/models", timeout=_TIMEOUT)
            resp.raise_for_status()
            rows = (resp.json() or {}).get("data") or []
            for row in rows:
                if not isinstance(row, dict) or row.get("id") not in grouped["text"]:
                    continue
                pr = row.get("pricing")
                if not isinstance(pr, dict):
                    continue
                prompt = _number(pr.get("prompt"))
                completion = _number(pr.get("completion"))
                if prompt is None or completion is None or prompt < 0 or completion < 0:
                    continue
                item = {"prompt": prompt, "completion": completion}
                for opt in ("input_cache_read", "input_cache_write"):
                    val = _number(pr.get(opt))
                    if val is not None and val >= 0:
                        item[opt] = val
                text_models[row["id"]] = item

        if grouped["video"]:
            resp = requests.get(f"{origin}/api/v1/videos/models", timeout=_TIMEOUT)
            resp.raise_for_status()
            rows = (resp.json() or {}).get("data") or []
            for row in rows:
                if not isinstance(row, dict) or row.get("id") not in grouped["video"]:
                    continue
                skus = row.get("pricing_skus")
                if not isinstance(skus, dict) or not skus:
                    continue
                cleaned_skus = {
                    str(k): val for k, raw in skus.items()
                    if (val := _number(raw)) is not None and val >= 0
                }
                if not cleaned_skus:
                    continue
                res_list = [
                    str(r).strip().lower()
                    for r in (row.get("supported_resolutions") or [])
                    if isinstance(r, str) and r.strip()
                ]
                video_models[row["id"]] = {
                    "pricing_skus": cleaned_skus,
                    "supported_resolutions": res_list,
                }

        if grouped["image"]:
            prev_imgs = previous.get("images") if isinstance(previous.get("images"), dict) else {}
            img_ids = sorted(grouped["image"])

            def pull_one(mid: str) -> tuple[str, list[dict[str, Any]] | None]:
                try:
                    return mid, _fetch_image_endpoint(origin, mid)
                except (requests.RequestException, ValueError):
                    return mid, prev_imgs.get(mid)

            with ThreadPoolExecutor(max_workers=min(4, len(img_ids))) as pool:
                for mid, pricing in pool.map(pull_one, img_ids):
                    if pricing:
                        image_models[mid] = pricing

        snapshot = {
            "synced_at": datetime.now(timezone.utc).isoformat(),
            "configured": sorted(all_ids),
            "models": text_models,
            "images": image_models,
            "videos": video_models,
        }
        atomic_write_json(snapshot_path(), snapshot)
        return snapshot
    except (requests.RequestException, ValueError, TypeError, AttributeError, OSError) as error:
        _log.warning("OpenRouter 价格同步失败，保留旧快照：%s", error)
        return load_snapshot()


def _covers(snapshot: dict[str, Any], configured: set[str]) -> bool:
    covered = snapshot.get("configured")
    return isinstance(covered, list) and configured <= set(covered)


def sync_if_stale() -> dict[str, Any]:
    global _next_stale_sync_at
    _origin, grouped = _configured_models()
    configured = set().union(*grouped.values())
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
            _log.exception("OpenRouter 价格补拉失败")

    threading.Thread(target=run, name="openrouter-price-stale", daemon=True).start()


def start_background_sync() -> None:
    _worker.start(sync, SYNC_INTERVAL_SECONDS, _log, "OpenRouter 价格同步失败")


def _image_res_hint(resolution: str | None, size: str | None) -> str | None:
    if resolution and resolution.strip():
        return resolution.strip().lower()
    if size and size.strip():
        text = size.strip().lower()
        if text in ("512", "768", "1k", "1.5k", "2k", "4k", "8k"):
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
            if longest >= 900:
                return "1k"
            return "768"
    return None


def _megapixels(size: str | None, resolution: str | None) -> float:
    if size and re.fullmatch(r"\d+x\d+", size.strip()):
        w, h = (int(x) for x in size.strip().split("x"))
        return max(1.0, float(math.ceil(w * h / 1_048_576)))
    res = (resolution or "").strip().lower()
    if res == "4k":
        return 16.0
    if res == "2k":
        return 4.0
    return 1.0


def _is_gpt_image_model(model_id: str) -> bool:
    return model_id.strip().lower().startswith("openai/gpt-image-")


def is_approximate_image(model_id: str) -> bool:
    """图片模型走按输出 token 浮动估算分支时返回 True；同步到精确按张/按像素价后自动转 False。"""
    pricing = (load_snapshot().get("images") or {}).get(model_id)
    if not isinstance(pricing, list) or not pricing:
        return False
    outputs = [row for row in pricing if row.get("billable") == "output_image"]
    if any(row.get("unit") in ("image", "megapixel") for row in outputs):
        return False
    if not any(row.get("unit") == "token" for row in outputs):
        return False
    lowered = model_id.strip().lower()
    return lowered not in _GEMINI_IMAGE_OUTPUT_TOKENS and _is_gpt_image_model(lowered)


def is_approximate_video(model_id: str) -> bool:
    """视频模型未在实时快照返回 SKU、回退官方参考价时返回 True；拉到实时 SKU 后自动转 False。"""
    entry = (load_snapshot().get("videos") or {}).get(model_id)
    if isinstance(entry, dict) and isinstance(entry.get("pricing_skus"), dict) and entry["pricing_skus"]:
        return False
    return model_id.strip().lower() in _APPROXIMATE_VIDEO_USD_PER_SECOND


def estimate_image(*, model_id: str, n: int = 1, size: str | None = None,
                   resolution: str | None = None, quality: str | None = None,
                   reference_image_count: int = 0) -> float | None:
    pricing = (load_snapshot().get("images") or {}).get(model_id)
    if not isinstance(pricing, list) or not pricing:
        return None
    count = max(1, int(n or 1))
    outputs = [row for row in pricing if row.get("billable") == "output_image"]
    if not outputs:
        return None

    # 1. 按张计费（含按分辨率 variant 分档，如 FLUX 3 Image / Seedream 4.5）
    per_image = [row for row in outputs if row.get("unit") == "image"]
    if per_image:
        variants = {str(row["variant"]).strip().lower(): row for row in per_image if row.get("variant")}
        if variants:
            hint = _image_res_hint(resolution, size)
            chosen = variants.get(hint) if hint else None
            if chosen is None:
                for default_v in ("1k", "2k", "768"):
                    if default_v in variants:
                        chosen = variants[default_v]
                        break
            chosen = chosen or per_image[0]
        else:
            chosen = per_image[0]
        usd = float(chosen["cost_usd"]) * count
        if reference_image_count > 0:
            in_row = next(
                (row for row in pricing if row.get("billable") == "input_image" and row.get("unit") == "image"),
                None,
            )
            if in_row is not None:
                usd += float(in_row["cost_usd"]) * reference_image_count
        return _priced(usd * _USD_TO_CNY)

    # 2. 按百万像素计费（如 FLUX.2 Pro：$0.03 / megapixel）
    per_mp = next((row for row in outputs if row.get("unit") == "megapixel"), None)
    if per_mp is not None:
        mp = _megapixels(size, resolution)
        return _priced(float(per_mp["cost_usd"]) * mp * count * _USD_TO_CNY)

    # 3. 按输出图片 token 计费：Google Gemini Image 系用固定分辨率 token 表（精确）；
    # OpenAI GPT Image 2 系按质量档典型输出 token 基准作参考估算（标 ≈），完成后由 usage.cost 回写实付。
    per_tok = next((row for row in outputs if row.get("unit") == "token"), None)
    if per_tok is not None:
        lowered = model_id.strip().lower()
        tok_table = _GEMINI_IMAGE_OUTPUT_TOKENS.get(lowered)
        if tok_table is not None:
            hint = _image_res_hint(resolution, size) or "1k"
            tokens = tok_table.get(hint) or tok_table.get("1k")
            if tokens is None:
                return None
            return _priced(float(per_tok["cost_usd"]) * tokens * count * _USD_TO_CNY)
        if _is_gpt_image_model(lowered):
            q = (quality or "medium").strip().lower()
            tokens = _GPT_IMAGE_OUTPUT_TOKENS.get(q, _GPT_IMAGE_OUTPUT_TOKENS["medium"])
            return _priced(float(per_tok["cost_usd"]) * tokens * count * _USD_TO_CNY)
        return None

    return None


def estimate_video(*, model_id: str, n: int = 1, duration: float | None = None,
                   resolution: str | None = None, ratio: str | None = None,
                   generate_audio: bool = False, has_reference_video: bool = False) -> float | None:
    if duration is None or not math.isfinite(duration) or duration <= 0:
        return None
    count = max(1, int(n or 1))
    entry = (load_snapshot().get("videos") or {}).get(model_id)
    skus = entry.get("pricing_skus") if isinstance(entry, dict) else None
    if not isinstance(skus, dict) or not skus:
        fallback = _APPROXIMATE_VIDEO_USD_PER_SECOND.get(model_id.strip().lower())
        if fallback is None or has_reference_video:
            return None
        res_key = (resolution or "").strip().lower() or "720p"
        tier = fallback.get(res_key)
        if tier is None:
            return None
        rate_usd = tier.get("sound" if generate_audio else "silent")
        return None if rate_usd is None else _priced(rate_usd * duration * count * _USD_TO_CNY)
    supported = entry.get("supported_resolutions") or []
    res = (resolution or "").strip().lower()
    if supported and res and res not in supported:
        return None
    if has_reference_video and any(
        k.startswith("input_video_seconds") or "with_video_input" in k for k in skus
    ):
        return None

    # 1. 有声/无声按秒美元（Veo 3.1 / Gemini Omni 等）
    audio_prefix = "duration_seconds_with_audio" if generate_audio else "duration_seconds_without_audio"
    other_prefix = "duration_seconds_without_audio" if generate_audio else "duration_seconds_with_audio"
    if any(k.startswith(audio_prefix) or k.startswith(other_prefix) for k in skus):
        # 只认请求音频模式的 SKU；若模型仅有声（如 Gemini Omni 只有 with_audio），无声探测返回 None。
        if not any(k.startswith(audio_prefix) for k in skus):
            return None
        rate_usd = skus.get(f"{audio_prefix}_{res}") if res else None
        if rate_usd is None:
            # OpenRouter Veo 3.1 的无后缀键代表标准 1080p/默认档；其它分辨率若未明写则仅在属于 supported 时回退。
            rate_usd = skus.get(audio_prefix)
        if rate_usd is not None:
            return _priced(float(rate_usd) * duration * count * _USD_TO_CNY)
        return None

    # 2. 按秒美元（HappyWan / Wan 3.0 / Hailuo / HeyGen）
    if any(k.startswith("duration_seconds") for k in skus):
        rate_usd = skus.get(f"duration_seconds_{res}") if res else None
        if rate_usd is None and (not res or not any(k != "duration_seconds" and k.startswith("duration_seconds_") for k in skus)):
            rate_usd = skus.get("duration_seconds")
        if rate_usd is not None:
            return _priced(float(rate_usd) * duration * count * _USD_TO_CNY)
        return None

    # 3. 按秒美分（Grok Imagine Video / FLUX Video / Runway）
    for prefix in ("cents_per_video_output_second", "cents_per_second_output", "cents_per_second_output_low"):
        if any(k == prefix or k.startswith(f"{prefix}_") for k in skus):
            cents = skus.get(f"{prefix}_{res}") if res else None
            if cents is None and (not res or not any(k.startswith(f"{prefix}_") for k in skus)):
                cents = skus.get(prefix)
            if cents is not None:
                return _priced(float(cents) / 100.0 * duration * count * _USD_TO_CNY)
            return None

    # 4. 按视频 token 美元（Seedance 2.0 / 2.5）
    if any(k.startswith("video_tokens") for k in skus):
        if has_reference_video:
            return None
        aspect = (ratio or "").strip()
        dims = _SEEDANCE_DIMENSIONS.get(res, {}).get(aspect)
        if dims is None:
            return None
        rate_usd = skus.get(f"video_tokens_{res}")
        if rate_usd is None:
            rate_usd = skus.get("video_tokens_without_audio" if not generate_audio else "video_tokens")
        if rate_usd is None:
            rate_usd = skus.get("video_tokens")
        if rate_usd is not None:
            tokens = duration * dims[0] * dims[1] * 24 / 1024
            return _priced(tokens * float(rate_usd) * count * _USD_TO_CNY)
    return None


def text_cost_cny(*, model_id: str, input_tokens: int, output_tokens: int,
                  cached_tokens: int = 0, cache_write_tokens: int = 0) -> float | None:
    if input_tokens < 0 or output_tokens < 0:
        return None
    entry = (load_snapshot().get("models") or {}).get(model_id)
    if not isinstance(entry, dict):
        return None
    prompt = _number(entry.get("prompt"))
    completion = _number(entry.get("completion"))
    if prompt is None or completion is None:
        return None
    cached = min(max(0, cached_tokens), input_tokens)
    cache_write = min(max(0, cache_write_tokens), max(0, input_tokens - cached))
    read_rate = _number(entry.get("input_cache_read"))
    write_rate = _number(entry.get("input_cache_write"))
    eff_read = read_rate if read_rate is not None else prompt
    eff_write = write_rate if write_rate is not None else prompt
    normal_in = max(0, input_tokens - cached - cache_write)
    usd = normal_in * prompt + cached * eff_read + cache_write * eff_write + output_tokens * completion
    return _priced(usd * _USD_TO_CNY)
