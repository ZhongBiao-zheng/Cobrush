"""贞贞工坊（api.seedance.nz）视频 caller（协议 `zhenzhen-video`）。

当前覆盖：
- MAGI-2（`magi-2`、`magi-2-global`）：文生 / 首尾帧 / 全模态参考合一
- （第 4 批扩展）HappyWan 12 款 SKU（Standard/Prime × 国内/海外 × t2v/i2v/r2v）

公共特性：
- 统一提交 `POST /v1/video/generations`，轮询 `GET /v1/video/generations/{id}`
- 本地图片/视频/音频 ≤50 MB 经免费 `POST /v1/files/upload` 换取 24h 公网直链（超限回退 OSS）
- 终态从 `data.usage` 回写 `actual_cost_cny`
"""
from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

from character_workflow.lib import keys as _keys
from character_workflow.lib.callers import zhenzhen_common as zz
from character_workflow.lib.callers.klingai_video import split_references
from character_workflow.lib.video_caps import HappyWanSpec, happywan_spec, magi_spec

_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
_VIDEO_EXTS = {".mp4", ".mov"}
_AUDIO_EXTS = {".wav", ".mp3"}


def _build_magi_request(prompt: str, model: str, params: dict[str, Any], key: Any) -> dict[str, Any]:
    spec = magi_spec(model)
    if spec is None:
        raise zz.ZhenzhenError(f"不是 MAGI-2 模型: {model!r}")
    text = (prompt or "").strip()
    if not text:
        raise zz.ZhenzhenError("MAGI-2 需要非空提示词")
    if len(text) > 15_000:
        raise zz.ZhenzhenError("MAGI-2 提示词不能超过 15000 字")

    first, last, refs = split_references(params)
    videos = [str(item) for item in (params.get("reference_videos") or []) if item]
    audios = [str(item) for item in (params.get("reference_audios") or []) if item]
    if last and not first:
        raise zz.ZhenzhenError("MAGI-2 不支持只设置尾帧，请先设置首帧")
    if (first or last) and (refs or videos or audios):
        raise zz.ZhenzhenError("MAGI-2 首尾帧不能与全能参考素材混用")
    if len(refs) > spec.max_images:
        raise zz.ZhenzhenError(f"MAGI-2 最多参考 {spec.max_images} 张图片")
    if len(videos) > spec.max_videos:
        raise zz.ZhenzhenError(f"MAGI-2 最多参考 {spec.max_videos} 段视频")
    if len(audios) > spec.max_audios:
        raise zz.ZhenzhenError(f"MAGI-2 最多参考 {spec.max_audios} 段音频")

    raw_dur = params.get("duration")
    seconds = spec.default_duration if raw_dur is None else int(raw_dur)
    if not spec.min_duration <= seconds <= spec.max_duration:
        raise zz.ZhenzhenError(f"MAGI-2 时长必须在 {spec.min_duration}–{spec.max_duration} 秒之间")

    resolution = str(params.get("resolution") or "1080p").strip().lower()
    if resolution != "1080p":
        raise zz.ZhenzhenError(f"MAGI-2 仅支持 1080p，不支持 {resolution}")

    ratio = str(params.get("ratio") or params.get("aspect_ratio") or "").strip()
    if ratio in ("adaptive", "auto"):
        ratio = ""
    if ratio and ratio not in spec.ratios:
        raise zz.ZhenzhenError(f"MAGI-2 不支持画幅 {ratio}")

    metadata: dict[str, Any] = {
        "resolution": "1080p",
        "generate_audio": True if params.get("generate_audio") is None else bool(params.get("generate_audio")),
    }
    if ratio:
        metadata["ratio"] = ratio
    seed = params.get("seed")
    if seed is not None and int(seed) >= 0:
        metadata["seed"] = int(seed)

    body: dict[str, Any] = {
        "model": model,
        "prompt": text,
        "seconds": str(seconds),
        "metadata": metadata,
    }
    if first:
        metadata["generation_type"] = "frame"
        frame_files = [first, *([last] if last else [])]
        body["images"] = [
            zz.ensure_public_url(
                item, base_url=key.base_url, api_key=key.access_key,
                allowed_exts=_IMAGE_EXTS, kind_label="首尾帧图",
            )
            for item in frame_files
        ]
    elif refs or videos or audios:
        metadata["generation_type"] = "reference"
        if refs:
            body["images"] = [
                zz.ensure_public_url(
                    item, base_url=key.base_url, api_key=key.access_key,
                    allowed_exts=_IMAGE_EXTS, kind_label="参考图",
                )
                for item in refs
            ]
        if videos:
            v_urls = [
                zz.ensure_public_url(
                    item, base_url=key.base_url, api_key=key.access_key,
                    allowed_exts=_VIDEO_EXTS, kind_label="参考视频",
                )
                for item in videos
            ]
            metadata["video_url"] = v_urls[0] if len(v_urls) == 1 else v_urls
        if audios:
            metadata["audio_urls"] = [
                zz.ensure_public_url(
                    item, base_url=key.base_url, api_key=key.access_key,
                    allowed_exts=_AUDIO_EXTS, kind_label="参考音频",
                )
                for item in audios
            ]
    else:
        metadata["generation_type"] = "text"
    return body


