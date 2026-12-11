"""Image dimensions verified per channel, shared with the browser's controls."""
from __future__ import annotations

import json
import re
from importlib.resources import files
from urllib.parse import urlsplit


_CATALOG = json.loads(
    files("character_workflow").joinpath("image_size_catalog.json").read_text(encoding="utf-8")
)


def is_nano_image_size_model(model: str) -> bool:
    normalized = model.lower().rsplit("/", 1)[-1].replace("_", "-").replace(".", "-")
    return "nano-banana" in normalized or (
        re.match(r"^gemini-.*-image(?:-|$)", normalized) is not None
    )


_TUZI_GPT_TIERED = re.compile(r"^gpt-image-2\.[56](?:-|$)")


def is_tuzi_gpt25(base_url: str | None, model: str) -> bool:
    """Tuzi 上的 GPT Image 2.5 / 2.6 系：五档质量、比例自选、不给 K 分辨率档。"""
    host = (urlsplit(base_url or "").hostname or "").lower()
    return (host == "tu-zi.com" or host.endswith(".tu-zi.com")) and (
        _TUZI_GPT_TIERED.match(model) is not None
    )


def dashscope_image_spec(model: str) -> dict:
    return _CATALOG["dashscope"].get(model, {})


def evolink_image_spec(model: str) -> dict:
    return _CATALOG["evolink_image"].get(model, {})


def image_count_limit(model_id: str, protocol: str | None, web_max_n: int | None = None) -> int:
    if protocol == "evolink" and (spec := evolink_image_spec(model_id)):
        return spec.get("count", 1)
    if protocol == "web_account":
        return web_max_n or 1
    return dashscope_image_spec(model_id).get("count", 4) if protocol == "dashscope-image" else 4


def wan26_sizes() -> dict[str, str]:
    return _CATALOG["wan26_sizes"]


def gemini_reference_limit(model: str) -> int | None:
    # NB3 explicitly supports 14 across native, OpenRouter, and Tuzi channels.
    bare = model.removeprefix("models/")
    tail = bare.rsplit("/", 1)[-1]
    lookup = "gemini-nano-banana-3" if tail in {"gemini-nano-banana-3", "nano-banana-3"} else bare
    return _CATALOG["gemini_reference_limits"].get(lookup)


def agnes_image_options() -> dict[str, list[str]]:
    return _CATALOG["agnes"]


def gemini_image_options(model: str) -> dict[str, list[str]]:
    return _CATALOG["gemini_native"].get(model.removeprefix("models/"), {})


def image_size_options(provider: str, base_url: str | None, model: str) -> dict[str, list[str]]:
    # Subscription sizes are unverified. ComfyUI dimensions come from workflow inputs.
    if provider in {"chatgpt", "comfyui"}:
        return {"ratios": [], "resolutions": []}
    if provider == "evolink" and (spec := evolink_image_spec(model)):
        return {"ratios": list(spec["ratios"]), "resolutions": list(spec["resolutions"])}
    if provider == "openrouter":
        options = _CATALOG["openrouter"].get(model)
        return {
            "ratios": list(options["ratios"] if options else _CATALOG["legacy_ratios"]),
            "resolutions": list(options["resolutions"] if options else []),
        }

    host = (urlsplit(base_url or "").hostname or "").lower()
    normalized = model.lower().rsplit("/", 1)[-1].replace("_", "-").replace(".", "-")
    if host == "api.x.ai" and model in {"grok-imagine-image", "grok-imagine-image-2.0"}:
        return {"ratios": [], "resolutions": []}
    if provider == "custom" and model in {"MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"}:
        return {"ratios": list(_CATALOG["common_ratios"]), "resolutions": ["1K", "2K", "4K"]}
    if host in {"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"} and dashscope_image_spec(model):
        return {"ratios": list(wan26_sizes()), "resolutions": ["1K"] if model == "wan2.6-t2i" else ["2K"]}
    if host == "apihub.agnes-ai.com" and model in {"agnes-image-2.5-flash", "agnes-image-2.1-flash", "agnes-image-2.0-flash"}:
        return agnes_image_options()
    if host in {"api-inference.modelscope.cn", "api-inference.modelscope.ai"}:
        return {"ratios": list(_CATALOG["common_ratios"]), "resolutions": ["1K"]}
    if host == "generativelanguage.googleapis.com" and (options := gemini_image_options(model)):
        return options
    if (
        host == "tu-zi.com" or host.endswith(".tu-zi.com")
        or host == "openai-hk.com" or host.endswith(".openai-hk.com")
    ) and normalized in {
        "gemini-nano-banana-3", "nano-banana-3",
    }:
        return {k: list(v) for k, v in gemini_image_options("gemini-nano-banana-3").items()}
    nano = is_nano_image_size_model(model)
    ratios = _CATALOG["common_ratios"]
    if nano and (host == "openai-hk.com" or host.endswith(".openai-hk.com")):
        ratios = _CATALOG["hk_nano_ratios"]
    resolutions = [] if nano or "gpt-image" in normalized or (
        normalized.startswith(("mj-", "niji")) or "midjourney" in normalized
    ) else ["2K", "4K"]
    if "seedream-5-0-pro" in normalized or "seedream-5-5" in normalized:
        # 上限 4624220，4K 档每一挡都超；下限 921600，1K 档可用（与前端 availableResolutions 同判据）。
        resolutions = ["1K", "2K"]
    # Tuzi 的 gpt-image 走 1K / 2K 档位（前端据此去掉自定义像素框）。不给 4K：2026-09-17
    # 实测单边封顶 2880，发 3840 / 4096 都只回 2880²，还比按 2880 发多花一倍 token。
    if "gpt-image" in normalized and (host == "tu-zi.com" or host.endswith(".tu-zi.com")):
        resolutions = [] if _TUZI_GPT_TIERED.match(model) else ["1K", "2K"]
    return {"ratios": list(ratios), "resolutions": resolutions}
