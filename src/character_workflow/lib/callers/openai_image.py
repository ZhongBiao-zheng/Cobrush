"""OpenAI-compatible image generation caller for openai/seedream/custom providers."""
from __future__ import annotations

import base64
from collections.abc import Mapping
from http.client import IncompleteRead
import io
import logging
import math
import re
import struct
import subprocess
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import requests

from character_workflow.lib import net_env
from character_workflow.lib.win_subprocess import no_window_kwargs
from character_workflow.lib.callers import tuzi_async
from character_workflow.lib.callers.connect_failure import initial_handshake_eof, tls_failure_details
from character_workflow.lib.callers.image_output import write_image
from character_workflow.lib.image_size_catalog import (
    image_size_options, is_nano_image_size_model,
)

_log = logging.getLogger(__name__)

DEFAULT_SEEDREAM_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3"
DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
DEFAULT_TOKENDANCE_BASE_URL = "https://tokendance.space/gateway/v1"
_KNOWN_ENDPOINT_SUFFIXES = (
    "/images/generations",
    "/images/edits",
    "/chat/completions",
    "/completions",
    "/embeddings",
    "/moderations",
)
# 网关瞬时错误：聚合商（OpenAI-HK 的 new-api 等）上游慢/排队时合成 502/503/504 回吐，
# 重试一次往往就过。仅这三个码进重试；其余 4xx 及 429/500 是确定性/限流错误，当场致命。
_RETRYABLE_STATUS = frozenset({502, 503, 504})
# 落在瞬时码里但确定性的错误：网关明说「该模型下无可用端点」（模型未开通 / 不支持当前协议），
# 重试多少次都是同一个答案，白等三轮退避。命中即当场致命。
_FATAL_BODY_MARKERS = ("no_endpoints_available", "无可用端点")


class OpenAIImageError(RuntimeError):
    pass


def _warn(kwargs: dict, message: str) -> None:
    """把「后端改写了什么」写回 job.params.warnings —— 这些改写此前一律是静默的。

    params dict 由 job_runner 传入、并在 dispatch 返回后整体落盘（run_job → _save_params），
    所以就地 append 即可。Skill 直调 render（没有 params）时静默跳过。
    """
    params = kwargs.get("params")
    if not isinstance(params, dict):
        return
    warnings = params.get("warnings")
    if not isinstance(warnings, list):
        warnings = []
        params["warnings"] = warnings
    if message not in warnings:  # 补足循环会重复调用，去重
        warnings.append(message)


# 不支持 Ark 组图参数的模型：实测 seedream-5.0-pro 收到 sequential_image_generation 直接 400；
# Seedream 5.5 的官方能力表（Ark「Doubao Seedream 5.5 教程」2026-11-12）同样不含组图。
# 这是**模型**属性，与 provider 无关 —— 火山直连、Tuzi、词元跳动上的同一模型都拒。
_NO_SEQUENTIAL_MODELS = ("seedream-5-0-pro", "seedream-5-5")


def _supports_sequential(model: str) -> bool:
    m = normalized_model_id(model)
    return not any(bad in m for bad in _NO_SEQUENTIAL_MODELS)


# 每次请求只能出一张图的模型：Seedream 5.5 收到 n>1 直接 400「supports n=1 only」，官方参数表
# 也没有 n 与组图。多张靠逐次 n=1 请求补足，提交条数仍等于「张数」，与估价一致。
# 模型属性，火山直连 / Tuzi / 词元跳动 / OpenRouter 一视同仁。
_SINGLE_IMAGE_PER_REQUEST_MODELS = ("seedream-5-5",)


def single_image_per_request(model: str) -> bool:
    m = normalized_model_id(model)
    return any(family in m for family in _SINGLE_IMAGE_PER_REQUEST_MODELS)


TUZI_SEEDREAM_READ_TIMEOUT = 600.0