def _build_happywan_request(
    prompt: str, model: str, params: dict[str, Any], key: Any, spec: HappyWanSpec,
) -> dict[str, Any]:
    text = (prompt or "").strip()
    if not text:
        raise zz.ZhenzhenError(f"{spec.label} 需要非空提示词")
    if len(text) > 20_000:
        raise zz.ZhenzhenError(f"{spec.label} 提示词不能超过 20000 字")
    video_task = str(params.get("video_task") or "generate").strip().lower()
    if video_task not in spec.tasks:
        raise zz.ZhenzhenError(f"{model} 不支持该任务模式（{video_task}）")

    first, last, refs = split_references(params)
    videos = [str(item) for item in (params.get("reference_videos") or []) if item]
    audios = [str(item) for item in (params.get("reference_audios") or []) if item]
    sku = spec.sku_mode

    if sku == "t2v" and (first or last or refs or videos or audios):
        raise zz.ZhenzhenError(f"{model} 仅支持文生视频，请改用 i2v 或 r2v 型号")
    if sku == "i2v":
        if refs or videos or audios:
            raise zz.ZhenzhenError(f"{model} 仅支持首尾帧图生视频，全模态参考请改用 r2v 型号")
        if not first:
            raise zz.ZhenzhenError(f"{model} 需要至少 1 张首帧图片")
    if sku == "r2v":
        if first or last:
            raise zz.ZhenzhenError(f"{model} 为参考生视频型号，首尾帧请改用 i2v 型号")
        if video_task == "edit" and not videos:
            raise zz.ZhenzhenError("视频编辑至少需要 1 段参考视频")
        if video_task == "extend":
            if not videos:
                raise zz.ZhenzhenError("视频延长至少需要 1 段源视频")
            if refs or audios:
                raise zz.ZhenzhenError("视频延长仅支持输入视频，不能同时传入图片或音频")
        if not (refs or videos or audios):
            raise zz.ZhenzhenError(f"{model} 至少需要一种参考素材（图片、视频或音频）")
        if len(refs) > spec.max_images or len(videos) > spec.max_videos or len(audios) > spec.max_audios:
            raise zz.ZhenzhenError(
                f"{spec.label} 最多参考 {spec.max_images} 张图、{spec.max_videos} 个视频、{spec.max_audios} 段音频"
            )

    resolution = str(params.get("resolution") or "720p").strip().lower()
    if resolution not in {"480p", "720p", "1080p"}:
        raise zz.ZhenzhenError(f"{spec.label} 不支持分辨率 {resolution}")

    ratio = str(params.get("ratio") or params.get("aspect_ratio") or "adaptive").strip()
    if video_task in {"edit", "extend"}:
        ratio = "adaptive"
    elif ratio == "auto":
        ratio = "adaptive"
    elif ratio not in spec.ratios:
        raise zz.ZhenzhenError(f"{spec.label} 不支持画幅 {ratio}")

    metadata: dict[str, Any] = {
        "resolution": resolution,
        "ratio": ratio,
        "generate_audio": True if params.get("generate_audio") is None else bool(params.get("generate_audio")),
    }
    body: dict[str, Any] = {"model": model, "prompt": text, "metadata": metadata}
    if video_task == "edit":
        metadata["duration"] = -1
    else:
        raw_dur = params.get("duration")
        seconds = spec.default_duration if raw_dur is None else int(raw_dur)
        if seconds == -1:
            metadata["duration"] = -1
        else:
            if not spec.min_duration <= seconds <= spec.max_duration:
                raise zz.ZhenzhenError(f"{spec.label} 时长必须在 {spec.min_duration}–{spec.max_duration} 秒之间")
            body["seconds"] = str(seconds)

    if sku == "i2v":
        frames = [first, *([last] if last else [])]
        body["images"] = [
            zz.ensure_public_url(
                item, base_url=key.base_url, api_key=key.access_key,
                allowed_exts=_IMAGE_EXTS, kind_label="首尾帧图",
            )
            for item in frames
        ]
    elif sku == "r2v":
        metadata["reference_task_type"] = "reference" if video_task == "generate" else video_task
        if refs:
            body["images"] = [
                zz.ensure_public_url(
                    item, base_url=key.base_url, api_key=key.access_key,
                    allowed_exts=_IMAGE_EXTS, kind_label="参考图",
                )
                for item in refs
            ]
        if videos:
            v_urls = [
                zz.ensure_public_url(
                    item, base_url=key.base_url, api_key=key.access_key,
                    allowed_exts=_VIDEO_EXTS, kind_label="参考视频",
                )
                for item in videos
            ]
            metadata["video_url"] = v_urls[0] if len(v_urls) == 1 else v_urls
        if audios:
            metadata["audio_urls"] = [
                zz.ensure_public_url(
                    item, base_url=key.base_url, api_key=key.access_key,
                    allowed_exts=_AUDIO_EXTS, kind_label="参考音频",
                )
                for item in audios
            ]
    return body


