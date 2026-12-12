"""Configured generation models exposed to Canvas tools."""
from character_workflow.lib import keys
from character_workflow.lib.smart_upscale import NB3_UPSCALE_EVOLINK_MODEL_ID
from character_workflow.lib.audio_caps import audio_caps
from character_workflow.lib.generation_pricing import estimate_submission
from character_workflow.lib.image_size_catalog import (
    dashscope_image_spec, evolink_image_spec, image_size_options, is_tuzi_gpt25,
)
from character_workflow.lib.canvas_tool_common import CanvasToolError


def _common_options(options):
    first, *rest = options
    return [value for value in first or [] if all(value in (other or []) for other in rest)] or None


def _image_channels(key, model):
    if key.provider == "atelier" and model.via:
        return [(m.provider, m.base_url, m.model_id) for m in model.via]
    return [(key.provider, key.base_url, model.id)]


def _image_dimensions(channels):
    sizes = [image_size_options(*channel) for channel in channels]
    return (_common_options(s["ratios"] for s in sizes),
            _common_options(s["resolutions"] for s in sizes))


def model_configuration(alias: str, model_id: str, kind: str):
    if model_id == NB3_UPSCALE_EVOLINK_MODEL_ID:
        raise CanvasToolError("MODEL_UNAVAILABLE", "请从画布智能超清发起此任务", 422)
    key = keys.find_by_alias(alias)
    if key is not None and not key.enabled:
        raise CanvasToolError("MODEL_UNAVAILABLE", "供应商已停用", 422)
    model = next((m for m in key.active_models if m.id == model_id), None) if key else None
    local_custom = key and key.provider == "custom" and keys.is_local_network_url(key.base_url)
    if key is None or model is None or (not key.access_key and key.provider not in {"jimeng_cli", "pippit_cli", "web_account"} and not local_custom):
        raise CanvasToolError("MODEL_UNAVAILABLE", "模型没有在本机配置，请先在设置中配置", 422)
    modalities = key.modalities or (["image"] if key.capabilities else [])
    if (model.modality is not None and model.modality != kind) or (
        model.modality is None and kind not in modalities
    ):
        raise CanvasToolError("MODEL_UNAVAILABLE", "当前模型不支持此生成类型", 422)
    if kind == "video":
        from character_workflow.lib.callers import _effective_protocol
        from character_workflow.lib.callers.video_registry import VIDEO_ADAPTERS
        protocol = _effective_protocol(key, model.id)
        if protocol not in VIDEO_ADAPTERS:
            raise CanvasToolError("MODEL_UNAVAILABLE", "当前视频模型没有已支持的调用协议", 422)
        model = model.model_copy(update={"protocol": protocol})
    elif kind == "audio":
        if audio_caps(key, model) is None:
            raise CanvasToolError("MODEL_UNAVAILABLE", "当前音频模型没有可用的生成协议", 422)
    else:
        from character_workflow.lib.callers import _provider_render
        from character_workflow.lib.callers.image_registry import IMAGE_ADAPTERS
        if model.protocol not in IMAGE_ADAPTERS and _provider_render(key, model.id) is None:
            raise CanvasToolError("MODEL_UNAVAILABLE", "当前图片模型没有已支持的调用协议", 422)
    return key, model