def render(
    *,
    prompt: str,
    model: str,
    alias: str,
    output_dir: Path | str,
    n: int = 1,
    timeout: float | tuple[float, float] = net_env.DEFAULT_TIMEOUT,
    **kwargs: Any,
) -> list[str]:
    from character_workflow.lib import keys as _keys

    key = _keys.find_by_alias(alias)
    if key is None:
        raise ValueError(f"alias not found: {alias}")
    if key.provider not in ("openai", "seedream", "tokendance", "custom"):
        raise ValueError(
            f"alias {alias!r} has provider {key.provider!r}, "
            "expected openai/seedream/tokendance/custom"
        )

    base_url = (key.base_url or "").strip()
    if not base_url:
        if key.provider == "openai":
            base_url = DEFAULT_OPENAI_BASE_URL
        elif key.provider == "seedream":
            base_url = DEFAULT_SEEDREAM_BASE_URL
        elif key.provider == "tokendance":
            base_url = DEFAULT_TOKENDANCE_BASE_URL
    if not base_url:
        raise OpenAIImageError("custom provider requires base_url")

    family = image_family(model)
    mask_path = kwargs.get("mask_image") or (kwargs.get("params") or {}).get("mask_image")
    if mask_path and not supports_image_mask(
        key.provider,
        model,
        _effective_image_protocol(key, model),
    ):
        raise OpenAIImageError("current image model does not support mask edits")
    # GPT Image 2.6 的 markup 标注层：只对支持的模型发，与 mask 互斥（官方同时拒绝 prompt_rewriter，
    # 本仓不发那个字段）。路径只由服务端（画布标注）写。
    markup_path = kwargs.get("markup_image") or (kwargs.get("params") or {}).get("markup_image")
    if markup_path and not supports_image_complexity(model):
        raise OpenAIImageError("当前模型不支持标注层（markup），请换 GPT Image 2.6 或改发合成图")
    if markup_path and mask_path:
        raise OpenAIImageError("标注层（markup）与蒙版不能同时使用")
    # 尺寸下限是模型属性，与 provider / 网关无关（实测：同一把词元跳动 key 下 5.0-lite 要
    # 3686400 像素、5.0-pro 只要 921600，两条协议路径给出的下限一模一样）。所以归一化按
    # 模型族判，火山直连 / Tuzi / 词元跳动下的 seedream 一视同仁。
    is_seedream = family == "seedream"
    # 组图（sequential）仍按老判据：只对直连火山和 custom 聚合商下的 seedream 发。
    # 注意它与下面的 watermark / output_format 不同步 —— 那两个是**出图外观**，必须按模型族
    # 覆盖所有 seedream 路径（含词元跳动），见 _image_generation_payload 里的实测注释。
    sends_ark_params = key.provider == "seedream" or (key.provider == "custom" and is_seedream)
    raw_size = (
        kwargs.get("size") or kwargs.get("requested_size") or kwargs.get("params", {}).get("size")
    )
    requested_size = _normalize_size_for_provider(raw_size, is_seedream, model)
    if requested_size != raw_size:
        grew = _size_pixels(requested_size) > _size_pixels(raw_size)
        edge = "放大到该模型的像素下限" if grew else "缩小到该模型的像素上限"
        _warn(kwargs, f"尺寸已{edge}：{raw_size} → {requested_size}")

    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    is_hk = _is_openai_hk(base_url)
    is_tuzi = _is_tuzi_gateway(base_url)
    # Tuzi 的 seedream 走同步接口，带多张参考图时常超过 300 秒（12-07 两单在 300 秒断开、
    # 已扣费无图）。只放宽默认读超时，调用方显式传的超时照旧。
    if is_tuzi and is_seedream and timeout == net_env.DEFAULT_TIMEOUT:
        timeout = (net_env.DEFAULT_TIMEOUT[0], TUZI_SEEDREAM_READ_TIMEOUT)
    params = kwargs.get("params") if isinstance(kwargs.get("params"), dict) else None
    # 2.6 新增：complexity（规划强度）与 GIF 输出都只对支持的模型发；
    # 其他模型上这些字段即使存在也不发（Tuzi 对未知字段直接 400）。
    complexity = _complexity_param(kwargs) if supports_image_complexity(model) else None
    gif = _gif_params(kwargs) if supports_image_complexity(model) else None
    if gif and not supports_gif_output(model, base_url=base_url):
        raise OpenAIImageError("当前渠道的这个模型不支持 GIF，请更换模型或改用图片")
    if gif and (mask_path or markup_path or _collect_ref_paths(kwargs, key.provider, model)):
        raise OpenAIImageError("GIF 只支持文生图，不能带参考图、蒙版或标注层")
    has_native_order = bool(params and params.get("provider_task_protocol") == tuzi_async.TASK_PROTOCOL
                            and params.get("provider_task_ids"))
    # Native tasks document neither mask nor independent quality/background controls.
    # Select the Images contract up front for those requests; never retry via another route.
    use_tuzi_tasks = (
        is_tuzi and model in tuzi_async.IMAGE_TASK_MODELS and not mask_path and not markup_path
        and _quality_param(kwargs) in {None, "auto"}
        and _background_param(kwargs) in {None, "auto"}
        and complexity is None and gif is None
        and _effective_image_protocol(key, model) in {None, "openai"}
        # Tuzi's native GPT2 AUTO tasks can stay queued indefinitely; Images AUTO is verified.
        # Existing paid tasks retain their original protocol and are only polled, never resubmitted.
        and (not _is_tuzi_gpt2_auto(base_url, model, requested_size) or has_native_order)
    )
    requested = max(1, int(n or 1))
    if params and params.get("provider_task_ids"):
        if params.get("provider_task_protocol") == "tuzi_async":
            raise OpenAIImageError("旧 Tuzi 异步接口已停用，请先核对厂商订单；不会自动重新生成")
        if params.get("provider_task_protocol") == tuzi_async.TASK_PROTOCOL and not use_tuzi_tasks:
            raise OpenAIImageError("已有 Tuzi 图片任务与当前模型或参数不匹配，不能重新提交")
    stored_task_ids = (
        list(params.get("provider_task_ids") or [])
        if params and params.get("provider_task_protocol") == tuzi_async.TASK_PROTOCOL
        else []
    )
    resuming_stored_tasks = bool(stored_task_ids)
    task_cursor = 0

    def _next_task_id() -> str | None:
        nonlocal task_cursor
        value = stored_task_ids[task_cursor] if task_cursor < len(stored_task_ids) else None
        task_cursor += 1
        return value

    def _remember_task_id(task_id: str) -> None:
        if task_id not in stored_task_ids:
            stored_task_ids.append(task_id)
        if params is not None:
            params["provider_task_protocol"] = tuzi_async.TASK_PROTOCOL
            params["provider_task_ids"] = list(stored_task_ids)
        callback = kwargs.get("on_params_changed")
        if callable(callback):
            callback()

    # TLS 诊断只写服务日志并带上 job_id；params.warnings 会显示在界面上，不放排查记录。
    tls_options = {"job_id": kwargs["job_id"]} if kwargs.get("job_id") else {}

    def _post_image_json(url: str, payload: dict) -> dict:
        if not use_tuzi_tasks:
            return _post_json(url, key.access_key, payload, timeout=timeout, **tls_options)
        return tuzi_async.execute_json(
            url=url,
            api_key=key.access_key,
            payload=payload,
            task_id=_next_task_id(),
            on_task_id=_remember_task_id,
            on_phase=kwargs.get("on_phase"),
            should_cancel=kwargs.get("should_cancel"),
        )

    # HK gpt-image 只认尺寸表的精确 WxH；表外值（如立绘常用的 1024x1536）会被出成正方形。
    # snap 到表内最近值，让 skill 立绘 / Studio 两条路径都拿到正确竖图。nano-banana 收比例串，不碰。
    if is_hk and family == "gpt-image":
        snapped = _snap_hk_gpt_image_size(requested_size)
        if snapped != requested_size:
            _warn(kwargs, f"尺寸已吸附到 OpenAI-HK 支持的档位：{requested_size} → {snapped}")
        requested_size = snapped

    # OpenAI-HK 的非图像模型回退 chat 模式（从 markdown/url 提取图）。
    # gpt-image / nano-banana 走真正的 images 端点，size 与 quality 才会生效。
    if is_hk and not _hk_image_model(model):
        image_paths: list[str] = []
        source_image = kwargs.get("source_image") or (kwargs.get("params") or {}).get("source_image")
        if source_image:
            image_paths.append(str(source_image))
        for ref in (kwargs.get("reference_images") or (kwargs.get("params") or {}).get("reference_images") or []):
            if str(ref) not in image_paths:
                image_paths.append(str(ref))
        image_paths = image_paths[: _max_reference_images(key.provider, model)]

        paths: list[str] = []
        for _ in range(requested):
            data = _post_json(
                _chat_image_url(base_url),
                key.access_key,
                _chat_image_payload(
                    prompt=prompt,
                    model=model,
                    size=requested_size,
                    image_paths=image_paths or None,
                ),
                timeout=timeout, **tls_options,
            )
            paths.extend(_write_outputs(data, out_dir, start_index=len(paths) + 1))
            if len(paths) >= requested:
                break
        return paths[:requested]

    # Tuzi 的 GIF：images 端点不收 output_format=gif（400「must be png, jpeg, or webp」），网关的
    # 做法是 chat/completions 提示词里写「生成gif」，回 markdown 图片链接。2026-11-05 实测
    # gpt-image-2.6-1k：提示词里的帧数会被遵守（4 帧→4 帧），三次里一次回了静态 PNG——已计费，
    # 不重试，落盘按文件头判断并写 warning 让画师知道。
    if is_tuzi and gif:
        paths: list[str] = []
        for _ in range(requested):
            data = _post_json(
                _chat_image_url(base_url), key.access_key,
                _chat_image_payload(prompt=_tuzi_gif_prompt(prompt, gif), model=model, size=None),
                timeout=timeout, **tls_options,
            )
            paths.extend(_write_outputs(data, out_dir, start_index=len(paths) + 1))
            if len(paths) >= requested:
                break
        _check_gif_outputs(paths[:requested], gif, kwargs)
        return paths[:requested]

    # custom 走 family 判定补诚实；命名 provider(openai/seedream/tokendance/HK) 分支不动。
    # family / is_seedream 已在上方（尺寸归一化前）算好，这里不重算。
    # quality 按**模型能力**判，与前端 imageControlCaps 同一判据（旧版按 provider：词元跳动上的
    # gpt-image 界面给四档、后端静默丢弃；provider=openai 下的 dall-e 反过来会被塞进
    # gpt-image 的 low/high 词表，而 DALL·E 只认 standard|hd）。
    # Tuzi 的 nano-banana-* 是展示别名，图片端点的正式路由使用 Gemini model id。
    # 非 VIP 固定 2K/4K 别名也走基础 canonical model + quality；它们在目录中
    # 虽有同名 canonical fixed model，但 default 分组未计价。VIP/HD 才保留固定型号。
    if (is_hk or is_tuzi) and is_nano_image_size_model(model):
        # These Images gateways spell ratio-valued sizes as 21x9; jobs keep 21:9.
        if requested_size in image_size_options(key.provider, base_url, model)["ratios"]:
            requested_size = str(requested_size).replace(":", "x")
    outbound_model = tuzi_outbound_image_model(model) if is_tuzi else model
    quality = _quality_param(kwargs) if supports_image_quality(model) else None
    if is_tuzi and family == "nano-banana":
        quality = tuzi_image_quality(model, quality)
    image_protocol = _effective_image_protocol(key, model)
    background = _background_param(kwargs) if (
        (family == "gpt-image" and image_protocol in {None, "openai"})
        or supports_transparent_background(key.provider, model)
    ) else None
    ref_paths = _collect_ref_paths(kwargs, key.provider, model)
    if mask_path and not ref_paths:
        raise OpenAIImageError("mask edit requires a source image")
    if markup_path and not ref_paths:
        raise OpenAIImageError("标注层需要原图作为第一张参考图")

    # 图生图端点按族分流：gpt-image 族走官方同步 /images/edits（multipart，OpenAI/HK 实现）。
    # nano-banana 是 Gemini 多模态，OpenAI-HK / 聚合商对其 /images/edits 一律 403（openresty
    # 网关层拒未实现路由），必须走 generations 的 image 字段（实测 OpenAI-HK 可用）——
    # 故 edits 仅限 gpt-image，nano-banana 落到下方 generations+image 兜底。
    # 不用 generations+image 做 gpt-image（那是 Ark/seedream 路子），更绝不加 ?async=true。
    supports_edits = supports_image_mask(
        key.provider,
        model,
        _effective_image_protocol(key, model),
    )
    if markup_path and not supports_edits:
        raise OpenAIImageError("当前渠道不走官方图片编辑接口，不能发送标注层，请改发合成图")
    if supports_edits and ref_paths:
        paths: list[str] = []
        for _ in range(requested):
            if is_tuzi and resuming_stored_tasks and task_cursor >= len(stored_task_ids):
                _warn(kwargs, f"恢复的厂商任务只返回了 {len(paths)} 张图（请求 {requested} 张）")
                break
            fields = _hk_edits_fields(
                model=model, prompt=prompt, size=requested_size, quality=quality,
                background=background, n=1, complexity=complexity,
            )
            files = _ref_file_parts(
                ref_paths, str(mask_path) if mask_path else None,
                markup_path=str(markup_path) if markup_path else None,
            )
            data = (
                tuzi_async.execute_multipart(
                    url=_edits_url(base_url), api_key=key.access_key,
                    fields=fields, files=files, task_id=_next_task_id(),
                    on_task_id=_remember_task_id, on_phase=kwargs.get("on_phase"),
                    should_cancel=kwargs.get("should_cancel"),
                )
                if use_tuzi_tasks else
                _post_multipart(
                    _edits_url(base_url), key.access_key, fields=fields, files=files,
                    timeout=timeout, **tls_options,
                )
            )
            paths.extend(_write_outputs(data, out_dir, start_index=len(paths) + 1))
            if len(paths) >= requested:
                break
        return paths[:requested]

    ref_image = _reference_image_param(kwargs, key.provider, model)

    # 网关按协议挂端点：同一网关下不同模型支持的协议不同，打错入口会被判「无可用端点」。
    # 只有 ark 需要换 URL；None / openai 走默认 OpenAI 兼容入口，其他显式协议必须拒绝，
    # 不能把用户手动错标的 chat/audio 模型伪兼容成图片模型。
    if image_protocol not in {None, "openai", "ark"}:
        raise OpenAIImageError(
            f"image protocol {image_protocol!r} is not supported; expected openai or ark"
        )
    is_ark_image = image_protocol == "ark"
    generations_url = _ark_image_url(base_url) if is_ark_image else _image_url(base_url)

    if params and params.get("layer_decomposition"):
        if not supports_layer_decomposition(key, model):
            raise OpenAIImageError(
                "layer decomposition requires an Ark-compatible Seedream 5.0 Pro / Flash or 5.5"
            )
        if not isinstance(ref_image, str):
            raise OpenAIImageError("layer decomposition requires exactly one source image")
        layer_size = str(requested_size or "auto")
        if layer_size not in {"auto", "1K", "1.5K", "2K"}:
            raise OpenAIImageError(
                "layer decomposition size must be auto, 1K, 1.5K, or 2K"
            )
        payload: dict[str, Any] = {
            "model": model,
            "image": ref_image,
            "layer_decomposition": True,
            "size": layer_size,
            "output_format": "png",
            "response_format": "b64_json",
            "watermark": False,
        }
        max_images = params.get("layer_max_images")
        if max_images and supports_layer_max_images(model):
            payload["layer_decomposition_options"] = {"max_images": int(max_images)}
        if prompt.strip():
            payload["prompt"] = prompt.strip()
        data = _post_json(generations_url, key.access_key, payload, timeout=timeout, **tls_options)
        paths, result = _write_layer_decomposition_outputs(
            data, out_dir, _source_image_size(_collect_ref_paths(kwargs, key.provider, model)[0]),
        )
        params["layer_decomposition_result"] = result
        from character_workflow.lib.generation_pricing import layer_decomposition_cost_cny

        # 拆分按实际生成层数计费：完成时按厂商回传的层数与尺寸记实际费用。
        cost = layer_decomposition_cost_cny(key.provider, model, result)
        if cost is not None:
            params["actual_cost_cny"] = cost
        callback = kwargs.get("on_params_changed")
        if callable(callback):
            callback()
        return paths

    def _gen_payload(num: int) -> dict:
        return _image_generation_payload(
            model=outbound_model,
            prompt=prompt,
            size=requested_size,
            n=num,
            image=ref_image,
            quality=quality,
            background=background,
            complexity=complexity,
            gif=gif,
            seedream=is_seedream,
            sequential=sends_ark_params and _supports_sequential(model),
            seedream_png=not _is_tuzi_gateway(base_url),
        )

    first_batch = 1 if single_image_per_request(model) else requested
    data = _post_image_json(generations_url, _gen_payload(first_batch))
    paths = _write_outputs(data, out_dir)
    # 补足循环无条件开：终止条件本来就是「已拿到几张」，一次回够就不会进来。旧版按
    # provider/族开关，standard 族聚合商（Tuzi 等）忽略 n 只回 1 张时会静默少图。
    while len(paths) < requested:
        if is_tuzi and resuming_stored_tasks and task_cursor >= len(stored_task_ids):
            _warn(kwargs, f"恢复的厂商任务只返回了 {len(paths)} 张图（请求 {requested} 张）")
            break
        data = _post_image_json(generations_url, _gen_payload(1))
        before = len(paths)
        paths.extend(_write_outputs(data, out_dir, start_index=before + 1))
        if len(paths) == before:  # 一张都没多出来：厂商给不了更多，别空转
            _warn(kwargs, f"厂商只返回了 {len(paths)} 张图（请求 {requested} 张）")
            break
    if gif:
        _check_gif_outputs(paths[:requested], gif, kwargs)
    return paths[:requested]