def build_request(prompt: str, model: str, params: dict[str, Any], key: Any) -> dict[str, Any]:
    if magi_spec(model) is not None:
        return _build_magi_request(prompt, model, params, key)
    hw = happywan_spec(model)
    if hw is not None and hw.sku_mode is not None:
        return _build_happywan_request(prompt, model, params, key, hw)
    raise zz.ZhenzhenError(f"贞贞工坊暂不支持该视频模型: {model!r}")


def _extract_video_url(payload: dict[str, Any]) -> str:
    outer = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    inner = outer.get("data") if isinstance(outer.get("data"), dict) else {}
    content = inner.get("content") if isinstance(inner.get("content"), dict) else {}
    for candidate in (
        outer.get("result_url"),
        payload.get("result_url"),
        content.get("video_url"),
        outer.get("video_url"),
        payload.get("video_url"),
    ):
        if isinstance(candidate, str) and candidate.startswith(("http://", "https://")):
            return candidate
    raise zz.ZhenzhenError("贞贞工坊视频任务成功但未返回视频地址")


def render_video(
    *,
    prompt: str,
    model: str,
    alias: str | None,
    output_dir: Path | str,
    params: dict[str, Any] | None = None,
    max_polls: int = 240,
    poll_interval: float = 6.0,
    on_phase: Callable[[str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    on_task_id: Callable[[str], None] | None = None,
    on_submission: Callable[[dict[str, Any]], None] | None = None,
    on_params_changed: Callable[[], None] | None = None,
    **_kwargs: Any,
) -> list[str]:
    options = params if params is not None else {}
    key = _keys.find_by_alias(alias) if alias else None
    if key is None:
        raise zz.ZhenzhenError(f"未找到 Key: {alias}")

    resume = _kwargs.get("resume_video")
    report = _kwargs.get("on_resume_state")
    endpoint = "/v1/video/generations"
    task_ids: list[str] = []
    if resume:
        task_ids = [str(item["id"]) for item in resume.get("tasks") or []]
    else:
        body = build_request(prompt, model, options, key)
        n = max(1, min(4, int(options.get("n") or 1)))
        for index in range(n):
            if should_cancel and should_cancel():
                raise zz.ZhenzhenError("生成已按请求停止")
            task_id = zz.submit_generation(
                base_url=key.base_url,
                api_key=key.access_key,
                endpoint_path=endpoint,
                body=body,
                attempt=index + 1,
                on_submission=on_submission,
                noun="视频",
            )
            if on_task_id:
                on_task_id(task_id)
            task_ids.append(task_id)
            if report:
                report({"tasks": [{"id": item} for item in task_ids]})
    if on_phase:
        on_phase("sent")

    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    paths: list[str] = []
    total_cost: float | None = None
    for index, task_id in enumerate(task_ids, 1):
        payload = zz.poll_task(
            base_url=key.base_url,
            api_key=key.access_key,
            endpoint_path=endpoint,
            task_id=task_id,
            max_polls=max_polls,
            poll_interval=poll_interval,
            should_cancel=should_cancel,
        )
        cost = zz.extract_usage_cny(payload)
        if cost is not None:
            total_cost = (total_cost or 0.0) + cost
        video_url = _extract_video_url(payload)
        if on_phase and not paths:
            on_phase("downloading")
        video_bytes = zz.download_bytes(video_url, base_url=key.base_url, max_mb=512)
        target = out_dir / f"v{index}.mp4"
        target.write_bytes(video_bytes)
        paths.append(str(target))

    if total_cost is not None:
        options["actual_cost_cny"] = round(total_cost, 6)
        if on_params_changed:
            on_params_changed()
    return paths