def model_rows(kind: str, *, external: bool = False) -> list[dict]:
    rows = []
    for key in keys.read_keys_db().keys:
        if external and key.provider in {"jimeng_cli", "web_account"}:
            continue
        for model in key.active_models:
            try:
                _, configured = model_configuration(key.alias, model.id, kind)
            except CanvasToolError:
                continue
            from character_workflow.lib.callers.openai_image import (
                fixed_nano_resolution_quality, image_family, is_tuzi_nb3_channel, max_reference_images,
                supports_gif_output, supports_image_complexity, supports_image_quality,
                supports_thinking_level, supports_transparent_background,
            )
            from character_workflow.lib.video_caps import (
                happywan_spec, kling_spec, magi_spec, seedance_limits, vidu_spec,
            )
            limits = {"image": max_reference_images(model.id), "video": 0, "audio": 0}
            duration = None
            audio = audio_caps(key, configured) if kind == "audio" else None
            if audio:
                limits = {"image": audio.max_reference_images,
                          "audio": audio.max_reference_audios, "video": audio.max_reference_videos}
            if kind == "video":
                caps = seedance_limits(model.id) if configured.protocol == "seedance" else None
                image_limit = None if configured.protocol == "openrouter" else 2
                if configured.protocol == "dashscope":
                    normalized = model.id.lower()
                    if "video-edit" in normalized:
                        continue  # Local video references are not supported by this transport.
                    image_limit = 9 if "r2v" in normalized else (1 if "i2v" in normalized else 0)
                limits = {"image": caps.max_images if caps else image_limit,
                          "video": caps.max_videos if caps else 0,
                          "audio": caps.max_audios if caps else 0}
                if caps and caps.min_duration is not None and caps.max_duration is not None:
                    duration = {"min": caps.min_duration, "max": caps.max_duration}
                kling = (kling_spec(model.id)
                         if configured.protocol in ("klingai", "evolink") else None)
                if kling:
                    # EvoLink 参考视频只收公网直链，画布素材是本地文件 → 不开视频输入。
                    limits = {"image": kling.max_frames + kling.max_images,
                              "video": 0 if configured.protocol == "evolink" else kling.max_videos,
                              "audio": 0}
                    duration = {"min": kling.min_duration, "max": kling.max_duration}
                vidu = vidu_spec(model.id) if configured.protocol == "vidu" else None
                if vidu:
                    limits = {"image": max(vidu.max_frames, vidu.max_images),
                              "video": 0,
                              "audio": vidu.max_audios}
                    duration = {"min": vidu.min_duration, "max": vidu.max_duration}
                magi = (magi_spec(model.id)
                        if configured.protocol in ("magi", "zhenzhen-video", "evolink") else None)
                if magi:
                    evo = configured.protocol == "evolink"
                    limits = {"image": magi.max_images,
                              "video": 0 if evo else magi.max_videos,
                              "audio": 0 if evo else magi.max_audios}
                    duration = {"min": magi.min_duration, "max": magi.max_duration}
                    ratios, resolutions = list(magi.ratios), list(magi.resolutions)
                hw = (happywan_spec(model.id)
                      if configured.protocol in ("happywan", "zhenzhen-video", "evolink", "openrouter") else None)
                if hw:
                    limits = {"image": max(hw.max_frames, hw.max_images),
                              "video": hw.max_videos,
                              "audio": hw.max_audios}
                    duration = {"min": hw.min_duration, "max": hw.max_duration}
                    ratios = [r for r in hw.ratios if not (configured.protocol == "openrouter" and r == "adaptive")]
                    resolutions = (
                        [r.lower() for r in hw.resolutions]
                        if configured.protocol in ("openrouter", "evolink", "zhenzhen-video")
                        else list(hw.resolutions)
                    )
            count = {"min": 1, "max": 4} if kind == "image" else {"min": 1, "max": 1}
            if kind == "image" and image_family(model.id) == "midjourney":
                count = {"min": 4, "max": 4}
            quality = (["auto", "low", "medium", "high"]
                       if kind == "image" and supports_image_quality(model.id) else None)
            if kind == "image" and is_tuzi_gpt25(key.base_url, model.id):
                quality = ["low", "medium", "high", "xhigh", "max"]
            complexity = None
            gif = False
            price = None if audio and audio.price_unit == "minute" else _default_cost(key, model, kind)
            ratios = resolutions = None
            if kind == "image":
                channels = _image_channels(key, model)
                ratios, resolutions = _image_dimensions(channels)
                if all(provider != "openrouter" and supports_image_complexity(mid)
                       for provider, _, mid in channels):
                    complexity = ["low", "medium", "high"]
                    gif = all(supports_gif_output(mid, base_url=url) for _, url, mid in channels)
            if configured.protocol == "xai-image":
                limits.update(image=1)
                count = {"min": 1, "max": 1}
                ratios, resolutions = [], []
                quality = complexity = None
            if configured.protocol == "xai-video":
                from .callers.xai_media import VIDEO_RATIOS, video_resolutions
                limits.update(image=2 if model.id == "grok-imagine-video-1.5" else 1)
                duration = {"min": 1, "max": 15}
                ratios, resolutions = list(VIDEO_RATIOS), list(video_resolutions(model.id))
            if configured.protocol == "minimax-image":
                quality = complexity = None
                limits.update(image=16)
            if configured.protocol == "minimax-video":
                from .callers.minimax_h3 import VIDEO_RATIOS, video_options
                options, minimum = video_options(model.id)
                ratios, resolutions = list(VIDEO_RATIOS), list(options)
                limits.update(image=9)
                duration = {"min": minimum, "max": 15}
            if configured.protocol == "dashscope-image" and (spec := dashscope_image_spec(model.id)):
                limits["image"] = spec["refs"]
                count["max"] = spec["count"]
            if configured.protocol == "evolink" and (spec := evolink_image_spec(model.id)):
                limits["image"] = spec["refs"]
                count = {"min": 1, "max": spec["count"]}
                quality = None
            if configured.protocol == "agnes-image":
                count = {"min": 1, "max": 1}
            if configured.protocol == "agnes-video":
                from .callers.agnes_media import VIDEO_RATIOS
                limits.update(image=5, audio=3, video=0)
                duration = {"min": 4, "max": 12}
                ratios = list(VIDEO_RATIOS)
                resolutions = ["720P", "1080P", "1K", "2K"] if model.id == "agnes-video-2.5" else ["720P"]
            if configured.protocol in {"runninghub-workflow", "runninghub-app"}:
                limits = {"image": sum(i.type == "image" for i in configured.workflow_inputs or []),
                          "video": 0, "audio": 0}
                count = {"min": 1, "max": 1}
                duration = price = quality = ratios = resolutions = None
            if configured.protocol == "gemini-interactions":
                quality = None
            if kind == "image" and is_tuzi_nb3_channel(
                key.provider, model.id, protocol=configured.protocol, base_url=key.base_url,
            ):
                quality = None
            if configured.protocol == "modelscope-image" and "image" not in configured.input_modalities and not any(
                hint in model.id.lower() for hint in ("edit", "klein", "kontext")
            ):
                limits.update(image=0)
            if configured.protocol == "modelscope-video":
                from .callers.modelscope import video_durations
                seconds = video_durations(model.id)
                duration = {"min": min(seconds), "max": max(seconds)}
                limits.update(image=0 if "t2v" in model.id.lower() else 1, video=0, audio=0)
                resolutions, ratios = ["768x1280", "1280x768"], []
            if configured.protocol == "gemini-omni":
                limits.update(image=6)
                duration = {"min": 3, "max": 15}
                ratios, resolutions = ["16:9", "9:16"], ["360p", "720p", "1080p", "4k"]
            if key.provider == "web_account":
                limits = {"image": model.max_refs or 0, "video": 0, "audio": 0}
                count = {"min": 1, "max": model.max_n or 1}
                quality = complexity = ratios = resolutions = duration = price = None
            if key.provider == "jimeng_cli":
                from .jimeng_model_caps import caps_for
                caps = caps_for(key.alias, model.id, kind)
                ratios, resolutions = caps["ratios"], caps["resolutions"]
                count = {"min": caps["min_count"], "max": caps["max_count"]}
                if kind == "video":
                    duration = {"min": caps["min_duration"], "max": caps["max_duration"]}
                    if refs := caps.get("m2v_refs"):
                        limits = {"image": max(refs.get("image", 0), caps["max_frames"]),
                                  "video": refs.get("video", 0), "audio": refs.get("audio", 0)}
                quality = complexity = None
            raw_name = model.name or model.id
            display_name = raw_name.removeprefix("models/") if raw_name == model.id else raw_name
            rows.append({"alias": key.alias, "provider": key.provider, "model": model.id,
                         "name": display_name, "kind": kind, "protocol": configured.protocol,
                         "reference_limits": limits, "estimated_cost_cny": price,
                         "capabilities": {**({"tasks": list(audio.tasks)} if audio else {}),
                                          "count": count, "quality": quality,
                                          "complexity": complexity,
                                          "gif": complexity is not None and gif,
                                          "transparent_background": (
                                              kind == "image" and supports_transparent_background(
                                                  key.provider, model.id, protocol=configured.protocol,
                                                  base_url=key.base_url)),
                                          "thinking_level": (["minimal", "medium", "high"]
                                              if kind == "image" and supports_thinking_level(
                                                  key.provider, model.id, protocol=configured.protocol,
                                                  base_url=key.base_url) else None),
                                          "fixed_quality": (fixed_nano_resolution_quality(model.id)
                                                            if kind == "image" else None),
                                          "size": None, "ratio": ratios, "duration": duration,
                                          "resolution": resolutions},
                         "request_limits": {"max_references": 12},
                         "capability_basis": "当前本地适配器约束；null 表示未确认，prepare 会校验已知限制",
                         "price_basis": "未计价" if price is None else "默认参数生成 1 份的估价，以供应商实际账单为准"})
    return _auto_rows(kind, rows) + rows