def resolve_image_protocol(provider: str, base_url: str | None, model: str) -> str | None:
    """图片调用协议启发式 —— 返回 "ark" / "evolink" / None（默认 OpenAI 兼容入口）。

    权威来源是网关 `GET /models` 的 `supported_protocols`（models-preview 解析后存进
    ModelSpec.protocol）；这里只兜底两种情况：旧 key 没存过 protocol、用户手填了不在
    models[] 里的模型 id。

    词元跳动的 seedream 系原生挂在 Ark 协议下，其中 seedream-5.0-pro **只有**
    `ark:image-generations`——打 OpenAI 兼容入口会被网关判 503「模型下无可用端点」。

    判据同时看 provider 名与 base_url 的 host：把词元跳动配成 provider=custom（UI 完全
    允许）时，只看 provider 名会漏判，又回到那个 503。
    """
    from .openai_compat import is_modelscope
    if is_modelscope(base_url):
        return "modelscope-image"
    from character_workflow.lib.image_size_catalog import evolink_image_spec, gemini_image_options
    if (provider != "openrouter"
            and (urlsplit(base_url or "").hostname or "").lower() == "generativelanguage.googleapis.com"
            and gemini_image_options(model)):
        return "gemini-interactions"
    if provider == "evolink" and (model == "mj-v8.2" or evolink_image_spec(model)):
        return "evolink"
    if (provider == "tokendance" or _is_tokendance_gateway(base_url)) and (
        image_family(model) == "seedream"
    ):
        return "ark"
    return None


def _is_tokendance_gateway(base_url: str | None) -> bool:
    """按 host 判词元跳动网关 —— 比 `"tokendance" in base` 精确（路径里出现不算）。"""
    return "tokendance" in urlsplit((base_url or "").strip()).netloc.lower()


# 支持图层拆分的模型族（归一化 id 子串）：Seedream 5.0 Pro、5.0 Flash 与 5.5。
# 前端 canvasLayerDecomposition.ts 的 LAYER_DECOMPOSITION_FAMILIES 必须同步。
LAYER_DECOMPOSITION_FAMILIES = ("seedream-5-0-pro", "seedream-5-0-flash", "seedream-5-5")
# 支持 layer_decomposition_options.max_images 的模型族（Ark 文档：只有 5.5，5.0 传了会报错）。
# 前端 canvasLayerDecomposition.ts 的 supportsLayerMaxImages 必须同步。
LAYER_MAX_IMAGES_FAMILIES = ("seedream-5-5",)
# 支持提示词驱动多图层输出的 Nano Banana 3 模型 id（归一后尾段）；与前端 NB3_LAYER_MODELS 同步。
NB3_LAYER_MODELS = ("gemini-nano-banana-3", "nano-banana-3")
_NB3_RELAY_PROVIDERS = frozenset({"custom", "openai", "tokendance"})
_NB3_RELAY_PROTOCOLS = frozenset({None, "openai", "gemini-generate-content"})


def is_nb3_layer_model(model: str) -> bool:
    return normalized_model_id(model) in NB3_LAYER_MODELS


def supports_layer_max_images(model: str) -> bool:
    normalized = normalized_model_id(model)
    return any(family in normalized for family in LAYER_MAX_IMAGES_FAMILIES)


def supports_layer_decomposition(key, model: str) -> bool:
    """图层拆分支持 Ark Seedream，以及 Nano Banana 3（Google 直连 / EvoLink / OpenRouter / Gemini 中转）。

    canvas_runs 的模型筛选与 render 的出站门禁都调这里，不各写一份。前端
    web/src/components/canvas/canvasLayerDecomposition.ts 是同一真值表的 TS 版。
    """
    if key.provider == "atelier":
        from types import SimpleNamespace
        spec = next((item for item in key.models if item.id == model), None)
        return bool(spec and spec.via) and all(supports_layer_decomposition(
            SimpleNamespace(provider=m.provider, base_url=m.base_url,
                            models=[SimpleNamespace(id=m.model_id, protocol=m.protocol)]), m.model_id,
        ) for m in spec.via)
    if is_nb3_layer_model(model):
        spec = next((m for m in key.models if m.id == model), None)
        raw_protocol = spec.protocol if spec else None
        if key.provider == "evolink":
            return raw_protocol in {None, "evolink"}
        if key.provider == "openrouter":
            return raw_protocol in {None, "openrouter", "openai"}
        protocol = _effective_image_protocol(key, model)
        if _google_image_channel(protocol, key.base_url):
            return True
        return (
            key.provider in _NB3_RELAY_PROVIDERS
            and bool((key.base_url or "").strip())
            and protocol in _NB3_RELAY_PROTOCOLS
        )
    if key.provider == "openrouter":
        return False
    normalized = normalized_model_id(model)
    if not any(family in normalized for family in LAYER_DECOMPOSITION_FAMILIES):
        return False
    return key.provider == "seedream" or _effective_image_protocol(key, model) == "ark"


def _effective_image_protocol(key, model: str) -> str | None:
    """模型已存 protocol 优先（models-preview 从上游协议表解析），未注册模型回退启发式。

    形状对齐视频侧 callers._effective_protocol。视频协议值（seedance/kling/…）落到
    图片路径也不会误伤：调用方只认 "ark"。
    """
    spec = next((m for m in key.models if m.id == model), None)
    if spec and spec.protocol:
        return spec.protocol
    return resolve_image_protocol(key.provider, key.base_url, model)


def _image_url(base_url: str) -> str:
    return f"{_api_root(base_url)}/images/generations"


def _ark_image_url(base_url: str) -> str:
    """Ark 原生协议的图片端点。

    词元跳动网关把 Ark 挂在 {gateway}/ark/v3（key 里存的 base 是 OpenAI 兼容入口
    …/gateway/v1，需剥掉 /v1），与 volcengine_video._tasks_url 同构；火山直连的 base
    本身就是 Ark 根，端点与 OpenAI 兼容路径同形。
    """
    base = base_url.rstrip("/")
    if _is_tokendance_gateway(base):
        root = base[: -len("/v1")] if base.endswith("/v1") else base
        return f"{root}/ark/v3/images/generations"
    return _image_url(base_url)


def _edits_url(base_url: str) -> str:
    return f"{_api_root(base_url)}/images/edits"


def _guess_mime(path: str) -> str:
    ext = Path(path).suffix.lstrip(".").lower() or "png"
    return "image/jpeg" if ext in ("jpg", "jpeg") else f"image/{ext}"


def _ref_file_parts(
    paths: list[str], mask_path: str | None = None, *, markup_path: str | None = None,
) -> list[tuple]:
    """multipart 文件部件列表；多张参考图重复 `image` 字段名（OpenAI-HK edits 约定）。

    带 mask / markup 时参考图统一转成 PNG 并记下首张尺寸：两者都要求与首张输入图同宽高。
    """
    parts: list[tuple] = []
    source_size: tuple[int, int] | None = None
    for p in paths:
        if mask_path or markup_path:
            image_bytes, size = _normalized_edit_image(Path(p))
            source_size = source_size or size
            parts.append(("image", (f"{Path(p).stem}.png", image_bytes, "image/png")))
        else:
            parts.append(("image", (Path(p).name, Path(p).read_bytes(), _guess_mime(p))))
    if mask_path:
        if source_size is None:
            raise OpenAIImageError("mask edit requires a source image")
        parts.append(("mask", ("mask.png", _normalized_edit_mask(Path(mask_path), source_size), "image/png")))
    if markup_path:
        if source_size is None:
            raise OpenAIImageError("标注层需要原图作为第一张参考图")
        parts.append(("markup", ("markup.png", _normalized_markup(Path(markup_path), source_size), "image/png")))
    return parts


