"""Configured generation models exposed to Canvas tools."""
from character_workflow.lib import keys
from character_workflow.lib.generation_pricing import estimate_submission
from character_workflow.lib.image_size_catalog import image_size_options, is_tuzi_gpt25
from character_workflow.lib.canvas_tool_common import CanvasToolError


def _common_options(options):
    first, *rest = options
    return [value for value in first or [] if all(value in (other or []) for other in rest)] or None


def _image_dimensions(key, model):
    channels = [(key.provider, key.base_url, model.id)]
    if key.provider == "atelier" and model.via:
        channels = [(m.provider, m.base_url, m.model_id) for m in model.via]
    sizes = [image_size_options(*channel) for channel in channels]
    return (_common_options(s["ratios"] for s in sizes),
            _common_options(s["resolutions"] for s in sizes))


def model_configuration(alias: str, model_id: str, kind: str):
    key = keys.find_by_alias(alias)
    if key is not None and not key.enabled:
        raise CanvasToolError("MODEL_UNAVAILABLE", "供应商已停用", 422)
    model = next((m for m in key.models if m.id == model_id), None) if key else None
    if key is None or model is None or (not key.access_key and key.provider != "jimeng_cli"):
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
    else:
        from character_workflow.lib.callers import _provider_render
        if _provider_render(key, model.id) is None:
            raise CanvasToolError("MODEL_UNAVAILABLE", "当前图片模型没有已支持的调用协议", 422)
    return key, model


def model_rows(kind: str, *, external: bool = False) -> list[dict]:
    rows = []
    for key in keys.read_keys_db().keys:
        if external and key.provider == "jimeng_cli":
            continue
        for model in key.models:
            try:
                _, configured = model_configuration(key.alias, model.id, kind)
            except CanvasToolError:
                continue
            if configured.protocol == "declarative":
                if (row := _declarative_row(key, model, kind)) is not None:
                    rows.append(row)
                continue
            from character_workflow.lib.callers.openai_image import (
                fixed_nano_resolution_quality, image_family, max_reference_images,
                supports_gif_output, supports_image_complexity, supports_image_quality,
                supports_transparent_background,
            )
            from character_workflow.lib.video_caps import kling_spec, seedance_limits, vidu_spec
            limits = {"image": max_reference_images(model.id), "video": 0, "audio": 0}
            duration = None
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
            count = {"min": 1, "max": 4} if kind == "image" else {"min": 1, "max": 1}
            if kind == "image" and image_family(model.id) == "midjourney":
                count = {"min": 4, "max": 4}
            quality = (["auto", "low", "medium", "high"]
                       if kind == "image" and supports_image_quality(model.id) else None)
            if kind == "image" and is_tuzi_gpt25(key.base_url, model.id):
                quality = ["low", "medium", "high", "xhigh", "max"]
            complexity = (["low", "medium", "high"]
                          if kind == "image" and supports_image_complexity(model.id) else None)
            price = _default_cost(key, model, kind)
            ratios = resolutions = None
            if kind == "image":
                ratios, resolutions = _image_dimensions(key, model)
            if key.provider == "jimeng_cli":
                from .jimeng_model_caps import caps_for
                caps = caps_for(key.alias, model.id, kind)
                ratios, resolutions = caps["ratios"], caps["resolutions"]
                count = {"min": caps["min_count"], "max": caps["max_count"]}
                if kind == "video":
                    duration = {"min": caps["min_duration"], "max": caps["max_duration"]}
                quality = complexity = None
            rows.append({"alias": key.alias, "provider": key.provider, "model": model.id,
                         "name": model.name, "kind": kind, "protocol": configured.protocol,
                         "reference_limits": limits, "estimated_cost_cny": price,
                         "capabilities": {"count": count, "quality": quality,
                                          "complexity": complexity,
                                          "gif": (kind == "image"
                                                  and supports_gif_output(model.id)),
                                          "transparent_background": (
                                              kind == "image" and supports_transparent_background(
                                                  key.provider, model.id)),
                                          "fixed_quality": (fixed_nano_resolution_quality(model.id)
                                                            if kind == "image" else None),
                                          "size": None, "ratio": ratios, "duration": duration,
                                          "resolution": resolutions},
                         "request_limits": {"max_references": 12},
                         "capability_basis": "当前本地适配器约束；null 表示未确认，prepare 会校验已知限制",
                         "price_basis": "未计价" if price is None else "默认参数生成 1 份的估价，以供应商实际账单为准"})
    return _auto_rows(kind, rows) + rows


def _default_cost(key, model, kind, durations=()):
    params = {}
    if kind == "video":
        params = {"duration": 5 if not durations or 5 in durations else durations[0],
                  "resolution": "720p", "ratio": "16:9"}
    try:
        return estimate_submission(key, model.id, kind, params)
    except (OSError, ValueError, LookupError):
        return None


def _declarative_row(key, model, kind: str) -> dict | None:
    """自定义接口：能力完全取自模板声明，不按模型 id 推断（ADR-0036）。"""
    from character_workflow.lib.http_protocols import declared_for

    declared = declared_for(model)
    if not declared or not declared["available"] or declared["kind"] != kind:
        return None
    images = (declared["reference_images"] if kind == "image"
              else max(declared["reference_images"], declared["frames"]))
    durations = declared["durations"]
    price = _default_cost(key, model, kind, durations)
    return {"alias": key.alias, "provider": key.provider, "model": model.id,
            "name": model.name, "kind": kind, "protocol": "declarative",
            "reference_limits": {"image": images, "video": 0, "audio": 0},
            "estimated_cost_cny": price,
            "capabilities": {"count": {"min": 1, "max": declared["max_count"]},
                             "quality": None, "complexity": None, "gif": False,
                             "transparent_background": False, "fixed_quality": None,
                             "size": None, "ratio": declared["ratios"],
                             "duration": ({"min": min(durations), "max": max(durations)}
                                          if durations else None),
                             "resolution": declared["resolutions"]},
            "request_limits": {"max_references": images},
            "capability_basis": "自定义接口模板声明",
            "price_basis": "未计价" if price is None else "默认参数生成 1 份的估价，以供应商实际账单为准"}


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
        if kind == "image" and members[0]["protocol"] != "declarative":
            for field in ("ratio", "resolution"):
                capabilities[field] = _common_options(m["capabilities"][field] for m in members)
        auto.append({**members[0], "capabilities": capabilities,
                     "estimated_cost_cny": selected["estimated_cost_cny"] if selected else None,
                     "price_basis": selected["price_basis"] if selected else "未计价",
                     "alias": None, "provider": None, "model": route.id,
                     "name": route.name, "route_members": [m.alias for m in route.members]})
    return auto