def _default_cost(key, model, kind):
    params = {}
    if kind == "video":
        params = {"duration": 5,
                  "resolution": "720p", "ratio": "16:9"}
    try:
        return estimate_submission(key, model.id, kind, params)
    except (OSError, ValueError, LookupError):
        return None


def _auto_rows(kind: str, rows: list[dict]) -> list[dict]:
    """多家共有的模型加一行「自动」（alias 为 None，model 是路由 id）；组内每家都可用才给。"""
    from character_workflow.lib.model_routes import list_routes, route_preview

    by_member = {(row["alias"], row["model"]): row for row in rows}
    auto = []
    for route in list_routes(kind):
        members = [by_member.get((m.alias, m.model_id)) for m in route.members]
        if len(members) < 2 or any(row is None for row in members):
            continue
        _, candidate, _ = route_preview(route)
        selected = next((m for m in members if m["alias"] == candidate), None)
        capabilities = dict(members[0]["capabilities"])
        if kind == "image":
            for field in ("ratio", "resolution", "thinking_level"):
                capabilities[field] = _common_options(m["capabilities"][field] for m in members)
            capabilities["transparent_background"] = all(
                m["capabilities"]["transparent_background"] for m in members
            )
            capabilities["count"] = {
                "min": max(m["capabilities"]["count"]["min"] for m in members),
                "max": min(m["capabilities"]["count"]["max"] for m in members),
            }
        auto.append({**members[0], "capabilities": capabilities,
                     "estimated_cost_cny": selected["estimated_cost_cny"] if selected else None,
                     "price_basis": selected["price_basis"] if selected else "未计价",
                     "alias": None, "provider": None, "model": route.id,
                     "name": route.name, "route_members": [m.alias for m in route.members]})
    return auto