# 官方对首图与 markup 各限 16,777,216 像素（4096²）。
MARKUP_MAX_PIXELS = 16_777_216


def _normalized_markup(path: Path, source_size: tuple[int, int]) -> bytes:
    """标注层：与首张输入图同尺寸的透明 PNG，原样按 RGBA 重编码后发送。"""
    from PIL import Image, UnidentifiedImageError
    try:
        with Image.open(path) as opened:
            if opened.format != "PNG":
                raise OpenAIImageError("标注层必须是 PNG")
            if opened.size != source_size:
                raise OpenAIImageError(
                    f"标注层尺寸 {opened.size[0]}x{opened.size[1]} 与首张输入图 "
                    f"{source_size[0]}x{source_size[1]} 不一致，请重新生成标注层"
                )
            if opened.size[0] * opened.size[1] > MARKUP_MAX_PIXELS:
                raise OpenAIImageError("标注层超过 16,777,216 像素上限，请先缩小原图")
            opened.load()
            rgba = opened.convert("RGBA")
            output = io.BytesIO()
            rgba.save(output, format="PNG")
            return output.getvalue()
    except OpenAIImageError:
        raise
    except (OSError, UnidentifiedImageError, ValueError) as error:
        raise OpenAIImageError("标注层不是可读的 PNG 图片") from error


def _normalized_edit_image(path: Path) -> tuple[bytes, tuple[int, int]]:
    from PIL import Image, ImageOps, UnidentifiedImageError
    try:
        with Image.open(path) as opened:
            if getattr(opened, "is_animated", False) or getattr(opened, "n_frames", 1) != 1:
                raise OpenAIImageError("mask edit source must be a static image")
            opened.load()
            oriented = ImageOps.exif_transpose(opened)
            has_alpha = "A" in oriented.getbands() or "transparency" in opened.info
            normalized = oriented.convert("RGBA" if has_alpha else "RGB")
            output = io.BytesIO()
            normalized.save(output, format="PNG")
            return output.getvalue(), normalized.size
    except OpenAIImageError:
        raise
    except (OSError, UnidentifiedImageError, ValueError) as error:
        raise OpenAIImageError("mask edit source is not a readable image") from error


def _normalized_edit_mask(path: Path, source_size: tuple[int, int]) -> bytes:
    from PIL import Image, UnidentifiedImageError
    try:
        with Image.open(path) as opened:
            if opened.format != "PNG" or opened.size != source_size:
                raise OpenAIImageError("mask and source image must have identical PNG dimensions")
            opened.load()
            gray = opened.convert("L")
            rgba = Image.new("RGBA", source_size, (255, 255, 255, 255))
            rgba.putalpha(gray)
            output = io.BytesIO()
            rgba.save(output, format="PNG")
            return output.getvalue()
    except OpenAIImageError:
        raise
    except (OSError, UnidentifiedImageError, ValueError) as error:
        raise OpenAIImageError("mask is not a readable PNG image") from error


def _hk_edits_fields(
    *, model: str, prompt: str, size: object, quality: str | None,
    background: str | None = None, n: int = 1, complexity: str | None = None,
) -> dict:
    fields: dict[str, str] = {"model": model, "prompt": prompt, "n": str(max(1, n))}
    if size:
        fields["size"] = str(size)
    if quality:
        fields["quality"] = quality
    if background:
        fields["background"] = background
    if complexity:
        fields["complexity"] = complexity
    return fields


def _post_image_request(url: str, *, job_id: str | None = None, **kwargs: Any) -> requests.Response:
    try:
        return requests.post(url, **kwargs)
    except requests.RequestException as error:
        details = tls_failure_details(error)
        if details is None:
            raise
        phase, version = details
        retry = isinstance(error, requests.exceptions.SSLError) and initial_handshake_eof(error)
        # Log only generated identifiers and transport metadata. URLs can contain credentials.
        job = f" job={job_id}" if job_id else ""
        prefix = f"图片 POST TLS [{uuid4().hex[:12]}]{job} stage={phase} tls={version or 'unknown'}"

        def report(outcome: str) -> None:
            _log.warning("%s retry=%d result=%s", prefix, int(retry), outcome)

        report("pending" if retry else "not_retried")
        if not retry:
            raise

    try:
        response = requests.post(url, **kwargs)
    except requests.RequestException as second:
        phase, version = tls_failure_details(second) or ("unknown", None)
        report(f"{type(second).__name__} retry_stage={phase} retry_tls={version or 'unknown'}")
        raise
    report(f"HTTP_{response.status_code}")
    return response


def _post_multipart(
    url: str, api_key: str, *, fields: dict, files: list, timeout: float | tuple[float, float],
    job_id: str | None = None,
) -> dict:
    # 不手动设 Content-Type，让 requests 生成 multipart boundary。
    # files 字节已在 _ref_file_parts 预读入内存，重试重发同一份 data/files 安全。
    headers = {"Authorization": f"Bearer {api_key}"}
    for attempt in range(3):
        resp = _post_image_request(url, headers=headers, data=fields, files=files,
                                   timeout=timeout, job_id=job_id)
        if resp.status_code >= 400:
            err = OpenAIImageError(f"image edits api {resp.status_code}: {resp.text[:500]}")
            if (_is_retryable(resp.status_code, resp.text) and attempt < 2
                    and not _is_tuzi_gpt2_auto(url, fields.get("model"), fields.get("size"))):
                time.sleep(1 + attempt)
                continue
            raise err
        return resp.json()
    # 循环只会经 return/raise 退出（末轮瞬时码也走 raise）；防御性兜底。
    raise OpenAIImageError("image edits api: retries exhausted")


def _is_retryable(status_code: int, body: str) -> bool:
    """瞬时码里剔掉确定性错误：网关明说「无可用端点」时重试三轮也只是同一个答案。"""
    if status_code not in _RETRYABLE_STATUS:
        return False
    low = (body or "").lower()
    return not any(marker in low for marker in _FATAL_BODY_MARKERS)


def _is_tuzi_gpt2_auto(url: str, model: object, size: object) -> bool:
    """The verified AUTO Images route must not rebill after an ambiguous gateway failure."""
    return _is_tuzi_gateway(url) and model == "gpt-image-2" and size == "auto"


def _chat_image_url(base_url: str) -> str:
    return f"{_api_root(base_url)}/chat/completions"


def _image_generation_payload(
    *,
    model: str,
    prompt: str,
    size: object,
    n: int,
    image: str | list[str] | None = None,
    quality: str | None = None,
    background: str | None = None,
    complexity: str | None = None,
    gif: dict[str, int] | None = None,
    seedream: bool = False,
    sequential: bool = False,
    seedream_png: bool = True,
) -> dict:
    payload: dict[str, Any] = {
        "model": model,
        "prompt": prompt,
        "n": n,
        "size": size,
        "response_format": "b64_json",
        "stream": False,
    }
    if seedream:  # Ark 专有的两个出图外观参数，**省略都不是安全默认**
        # watermark：Ark 默认 true。实测反证 —— 词元跳动那条路我们从来没发过这个参数，
        # 出来的图右下角照样有「AI 生成」；火山直连/Tuzi 那条路旧版还主动发 true。两条路
        # 的历史产物一张不落全带水印。要不带水印只能显式 false。
        payload["watermark"] = False
        # output_format：Ark 默认 jpeg，而我们把产物一律存成 .png —— 实测 26 张历史产物里
        # 11 张实际是 JPEG，既名实不符又白挨一道有损压缩。立绘要无损，显式要 png。
        # 例外：Tuzi 网关 2026-10 起按白名单收字段，output_format 不在其中会直接 400
        #（「未知字段 ['output_format']」）；watermark 属于「认得但做不到」，只降级不报错。
        if seedream_png:
            payload["output_format"] = "png"
    # Tuzi 可调质量基础型号与其非 VIP 固定别名靠 quality 路由；
    # VIP/HD/NT 与旧版 2.5 型号的档位内建在 model id。
    if quality:
        payload["quality"] = quality
    if background:  # gpt-image：auto/opaque/transparent
        payload["background"] = background
    if complexity:  # gpt-image 2.6：规划强度，与 quality 独立
        payload["complexity"] = complexity
    if gif:  # gpt-image 2.6：动图只走 generations，帧数 / 帧间隔只在 GIF 下有意义
        payload["output_format"] = "gif"
        payload["frame_count"] = gif["frame_count"]
        payload["frame_duration_ms"] = gif["frame_duration_ms"]
    # Seedream / Ark 图生图：image 接受 URL 或 base64 data-url，单张为 str、多张为 list。
    if image:
        payload["image"] = image
    if sequential and n > 1:  # seedream 组图
        payload["sequential_image_generation"] = "auto"
        payload["sequential_image_generation_options"] = {"max_images": n}
    return {k: v for k, v in payload.items() if v is not None}


def normalized_model_id(model: str) -> str:
    """能力判定前的 id 归一 —— 与前端 `web/src/lib/modelFamily.ts` 逐字对齐。

    取最后一个 '/' 之后的尾段（聚合商的 `openai/gpt-image-2` 这类 slug）→ lower()
    → '_' 与 '.' 都归一为 '-'（`nano_banana_pro` / `seedream-5.0-pro` 两种写法都要命中）。
    """
    return (model or "").rsplit("/", 1)[-1].lower().replace("_", "-").replace(".", "-")


def image_family(model: str) -> str:
    """模型族判定 —— 能力矩阵的唯一判据（参考图上限 / quality / 尺寸下限都按它走）。

    规则与前端共用，由 tests/fixtures/capability-matrix.json 锁死。
    provider 不参与族判定：同一个模型走直连还是走聚合商，能力是一样的。
    """
    m = normalized_model_id(model)
    # MJ 走任务代理协议（异步 submit + 轮询），控件形态与其余族完全不同：无尺寸、无质量，
    # 比例/版本/stylize 由渠道锁定。模型 id 形如 mj_fast_imagine / mj_relax_upscale。
    if m.startswith("mj-") or "midjourney" in m or m.startswith("niji"):
        return "midjourney"
    if "gpt-image" in m:
        return "gpt-image"
    from character_workflow.lib.image_size_catalog import gemini_image_options
    if "nano-banana" in m or gemini_image_options(model):
        return "nano-banana"
    if "seedream" in m or "seededit" in m:
        return "seedream"
    return "standard"


# 族名与版本之外，MJ 出图入口的 id 里只允许出现 imagine：聚合商把 blend / upscale / video 等
# 任务动作和 fast / relax / turbo 速度档都挂成独立 id（Tuzi 一族 81 个），它们共用同一个
# imagine 端点或根本不是出图，速度档由生成参数里的 accountFilter 决定。
_MJ_ENTRY_TOKENS = {"mj", "midjourney", "niji", "journey", "imagine"}


def is_midjourney_entry(model: str) -> bool:
    """MJ 族里可以直接作为出图模型登记的 id（mj_imagine、mj-v8.2、niji-7 等）。"""
    if image_family(model) != "midjourney":
        return False
    tokens = [token for token in normalized_model_id(model).split("-") if token]
    return all(token in _MJ_ENTRY_TOKENS or re.fullmatch(r"v?\d+", token) for token in tokens)


def fixed_nano_resolution_quality(model: str) -> str | None:
    """Return the deterministic quality route encoded by a fixed Nano Banana model id."""
    if image_family(model) != "nano-banana":
        return None
    match = re.search(r"-(2k|4k)(?:-vip)?$", normalized_model_id(model))
    return match.group(1) if match else None


# 前缀匹配，长的排前面：`nano-banana-2.1` 归一后是 `nano-banana-2-1`，会被 `nano-banana-2` 吃掉。
# 2.1 于 2026-10-08 实测接收 quality：1k → 1024²、4k → 4096²；3 于 2026-12-09 核对 /api/pricing
# 同样按 quality=1k/2k/4k 阶梯计价（1K=0.12¥ / 2K=0.16¥ / 4K=0.21¥，8K 尚在 Tuzi 适配中）。
_TUZI_NANO_ROUTES = (
    ("gemini-nano-banana-3", "gemini-nano-banana-3", True),
    ("nano-banana-3", "gemini-nano-banana-3", True),
    ("gemini-nano-banana-2-1", "gemini-nano-banana-2.1", True),
    ("nano-banana-2-1", "gemini-nano-banana-2.1", True),
    ("nano-banana-pro", "gemini-3-pro-image-preview", True),
    ("nano-banana-2", "gemini-3.1-flash-image-preview", True),
    ("nano-banana", "gemini-2.5-flash-image", False),
)


def _tuzi_nano_route(model: str) -> tuple[str, bool, str] | None:
    normalized = normalized_model_id(model)
    for alias, canonical, adjustable in _TUZI_NANO_ROUTES:
        if normalized == alias:
            return canonical, adjustable, ""
        if normalized.startswith(f"{alias}-"):
            return canonical, adjustable, normalized[len(alias):]
    return None


def tuzi_outbound_image_model(model: str) -> str:
    """Map Tuzi's public Nano Banana aliases to image-endpoint model ids."""
    route = _tuzi_nano_route(model)
    if route is None:
        return model
    canonical, adjustable, suffix = route
    if adjustable and suffix in {"-2k", "-4k"}:
        return canonical
    return f"{canonical}{suffix}"


def tuzi_image_quality(model: str, quality: str | None) -> str | None:
    """Translate the shared UI quality scale to Tuzi's Gemini image-size values."""
    route = _tuzi_nano_route(model)
    if route is None:
        return None
    _canonical, adjustable, _suffix = route
    if not adjustable:
        # Other gateways may expose quality for this family; Tuzi's official transport does not.
        return None
    normalized = normalized_model_id(model)
    if normalized.endswith(("-vip", "-hd", "-nt")):
        return None
    fixed_quality = fixed_nano_resolution_quality(model)
    if fixed_quality is not None:
        return fixed_quality
    return {"low": "1k", "medium": "2k", "high": "4k"}.get(quality or "", "1k")


def supports_image_quality(model: str) -> bool:
    """图片模型是否暴露独立 quality 选择；与前端 supportsImageQuality 对齐。"""
    family = image_family(model)
    if family == "gpt-image":
        return True
    if family != "nano-banana":
        return False
    return fixed_nano_resolution_quality(model) is None


def supports_image_mask(provider: str, model: str, protocol: str | None = None) -> bool:
    """Whether this configured transport has a verified GPT Image edits endpoint."""
    return (
        image_family(model) == "gpt-image"
        and provider in {"openai", "custom"}
        and protocol in {None, "openai"}
    )


def _hk_image_model(model: str) -> bool:
    """OpenAI-HK 上走 images 端点（支持 size+quality）的模型族。

    走 image_family 而非裸 startswith：大小写、下划线、斜杠 slug 都归一后再判，
    否则 `GPT-Image-2` 会掉进下面的 chat/completions 兜底路径。
    """
    return image_family(model) in ("gpt-image", "nano-banana")


def _quality_param(kwargs: dict) -> str | None:
    params = kwargs.get("params") or {}
    q = kwargs.get("quality") or params.get("quality")
    return q if q in ("low", "medium", "high", "xhigh", "max", "auto") else None


def _background_param(kwargs: dict) -> str | None:
    params = kwargs.get("params") or {}
    background = kwargs.get("background") or params.get("background")
    return background if background in ("auto", "opaque", "transparent") else None


# GPT Image 2.6 规划强度按型号判断，GIF 还需要渠道支持。
GIF_FRAME_COUNT_RANGE = (2, 64)
GIF_FRAME_DURATION_MS_RANGE = (20, 2000)
GIF_DEFAULT_FRAME_COUNT = 9
GIF_DEFAULT_FRAME_DURATION_MS = 200


def supports_image_complexity(model: str) -> bool:
    return normalized_model_id(model).startswith("gpt-image-2-6")


def supports_gif_output(model: str, *, base_url: str | None = None) -> bool:
    # 2026-12-12 实测：Tuzi 的 GIF 走 Chat Completions，只有 2.6 和 2.6-1k 返回动图，
    # Flare / Sunburst 在这个端点直接返回 400。其他渠道仍可用原生 Images 协议。
    return supports_image_complexity(model) and not (
        _is_tuzi_gateway(base_url or "")
        and normalized_model_id(model) in {"gpt-image-2-6-flare", "gpt-image-2-6-sunburst"}
    )


# 能强制透明背景的模型族：Seedream 5.5 的 background=transparent 会压过提示词（2026-11-13 实测：
# 提示词不提透明也出 RGBA；opaque 能压过「透明背景」）。前端 imageControlCaps 同判据。
TRANSPARENT_BACKGROUND_FAMILIES = ("seedream-5-5",)


def _google_image_channel(protocol: str | None, base_url: str | None) -> bool:
    return protocol == "gemini-interactions" or (
        urlsplit(base_url or "").hostname == "generativelanguage.googleapis.com"
    )


def is_tuzi_nb3_channel(provider: str, model: str, *, protocol: str | None = None,
                        base_url: str | None = None) -> bool:
    """Nano Banana 3 via Gemini native :generateContent on verified relays (Tuzi / OpenAI-HK)."""
    return (
        provider in {"custom", "openai"}
        and is_nb3_layer_model(model)
        and (_is_tuzi_gateway(base_url or "") or _is_openai_hk(base_url or ""))
        and protocol in {None, "openai", "gemini-generate-content"}
    )


def supports_transparent_background(provider: str, model: str, *, protocol: str | None = None,
                                    base_url: str | None = None) -> bool:
    normalized = normalized_model_id(model)
    if provider == "openrouter":
        return normalized == "gemini-nano-banana-3"
    if is_tuzi_nb3_channel(provider, model, protocol=protocol, base_url=base_url):
        return True
    if normalized == "gemini-nano-banana-3":
        return provider == "evolink" or _google_image_channel(protocol, base_url)
    return any(family in normalized for family in TRANSPARENT_BACKGROUND_FAMILIES)


def supports_thinking_level(provider: str, model: str, *, protocol: str | None = None,
                            base_url: str | None = None) -> bool:
    nid = normalized_model_id(model)
    if provider == "openrouter":
        return False
    if provider == "evolink":
        return nid == "gemini-nano-banana-3"
    if is_tuzi_nb3_channel(provider, model, protocol=protocol, base_url=base_url):
        return True
    return nid in {"gemini-nano-banana-3", "gemini-nano-banana-2-1"} and (
        _google_image_channel(protocol, base_url)
    )


def _complexity_param(kwargs: dict) -> str | None:
    """high 是官方默认值：不发，省得对字段白名单严格的网关（Tuzi）误报未知字段。"""
    params = kwargs.get("params") or {}
    complexity = kwargs.get("complexity") or params.get("complexity")
    return complexity if complexity in ("low", "medium") else None


def _tuzi_gif_prompt(prompt: str, gif: dict[str, int]) -> str:
    """Tuzi 的 GIF 只认提示词：帧数与帧间隔都写进去（帧数实测会被遵守）。"""
    return f"{prompt}\n生成gif，{gif['frame_count']} 帧，每帧 {gif['frame_duration_ms']} 毫秒，循环播放"


def _gif_params(kwargs: dict) -> dict[str, int] | None:
    params = kwargs.get("params") or {}
    if (kwargs.get("output_format") or params.get("output_format")) != "gif":
        return None
    low, high = GIF_FRAME_COUNT_RANGE
    frame_count = min(high, max(low, int(params.get("frame_count") or GIF_DEFAULT_FRAME_COUNT)))
    low, high = GIF_FRAME_DURATION_MS_RANGE
    duration = int(params.get("frame_duration_ms") or GIF_DEFAULT_FRAME_DURATION_MS)
    duration = min(high, max(low, round(duration / 10) * 10))
    return {"frame_count": frame_count, "frame_duration_ms": duration}


def _check_gif_outputs(paths: list[str], requested: dict[str, int], kwargs: dict) -> None:
    """网关有时忽略帧参数或返回静态图。保留已付费原件，仅在结果中提示差异。"""
    from PIL import Image

    expected = requested["frame_count"]
    interval = requested["frame_duration_ms"]
    static = 0
    for index, path in enumerate(paths, 1):
        if not path.lower().endswith(".gif"):
            static += 1
            continue
        label = f"第 {index} 张 GIF" if len(paths) > 1 else "GIF"
        try:
            with Image.open(path) as image:
                frames = image.n_frames
                if frames < 2:
                    static += 1
                    continue
                # 超长或超大返回只比帧数，不逐帧解码。
                w, h = image.size
                durations = set()
                if frames <= GIF_FRAME_COUNT_RANGE[1] and w * h * frames <= 64_000_000:
                    for i in range(frames):
                        image.seek(i)
                        durations.add(image.info.get("duration"))
        except (OSError, EOFError, SyntaxError, ValueError, IndexError, struct.error, Image.DecompressionBombError):
            _warn(kwargs, f"{label} 已保存，无法核对帧参数")
            continue
        changes = []
        if frames != expected:
            changes.append(f"{frames} 帧（请求 {expected} 帧）")
        if durations and durations != {interval}:
            actual = ("间隔不固定" if len(durations) > 1 else
                      "未标注帧间隔" if None in durations else f"每帧 {durations.pop()} ms")
            changes.append(f"{actual}（请求 {interval} ms）")
        if changes:
            _warn(kwargs, f"{label} 实际为 " + "，".join(changes))
    if static:
        _warn(kwargs, f"网关返回了静态图（{static}/{len(paths)} 张）")


def max_reference_images(model: str) -> int:
    """Return the image-reference limit shared by submission and provider callers."""
    from character_workflow.lib.image_size_catalog import dashscope_image_spec, gemini_reference_limit
    if spec := dashscope_image_spec(model):
        return spec["refs"]
    if model in {"grok-imagine-image", "grok-imagine-image-2.0"}:
        return 1
    if model in {"MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"}:
        return 16
    if (limit := gemini_reference_limit(model)) is not None:
        return limit
    family = image_family(model)
    if family == "seedream":
        return 10
    if family == "gpt-image":
        return 16
    if family == "nano-banana":
        return 3
    return 4


def _max_reference_images(provider: str, model: str) -> int:
    """参考图（图生图输入）数量上限 —— 按**模型族**判，不按 provider。

    - seedream：10（旧代码只认 provider=="seedream"，Tuzi / 词元跳动下的同一模型被砍到 4）
    - gpt-image：16   - nano-banana：3（官方建议 ≤2，放宽到 3）   - 其余：保守 4

    provider 参数保留只为签名兼容调用点；判据已完全交给 image_family。
    与前端 `web/src/lib/referenceLimits.ts` 同表，由 capability-matrix.json 锁死。
    """
    return max_reference_images(model)


def _collect_ref_paths(kwargs: dict, provider: str, model: str) -> list[str]:
    """source_image + reference_images → 去重 + 按厂商/模型上限截断的本地路径列表。"""
    params = kwargs.get("params") or {}
    paths: list[str] = []
    source_image = kwargs.get("source_image") or params.get("source_image")
    if source_image:
        paths.append(str(source_image))
    for ref in (kwargs.get("reference_images") or params.get("reference_images") or []):
        if str(ref) not in paths:
            paths.append(str(ref))
    limit = _max_reference_images(provider, model)
    if len(paths) > limit:
        _warn(kwargs, f"参考图超过该模型上限，只发送了前 {limit} 张（共 {len(paths)} 张）")
    return paths[:limit]


def _reference_image_param(
    kwargs: dict, provider: str, model: str
) -> str | list[str] | None:
    """参考图 → base64 data-url(s)，用于 generations 的 `image` 字段（Ark/seedream 图生图）。

    单张返回 str、多张返回 list、无返回 None。
    """
    min_pixels = _SEEDREAM_MIN_INPUT_PIXELS if image_family(model) == "seedream" else 0
    urls = [
        _image_data_url(p, min_pixels=min_pixels)
        for p in _collect_ref_paths(kwargs, provider, model)
    ]
    if not urls:
        return None
    return urls[0] if len(urls) == 1 else urls


# 词元跳动 seedream-5.0-pro 实测：参考图低于 512² 在参数校验阶段 400
# 「expected the pixel to be at least 262144px」。小卡面（126x174 的技能卡）是常态，
# 发送前等比放大到下限，产物分辨率仍按原图落盘（job_runner 读的是原文件尺寸）。
_SEEDREAM_MIN_INPUT_PIXELS = 262_144


def _image_data_url(path: str, *, min_pixels: int = 0) -> str:
    # 这条协议只收本地文件。网址不能落到 Path()：Win32 会把 `http://x/../..` 的 `..` 按字面
    # 折叠成真实路径，读出的就不是参考图了。
    if path.startswith(("http://", "https://", "data:")):
        raise OpenAIImageError(f"该模型不接受网址参考图，请改用本地文件：{path[:80]}")
    raw = Path(path).read_bytes()
    ext = Path(path).suffix.lstrip(".").lower() or "png"
    mime = "image/jpeg" if ext in ("jpg", "jpeg") else f"image/{ext}"
    if min_pixels:
        upscaled = _upscaled_to_min_pixels(raw, min_pixels)
        if upscaled is not None:
            raw, mime = upscaled, "image/png"
    b64 = base64.b64encode(raw).decode()
    return f"data:{mime};base64,{b64}"


def _upscaled_to_min_pixels(raw: bytes, min_pixels: int) -> bytes | None:
    """像素不足则等比放大到下限，返回 PNG 字节；够大或解不开返回 None（原样发送）。"""
    from PIL import Image, UnidentifiedImageError
    try:
        with Image.open(io.BytesIO(raw)) as opened:
            width, height = opened.size
            if width * height >= min_pixels:
                return None
            scale = math.sqrt(min_pixels / (width * height))
            target = (math.ceil(width * scale), math.ceil(height * scale))
            output = io.BytesIO()
            opened.resize(target, Image.Resampling.LANCZOS).save(output, format="PNG")
            return output.getvalue()
    except (OSError, UnidentifiedImageError, ValueError):
        return None


def _api_root(base_url: str) -> str:
    base = base_url.rstrip("/")
    for suffix in _KNOWN_ENDPOINT_SUFFIXES:
        if base.endswith(suffix):
            base = base[: -len(suffix)]
            break
    parts = urlsplit(base)
    path = parts.path.rstrip("/")
    if not path or path == "/":
        path = "/v1"
    base = urlunsplit((parts.scheme, parts.netloc, path, "", ""))
    return base.rstrip("/")


def _post_json(url: str, api_key: str, payload: dict, *, timeout: float | tuple[float, float],
               job_id: str | None = None) -> dict:
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    for attempt in range(3):
        try:
            resp = _post_image_request(url, headers=headers, json=payload, timeout=timeout,
                                       job_id=job_id)
            if resp.status_code >= 400:
                err = OpenAIImageError(f"image api {resp.status_code}: {resp.text[:500]}")
                # 瞬时网关错误复用网络异常那套退避重试（continue 进下一轮）；其余当场抛。
                if (_is_retryable(resp.status_code, resp.text) and attempt < 2
                        and not _is_tuzi_gpt2_auto(url, payload.get("model"), payload.get("size"))):
                    _retry_pause(attempt)
                    continue
                raise err
            return resp.json()
        except OpenAIImageError:
            raise
        except ValueError as e:
            # 拿到了 200 但响应体不是 JSON：这次调用**已经在上游执行过**（多半也计过费），
            # 重试只会再跑一次完整生成。当场致命，把原文交给上层翻译。
            raise OpenAIImageError(f"image api 响应非 JSON: {e}") from e
        except requests.RequestException as e:
            if not _is_pre_flight_failure(e) or attempt >= 2:
                raise OpenAIImageError(str(e)) from e
            _retry_pause(attempt)
    # 循环只经 return / raise 退出（末轮走上面的 raise）；防御性兜底。
    raise OpenAIImageError("image api: retries exhausted")


def _is_pre_flight_failure(error: BaseException) -> bool:
    """请求是否**确定没能送达上游** —— 只有这类失败重试 / 换家才不会重复计费。

    委托给 `connect_failure.never_sent`（正向识别，认不出的一律算可能已送达）。同步出图端点在图出完之前
    一个字节都不吐，「读超时」与连上后被掐都说明上游可能正在真跑，重试等于再买一次（实测记录见 memory:
    image-upload-timeout-and-gateway-drop）。2026-11-19 起不再用「已送达报文名单、其余算没送达」的反向判断。
    """
    from .connect_failure import never_sent

    return never_sent(error)


def _retry_pause(attempt: int) -> None:
    """退避重试的等待（测试只替换它，不碰全局 time.sleep）。"""
    time.sleep(1 + attempt)


def _write_outputs(payload: dict, output_dir: Path, *, start_index: int = 1) -> list[str]:
    if "choices" in payload:
        payload = _chat_payload_to_image_payload(payload)
    items = payload.get("data")
    if not isinstance(items, list) or not items:
        raise OpenAIImageError(f"image api response missing data: {payload!r}")

    paths: list[str] = []
    for i, item in enumerate(items, start=start_index):
        if not isinstance(item, dict):
            continue
        b64 = item.get("b64_json")
        # 空串防御：Tuzi 在 response_format=url 时仍回 b64_json:""，别把空串当图写出空文件——
        # 落到下面的 url 分支。
        if isinstance(b64, str) and b64:
            paths.append(str(write_image(output_dir, f"v{i}", _decode_b64_image(b64))))
            continue
        if isinstance(item.get("url"), str):
            paths.append(str(write_image(
                output_dir, f"v{i}", _download_image_url(_clean_image_url(item["url"])))))
    if not paths:
        raise OpenAIImageError(f"image api returned no downloadable image: {payload!r}")
    return paths


def _source_image_size(path: str) -> tuple[int, int] | None:
    from PIL import Image, ImageOps, UnidentifiedImageError
    try:
        with Image.open(path) as image:
            return ImageOps.exif_transpose(image).size
    except (OSError, UnidentifiedImageError, ValueError):
        return None


def _scaled_layer_bounds(
    bounds: object, scale_x: float, scale_y: float, width: int, height: int,
) -> object:
    if not isinstance(bounds, dict) or not isinstance(bounds.get("absolute"), (list, tuple)):
        return bounds
    absolute = bounds["absolute"]
    if len(absolute) != 4 or not all(isinstance(value, int) for value in absolute):
        return bounds
    left, top, right, bottom = absolute
    left = min(max(0, round(left * scale_x)), width - 1)
    top = min(max(0, round(top * scale_y)), height - 1)
    # 至少保留 1px，否则缩得太小的图层会把包围盒压成空盒（schema 拒收 left >= right）。
    right = min(max(left + 1, round(right * scale_x)), width)
    bottom = min(max(top + 1, round(bottom * scale_y)), height)
    return {**bounds, "absolute": [left, top, right, bottom]}


def _resample_layer_decomposition(
    items: list[tuple[dict[str, Any], bytes]],
    source_size: tuple[int, int],
) -> list[tuple[dict[str, Any], bytes]]:
    """把整套拆分产物缩到源图分辨率：Seedream 拆图最小出 1K，660×630 的原图会变成 1000+ 像素。

    底图整幅缩放到源图尺寸；每个透明图层的包围盒按同一比例换算，图层像素缩到新包围盒大小，
    这样画布预览、PSD / ZIP 导出、素材节点全部按源图分辨率对齐，不必各自再算一次。
    """
    from PIL import Image
    base = next(item for item in items if item[0]["z_index"] == 0)
    with Image.open(io.BytesIO(base[1])) as base_image:
        base_width, base_height = base_image.size
    width, height = source_size
    if (base_width, base_height) == (width, height) or min(base_width, base_height) <= 0:
        return items
    scale_x, scale_y = width / base_width, height / base_height
    resampled: list[tuple[dict[str, Any], bytes]] = []
    for item, image_bytes in items:
        if item["z_index"] == 0:
            target = (width, height)
            bounds = item.get("bounding_box")
        else:
            bounds = _scaled_layer_bounds(item.get("bounding_box"), scale_x, scale_y, width, height)
            if not isinstance(bounds, dict):
                raise OpenAIImageError("layer decomposition response contains invalid layer metadata")
            left, top, right, bottom = bounds["absolute"]
            target = (right - left, bottom - top)
        with Image.open(io.BytesIO(image_bytes)) as image:
            mode = "RGBA" if item["z_index"] > 0 or image.mode in {"RGBA", "LA", "P"} else "RGB"
            output = io.BytesIO()
            image.convert(mode).resize(target, Image.Resampling.LANCZOS).save(output, format="PNG")
        resampled.append((
            {**item, "size": f"{target[0]}x{target[1]}", "bounding_box": bounds},
            output.getvalue(),
        ))
    return resampled


def _write_layer_decomposition_outputs(
    payload: dict[str, Any],
    output_dir: Path,
    source_size: tuple[int, int] | None = None,
) -> tuple[list[str], dict[str, Any]]:
    """Persist one base plus ordered transparent layers without discarding placement metadata."""
    from PIL import UnidentifiedImageError
    from character_workflow.lib.schemas import LayerDecompositionResult

    items = payload.get("data")
    if not isinstance(items, list) or not items:
        raise OpenAIImageError(f"layer decomposition response missing data: {payload!r}")
    typed_items: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("z_index"), int):
            raise OpenAIImageError("layer decomposition response contains invalid layer metadata")
        typed_items.append(item)
    typed_items.sort(key=lambda item: item["z_index"])

    decoded: list[tuple[dict[str, Any], bytes]] = []
    for item in typed_items:
        b64 = item.get("b64_json")
        url = item.get("url")
        if isinstance(b64, str) and b64:
            image_bytes = _decode_b64_image(b64)
        elif isinstance(url, str) and url:
            image_bytes = _download_image_url(_clean_image_url(url))
        else:
            raise OpenAIImageError("layer decomposition response contains no downloadable image")
        decoded.append((item, image_bytes))
    if source_size is not None and any(item["z_index"] == 0 for item, _ in decoded):
        try:
            decoded = _resample_layer_decomposition(decoded, source_size)
        except (OSError, UnidentifiedImageError, ValueError) as error:
            raise OpenAIImageError(f"layer decomposition outputs could not be resampled: {error}") from error

    paths: list[str] = []
    outputs: list[dict[str, Any]] = []
    for output_index, (item, image_bytes) in enumerate(decoded):
        paths.append(str(write_image(output_dir, f"v{output_index + 1}", image_bytes)))
        outputs.append({
            "output_index": output_index,
            "z_index": item["z_index"],
            "size": item.get("size") or "unknown",
            "output_format": item.get("output_format") or "png",
            "name": item.get("name") or "",
            "description": item.get("description") or "",
            "bounding_box": item.get("bounding_box"),
        })

    raw_usage = payload.get("usage")
    usage = None
    if isinstance(raw_usage, dict):
        usage = {
            key: raw_usage.get(key)
            for key in ("input_images", "generated_images", "output_tokens", "total_tokens")
            if isinstance(raw_usage.get(key), int)
        }
    try:
        result = LayerDecompositionResult.model_validate({
            "outputs": outputs,
            "usage": usage,
        })
    except ValueError as error:
        raise OpenAIImageError(f"invalid layer decomposition metadata: {error}") from error
    return paths, result.model_dump(mode="json")


def _decode_b64_image(value: str) -> bytes:
    if "," in value and value.lstrip().startswith("data:"):
        value = value.split(",", 1)[1]
    return base64.b64decode(value)


def _is_openai_hk(base_url: str) -> bool:
    return "openai-hk.com" in urlsplit(base_url).netloc.lower()


def _is_tuzi_gateway(base_url: str) -> bool:
    host = (urlsplit(base_url).hostname or "").lower()
    return host == "tu-zi.com" or host.endswith(".tu-zi.com")


# HK gpt-image 只接受尺寸表里的精确 WxH；表外值（如 1024x1536）会被按总像素出成
# 正方形（1024×1536=1,572,864 → 1254²）。表来自 openai-hk.com/docs/openai/gpt-image。
# 注意：这是 HK 专有表，真 OpenAI 的 gpt-image 枚举不同，不要套用；nano-banana 收的是
# 比例串（9x16），也不走这里。
_HK_GPT_IMAGE_SIZES: tuple[tuple[int, int], ...] = (
    (1024, 1024), (2048, 2048), (2880, 2880),  # 1:1
    (1280, 720), (2048, 1152), (3840, 2160),  # 16:9
    (720, 1280), (1152, 2048), (2160, 3840),  # 9:16
    (1040, 832), (2080, 1664), (3200, 2560),  # 5:4
    (832, 1040), (1664, 2080), (2560, 3200),  # 4:5
    (1024, 768), (2048, 1536), (3264, 2448),  # 4:3
    (768, 1024), (1536, 2048), (2448, 3264),  # 3:4
    (1008, 672), (2064, 1376), (3504, 2336),  # 3:2
    (672, 1008), (1376, 2064), (2336, 3504),  # 2:3
    (1344, 576), (2016, 864), (3808, 1632),  # 21:9
)


def _snap_hk_gpt_image_size(size: object) -> object:
    """把任意 WxH 吸附到 HK gpt-image 支持的精确尺寸：先比例最近、再像素最近。

    HK gpt-image 表外值会被出成正方形，故必须 snap。`auto` 与非 WxH 串原样返回；
    已在表内的精确值不动。
    """
    if not isinstance(size, str):
        return size
    s = size.strip()
    if s.lower() == "auto" or not re.fullmatch(r"\d+x\d+", s):
        return size
    rw, rh = (int(v) for v in s.split("x"))
    if rw <= 0 or rh <= 0:
        return size
    if (rw, rh) in _HK_GPT_IMAGE_SIZES:
        return s
    req_logratio = math.log(rw / rh)
    req_logpx = math.log(rw * rh)
    best = min(
        _HK_GPT_IMAGE_SIZES,
        key=lambda wh: (
            round(abs(math.log(wh[0] / wh[1]) - req_logratio), 6),  # 比例最近（容忍浮点噪声）
            abs(math.log(wh[0] * wh[1]) - req_logpx),  # 同比例内取像素最近
        ),
    )
    return f"{best[0]}x{best[1]}"


# 像素范围 [1280x720, 2048x2048x1.1025] = [921600, 4624220] 的 seedream 型号。Seedream 5.5 按
# Ark 官方教程与 5.0 pro 同范围；前端 studioSize.ts 的两张表必须同步。
_PRO_PIXEL_RANGE_FAMILIES = ("seedream-5-0-pro", "seedream-5-5")


def _has_pro_pixel_range(model: str) -> bool:
    normalized = normalized_model_id(model)
    return any(family in normalized for family in _PRO_PIXEL_RANGE_FAMILIES)


def _min_pixels_for_seedream(model: str) -> int:
    """seedream 族的最小像素约束 —— 实测值表，按模型 id 子串取。

    3686400：Tuzi 的 doubao-seedream-4-5、词元跳动的 seedream-5.0-lite（1024² 与 960²
    都被拒，报 must be at least 3686400 pixels）。
    921600：词元跳动的 seedream-5.0-pro（960² 通过，实测 88s 出图）；Seedream 5.5 官方范围相同。
    """
    if _has_pro_pixel_range(model):
        return 921_600
    return 3_686_400


def _max_pixels_for_seedream(model: str) -> int:
    """seedream 族的最大像素约束 —— 与下限对称，同样是模型属性、同样按实测值表取。

    16777216（=4096²）：doubao-seedream-4-5（火山直连 / Tuzi）、词元跳动 seedream-5.0-lite。
    4624220：词元跳动 seedream-5.0-pro —— 不到别人的三分之一。Studio 的 4K 档最小的一挡
    4096x2304 就有 9437184 像素，是它上限的两倍，所以选 4K 必报
    `image area must be at most 4624220 pixels`（2026-08-14 实测，画师侧现象就是这条）。
    """
    if _has_pro_pixel_range(model):
        return 4_624_220
    return 16_777_216


def _size_pixels(size: object) -> int:
    match = re.fullmatch(r"(\d+)x(\d+)", str(size).strip()) if size is not None else None
    return int(match.group(1)) * int(match.group(2)) if match else 0


def _normalize_size_for_provider(size: object, is_seedream: bool, model: str = "") -> object:
    # seedream 族的像素约束是**双向**的：低于下限厂商报「must be at least N pixels」，高于
    # 上限报「must be at most N pixels」，两条都在参数校验阶段直接 400。等比缩放到区间内，
    # 其余族原样返回。
    if not is_seedream or not isinstance(size, str):
        return size
    match = re.fullmatch(r"(\d+)x(\d+)", size.strip())
    if not match:
        return size
    width = int(match.group(1))
    height = int(match.group(2))
    pixels = max(1, width * height)
    min_pixels = _min_pixels_for_seedream(model)
    max_pixels = _max_pixels_for_seedream(model)
    if pixels < min_pixels:
        # 向上取整：放大后仍差一个像素会被继续判为不足。
        scale = (min_pixels / pixels) ** 0.5
        return f"{int(width * scale + 0.999999)}x{int(height * scale + 0.999999)}"
    if pixels > max_pixels:
        # 向下取整：缩小后多一个像素就仍然越界。
        scale = (max_pixels / pixels) ** 0.5
        return f"{max(1, int(width * scale))}x{max(1, int(height * scale))}"
    return size


def normalize_image_pixel_size(model: str, size: str) -> str:
    """Canvas preferences can outlive model ordering, so reapply the final family's limits."""
    match = re.fullmatch(r"(\d+)x(\d+)", size.strip())
    if not match:
        return size
    width, height = (int(value) for value in match.groups())
    if width <= 0 or height <= 0:
        return size
    family = image_family(model)
    if family == "seedream":
        return str(_normalize_size_for_provider(size, True, model))
    if family != "gpt-image":
        return size

    max_edge = 3_840
    min_pixels = 655_360
    max_pixels = 8_294_400
    edge = max(width, height)
    if edge > max_edge:
        scale = max_edge / edge
        width *= scale
        height *= scale
    pixels = width * height
    if pixels > max_pixels:
        scale = math.sqrt(max_pixels / pixels)
        width *= scale
        height *= scale
    elif pixels < min_pixels:
        scale = math.sqrt(min_pixels / pixels)
        width *= scale
        height *= scale
    rounded_width = max(16, int(width / 16 + 0.5) * 16)
    rounded_height = max(16, int(height / 16 + 0.5) * 16)
    if rounded_width * rounded_height > max_pixels:
        rounded_width = max(16, int(width / 16) * 16)
        rounded_height = max(16, int(height / 16) * 16)
    return f"{rounded_width}x{rounded_height}"


def _chat_image_payload(
    *,
    prompt: str,
    model: str,
    size: str | None,
    image_paths: list[str] | None = None,
) -> dict:
    text = prompt
    if size:
        text = f"{text}\n\nImage size: {size}"
    if image_paths:
        content: object = []
        for p in image_paths:
            content.append({"type": "image_url", "image_url": {"url": _image_data_url(p)}})
        content.append({"type": "text", "text": text})
    else:
        content = text
    return {
        "model": model,
        "messages": [{"role": "user", "content": content}],
        "stream": False,
    }


def _chat_payload_to_image_payload(payload: dict) -> dict:
    data: list[dict[str, str]] = []
    for choice in payload.get("choices") or []:
        if not isinstance(choice, dict):
            continue
        message = choice.get("message")
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if isinstance(content, str):
            data.extend(_image_items_from_text(content))
        elif isinstance(content, list):
            for part in content:
                if not isinstance(part, dict):
                    continue
                text = part.get("text")
                if isinstance(text, str):
                    data.extend(_image_items_from_text(text))
                image_url = part.get("image_url")
                if isinstance(image_url, dict) and isinstance(image_url.get("url"), str):
                    data.append({"url": image_url["url"]})
    if data:
        return {"data": data}
    raise OpenAIImageError(f"chat image response missing image content: {payload!r}")


def _image_items_from_text(text: str) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []
    for value in re.findall(r"!\[[^\]]*\]\(([^)]+)\)", text):
        items.append(_image_item_from_value(value))
    for value in re.findall(r"https?://[^\s)\"']+", text):
        url = _clean_image_url(value)
        if not any(url == item.get("url") for item in items):
            items.append({"url": url})
    for value in re.findall(r"data:image/[^;\s]+;base64,[A-Za-z0-9+/=\n\r]+", text):
        items.append({"b64_json": value})
    return items


def _image_item_from_value(value: str) -> dict[str, str]:
    if value.startswith("data:image/"):
        return {"b64_json": value}
    return {"url": _clean_image_url(value)}


def _clean_image_url(value: str) -> str:
    url = value.strip().strip("<>")
    if "](" in url:
        url = url.split("](", 1)[0]
    match = re.match(r"https?://[^\s\]\)\"'<>]+", url)
    if match:
        url = match.group(0)
    return url.rstrip(".,;")


def _download_image_url(url: str) -> bytes:
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/125.0.0.0 Safari/537.36"
        ),
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    }
    last_error: BaseException | None = None

    try:
        resp = requests.get(url, headers=headers, timeout=180.0, stream=False)
        if resp.status_code >= 400:
            raise OpenAIImageError(f"download image {resp.status_code}: {url}")
        data = resp.content
        if data:
            return data
    except OpenAIImageError:
        raise
    except (IncompleteRead, requests.RequestException) as e:
        last_error = e

    content = bytearray()
    expected_total: int | None = None
    for _ in range(5):
        resume_offset = len(content)
        request_headers = dict(headers)
        if content:
            request_headers["Range"] = f"bytes={resume_offset}-"
        try:
            with requests.get(
                url,
                headers=request_headers,
                timeout=180.0,
                stream=True,
            ) as resp:
                if resp.status_code >= 400:
                    raise OpenAIImageError(f"download image {resp.status_code}: {url}")
                if content and not _response_matches_range(resp.status_code, resp.headers, resume_offset):
                    content.clear()
                expected_total = _expected_download_size(resp.headers, expected_total)
                for chunk in resp.iter_content(chunk_size=64 * 1024):
                    if chunk:
                        content.extend(chunk)
                if content and (expected_total is None or len(content) >= expected_total):
                    return bytes(content)
        except OpenAIImageError:
            raise
        except (IncompleteRead, requests.RequestException) as e:
            partial = _incomplete_read_partial(e)
            if partial:
                content.extend(partial)
            last_error = e
    fallback = _curl_download_image_url(url, headers)
    if fallback is not None:
        return fallback
    if content and expected_total is None and _looks_like_image(content):
        return bytes(content)
    raise OpenAIImageError("download image failed after retries") from last_error


def _incomplete_read_partial(error: BaseException) -> bytes:
    if isinstance(error, IncompleteRead) and isinstance(error.partial, bytes):
        return error.partial
    for arg in getattr(error, "args", ()):
        if isinstance(arg, BaseException):
            partial = _incomplete_read_partial(arg)
            if partial:
                return partial
    return b""


def _curl_download_image_url(url: str, headers: Mapping[str, str]) -> bytes | None:
    try:
        result = subprocess.run(
            [
                "curl",
                "-sS",
                "-L",
                "--fail",
                "--retry",
                "5",
                "--max-time",
                "180",
                "-A",
                headers["User-Agent"],
                "-H",
                f"Accept: {headers['Accept']}",
                url,
            ],
            check=True,
            capture_output=True,
            **no_window_kwargs(),
        )
    except (FileNotFoundError, subprocess.CalledProcessError):
        return None
    if _looks_like_image(bytearray(result.stdout)):
        return result.stdout
    return None


def _expected_download_size(
    headers: Mapping[str, str],
    fallback: int | None,
) -> int | None:
    content_range = headers.get("Content-Range")
    if content_range and "/" in content_range:
        total = content_range.rsplit("/", 1)[1]
        if total.isdigit():
            return int(total)
    content_length = headers.get("Content-Length")
    if content_length and content_length.isdigit() and not content_range:
        return int(content_length)
    return fallback


def _response_matches_range(
    status_code: int,
    headers: Mapping[str, str],
    resume_offset: int,
) -> bool:
    if resume_offset == 0:
        return True
    content_range = headers.get("Content-Range")
    if status_code != 206 or not content_range:
        return False
    unit, _, remainder = content_range.partition(" ")
    if unit.lower() != "bytes" or "-" not in remainder:
        return False
    start = remainder.split("-", 1)[0]
    return start.isdigit() and int(start) == resume_offset


def _looks_like_image(content: bytearray) -> bool:
    return (
        content.startswith(b"\x89PNG\r\n\x1a\n")
        or content.startswith(b"\xff\xd8\xff")
        or content.startswith(b"GIF87a")
        or content.startswith(b"GIF89a")
        or content.startswith(b"RIFF")
    )
