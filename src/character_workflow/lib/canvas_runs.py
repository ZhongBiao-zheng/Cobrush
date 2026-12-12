"""Canvas generation runs: freeze drafts, transact jobs, and commit durable results."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import ValidationError

from character_workflow.lib.smart_upscale import NB3_UPSCALE_EVOLINK_MODEL_ID
from character_workflow.lib import data_root
from character_workflow.lib.collab_borrow import (
    BorrowedGeneration, candidate_costs, is_borrowed, mark_borrowed_result, staged_canvas_name,
)
from character_workflow.lib.atomic_io import atomic_write_bytes, atomic_write_json
from character_workflow.lib.canvas_locks import (
    _read_locks_unlocked, assert_result_stack_regeneration_allowed, effective_locked_node_ids,
)
from character_workflow.lib.canvas_projects import (
    canvas_node_has_pending_run,
    canvas_project_dir,
    canvas_project_lock_path,
    _write_canvas_document_unlocked,
)
from character_workflow.lib.canvas_ui import (
    CanvasUiPreferencesError,
    read_canvas_ui_preferences,
)
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.job_runner import (
    JobExecutionBusy,
    image_dimensions,
    is_valid_audio,
    record_terminal_health,
    run_job,
)
from character_workflow.lib.media_probe import video_dimensions, video_duration_ms
from character_workflow.lib.jobs import (
    _load_job,
    has_resumable_comfyui_task, has_resumable_jimeng_task, has_resumable_pippit_task, has_resumable_runninghub_task,
    job_lock,
    list_jobs,
    new_job_id,
    read_job,
    update_job_status,
    write_job_under_lock,
)
from character_workflow.lib.keys import KeySpec, ModelSpec, model_modality, read_keys_db, size_channel
from character_workflow.lib.model_routes import NoSuchRouteError, resolve_auto
from character_workflow.lib.prompt_variables import resolve_prompt_variables
from character_workflow.lib.schemas import (
    CANVAS_DRAFT_PARAM_FIELDS,
    CanvasActor,
    CanvasContentVersion,
    CanvasDocument,
    CanvasGenerationModelSelection,
    CanvasGenerationDraft,
    CanvasGenerationSnapshot,
    CanvasAudioNode,
    CanvasContentNodeData,
    CanvasImageNode,
    CanvasImageEditNode,
    CanvasImageEditOptions,
    CanvasInputConnection,
    CanvasMaterialConnection,
    CanvasJobContext,
    CanvasJobOutputOrigin,
    CanvasLayerDecompositionOrigin,
    CanvasLayerStackLayer,
    CanvasLayerStackNode,
    CanvasMediaDisplay,
    CanvasMediaNodeData,
    CanvasMediaVersion,
    CanvasNode,
    CanvasResultCandidate,
    CanvasSize,
    CanvasSnapshotInput,
    MJ_REFERENCE_ROLES,
    CanvasTextNode,
    CanvasTextNodeData,
    CanvasTextRevision,
    CanvasTextVersion,
    CanvasUserMaskOrigin,
    CanvasVideoNode,
    Job,
    JobKind,
    JobParams,
    JobStatus,
    canvas_allowed_draft_params,
)


_MENTION = re.compile(r"@\[node:([^\]]+)\]")
_OUTPUT_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".opus": "audio/ogg",
    ".aac": "audio/aac",
    ".pcm": "audio/pcm",
    ".srt": "application/x-subrip",
}
_REVERSE_PROMPT_PRESET_ID = "canvas.reverse_prompt"
_REVERSE_PROMPT_PRESET_VERSION = 1
_ANGLE_PROMPT_PRESET_ID = "canvas.angle_edit"
_ANGLE_PROMPT_PRESET_VERSION = 1
_SMART_UPSCALE_PRESET_ID = "canvas.smart_upscale"
_SMART_UPSCALE_PRESET_VERSION = 1
# 提示词留空、只连了图片 / 视频 / 音频时发给模型的指令。
_EMPTY_PROMPT_INSTRUCTION = "请根据参考素材进行创作。"
_REVERSE_PROMPT = (
    "分析唯一附带的图片，写出一段可以直接用于图像生成模型的中文提示词。"
    "准确描述主体、动作或状态、构图、场景、光线、色彩、材质、镜头视角与画面风格；"
    "只写图中能够判断的内容，不虚构品牌、人物身份或文字含义。"
    "不要解释分析过程，不要使用标题、列表、Markdown，也不要提到‘这张图’或‘参考图’。"
)


class CanvasRunCommandError(Exception):
    """Stable, user-facing rejection from a specialized Canvas Run command."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _document_path(project_id: str) -> Path:
    return canvas_project_dir(project_id) / "canvas.json"


def _transactions_dir(project_id: str) -> Path:
    target = canvas_project_dir(project_id) / ".runtime" / "transactions"
    target.mkdir(parents=True, exist_ok=True)
    return target


def _read_document_unlocked(project_id: str) -> CanvasDocument:
    document = CanvasDocument.model_validate_json(
        _document_path(project_id).read_text(encoding="utf-8")
    )
    if document.project_id != project_id:
        raise ValueError("canvas document project_id does not match its directory")
    return document


def _canonical_sha(value: Any) -> str:
    encoded = json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _transaction_path(project_id: str, run_id: str) -> Path:
    return _transactions_dir(project_id) / f"{run_id}.json"


def _prepare_transaction(
    project_id: str,
    run_id: str,
    kind: str,
    before_revision: int,
    job: Job,
    document: CanvasDocument,
    artifacts: list[dict[str, Any]] | None = None,
) -> Path:
    job_payload = job.model_dump(mode="json")
    document_payload = document.model_dump(mode="json")
    transaction = {
        "schema_version": 2,
        "state": "prepared",
        "kind": kind,
        "project_id": project_id,
        "run_id": run_id,
        "job_id": job.job_id,
        "before_revision": before_revision,
        "target_revision": document.revision,
        "job": job_payload,
        "job_sha256": _canonical_sha(job_payload),
        "document": document_payload,
        "document_sha256": _canonical_sha(document_payload),
        "artifacts": artifacts or [],
    }
    path = _transaction_path(project_id, run_id)
    atomic_write_json(path, transaction)
    return path


def _commit_transaction_unlocked(
    project_id: str,
    run_id: str,
    kind: str,
    before_revision: int,
    job: Job,
    document: CanvasDocument,
    *,
    job_locked: bool = False,
    artifacts: list[dict[str, Any]] | None = None,
) -> None:
    mark_borrowed_result(job, document)

    def prepare() -> None:
        _prepare_transaction(
            project_id,
            run_id,
            kind,
            before_revision,
            job,
            document,
            artifacts,
        )
        _install_transaction_artifacts(project_id, artifacts or [])
        write_job_under_lock(job)

    def commit() -> None:
        document.sync_layer_materials()
        _write_canvas_document_unlocked(project_id, document, timestamp=document.updated_at, before_write=prepare)
        path = _transaction_path(project_id, run_id)
        atomic_write_json(
            path,
            {
                "schema_version": 2,
                "state": "committed",
                "project_id": project_id,
                "run_id": run_id,
                "job_id": job.job_id,
            },
        )
        path.unlink(missing_ok=True)

    if job_locked:
        commit()
        return
    with job_lock(job.job_id):
        commit()


def _artifact_path(project_id: str, raw: str) -> Path:
    root = canvas_project_dir(project_id).resolve()
    target = (root / raw).resolve()
    if not target.is_relative_to(root) or target == root:
        raise ValueError("canvas transaction artifact path is outside project")
    return target


def _validate_transaction_artifact(project_id: str, raw: dict[str, Any]) -> tuple[Path, Path]:
    staged = _artifact_path(project_id, str(raw["staged_path"]))
    final = _artifact_path(project_id, str(raw["final_path"]))
    expected_sha = str(raw["sha256"])
    expected_bytes = int(raw["bytes"])
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha) or expected_bytes < 0:
        raise ValueError("canvas transaction artifact fingerprint is invalid")
    return staged, final


def _artifact_matches(path: Path, raw: dict[str, Any]) -> bool:
    return (
        path.is_file()
        and path.stat().st_size == int(raw["bytes"])
        and _sha256_file(path) == raw["sha256"]
    )


def _install_transaction_artifacts(project_id: str, artifacts: list[dict[str, Any]]) -> None:
    for raw in artifacts:
        staged, final = _validate_transaction_artifact(project_id, raw)
        if _artifact_matches(final, raw):
            staged.unlink(missing_ok=True)
            continue
        if not _artifact_matches(staged, raw):
            raise ValueError("canvas transaction artifact is missing or changed")
        final.parent.mkdir(parents=True, exist_ok=True)
        os.replace(staged, final)
        if not _artifact_matches(final, raw):
            raise ValueError("canvas transaction artifact could not be installed")


def _remove_transaction_artifacts(
    project_id: str,
    artifacts: list[dict[str, Any]],
    *,
    include_final: bool,
) -> None:
    for raw in artifacts:
        staged, final = _validate_transaction_artifact(project_id, raw)
        staged.unlink(missing_ok=True)
        if include_final and _artifact_matches(final, raw):
            final.unlink(missing_ok=True)


def _document_has_run(document: CanvasDocument, run_id: str, job_id: str) -> bool:
    # active_run_id 只覆盖进行中的 run；已 finalize 的靠 content_versions 的来源 job 判。
    for node in document.nodes:
        if node.type in {"text", "image", "video", "audio", "layer_stack", "image_edit"}:
            if node.data.active_run_id == run_id:
                return True
    return any(
        version.origin.kind in {"job_output", "layer_decomposition"}
        and version.origin.job_id == job_id
        for version in document.content_versions.values()
    )


def _failed_recovered_submit(job: Job) -> Job:
    context = job.canvas_run
    if context is None or job.status not in {JobStatus.PENDING, JobStatus.PENDING_CONFIRM}:
        return job
    from character_workflow.lib.keys import RETIRED_INTERFACE_ERROR

    error = (RETIRED_INTERFACE_ERROR if job._retired_interface
             else "生成提交在事务完成前中断；未自动重试以避免重复扣费")
    candidates = [
        candidate.model_copy(update={"status": "failed", "error": error})
        if candidate.status == "pending" else candidate
        for candidate in context.candidates
    ]
    return job.model_copy(update={
        "status": JobStatus.FAILED,
        "error": error,
        "completed_at": _now(),
        "progress_phase": None,
        "canvas_run": context.model_copy(update={"candidates": candidates}),
    })


def recover_canvas_transactions(project_id: str) -> None:
    """Finish a prepared job/document pair before any later canvas command."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)


def recover_canvas_transactions_unlocked(project_id: str) -> None:
    transactions = _transactions_dir(project_id)
    for path in sorted(transactions.glob("*.json")):
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if raw.get("state") == "committed":
                if raw.get("project_id") != project_id:
                    raise ValueError("canvas transaction project mismatch")
                job_id = str(raw["job_id"])
                with job_lock(job_id):
                    try:
                        committed_job = read_job(job_id)
                    except FileNotFoundError:
                        committed_job = None
                    if committed_job is not None:
                        context = committed_job.canvas_run
                        if (
                            committed_job.namespace != "canvas"
                            or committed_job.canvas_project_id != project_id
                            or context is None
                            or context.run_id != raw.get("run_id")
                        ):
                            raise ValueError("canvas transaction job ownership mismatch")
                        recovered_job = _failed_recovered_submit(committed_job)
                        if recovered_job != committed_job:
                            write_job_under_lock(recovered_job)
                path.unlink(missing_ok=True)
                continue
            job_payload = raw["job"]
            document_payload = raw["document"]
            artifacts = raw.get("artifacts", [])
            if not isinstance(artifacts, list) or not all(
                isinstance(item, dict) for item in artifacts
            ):
                raise ValueError("canvas transaction artifacts are invalid")
            for artifact in artifacts:
                _validate_transaction_artifact(project_id, artifact)
            if _canonical_sha(job_payload) != raw["job_sha256"]:
                raise ValueError("canvas transaction job fingerprint mismatch")
            if _canonical_sha(document_payload) != raw["document_sha256"]:
                raise ValueError("canvas transaction document fingerprint mismatch")
            job = _load_job(job_payload)
            creates_run = raw.get("kind") in {
                "submit", "reverse_prompt", "mask_edit", "angle", "upscale", "layer_decomposition",
                "text_revision",
            }
            recovered_job = _failed_recovered_submit(job) if creates_run else job
            target = CanvasDocument.model_validate(document_payload)
            if job.canvas_project_id != project_id or target.project_id != project_id:
                raise ValueError("canvas transaction project mismatch")
            current = _read_document_unlocked(project_id)
            with job_lock(job.job_id):
                try:
                    existing_job = read_job(job.job_id)
                except FileNotFoundError:
                    existing_job = None
                job_matches = (
                    existing_job is not None
                    and _canonical_sha(existing_job.model_dump(mode="json"))
                    == raw["job_sha256"]
                )

                if (
                    existing_job is None
                    and creates_run
                    and current.revision == raw["before_revision"]
                ):
                    # Only the prepared journal exists; neither source of truth was committed.
                    _remove_transaction_artifacts(
                        project_id,
                        artifacts,
                        include_final=True,
                    )
                    path.unlink(missing_ok=True)
                    continue
                if current.revision == raw["before_revision"]:
                    _install_transaction_artifacts(project_id, artifacts)
                    if not job_matches or recovered_job != job:
                        write_job_under_lock(recovered_job)
                    _write_canvas_document_unlocked(project_id, target, timestamp=target.updated_at, replay=True)
                    path.unlink(missing_ok=True)
                    continue
                if (
                    current.revision >= raw["target_revision"]
                    or _document_has_run(current, raw["run_id"], job.job_id)
                ):
                    _install_transaction_artifacts(project_id, artifacts)
                    if not job_matches or recovered_job != job:
                        write_job_under_lock(recovered_job)
                    path.unlink(missing_ok=True)
                    continue
                raise RuntimeError(f"canvas transaction {path.name} cannot be recovered safely")
        except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
            raise RuntimeError(f"invalid canvas transaction {path.name}") from error


def _selected_key_and_model(
    selection: CanvasGenerationModelSelection, modality: str, *, params: dict | None = None,
    route_order: list[str] | None = None, consume: bool = False,
) -> tuple[KeySpec, ModelSpec] | None:
    """偏好里的模型选择：指定厂商按 alias 找；alias 为空即「自动」，按路由解析。"""
    if selection.alias is None:
        try:
            return resolve_auto(modality, selection.model, params=params, route_order=route_order, consume=consume)
        except NoSuchRouteError:
            return None
    key = next((item for item in read_keys_db().keys if item.alias == selection.alias), None)
    if key is not None and not key.enabled:
        raise ValueError("供应商已停用")
    model = next((item for item in key.active_models if item.id == selection.model), None) if key else None
    return (key, model) if key and model else None


def _keys_default_first() -> list[KeySpec]:
    database = read_keys_db()
    return sorted(
        [key for key in database.keys if key.enabled],
        key=lambda key: 0 if key.alias == database.default_alias else 1,
    )


def _supports_openai_text(key: KeySpec, model: ModelSpec) -> bool:
    from character_workflow.lib.callers.openai_text import supports_model

    return supports_model(key, model)


def _resolve_reverse_prompt_model() -> tuple[KeySpec, ModelSpec]:
    for key in _keys_default_first():
        for model in key.active_models:
            if (
                model_modality(model, key) == "text"
                and "image" in model.input_modalities
                and _supports_openai_text(key, model)
            ):
                return key, model
    raise CanvasRunCommandError(
        "canvas_reverse_prompt_model_missing",
        "未配置支持图片输入的文本模型。请在设置中为兼容模型开启“支持图片输入”。",
    )


def _resolve_layer_decomposition_model(alias: str, model_id: str) -> tuple[KeySpec, ModelSpec]:
    from character_workflow.lib.callers.openai_image import supports_layer_decomposition

    key = next((item for item in read_keys_db().keys if item.alias == alias), None)
    if key is not None and not key.enabled:
        raise ValueError("供应商已停用")
    model = next((item for item in key.active_models if item.id == model_id), None) if key else None
    if (
        key
        and model
        and model_modality(model, key) == "image"
        and supports_layer_decomposition(key, model.id)
    ):
        return key, model
    raise CanvasRunCommandError(
        "canvas_layer_decomposition_model_invalid",
        "请重新选择 Ark 协议的 Seedream 5.5、5.0 Pro、Flash，或支持图层拆分的 Nano Banana 3 渠道。",
    )


def _supports_canvas_image_generation(key: KeySpec, model: ModelSpec) -> bool:
    from character_workflow.lib.callers.openai_image import image_family, resolve_image_protocol

    key, model = size_channel(key, model)

    if model.id == NB3_UPSCALE_EVOLINK_MODEL_ID:
        return False
    if model_modality(model, key) != "image" or key.provider == "nano_banana":
        return False
    if key.provider in {"jimeng_cli", "pippit_cli", "web_account"}:
        return model.protocol == key.provider
    if key.provider == "comfyui":
        return model.workflow_inputs is not None
    if key.provider == "evolink":
        return model.id in {"mj-v8.2", "gemini-nano-banana-3"} and model.protocol in {None, "evolink"}
    if image_family(model.id) == "midjourney" or key.provider == "openrouter":
        return True
    if key.provider not in {"openai", "midjourney", "seedream", "tokendance", "custom"}:
        return False
    protocol = model.protocol or resolve_image_protocol(key.provider, key.base_url, model.id)
    from character_workflow.lib.callers.image_registry import IMAGE_ADAPTERS
    return protocol in {None, "openai", "ark", "gemini-generate-content"} or protocol in IMAGE_ADAPTERS


def _image_control_params(key: KeySpec, model: ModelSpec, params: dict[str, Any]) -> dict[str, Any]:
    from character_workflow.lib.callers.openai_image import (
        supports_gif_output, supports_image_complexity, supports_thinking_level, supports_transparent_background,
    )

    channel = {"protocol": model.protocol, "base_url": key.base_url}
    kept = {}
    if params.get("background") == "transparent" and supports_transparent_background(
        key.provider, model.id, **channel,
    ):
        kept["background"] = "transparent"
    if params.get("thinking_level") in {"minimal", "medium", "high"} and supports_thinking_level(
        key.provider, model.id, **channel,
    ):
        kept["thinking_level"] = params["thinking_level"]
    if key.provider == "openrouter" or not supports_image_complexity(model.id):
        return kept
    if params.get("complexity") is not None:
        kept["complexity"] = params["complexity"]
    if params.get("output_format") == "gif" and supports_gif_output(model.id, base_url=key.base_url):
        kept.update({name: params[name] for name in (
            "output_format", "frame_count", "frame_duration_ms",
        ) if params.get(name) is not None})
    return kept


def _normalized_image_preference_params(
    key: KeySpec,
    model: ModelSpec,
    params: dict[str, Any],
) -> JobParams:
    from character_workflow.lib.callers.openai_image import (
        image_family,
        normalize_image_pixel_size,
    )
    from character_workflow.lib.image_size import (
        normalize_image_size_params,
        supports_auto_image_size,
    )
    from character_workflow.lib.image_size_catalog import (
        image_count_limit, image_size_options,
        is_nano_image_size_model,
    )

    key, model = size_channel(key, model)

    if model.protocol == "xai-image":
        return JobParams(n=1)

    if not any(params.get(field) is not None for field in (
        "size_mode", "size", "ratio", "resolution", "custom_size",
    )) and supports_auto_image_size(key.provider, key.base_url, model.id):
        params = {**params, "size_mode": "auto", "size": "auto",
                  "n": max(1, min(4, int(params.get("n") or 1)))}

    protocol = model.protocol or ("evolink" if key.provider == "evolink" else None)
    if params.get("size_mode") in {"auto", "custom"}:
        draft_params = normalize_image_size_params(key, model.id, params)
        if key.provider == "evolink" and model.id == "mj-v8.2":
            return JobParams.model_validate({**draft_params, "n": 4})
        if key.provider == "evolink" and model.id == "gemini-nano-banana-3":
            draft_params["n"] = image_count_limit(model.id, protocol)
        else:
            for field in ("ratio", "resolution", "custom_size"):
                if params.get(field) is not None and draft_params.get("size_mode"):
                    draft_params[field] = params[field]
        for field in ("complexity", "thinking_level", "output_format", "frame_count",
                      "frame_duration_ms", "background"):
            draft_params.pop(field, None)
        return JobParams.model_validate({**draft_params, **_image_control_params(key, model, params)})

    family = image_family(model.id)
    options = image_size_options(key.provider, key.base_url, model.id)
    ratios = [ratio for ratio in options["ratios"] if ratio != "auto"]
    count = 4 if family == "midjourney" else max(1, min(image_count_limit(model.id, protocol, model.max_n), int(params.get("n") or 1)))
    if not ratios:
        return JobParams(n=count)
    ratio = str(params.get("ratio") or ratios[0])
    if ratio not in ratios:
        ratio = ratios[0]
    normalized: dict[str, Any] = {"n": count, "ratio": ratio}
    if params.get("size_mode") == "ratio":
        normalized["size_mode"] = "ratio"
    if params.get("custom_size") is not None:
        normalized["custom_size"] = params["custom_size"]

    quality = params.get("quality")
    if family in {"gpt-image", "nano-banana"} and quality in {
        "low", "medium", "high", "xhigh", "max", "auto",
    }:
        normalized["quality"] = quality
    normalized.update(_image_control_params(key, model, params))
    if family == "midjourney":
        return JobParams.model_validate(normalized)
    if key.provider == "openrouter" or is_nano_image_size_model(model.id):
        normalized["size"] = ratio
        resolution = str(params.get("resolution") or "").upper()
        if resolution in options["resolutions"]:
            normalized["resolution"] = resolution
        return JobParams.model_validate(normalized)

    size = params.get("size")
    if isinstance(size, str) and re.fullmatch(r"\d+x\d+", size):
        normalized["size"] = normalize_image_pixel_size(model.id, size)
    if family in {"seedream", "standard"}:
        resolutions = options["resolutions"]
        resolution = str(params.get("resolution") or "2K").upper()
        normalized["resolution"] = resolution if resolution in resolutions else "2K"
    return JobParams.model_validate(normalized)


def _resolve_default_image_model() -> tuple[KeySpec, ModelSpec, JobParams]:
    keys = _keys_default_first()
    try:
        preference = read_canvas_ui_preferences().generation_defaults.image
    except CanvasUiPreferencesError as error:
        raise CanvasRunCommandError(
            "canvas_ui_preferences_invalid",
            "画布生成偏好文件损坏，请先在画布中重新保存生成偏好。",
        ) from error
    if preference.selection is not None:
        selected = _selected_key_and_model(preference.selection, "image", params=preference.params)
        if selected is not None and _supports_canvas_image_generation(*selected):
            key, model = selected
            return key, model, _normalized_image_preference_params(key, model, preference.params)
    for key in keys:
        for model in key.active_models:
            if _supports_canvas_image_generation(key, model):
                params = preference.params if preference.selection is None else {}
                return key, model, _normalized_image_preference_params(key, model, params)
    raise CanvasRunCommandError(
        "canvas_image_default_missing",
        "未配置可用的图片生成模型；反推文本已保留，请先在设置中接入图片模型。",
    )


def _resolve_default_image_edit_model() -> tuple[KeySpec, ModelSpec]:
    from character_workflow.lib.callers.openai_image import max_reference_images

    for key in _keys_default_first():
        for model in key.active_models:
            if (
                model_modality(model, key) == "image"
                and max_reference_images(model.id) >= 1
            ):
                return key, model
    raise CanvasRunCommandError(
        "canvas_angle_model_missing",
        "未配置支持参考图片的生成模型。请先在设置中接入可进行图片编辑的模型。",
    )


def _resolve_key_and_model(
    draft: CanvasGenerationDraft, *, selection_params: dict | None = None,
    route_order: list[str] | None = None, consume_route: bool = True,
) -> tuple[KeySpec, ModelSpec, JobKind]:
    if draft.alias is None:
        # 不指定厂商 =「自动」：draft.model 是路由 id，按组内顺序解析出实际 KEY 与模型。
        try:
            key, model = resolve_auto(
                draft.mode, draft.model, params=selection_params or draft.params.model_dump(exclude_none=True),
                route_order=route_order, consume=consume_route,
            )
        except NoSuchRouteError as error:
            raise ValueError(str(error)) from None
    else:
        key = next((item for item in read_keys_db().keys if item.alias == draft.alias), None)
        if key is None:
            raise ValueError(f"找不到生成密钥 {draft.alias}")
        if not key.enabled:
            raise ValueError("供应商已停用")
        model = next((item for item in key.active_models if item.id == draft.model), None)
        if model is None:
            raise ValueError("所选模型不属于当前密钥")
    if model.id == NB3_UPSCALE_EVOLINK_MODEL_ID:
        raise ValueError("请从画布智能超清发起此任务")
    kind = JobKind(model_modality(model, key))
    if kind.value != draft.mode:
        raise ValueError("所选模型与节点生成类型不匹配")
    return key, model, kind


def _draft_for_node(node: CanvasNode) -> CanvasGenerationDraft | None:
    if node.type in {"text", "image", "video", "audio"}:
        return node.data.generation_draft
    return None


def _current_version_id(node: CanvasNode) -> str | None:
    if node.type in {"text", "image", "video", "audio"}:
        return node.data.current_version_id
    return None


def _surface_has_content(document: CanvasDocument, node: CanvasNode) -> bool:
    """节点上已经有内容（文本节点要有非空正文）。有内容时生成结果落到新节点，不覆盖原内容（D10）。"""
    version_id = _current_version_id(node)
    if version_id is None:
        return False
    if node.type == "text":
        version = document.content_versions.get(version_id)
        return not isinstance(version, CanvasTextVersion) or bool(version.text.strip())
    return True


def _uses_video_frame_slots(draft: CanvasGenerationDraft) -> bool:
    return draft.mode == "video" and draft.params.frame_mode in {"first", "last", "firstlast"}


# 生成模式收哪几类素材节点；没列出的模式（文本、视频）由模型能力决定，这里不限。
# 与前端 canvasMentions.ACCEPTED_INPUT_NODE_TYPES 是同一张表，改一边必须改另一边。
_ACCEPTED_INPUT_NODE_TYPES: dict[str, set[str]] = {
    "image": {"text", "image"},
    "audio": {"text", "image", "audio", "video"},
}


def canvas_input_sources(
    document: CanvasDocument,
    surface: CanvasNode,
    draft: CanvasGenerationDraft,
) -> list[tuple[str, str, bool]]:
    """Select source nodes once for input freezing."""
    candidates: list[tuple[str, str, bool]] = []
    incoming = [
        edge for edge in document.connections
        if edge.role == "input" and edge.target_node_id == surface.id
    ]
    uses_video_frame_slots = _uses_video_frame_slots(draft)
    if uses_video_frame_slots:
        if any(edge.slot is None for edge in incoming):
            raise ValueError("首尾帧模式只接受首帧或尾帧连接，请调整其它输入连接")
        if _MENTION.search(draft.prompt):
            raise ValueError("首尾帧模式不支持 @ 引用，请删除引用后再生成")
        for slot in ("first_frame", "last_frame"):
            edges = [edge for edge in incoming if edge.slot == slot]
            if len(edges) > 1:
                raise ValueError("首帧或尾帧只能连接一个图片素材")
            if edges:
                candidates.append((slot, edges[0].source_node_id, False))
    else:
        if any(edge.slot is not None for edge in incoming):
            raise ValueError("当前模式不接受首尾帧连接，请调整输入连接或生成模式")
        nodes_by_id = {node.id: node for node in document.nodes}
        roles: dict[str, str] = {}
        annotated_ids: set[str] = set()
        for edge in incoming:
            source = nodes_by_id.get(edge.source_node_id)
            if source is not None and source.type == "group":
                # 分组整包供参考：就地展开成成员，顺序即 member_node_ids 的顺序（打组时按画布
                # 阅读顺序写入）。展开后分组 id 不再出现在下游——编号、能力上限、批量依赖、
                # 结果节点的回连全都按成员走，分组只是一次打包方式，不是素材本身。
                # 素材包按目标收得下的类型过滤：图片生成连了一个带视频的分组，视频不进参考。
                accepted = _ACCEPTED_INPUT_NODE_TYPES.get(
                    draft.mode, {"text", "image", "video", "audio"})
                for member_id in source.data.member_node_ids:
                    member = nodes_by_id.get(member_id)
                    # 目标节点自己也在这个组里时，不把自己当参考。
                    if (member is not None and member.id != surface.id
                            and member.type in accepted):
                        roles.setdefault(member_id, "group_member")
                continue
            # 同一个节点既直连又在组里时按直连算：直连是画师一笔一笔连的，截断时优先保留。
            roles[edge.source_node_id] = edge.mj_role or "input_connection"
            if edge.annotated:
                annotated_ids.add(edge.source_node_id)
        connected_ids = list(roles)
        prompt = "" if draft.mode == "audio" and draft.params.audio_task == "dub" else draft.prompt
        mentioned_ids = list(dict.fromkeys(_MENTION.findall(prompt)))
        unknown_mentions = [node_id for node_id in mentioned_ids if node_id not in connected_ids]
        if unknown_mentions:
            raise ValueError("提示词引用了未连接到当前节点的内容")
        candidates.extend((roles[node_id], node_id, node_id in annotated_ids)
                          for node_id in connected_ids)

    return candidates


def uses_annotation_markup(draft: CanvasGenerationDraft, key: KeySpec, model: ModelSpec) -> bool:
    """目标能否接收「原图 + markup 标注层」（GPT Image 2.6 官方 edits 的 markup 字段）。

    判据按模型（supports_image_complexity）加渠道（必须是走官方 /images/edits 的 openai/custom
    协议路径；OpenRouter / 局域网网关 / 订阅都不透传 markup）。每条带标注连线自己的
    annotation_delivery="composite" 仍然只发合成图，见 _resolve_inputs。
    """
    from character_workflow.lib.callers.openai_image import (
        _effective_image_protocol,
        supports_image_complexity,
        supports_image_mask,
    )

    if draft.mode != "image":
        return False
    return supports_image_complexity(model.id) and supports_image_mask(
        key.provider, model.id, _effective_image_protocol(key, model.id),
    )


def _resolve_inputs(
    document: CanvasDocument,
    surface: CanvasNode,
    draft: CanvasGenerationDraft,
    *,
    markup: bool = False,
) -> list[CanvasSnapshotInput]:
    candidates = canvas_input_sources(document, surface, draft)

    nodes = {node.id: node for node in document.nodes}
    # 连线上选了「合成图」的来源：即便目标支持标注层也只发合成图。
    composite_ids = {
        edge.source_node_id for edge in document.connections
        if edge.role == "input" and edge.target_node_id == surface.id and edge.annotated
        and edge.annotation_delivery == "composite"
    }
    resolved: list[CanvasSnapshotInput] = []
    markup_version_id: str | None = None
    for source, node_id, annotated in candidates:
        node = nodes.get(node_id)
        version_id = _current_version_id(node) if node is not None else None
        version_ids = [version_id] if version_id else []
        if annotated:
            title = node.title if node is not None else node_id
            annotation = node.data.annotation if isinstance(node, CanvasImageNode) else None
            if annotation is None or not annotation.elements:
                raise ValueError(f"「{title}」的标注已被清除，请断开这条连接或重新标注")
            if annotation.version_id != version_id:
                raise ValueError(f"「{title}」当前版本没有标注，切回标注所在版本或断开连接")
            if markup and node_id not in composite_ids:
                # 官方 markup 要求与首张输入图同尺寸、且只有一张：带标注的原图排到第一位。
                if markup_version_id is not None:
                    raise ValueError("只能有一张带标注的图片按标注层发送，请把其余的改为合成图")
                if (not annotation.markup_version_id
                        or annotation.markup_version_id not in document.content_versions):
                    raise ValueError(f"「{title}」的标注层还没生成，请重新提交")
                markup_version_id = annotation.markup_version_id
                version_ids = [annotation.version_id]
            else:
                if (not annotation.rendered_version_id
                        or annotation.rendered_version_id not in document.content_versions):
                    raise ValueError(f"「{title}」的标注图还没生成，请重新提交")
                version_ids = [annotation.rendered_version_id]
        if node is None or not version_ids or any(
            item not in document.content_versions for item in version_ids
        ):
            # 「先连线，后逐个生成」是画布上最自然的用法，所以这条错误是常态而不是异常路径：
            # 不指名是哪个节点，用户既不知道要先生成谁，也不知道要断开哪条连线。
            title = node.title if node is not None else node_id
            if source in {"first_frame", "last_frame"}:
                slot_label = "首帧" if source == "first_frame" else "尾帧"
                raise ValueError(f"{slot_label}连接的「{title}」还没有内容，先把它生成出来再提交")
            raise ValueError(f"已连接的「{title}」还没有内容，先把它生成出来，或断开这条连接")
        if source in {"first_frame", "last_frame"} and len(version_ids) != 1:
            raise ValueError("首帧或尾帧只能使用一张图片")
        for selected_id in version_ids:
            version = document.content_versions[selected_id]
            if version.kind == "text" and not version.text.strip():
                raise ValueError(f"已连接的「{node.title}」文本为空，请填写内容或断开这条连接")
            if source in {"first_frame", "last_frame"} and version.kind != "image":
                raise ValueError("首帧和尾帧只能选择图片素材")
            resolved.append(CanvasSnapshotInput(
                order=len(resolved),
                source=source,
                node_id=node_id,
                version_id=version.version_id,
                kind=version.kind,
                annotated=annotated,
                markup_version_id=(markup_version_id
                                   if annotated and markup and node_id not in composite_ids else None),
            ))
    if markup_version_id is not None:
        # 标注层只认首张输入图的尺寸：带标注的原图提到第一位，其余顺序不变，编号随之重算。
        resolved.sort(key=lambda item: item.markup_version_id is None)
        resolved = [item.model_copy(update={"order": order}) for order, item in enumerate(resolved)]

    return resolved


def _render_final_prompt(
    document: CanvasDocument,
    draft: CanvasGenerationDraft,
    inputs: list[CanvasSnapshotInput],
) -> str:
    if draft.mode == "audio" and draft.params.audio_task == "dub":
        return ""
    prompt = draft.prompt.strip()
    appended_text: list[str] = []
    kind_counts = {"text": 0, "image": 0, "video": 0, "audio": 0}
    replacements: dict[str, list[str]] = {}
    # Draft tokens are stable node IDs. Labels are rebuilt only after the current graph and
    # concrete versions have been frozen, so reconnecting or reordering cannot misaddress media.
    for item in inputs:
        version = document.content_versions[item.version_id]
        kind_counts[version.kind] += 1
        label = _input_label(version.kind, kind_counts[version.kind])
        marker = f"@[node:{item.node_id}]"
        if version.kind == "text":
            replacements.setdefault(marker, []).append(f"【{label}】")
            appended_text.append(f"【{label}】\n{version.text}")
        else:
            replacements.setdefault(marker, []).append(label)
    for marker, labels in replacements.items():
        prompt = prompt.replace(marker, "、".join(labels))
    if not prompt and inputs:
        # 提示词留空：连上的文本本身就是提示词；只连了媒体时补一句默认指令，模型才知道要做什么。
        texts = [document.content_versions[item.version_id].text
                 for item in inputs if item.kind == "text"]
        if draft.mode == "audio" and not texts:
            raise ValueError("生成提示词不能为空")
        prompt = "\n\n".join(texts) if texts else _EMPTY_PROMPT_INSTRUCTION
        appended_text = []
    prompt = canvas_numbering_prefix(inputs) + prompt
    if appended_text:
        prompt = f"{prompt}\n\n参考文本：\n" + "\n\n".join(appended_text)
    prompt = resolve_prompt_variables(prompt)
    if not prompt.strip():
        raise ValueError("生成提示词不能为空")
    return prompt


def canvas_numbering_prefix(inputs: list[CanvasSnapshotInput]) -> str:
    """冻结 final_prompt 时补在开头的参考素材编号说明；不补时返回空串。

    非文本输入按种类各自计数（图片1、视频1、图片2…）；有首帧 / 尾帧输入时不补。
    配方（generation_recipe）剥离前缀也调这里，两边逐字一致。
    """
    if any(item.source in {"first_frame", "last_frame"} for item in inputs):
        return ""
    kind_counts = {"text": 0, "image": 0, "video": 0, "audio": 0}
    media_labels: list[str] = []
    for item in inputs:
        kind_counts[item.kind] += 1
        if item.kind != "text":
            media_labels.append(_input_label(item.kind, kind_counts[item.kind]))
    if not media_labels:
        return ""
    return f"参考素材编号：{'、'.join(media_labels)}。请按这些编号理解提示词中的引用。\n\n"


def _input_label(kind: str, index: int) -> str:
    return {
        "text": "文本",
        "image": "图片",
        "video": "视频",
        "audio": "音频",
    }[kind] + str(index)


def _input_paths(
    project_id: str,
    document: CanvasDocument,
    inputs: list[CanvasSnapshotInput],
) -> dict[str, list[str]]:
    paths: dict[str, list[str]] = {"image": [], "video": [], "audio": []}
    root = canvas_project_dir(project_id).resolve()
    for item in inputs:
        version = document.content_versions[item.version_id]
        if version.kind == "text":
            continue
        target = (root / version.path).resolve()
        if not target.is_relative_to(root) or not target.is_file():
            raise ValueError("生成输入媒体不存在或不属于当前画布")
        role = item.source if item.source in MJ_REFERENCE_ROLES else version.kind
        paths.setdefault(role, []).append(str(target))
    return paths


def _markup_path(
    project_id: str,
    document: CanvasDocument,
    inputs: list[CanvasSnapshotInput],
) -> str | None:
    """带标注输入按 markup 发送时的标注层绝对路径；没有则 None。"""
    root = canvas_project_dir(project_id).resolve()
    for item in inputs:
        if not item.markup_version_id:
            continue
        version = document.content_versions[item.markup_version_id]
        target = (root / version.path).resolve()
        if not target.is_relative_to(root) or not target.is_file():
            raise ValueError("标注层文件不存在或不属于当前画布")
        return str(target)
    return None


def _trim_group_images_to_limit(
    model: ModelSpec,
    kind: JobKind,
    inputs: list[CanvasSnapshotInput],
    params: JobParams,
) -> list[CanvasSnapshotInput]:
    """分组整包超出模型参考图上限时截断，并把这次改写回传给画师。

    只截断分组展开来的图片：直连是画师一笔一笔连上去的，超了就该当场报错让他自己取舍；
    整包是顺手连的一捆，为它把整单拒掉只会逼人回去手动拆组。从包的尾部开始丢，因为
    member_node_ids 的顺序就是画布上的阅读顺序，前面的更可能是主素材。
    """
    if kind != JobKind.IMAGE:
        return inputs
    from character_workflow.lib.callers.openai_image import max_reference_images

    limit = (sum(item.type == "image" for item in model.workflow_inputs)
             if model.workflow_inputs is not None else max_reference_images(model.id))
    images = [item for item in inputs if item.kind == "image" and item.source not in MJ_REFERENCE_ROLES]
    if len(images) <= limit:
        return inputs
    droppable = [item for item in reversed(images) if item.source == "group_member"]
    dropped: set[int] = set()
    for item in droppable:
        if len(images) - len(dropped) <= limit:
            break
        dropped.add(item.order)
    if not dropped:
        return inputs
    params.warnings = [*(params.warnings or []),
                       f"分组里的参考图超过该模型上限 {limit} 张，本次只用了前 {limit} 张。"]
    kept = [item for item in inputs if item.order not in dropped]
    return [item.model_copy(update={"order": index}) for index, item in enumerate(kept)]


def _validate_input_capabilities(
    model: ModelSpec,
    kind: JobKind,
    inputs: list[CanvasSnapshotInput],
    params: JobParams,
    provider: str | None = None,
) -> None:
    counts = {
        media_kind: sum(item.kind == media_kind and item.source not in MJ_REFERENCE_ROLES for item in inputs)
        for media_kind in ("image", "video", "audio")
    }
    if any(item.source in MJ_REFERENCE_ROLES for item in inputs):
        from character_workflow.lib.callers.openai_image import image_family

        if kind != JobKind.IMAGE or image_family(model.id) != "midjourney":
            raise ValueError("当前模型不支持 Midjourney 参考，请更换模型或断开该参考连接")
    if provider == "web_account":
        if counts["audio"] or counts["video"] or not (model.min_refs or 0) <= counts["image"] <= (model.max_refs or 0):
            raise ValueError("参考素材与网页模型的输入要求不符")
        return
    if provider == "jimeng_cli":
        # 视频的各类参考上限按模型在报价时校验（jimeng_quotes._check_m2v）。
        if kind != JobKind.VIDEO and (counts["video"] or counts["audio"]):
            raise ValueError("即梦 CLI 图片生成仅支持图片参考")
        return
    if kind == JobKind.TEXT:
        unsupported = [
            media_kind
            for media_kind in ("image", "video", "audio")
            if counts[media_kind] and media_kind not in model.input_modalities
        ]
        if unsupported:
            labels = {"image": "图片", "video": "视频", "audio": "音频"}
            raise ValueError(f"当前模型不支持{'、'.join(labels[item] for item in unsupported)}输入")
        if provider is not None:
            from character_workflow.lib.callers.openai_text import supports_input_modality

            unsupported_transport = [
                media_kind
                for media_kind in ("image", "video", "audio")
                if counts[media_kind]
                and not supports_input_modality(provider, model.protocol, media_kind)
            ]
            if unsupported_transport:
                labels = {"image": "图片", "video": "视频", "audio": "音频"}
                raise ValueError(
                    "当前模型接口不支持"
                    f"{'、'.join(labels[item] for item in unsupported_transport)}输入"
                )
        return
    if kind == JobKind.AUDIO:
        from character_workflow.lib.audio_caps import audio_caps, validate_audio_inputs

        caps = audio_caps(SimpleNamespace(provider=provider), model)
        validate_audio_inputs(caps, task=params.audio_task, voice=params.voice,
                              dub_language=params.dub_language, **counts)
        return
    if model.protocol in {"runninghub-workflow", "runninghub-app"}:
        from character_workflow.lib.comfyui_workflows import validate_values

        mappings = model.workflow_inputs or []
        declared = [item for item in mappings if item.type == "image"]
        if (counts["video"] or counts["audio"] or counts["image"] > len(declared)
                or any(item.required for item in declared[counts["image"]:])):
            raise ValueError("请按 RunningHub 工作流声明连接参考图")
        validate_values(mappings, params.workflow_inputs or {})
        return
    if kind == JobKind.IMAGE:
        if counts["video"] or counts["audio"]:
            raise ValueError("图片生成当前只支持文本与图片输入")
        from character_workflow.lib.callers.openai_image import max_reference_images

        if model.workflow_inputs is not None:
            limit = sum(item.type == "image" for item in model.workflow_inputs)
        else:
            limit = max_reference_images(model.id)
        if counts["image"] > limit:
            raise ValueError(f"当前图片模型最多支持 {limit} 张参考图")
        return

    if params.frame_mode in {"first", "last", "firstlast"}:
        if counts["video"] or counts["audio"]:
            raise ValueError("首尾帧模式只支持图片输入")
        expected_images = 2 if params.frame_mode == "firstlast" else 1
        if counts["image"] != expected_images:
            raise ValueError(f"当前首尾帧设置需要 {expected_images} 张图片")
        if model.protocol == "seedance" and params.frame_mode == "last":
            raise ValueError("当前 Seedance 模型不能只设置尾帧，请先选择首帧")

    protocol = model.protocol
    if protocol == "seedance":
        from character_workflow.lib.video_caps import seedance_limits

        limits = seedance_limits(model.id)
        if (
            counts["image"] > limits.max_images
            or counts["video"] > limits.max_videos
            or counts["audio"] > limits.max_audios
        ):
            raise ValueError(
                f"当前 Seedance 模型最多支持 {limits.max_images} 张图、"
                f"{limits.max_videos} 个视频、{limits.max_audios} 个音频"
            )
        if (
            limits.max_mixed_references is not None
            and counts["image"] + counts["video"] + counts["audio"]
            > limits.max_mixed_references
        ):
            raise ValueError(
                f"当前 Seedance 模型混合参考素材总数不能超过 "
                f"{limits.max_mixed_references} 个"
            )
        return
    if protocol == "klingai":
        from character_workflow.lib.video_caps import kling_spec

        spec = kling_spec(model.id)
        if spec is None:
            raise ValueError("当前可灵模型没有可用的生成协议")
        if counts["audio"]:
            raise ValueError(f"{spec.label} 不支持参考音频")
        if params.frame_mode == "last":
            raise ValueError(f"{spec.label} 不支持只设置尾帧，请先设置首帧")
        if params.frame_mode == "firstlast" and spec.max_frames < 2:
            raise ValueError(f"{spec.label} 图生视频只支持首帧")
        frames = {"first": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
        if counts["image"] - frames > spec.max_images or counts["video"] > spec.max_videos:
            raise ValueError(
                f"{spec.label} 最多参考 {spec.max_images} 张图、{spec.max_videos} 个视频"
            )
        return
    if protocol == "agnes-video":
        from .callers.agnes_media import video_options
        video_options(model.id, params.model_dump(), counts["image"], counts["audio"], counts["video"])
        return
    if protocol == "pippit_cli":
        if params.frame_mode == "last":
            raise ValueError("小云雀只设尾帧时无法生成，请添加首帧")
        return
    if protocol == "modelscope-video":
        from .callers.modelscope import validate_video
        validate_video(model.id, params.model_dump(), counts["image"], counts["audio"], counts["video"])
        return
    if protocol == "vidu":
        from character_workflow.lib.video_caps import vidu_spec

        spec = vidu_spec(model.id)
        if spec is None:
            raise ValueError("当前 Vidu 模型没有可用的生成协议")
        if counts["video"]:
            raise ValueError(f"{spec.label} 不支持参考视频")
        if counts["audio"] > spec.max_audios:
            raise ValueError(
                f"{spec.label} 不支持参考音频" if spec.max_audios <= 0
                else f"{spec.label} 最多参考 {spec.max_audios} 段音频"
            )
        if params.frame_mode == "last":
            raise ValueError(f"{spec.label} 不支持只设置尾帧，请先设置首帧")
        if params.frame_mode == "firstlast" and "firstTailGenerate" not in spec.actions:
            raise ValueError(f"{spec.label} 不支持首尾帧模式")
        frames = {"first": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
        if spec.actions == ("referenceGenerate",):
            if counts["image"] == 0:
                raise ValueError(f"{spec.label} 至少需要 1 张参考图")
            if counts["image"] > spec.max_images:
                raise ValueError(f"{spec.label} 最多参考 {spec.max_images} 张图")
            return
        refs_count = max(0, counts["image"] - frames)
        if (refs_count or counts["audio"]) and "referenceGenerate" not in spec.actions:
            raise ValueError(f"{spec.label} 不支持图片参考模式，请改用首尾帧")
        if (refs_count or counts["audio"]) and frames:
            raise ValueError(f"{spec.label} 图片参考模式不能与首尾帧同时使用")
        if refs_count > spec.max_images:
            raise ValueError(f"{spec.label} 最多参考 {spec.max_images} 张图")
        if counts["image"] == 0 and "textGenerate" not in spec.actions:
            raise ValueError(f"{spec.label} 不支持纯文生视频，请至少提供 1 张首帧图或参考图")
        return
    if protocol == "magi":
        from character_workflow.lib.video_caps import magi_spec

        spec = magi_spec(model.id)
        if spec is None:
            raise ValueError("当前 MAGI 模型没有可用的生成协议")
        if params.frame_mode == "last":
            raise ValueError(f"{spec.label} 不支持只设置尾帧，请先设置首帧")
        frames = {"first": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
        refs_count = max(0, counts["image"] - frames)
        if frames and (refs_count or counts["video"] or counts["audio"]):
            raise ValueError(f"{spec.label} 首尾帧不能与全能参考素材混用")
        if (
            refs_count > spec.max_images
            or counts["video"] > spec.max_videos
            or counts["audio"] > spec.max_audios
        ):
            raise ValueError(
                f"{spec.label} 最多参考 {spec.max_images} 张图、"
                f"{spec.max_videos} 个视频、{spec.max_audios} 段音频"
            )
        return
    from character_workflow.lib.video_caps import happywan_spec as _happywan_spec

    if protocol == "happywan" or (protocol == "openrouter" and _happywan_spec(model.id) is not None):
        spec = _happywan_spec(model.id)
        if spec is None:
            raise ValueError("当前 HappyWan 模型没有可用的生成协议")
        video_task = (params.video_task or "generate").lower()
        if video_task not in spec.tasks:
            raise ValueError(f"{spec.label} 不支持该任务模式（{video_task}）")
        frames = {"first": 1, "last": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
        refs_count = max(0, counts["image"] - frames)
        if video_task == "edit":
            if frames:
                raise ValueError("视频编辑不能使用首尾帧，请通过参考视频传入源视频")
            if counts["video"] == 0:
                raise ValueError("视频编辑至少需要 1 段参考视频")
        elif video_task == "extend":
            if frames or refs_count or counts["audio"]:
                raise ValueError("视频延长仅支持输入视频，不能同时传入图片或音频")
            if counts["video"] == 0:
                raise ValueError("视频延长至少需要 1 段源视频")
        elif frames and (refs_count or counts["video"] or counts["audio"]):
            raise ValueError(f"{spec.label} 首尾帧不能与全模态参考素材混用")
        if (
            refs_count > spec.max_images
            or counts["video"] > spec.max_videos
            or counts["audio"] > spec.max_audios
        ):
            raise ValueError(
                f"{spec.label} 最多参考 {spec.max_images} 张图、"
                f"{spec.max_videos} 个视频、{spec.max_audios} 段音频"
            )
        return
    if protocol == "zhenzhen-video":
        from character_workflow.lib.video_caps import happywan_spec, magi_spec

        if (mspec := magi_spec(model.id)) is not None:
            if params.frame_mode == "last":
                raise ValueError(f"{mspec.label} 不支持只设置尾帧，请先设置首帧")
            frames = {"first": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
            refs_count = max(0, counts["image"] - frames)
            if frames and (refs_count or counts["video"] or counts["audio"]):
                raise ValueError(f"{mspec.label} 首尾帧不能与全能参考素材混用")
            if (
                refs_count > mspec.max_images
                or counts["video"] > mspec.max_videos
                or counts["audio"] > mspec.max_audios
            ):
                raise ValueError(
                    f"{mspec.label} 最多参考 {mspec.max_images} 张图、"
                    f"{mspec.max_videos} 个视频、{mspec.max_audios} 段音频"
                )
            return
        if (hspec := happywan_spec(model.id)) is not None:
            video_task = (params.video_task or "generate").lower()
            if video_task not in hspec.tasks:
                raise ValueError(f"{model.id} 不支持该任务模式（{video_task}）")
            sku = hspec.sku_mode
            frames = {"first": 1, "last": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
            refs_count = max(0, counts["image"] - frames)
            if sku == "t2v" and (counts["image"] or counts["video"] or counts["audio"]):
                raise ValueError(f"{model.id} 仅支持文生视频，请改用 i2v 或 r2v 型号")
            if sku == "i2v":
                if refs_count or counts["video"] or counts["audio"]:
                    raise ValueError(f"{model.id} 仅支持首尾帧图生视频，全模态参考请改用 r2v 型号")
                if params.frame_mode == "last":
                    raise ValueError(f"{model.id} 需要至少 1 张首帧图片")
                if counts["image"] == 0:
                    raise ValueError(f"{model.id} 需要至少 1 张首帧图片")
            if sku == "r2v":
                if frames:
                    raise ValueError(f"{model.id} 为参考生视频型号，首尾帧请改用 i2v 型号")
                if video_task == "edit" and counts["video"] == 0:
                    raise ValueError("视频编辑至少需要 1 段参考视频")
                if video_task == "extend":
                    if counts["video"] == 0:
                        raise ValueError("视频延长至少需要 1 段源视频")
                    if refs_count or counts["audio"]:
                        raise ValueError("视频延长仅支持输入视频，不能同时传入图片或音频")
                if not (refs_count or counts["video"] or counts["audio"]):
                    raise ValueError(f"{model.id} 至少需要一种参考素材（图片、视频或音频）")
                if (
                    refs_count > hspec.max_images
                    or counts["video"] > hspec.max_videos
                    or counts["audio"] > hspec.max_audios
                ):
                    raise ValueError(
                        f"{hspec.label} 最多参考 {hspec.max_images} 张图、"
                        f"{hspec.max_videos} 个视频、{hspec.max_audios} 段音频"
                    )
            return
        raise ValueError("当前贞贞工坊视频模型没有可用的生成协议")
    if protocol == "evolink":
        from character_workflow.lib.video_caps import happywan_spec, kling_spec, magi_spec

        if (hspec := happywan_spec(model.id)) is not None:
            video_task = (params.video_task or "generate").lower()
            if video_task not in hspec.tasks:
                raise ValueError(f"{hspec.label} 不支持该任务模式（{video_task}）")
            frames = {"first": 1, "last": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
            refs_count = max(0, counts["image"] - frames)
            if video_task == "edit" and counts["video"] == 0:
                raise ValueError("视频编辑至少需要 1 段参考视频")
            if video_task == "extend":
                if counts["video"] == 0:
                    raise ValueError("视频延长至少需要 1 段源视频")
                if frames or refs_count or counts["audio"]:
                    raise ValueError("视频延长仅支持输入视频，不能同时传入图片或音频")
            if frames and (refs_count or counts["video"] or counts["audio"]):
                raise ValueError(f"{hspec.label} 首尾帧不能与全模态参考素材混用")
            if (
                refs_count > hspec.max_images
                or counts["video"] > hspec.max_videos
                or counts["audio"] > hspec.max_audios
            ):
                raise ValueError(
                    f"{hspec.label} 最多参考 {hspec.max_images} 张图、"
                    f"{hspec.max_videos} 个视频、{hspec.max_audios} 段音频"
                )
            return
        if (mspec := magi_spec(model.id)) is not None:
            if counts["video"] or counts["audio"]:
                raise ValueError("EvoLink MAGI-2 当前仅支持图片与文本参考")
            if params.frame_mode == "last":
                raise ValueError(f"{mspec.label} 不支持只设置尾帧，请先设置首帧")
            frames = {"first": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
            refs_count = max(0, counts["image"] - frames)
            if frames and refs_count:
                raise ValueError(f"{mspec.label} 首尾帧不能与全能参考素材混用")
            if refs_count > mspec.max_images:
                raise ValueError(f"{mspec.label} 最多参考 {mspec.max_images} 张图")
            return
        if (kspec := kling_spec(model.id)) is not None:
            if counts["video"] or counts["audio"]:
                raise ValueError("EvoLink 可灵当前仅支持图片参考")
            if params.frame_mode == "last":
                raise ValueError(f"{kspec.label} 不支持只设置尾帧，请先设置首帧")
            if params.frame_mode == "firstlast" and kspec.max_frames < 2:
                raise ValueError(f"{kspec.label} 图生视频只支持首帧")
            frames = {"first": 1, "firstlast": 2}.get(params.frame_mode or "", 0)
            if counts["image"] - frames > kspec.max_images:
                raise ValueError(f"{kspec.label} 最多参考 {kspec.max_images} 张图")
            return
        raise ValueError("当前 EvoLink 视频模型没有可用的生成协议")
    if counts["video"] or counts["audio"]:
        raise ValueError("当前视频模型只支持文本与图片输入")
    if protocol == "kling":
        limit = 2 if params.frame_mode == "firstlast" else 1
    elif protocol == "dashscope":
        normalized = model.id.lower()
        if "video-edit" in normalized:
            raise ValueError("当前画布暂不支持 HappyHorse 视频编辑输入")
        if "r2v" in normalized:
            limit = 9
            if counts["image"] == 0:
                raise ValueError("HappyHorse r2v 至少需要 1 张参考图")
        elif "i2v" in normalized:
            limit = 1
            if counts["image"] == 0:
                raise ValueError("HappyHorse i2v 需要 1 张首帧图")
        else:
            limit = 0
    elif protocol == "xai-video":
        from .callers.xai_media import VIDEO_RATIOS, video_resolutions
        if params.frame_mode in {"last", "firstlast"} and model.id != "grok-imagine-video-1.5":
            raise ValueError("当前 xAI 视频模型不支持尾帧")
        if params.duration is not None and not 1 <= params.duration <= 15:
            raise ValueError("xAI 视频时长应为 1 至 15 秒")
        if params.resolution and params.resolution not in video_resolutions(model.id):
            raise ValueError("当前 xAI 视频模型不支持所选分辨率")
        if params.ratio and params.ratio not in VIDEO_RATIOS:
            raise ValueError("xAI 视频不支持所选比例")
        limit = 2 if params.frame_mode == "firstlast" else 1
    elif protocol == "minimax-video":
        from .callers.minimax_h3 import video_options, VIDEO_RATIOS
        resolutions, minimum = video_options(model.id)
        if params.duration is not None and not minimum <= params.duration <= 15:
            raise ValueError(f"当前 MiniMax 视频时长应为 {minimum} 至 15 秒")
        if params.resolution and params.resolution not in resolutions:
            raise ValueError("当前 MiniMax 型号不支持所选分辨率")
        if params.ratio and params.ratio not in VIDEO_RATIOS:
            raise ValueError("MiniMax H3 不支持所选比例")
        limit = 9
    elif protocol == "gemini-omni":
        if params.frame_mode == "firstlast" and (params.duration or 10) > 10:
            raise ValueError("Omni 首尾帧视频时长应为 3 至 10 秒")
        limit = 6
    elif protocol == "openrouter":
        if params.frame_mode == "firstlast":
            limit = 2
        elif params.frame_mode in {"first", "last"}:
            limit = 1
        else:
            limit = None
    else:
        raise ValueError("当前视频模型没有可用的生成协议")
    if limit is not None and counts["image"] > limit:
        raise ValueError(f"当前视频模型最多支持 {limit} 张参考图")


def _normalized_params(
    draft: CanvasGenerationDraft,
    requested_count: int,
    key: KeySpec,
    model: ModelSpec,
) -> tuple[dict[str, Any], JobParams, int]:
    from character_workflow.lib.callers.openai_image import image_family

    # 白名单重组，不是黑名单剔除：见 schemas.CANVAS_DRAFT_PARAM_FIELDS。
    normalized = canvas_allowed_draft_params(draft.mode, draft.params)
    # 只在模型确实支持时由下面的视频分支重新放回。
    normalized.pop("watermark", None)
    from character_workflow.lib.image_size_catalog import image_count_limit
    maximum = image_count_limit(model.id, model.protocol, model.max_n) if draft.mode == "image" else 4
    if key.provider == "web_account":
        maximum = model.max_n or 1
    if not 1 <= requested_count <= maximum:
        raise ValueError(f"当前模型一次最多生成 {maximum} 个候选")
    if model.protocol in {"modelscope-image", "modelscope-video"}:
        from .callers.modelscope import lora_value
        lora_value(normalized.get("loras"))
    else:
        normalized.pop("loras", None)
    effective_count = requested_count
    if model.protocol == "xai-image" and requested_count != 1:
        raise ValueError("xAI 每次生成一个产物")
    if model.protocol in {"agnes-image", "agnes-video"} and requested_count != 1:
        raise ValueError("Agnes 每次生成一个产物")
    if draft.mode == "image":
        from character_workflow.lib.image_size import normalize_image_size_params

        normalized = normalize_image_size_params(key, model.id, normalized)
        family = image_family(model.id)
        if family == "midjourney" or (key.provider == "jimeng_cli" and model.name == "图片美学模型 V8.2"):
            effective_count = 4
        normalized["n"] = effective_count
    elif draft.mode == "text":
        if not _supports_openai_text(key, model):
            raise ValueError("当前文本模型没有可用的生成协议")
        text_params: dict[str, Any] = {"n": effective_count}
        if draft.params.temperature is not None and model.protocol != "openai-responses":
            text_params["temperature"] = draft.params.temperature
        if draft.params.max_tokens is not None:
            text_params["max_tokens"] = draft.params.max_tokens
        if (
            model.protocol == "openai-responses"
            and draft.params.reasoning_effort is not None
            and draft.params.reasoning_effort != "auto"
        ):
            text_params["reasoning_effort"] = draft.params.reasoning_effort
        if key.provider == "agy_cli":
            text_params = {"n": effective_count}
            if draft.params.agy_effort:
                text_params["agy_effort"] = draft.params.agy_effort
        normalized = text_params
    elif draft.mode == "audio":
        from character_workflow.lib.audio_caps import (
            audio_caps, normalize_music_params, normalize_speech_params,
        )

        caps = audio_caps(key, model)
        if caps is None:
            raise ValueError("当前音频模型没有可用的语音生成协议")
        if draft.params.audio_task is not None and draft.params.audio_task not in caps.tasks:
            raise ValueError("当前音频模型不支持该任务")
        if caps.family == "music":
            if requested_count < 1 or requested_count > caps.max_count:
                raise ValueError(f"音乐一次最多生成 {caps.max_count} 首")
            normalized = normalize_music_params(
                caps, model.id, {**draft.params.model_dump(), "n": requested_count})
        else:
            if requested_count != 1:
                raise ValueError("视频与音频生成一次只允许一个结果")
            normalized = normalize_speech_params(caps, draft.params.model_dump())
    else:
        if requested_count != 1:
            raise ValueError("视频与音频生成一次只允许一个结果")
        normalized.pop("n", None)
        if (
            draft.mode == "video"
            and model.protocol in {"seedance", "dashscope", "happywan"}
            and draft.params.watermark is not None
        ):
            normalized["watermark"] = draft.params.watermark
    # 「自动」记下路由 id，运行时遇到确定没执行的失败才能换下一家；不进快照 normalized_params。
    route = {"route_id": draft.model} if draft.alias is None else {}
    if key.provider == "web_account":
        route["web_site"] = key.web_site
    return normalized, JobParams(**normalized, **route), effective_count


def _with_active_run(node: CanvasNode, run_id: str) -> CanvasNode:
    if node.type not in {"text", "image", "video", "audio", "layer_stack", "image_edit"}:
        return node
    return node.model_copy(update={
        "data": node.data.model_copy(update={"active_run_id": run_id})
    })


def _nominal_video_dimensions(params: JobParams) -> tuple[int, int] | None:
    match = re.fullmatch(r"(\d+)\s*[x:×]\s*(\d+)", str(params.ratio or "").strip())
    if not match:
        return None
    aspect_w, aspect_h = int(match.group(1)), int(match.group(2))
    if aspect_w <= 0 or aspect_h <= 0:
        return None
    short_side = {"480p": 480, "720p": 720, "1080p": 1080}.get(str(params.resolution or "").lower(), 720)
    if aspect_w >= aspect_h:
        return round(short_side * aspect_w / aspect_h), short_side
    return short_side, round(short_side * aspect_h / aspect_w)


def _result_image_size(params: JobParams) -> CanvasSize:
    return _result_image_size_for_width(params, 320)


def _result_image_size_for_width(params: JobParams, width: float) -> CanvasSize:
    """Size the pending result card to the output aspect so it does not jump when the image lands.

    比例来源按 size（nano 比例串 / gpt 像素 WxH）→ ratio → custom_size 取第一个能解析的；
    `auto` 或解析不出时按 1:1。宽高钳制与前端 sizeLockedToCanvasVersion 一致。
    """
    aspect = 1.0
    for raw in (params.size, params.ratio, params.custom_size):
        match = re.fullmatch(r"(\d+)\s*[x:×]\s*(\d+)", str(raw or "").strip())
        if match and int(match.group(1)) > 0 and int(match.group(2)) > 0:
            aspect = int(match.group(1)) / int(match.group(2))
            break
    height = width / aspect
    if height < 150:
        height = 150.0
        width = height * aspect
    if height > 4000:
        height = 4000.0
        width = height * aspect
    return CanvasSize(width=round(width), height=round(height))


def _new_result_node(
    surface: CanvasNode,
    existing_nodes: list[CanvasNode],
    mode: str,
    draft: CanvasGenerationDraft | None,
    run_id: str,
    result_id: str,
    title: str,
    job_params: JobParams,
) -> CanvasNode:
    width = surface.size.width if surface.size is not None else 320
    position = surface.position.model_copy(update={"x": surface.position.x + width + 120})
    # 视频同样按请求比例占位（ratio 如 16:9），出片后节点不跳尺寸。
    image_size = _result_image_size(job_params) if mode in {"image", "video"} else None
    candidate_width = image_size.width if image_size is not None else 320
    candidate_height = image_size.height if image_size is not None else 240
    occupied = sorted(
        (
            node.position.y,
            node.position.y + (node.size.height if node.size is not None else 240),
        )
        for node in existing_nodes
        if not (
            position.x + candidate_width <= node.position.x
            or node.position.x + (node.size.width if node.size is not None else 320) <= position.x
        )
    )
    candidate_y = position.y
    for top, bottom in occupied:
        if candidate_y + candidate_height <= top:
            break
        if candidate_y < bottom and candidate_y + candidate_height > top:
            candidate_y = bottom + 80
    position = position.model_copy(update={"y": candidate_y})
    common = {
        "id": result_id,
        "title": title,
        "position": position,
        "z_index": surface.z_index,
    }
    if mode == "text":
        return CanvasTextNode(
            **common,
            type="text",
            data=CanvasTextNodeData(
                current_version_id=None,
                generation_draft=draft,
                active_run_id=run_id,
            ),
        )
    if mode == "audio":
        return CanvasAudioNode(
            **common,
            type="audio",
            data=CanvasContentNodeData(
                current_version_id=None,
                generation_draft=draft,
                active_run_id=run_id,
            ),
        )
    data = CanvasMediaNodeData(
        current_version_id=None,
        generation_draft=draft,
        active_run_id=run_id,
        display=CanvasMediaDisplay(),
    )
    if mode == "image":
        return CanvasImageNode(**common, type="image", size=image_size, data=data)
    return CanvasVideoNode(**common, type="video", size=image_size, data=data)


def _gateway_reattach(project_id: str, surface_id: str, alias: str) -> dict[str, Any]:
    """同一节点最近一次任务若是「网关未确认」的失败（20 小时内），重新生成时接回主机上的原任务。"""
    from character_workflow.lib.jobs import gateway_reattach_params

    previous = max(
        (item for item in list_jobs()
         if item.namespace == "canvas" and item.canvas_project_id == project_id
         and item.canvas_run is not None
         and item.canvas_run.snapshot.surface_node_id == surface_id),
        key=lambda item: item.submitted_at, default=None)
    return gateway_reattach_params(previous, alias)


def _restore_surface_draft(
    project_id: str, node: CanvasNode, version: CanvasContentVersion | None,
    has_pending_run: bool, timestamp: str,
) -> CanvasNode:
    draft = _draft_for_node(node)
    job_id = version.origin.job_id if version and version.origin.kind == "job_output" else None
    if draft is None or (job_id is None and not has_pending_run):
        return node
    jobs = (job for job in list_jobs() if job.namespace == "canvas"
            and job.canvas_project_id == project_id and job.canvas_run is not None)
    if job_id is not None:
        job = next((job for job in jobs if job.job_id == job_id), None)
    else:
        job = next((job for job in jobs if job.canvas_run.run_id == node.data.active_run_id), None)
    if job is None:
        return node
    snapshot = job.canvas_run.snapshot
    allowed = CANVAS_DRAFT_PARAM_FIELDS[snapshot.mode]
    try:
        restored = CanvasGenerationDraft(
            mode=snapshot.mode, prompt=snapshot.draft_prompt or "", input_policy=draft.input_policy,
            model=job.params.route_id or snapshot.model,
            alias=None if job.params.route_id else snapshot.alias,
            params=JobParams(**{k: v for k, v in snapshot.normalized_params.items() if k in allowed}),
            updated_at=timestamp,
        )
    except ValidationError:
        # Historical snapshots may contain values that a current draft cannot represent.
        return node
    return node.model_copy(update={"data": node.data.model_copy(update={"generation_draft": restored})})


def _commit_frozen_run(
    project_id: str,
    current: CanvasDocument,
    surface: CanvasNode,
    key: KeySpec,
    model: ModelSpec,
    kind: JobKind,
    *,
    mode: str,
    final_prompt: str,
    input_policy: str,
    normalized: dict[str, Any],
    job_params: JobParams,
    inputs: list[CanvasSnapshotInput],
    requested_count: int,
    result_title: str,
    result_draft: CanvasGenerationDraft | None,
    allow_surface_reuse: bool,
    transaction_kind: str,
    mask_version_id: str | None = None,
    run_id: str | None = None,
    additional_versions: list[CanvasContentVersion] | None = None,
    artifacts: list[dict[str, Any]] | None = None,
    job_id: str | None = None,
    text_revision: CanvasTextRevision | None = None,
    group_run_id: str | None = None,
) -> tuple[Job, CanvasDocument]:
    edits_layer = (mode == "image" and transaction_kind != "mask_edit"
                   and surface.id in current.layer_material_node_ids())
    current_version = current.content_versions.get(_current_version_id(surface))
    reuse_audio_result = False
    if mode == "audio" and current_version and current_version.origin.kind == "job_output":
        from character_workflow.lib.audio_caps import audio_caps as _audio_caps
        _caps = _audio_caps(key, model)
        reuse_audio_result = ("-output-" not in current_version.origin.candidate_id
                              and _caps is not None and len(_caps.tasks) > 1)
    # 改写的结果写回被改写的节点本身，不论它已有多少正文。
    fixed_surface = group_run_id is not None or text_revision is not None or (
        surface.type == "layer_stack" and job_params.layer_decomposition) or edits_layer
    ordinary_submit = transaction_kind == "submit" and allow_surface_reuse and not fixed_surface
    surface_pending = allow_surface_reuse and not fixed_surface and canvas_node_has_pending_run(current, surface)
    use_surface = fixed_surface or (
        allow_surface_reuse
        and surface.type in {"text", "image", "video", "audio"}
        and surface.type == mode
        and (reuse_audio_result or not _surface_has_content(current, surface))
        and not surface_pending
    )
    # Group execution updates the existing version only; it never settles a new result stack.
    if use_surface and mode == "image" and not group_run_id:
        assert_result_stack_regeneration_allowed(current, surface)
    if edits_layer and canvas_node_has_pending_run(current, surface):
        raise CanvasRunCommandError("canvas_layer_material_busy", "这个图层素材正在生成，请稍后再试。")
    if group_run_id and canvas_node_has_pending_run(current, surface):
        raise ValueError("这个节点正在生成，请在完成后继续")
    timestamp = _now()
    job_id = job_id or new_job_id()
    run_id = run_id or f"run-{secrets.token_hex(12)}"
    result_id = surface.id if use_surface else f"{mode}-{secrets.token_hex(12)}"
    from character_workflow.lib.library_subjects import expand
    final_prompt = expand(final_prompt, job_params, model.id, mode=mode)
    if job_params.subjects:
        normalized = {**normalized, "subjects": [s.model_dump() for s in job_params.subjects],
                      "subject_prompt": result_draft.prompt if result_draft else job_params.subject_prompt}
    snapshot_payload = {
        "snapshot_version": 1,
        "surface_node_id": surface.id,
        "result_node_id": result_id,
        "mode": mode,
        "final_prompt": final_prompt,
        "draft_prompt": result_draft.prompt if result_draft is not None else None,
        "input_policy": input_policy,
        "model": model.id,
        "provider": key.provider,
        "alias": key.alias,
        "normalized_params": normalized,
        "inputs": [item.model_dump(mode="json") for item in inputs],
        "mask_version_id": mask_version_id,
        "submitted_at": timestamp,
        "submitted_by": CanvasActor(kind="user").model_dump(mode="json"),
    }
    if group_run_id:
        # Snapshot metadata is durable and never enters the provider's JobParams.
        snapshot_payload["normalized_params"] = {**normalized, "group_run": {
            "id": group_run_id, "previous_version_id": _current_version_id(surface),
        }}
    if text_revision is not None:
        # 只在改写任务里出现，其余任务的指纹保持不变。
        snapshot_payload["text_revision"] = text_revision.model_dump(mode="json")
    snapshot = CanvasGenerationSnapshot(
        **snapshot_payload,
        request_fingerprint=_canonical_sha(snapshot_payload),
    )
    candidates = [
        CanvasResultCandidate(
            candidate_id=f"candidate-{secrets.token_hex(10)}",
            index=index,
            status="pending",
        )
        for index in range(requested_count)
    ]
    context = CanvasJobContext(
        run_id=run_id,
        snapshot=snapshot,
        result_node_id=result_id,
        candidates=candidates,
    )
    if key.provider == "atelier":
        job_params = job_params.model_copy(update=_gateway_reattach(project_id, surface.id, key.alias))
    job = Job(
        job_id=job_id,
        character_id=key.alias,
        prompt=final_prompt,
        submitted_at=timestamp,
        model=model.id,
        params=job_params,
        output_paths=[],
        status=JobStatus.PENDING,
        error=None,
        kind=kind,
        namespace="canvas",
        canvas_project_id=project_id,
        canvas_run=context,
        alias=key.alias,
        provider=key.provider,
    )

    nodes = []
    for node in current.nodes:
        if node.id == surface.id:
            if use_surface or node.type == "image_edit":
                node = _with_active_run(node, run_id)
            if ordinary_submit and not use_surface:
                node = _restore_surface_draft(project_id, node, current_version, surface_pending, timestamp)
            elif ordinary_submit and node.type in {"image", "video"} and not node.data.display.free_resize:
                width = node.size.width if node.size is not None else 320
                node = node.model_copy(update={"size": _result_image_size_for_width(job_params, width)})
        nodes.append(node)
    connections = list(current.connections)
    if result_id != surface.id:
        nodes.append(_new_result_node(
            surface,
            nodes,
            mode,
            # 编辑结果的过程（原图、选区、提示词）留在编辑节点上；复制成普通生成配置会让
            # 结果节点上的「开始生成」变成不带原图和蒙版的文生图。
            None if surface.type == "image_edit" else result_draft,
            run_id,
            result_id,
            result_title,
            job_params,
        ))
    if result_id != surface.id and surface.type == "image_edit":
        connections.append(CanvasMaterialConnection(
            id=f"connection-{secrets.token_hex(12)}", role="material",
            source_node_id=surface.id, target_node_id=result_id,
        ))
    elif result_id != surface.id:
        for item in inputs:
            if item.node_id == result_id:
                continue  # Dedicated edits expose their fixed source through the Snapshot.
            slot = item.source if item.source in {"first_frame", "last_frame"} else None
            if any(
                edge.role == "input"
                and edge.source_node_id == item.node_id and edge.target_node_id == result_id
                and edge.slot == slot for edge in connections
            ):
                continue
            connections.append(CanvasInputConnection(
                id=f"connection-{secrets.token_hex(12)}", role="input",
                source_node_id=item.node_id, target_node_id=result_id, slot=slot,
                mj_role=item.source if item.source in MJ_REFERENCE_ROLES else None,
                annotated=item.annotated,
                annotation_delivery=next((
                    edge.annotation_delivery for edge in current.connections
                    if edge.role == "input" and edge.annotated
                    and edge.source_node_id == item.node_id and edge.target_node_id == surface.id
                ), None) if item.annotated else None,
            ))
    content_versions = dict(current.content_versions)
    for version in additional_versions or []:
        if version.version_id in content_versions:
            raise ValueError("canvas content version already exists")
        content_versions[version.version_id] = version
    updated = current.model_copy(update={
        "revision": current.revision + 1,
        "updated_at": timestamp,
        "nodes": nodes,
        "connections": connections,
        "content_versions": content_versions,
    })
    from .jimeng_quotes import claim
    claim(job, group_run_id=group_run_id, node_id=surface.id)
    _commit_transaction_unlocked(
        project_id,
        run_id,
        transaction_kind,
        current.revision,
        job,
        updated,
        artifacts=artifacts,
    )
    return job, updated


@dataclass
class PreparedCanvasGeneration:
    key: KeySpec
    model: ModelSpec
    kind: JobKind
    draft: CanvasGenerationDraft
    normalized: dict[str, Any]
    job_params: JobParams
    inputs: list[CanvasSnapshotInput]
    requested_count: int
    final_prompt: str


def prepare_canvas_generation(
    project_id: str,
    document: CanvasDocument,
    surface: CanvasNode,
    requested_count: int = 1,
    *,
    resolve_media_paths: bool = True,
    consume_route: bool = False,
) -> PreparedCanvasGeneration:
    """Resolve one draft without writing a Job or making a provider request."""
    draft = _draft_for_node(surface)
    if draft is None:
        raise ValueError("当前节点没有可提交的生成设置")
    inputs = _resolve_inputs(document, surface, draft)
    # 图片上限按模型族定义；在选路估价前使用与实际提交一致的分组裁剪结果。
    pricing_inputs = _trim_group_images_to_limit(
        ModelSpec(id=draft.model, name=draft.model, modality=draft.mode),
        JobKind(draft.mode), inputs, draft.params.model_copy(deep=True),
    )
    selection_params = {**draft.params.model_dump(exclude_none=True), "n": requested_count}
    for modality, field in (("image", "reference_images"), ("video", "reference_videos"),
                            ("audio", "reference_audios")):
        selection_params[field] = [item.version_id for item in pricing_inputs if item.kind == modality
                                   and item.source not in MJ_REFERENCE_ROLES]
    route_order: list[str] = []
    key, model, kind = _resolve_key_and_model(
        draft, selection_params=selection_params, route_order=route_order, consume_route=consume_route,
    )
    if uses_annotation_markup(draft, key, model):
        # 2.6 走官方 edits 的 markup：带标注输入改发原图 + 透明标注层。只有模型与渠道都定下来
        # 才知道走不走，所以先按合成图解析一次用于选路估价，再按标注层重解析。
        inputs = _resolve_inputs(document, surface, draft, markup=True)
    normalized, job_params, effective_count = _normalized_params(draft, requested_count, key, model)
    job_params.route_order = route_order or None
    if _uses_video_frame_slots(draft) or any(
        item.source in {"first_frame", "last_frame"} for item in inputs
    ):
        frame_sources = {item.source for item in inputs}
        if {"first_frame", "last_frame"}.issubset(frame_sources):
            effective_frame_mode = "firstlast"
        elif "first_frame" in frame_sources:
            effective_frame_mode = "first"
        elif "last_frame" in frame_sources:
            effective_frame_mode = "last"
        else:
            effective_frame_mode = None
        job_params.frame_mode = effective_frame_mode
        if effective_frame_mode is None:
            normalized.pop("frame_mode", None)
        else:
            normalized["frame_mode"] = effective_frame_mode
    inputs = _trim_group_images_to_limit(model, kind, inputs, job_params)
    _validate_input_capabilities(model, kind, inputs, draft.params if kind == JobKind.AUDIO else job_params, key.provider)
    no_workflow_prompt = (
        model.workflow_inputs is not None
        and not any(item.type == "prompt" for item in model.workflow_inputs)
    )
    final_prompt = "" if no_workflow_prompt else _render_final_prompt(document, draft, inputs)
    if kind == JobKind.AUDIO:
        from character_workflow.lib.audio_caps import audio_caps
        caps = audio_caps(key, model)
        if caps and len(final_prompt) > caps.max_chars:
            raise ValueError(f"提示词不能超过 {caps.max_chars} 字")
    if resolve_media_paths:
        media_paths = _input_paths(project_id, document, inputs)
        for role in MJ_REFERENCE_ROLES:
            if role in media_paths:
                setattr(job_params, role, media_paths[role])
        job_params.reference_images = media_paths["image"] or None
        job_params.reference_videos = media_paths["video"] or None
        job_params.reference_audios = media_paths["audio"] or None
        job_params.markup_image = _markup_path(project_id, document, inputs)
    return PreparedCanvasGeneration(
        key, model, kind, draft, normalized, job_params, inputs, effective_count, final_prompt,
    )


def commit_canvas_generation_under_lock(
    project_id: str,
    current: CanvasDocument,
    surface: CanvasNode,
    prepared: PreparedCanvasGeneration,
    *,
    job_id: str | None = None,
    run_id: str | None = None,
    group_run_id: str | None = None,
) -> tuple[Job, CanvasDocument]:
    """Caller holds the project lock; all generation modes share this transaction boundary."""
    return _commit_frozen_run(
        project_id, current, surface, prepared.key, prepared.model, prepared.kind,
        mode=prepared.draft.mode,
        final_prompt=prepared.final_prompt,
        input_policy=prepared.draft.input_policy,
        normalized=prepared.normalized,
        job_params=prepared.job_params,
        inputs=prepared.inputs,
        requested_count=prepared.requested_count,
        result_title={
            "text": "生成文本", "image": "生成图片", "video": "生成视频", "audio": "生成音频",
        }[prepared.draft.mode],
        result_draft=prepared.draft,
        allow_surface_reuse=True,
        transaction_kind="submit",
        group_run_id=group_run_id,
        job_id=job_id,
        run_id=run_id,
    )


STALE_AGENT_DRAFT = "画布在估价后改了，重新调用生成"


def generation_draft_digest(document, surface, count, *, produced_inputs=()):
    draft = _draft_for_node(surface)
    if draft is None:
        return ""
    nodes = {node.id: node for node in document.nodes}
    inputs = []
    for role, node_id, annotated in canvas_input_sources(document, surface, draft):
        data = nodes[node_id].data
        version = document.content_versions.get(data.current_version_id)
        # A pending text edit and its eventual transaction can allocate different IDs for identical text.
        identity = version.text if version and version.kind == "text" else data.current_version_id
        if version and version.origin.kind == "creation_asset_snapshot":
            identity = version.sha256
        annotation = getattr(data, "annotation", None) if annotated else None
        inputs.append((role, node_id, None if node_id in produced_inputs else identity,
                       annotation.model_dump() if annotation else None))
    edges = [(e.source_node_id, e.annotation_delivery) for e in document.connections
             if e.role == "input" and e.target_node_id == surface.id and e.annotated]
    material = [surface.id, count, draft.model_dump(exclude={"updated_at"}), inputs, edges]
    return hashlib.sha256(json.dumps(material, sort_keys=True).encode()).hexdigest()


def submit_canvas_run(
    project_id: str,
    surface_node_id: str,
    expected_revision: int | None,
    requested_count: int = 1,
    *, borrow: BorrowedGeneration | None = None, job_id: str | None = None,
    expected_draft: str | None = None, check_price=None, jimeng_quote_id: str | None = None,
    external: bool = False,
) -> tuple[Job, CanvasDocument]:
    """Atomically freeze one persisted draft into a Job and visible result surface."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if expected_revision is not None and current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        surface = next((node for node in current.nodes if node.id == surface_node_id), None)
        if expected_draft is not None:
            try:
                digest = generation_draft_digest(current, surface, requested_count) if surface else ""
            except (KeyError, ValueError):
                digest = ""
            if not digest or digest != expected_draft:
                raise ValueError(STALE_AGENT_DRAFT)
        if surface is None:
            raise KeyError(surface_node_id)
        if borrow:
            surface = borrow.surface(surface)
        prepared = prepare_canvas_generation(
            project_id, current, surface, requested_count, consume_route=True,
        )
        if external and prepared.key.provider == "web_account":
            raise ValueError("网页账号只支持在本机手动生成")
        if external and prepared.key.provider == "jimeng_cli":
            from .jimeng_cli_errors import LOCAL_ONLY
            raise ValueError(LOCAL_ONLY)
        prepared.job_params.jimeng_quote_id = jimeng_quote_id
        if check_price is not None:
            check_price(surface_node_id, prepared)
        if borrow:
            borrow.attribute(prepared.key, prepared.model, prepared.job_params)
        return commit_canvas_generation_under_lock(project_id, current, surface, prepared,
                                                   job_id=borrow.job_id if borrow else job_id)


def submit_reverse_prompt_run(
    project_id: str,
    surface_node_id: str,
    expected_revision: int,
) -> tuple[Job, CanvasDocument]:
    """Freeze one owned image into the versioned reverse-prompt preset and a text Run."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        surface = next((node for node in current.nodes if node.id == surface_node_id), None)
        if not isinstance(surface, CanvasImageNode) or not surface.data.current_version_id:
            raise CanvasRunCommandError(
                "canvas_reverse_prompt_source_missing",
                "请选择一个已有内容的图片节点再反推提示词。",
            )
        version = current.content_versions.get(surface.data.current_version_id)
        if not isinstance(version, CanvasMediaVersion) or version.kind != "image":
            raise CanvasRunCommandError(
                "canvas_reverse_prompt_source_missing",
                "图片节点当前没有可读取的项目内版本。",
            )
        key, model = _resolve_reverse_prompt_model()
        inputs = [CanvasSnapshotInput(
            order=0,
            source="explicit_source",
            node_id=surface.id,
            version_id=version.version_id,
            kind="image",
        )]
        paths = _input_paths(project_id, current, inputs)
        normalized = {
            "n": 1,
            "temperature": 0.2,
            "max_tokens": 1200,
            "preset_id": _REVERSE_PROMPT_PRESET_ID,
            "preset_version": _REVERSE_PROMPT_PRESET_VERSION,
        }
        job_params = JobParams(**normalized)
        job_params.reference_images = paths["image"]
        return _commit_frozen_run(
            project_id,
            current,
            surface,
            key,
            model,
            JobKind.TEXT,
            mode="text",
            final_prompt=_REVERSE_PROMPT,
            input_policy="all_connected",
            normalized=normalized,
            job_params=job_params,
            inputs=inputs,
            requested_count=1,
            result_title="反推提示词",
            result_draft=None,
            allow_surface_reuse=False,
            transaction_kind="reverse_prompt",
        )


_TEXT_REVISION_WHOLE_PROMPT = (
    "请按要求修改下面的文本。只输出修改后的完整文本，不要解释，不要加引号、标题或代码块。"
    "保持原有的分段、编号和符号格式，除非要求里另有说明。\n\n"
    "要求：{instruction}\n\n"
    "文本：\n{text}"
)
_TEXT_REVISION_SELECTION_PROMPT = (
    "请按要求只修改全文中标记为待修改的片段。只输出修改后的片段本身，不要输出片段以外的内容，"
    "不要解释，不要加引号、标题或代码块。修改后要与上下文衔接，保持原片段的换行、编号和符号格式，"
    "除非要求里另有说明。\n\n"
    "要求：{instruction}\n\n"
    "全文（供理解上下文）：\n{before}【待修改片段开始】{selected}【待修改片段结束】{after}\n\n"
    "待修改片段：\n{selected}"
)


def text_revision_prompt(text: str, revision: CanvasTextRevision) -> str:
    """冻结进 final_prompt 的改写请求：有选区只要片段，没有选区要全文。"""
    instruction = revision.instruction.strip()
    if revision.selection_start is None or revision.selection_end is None:
        return _TEXT_REVISION_WHOLE_PROMPT.format(instruction=instruction, text=text)
    start, end = revision.selection_start, revision.selection_end
    return _TEXT_REVISION_SELECTION_PROMPT.format(
        instruction=instruction,
        before=text[:start],
        selected=text[start:end],
        after=text[end:],
    )


def revised_text(base: str, revision: CanvasTextRevision, output: str) -> str:
    """把模型输出放回原文：全文改写直接替换；选区改写只换选区，选区两端的空白原样保留。"""
    if revision.selection_start is None or revision.selection_end is None:
        return output
    start, end = revision.selection_start, revision.selection_end
    selected = base[start:end]
    leading = selected[:len(selected) - len(selected.lstrip())]
    trailing = selected[len(selected.rstrip()):]
    return f"{base[:start]}{leading}{output.strip()}{trailing}{base[end:]}"


def submit_text_revision_run(
    project_id: str,
    surface_node_id: str,
    expected_revision: int,
    *,
    instruction: str,
    selection: tuple[int, int] | None,
    alias: str | None,
    model: str,
) -> tuple[Job, CanvasDocument]:
    """以文本节点当前正文为输入冻结一次改写，结果写回同一节点。"""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        surface = next((node for node in current.nodes if node.id == surface_node_id), None)
        if surface is None:
            raise KeyError(surface_node_id)
        version = (
            current.content_versions.get(surface.data.current_version_id)
            if isinstance(surface, CanvasTextNode) and surface.data.current_version_id else None
        )
        if not isinstance(version, CanvasTextVersion) or not version.text.strip():
            raise CanvasRunCommandError(
                "canvas_text_revision_source_missing", "请选择一个已有正文的文本节点再改写。",
            )
        if surface.data.active_run_id is not None:
            raise CanvasRunCommandError(
                "canvas_text_revision_busy", "这个文本节点正在生成，请稍后再试。",
            )
        if selection is not None and not 0 <= selection[0] < selection[1] <= len(version.text):
            raise CanvasRunCommandError(
                "canvas_text_revision_selection", "选区已超出当前正文，请重新选择。",
            )
        revision = CanvasTextRevision(
            base_version_id=version.version_id,
            instruction=instruction.strip(),
            selection_start=selection[0] if selection else None,
            selection_end=selection[1] if selection else None,
        )
        draft = CanvasGenerationDraft(
            mode="text", prompt=revision.instruction, model=model, alias=alias,
            params=JobParams(n=1), updated_at=_now(),
        )
        route_order: list[str] = []
        key, model_spec, kind = _resolve_key_and_model(
            draft, route_order=route_order, consume_route=True,
        )
        normalized, job_params, _ = _normalized_params(draft, 1, key, model_spec)
        job_params.route_order = route_order or None
        return _commit_frozen_run(
            project_id,
            current,
            surface,
            key,
            model_spec,
            kind,
            mode="text",
            final_prompt=text_revision_prompt(version.text, revision),
            input_policy="all_connected",
            normalized=normalized,
            job_params=job_params,
            inputs=[],
            requested_count=1,
            result_title="改写文本",
            result_draft=draft,
            allow_surface_reuse=False,
            transaction_kind="text_revision",
            text_revision=revision,
        )


def _revised_candidate_version(
    current: CanvasDocument,
    context: CanvasJobContext,
    version: CanvasContentVersion,
) -> CanvasContentVersion:
    """改写任务的产出拼回原文；改写期间节点正文换过版本时不覆盖。"""
    revision = context.snapshot.text_revision
    if revision is None or not isinstance(version, CanvasTextVersion):
        return version
    base = current.content_versions.get(revision.base_version_id)
    node = next((item for item in current.nodes if item.id == context.result_node_id), None)
    if (
        not isinstance(base, CanvasTextVersion)
        or not isinstance(node, CanvasTextNode)
        or node.data.current_version_id != revision.base_version_id
    ):
        raise ValueError("改写期间正文被改动，结果没有写回")
    text = revised_text(base.text, revision, version.text)
    if len(text) > 40_000:
        raise ValueError("改写后的正文超过 40000 字")
    return version.model_copy(update={
        "text": text,
        "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
    })


def submit_layer_decomposition_run(
    project_id: str,
    surface_node_id: str,
    expected_revision: int,
    alias: str,
    model_id: str,
    *, borrow: BorrowedGeneration | None = None,
) -> tuple[Job, CanvasDocument]:
    """Freeze one configured layer-stack node into a decomposition Run."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        surface = next((node for node in current.nodes if node.id == surface_node_id), None)
        if not isinstance(surface, CanvasLayerStackNode):
            raise CanvasRunCommandError(
                "canvas_layer_decomposition_source_missing",
                "拆分图层节点已不存在。",
            )
        if borrow:
            surface = borrow.surface(surface)
        if surface.data.base_version_id is not None:
            raise CanvasRunCommandError(
                "canvas_layer_decomposition_already_completed",
                "这个节点已经完成图层拆分。",
            )
        if surface.data.active_run_id is not None:
            raise CanvasRunCommandError(
                "canvas_layer_decomposition_already_running",
                "这个节点正在拆分图层。",
            )
        if surface.data.alias != alias or surface.data.model != model_id:
            raise CanvasRunCommandError(
                "canvas_layer_decomposition_settings_changed",
                "拆分节点设置已变化，请保存后重试。",
            )
        source = current.content_versions.get(surface.data.source_version_id)
        if not isinstance(source, CanvasMediaVersion) or source.kind != "image":
            raise CanvasRunCommandError(
                "canvas_layer_decomposition_source_missing",
                "图片节点当前没有可读取的项目内版本。",
            )
        source_edge = next(
            (
                connection for connection in current.connections
                if connection.role == "input"
                and connection.target_node_id == surface.id
            ),
            None,
        )
        source_node = next(
            (
                node for node in current.nodes
                if source_edge is not None and node.id == source_edge.source_node_id
            ),
            None,
        )
        if not isinstance(source_node, CanvasImageNode):
            raise CanvasRunCommandError(
                "canvas_layer_decomposition_source_missing",
                "拆分节点与来源图片的连接已断开。",
            )

        key, model = _resolve_layer_decomposition_model(alias, model_id)
        from character_workflow.lib.callers.openai_image import (
            is_nb3_layer_model, supports_layer_max_images,
        )

        is_nb3 = is_nb3_layer_model(model.id)
        if surface.data.resolution == "4K" and not is_nb3:
            raise CanvasRunCommandError(
                "canvas_layer_decomposition_settings_changed",
                "当前拆分模型不支持 4K 分辨率，请切换到 1K / 1.5K / 2K 或智能。",
            )
        layer_ratio: str | None = None
        layer_thinking: str | None = None
        if is_nb3:
            raw_ratio = (surface.data.ratio or "").strip()
            if raw_ratio and raw_ratio != "auto":
                from character_workflow.lib.image_size_catalog import gemini_image_options
                if raw_ratio not in gemini_image_options("gemini-nano-banana-3")["ratios"]:
                    raise CanvasRunCommandError(
                        "canvas_layer_decomposition_settings_changed",
                        "当前 Nano Banana 3 模型不支持所选拆分比例。",
                    )
                layer_ratio = raw_ratio
            if surface.data.thinking_level in {"minimal", "medium", "high"}:
                layer_thinking = surface.data.thinking_level

        max_images = surface.data.max_images if supports_layer_max_images(model.id) else None
        timestamp = _now()
        job_id = (borrow.job_id if borrow else None) or new_job_id()
        run_id = f"run-{secrets.token_hex(12)}"
        candidate = CanvasResultCandidate(
            candidate_id=f"candidate-{secrets.token_hex(10)}",
            index=0,
            status="pending",
        )
        inputs = [CanvasSnapshotInput(
            order=0,
            source="explicit_source",
            node_id=source_node.id,
            version_id=source.version_id,
            kind="image",
        )]
        normalized = {
            "layer_decomposition": True,
            "size": surface.data.resolution,
            "output_format": "png",
            "watermark": False,
            "n": 1,
            **({"layer_max_images": max_images} if max_images else {}),
            **({"ratio": layer_ratio} if layer_ratio else {}),
            **({"thinking_level": layer_thinking} if layer_thinking else {}),
        }
        snapshot_payload = {
            "snapshot_version": 1,
            "surface_node_id": surface.id,
            "result_node_id": surface.id,
            "mode": "image",
            "final_prompt": surface.data.prompt,
            "draft_prompt": surface.data.prompt,
            "input_policy": "all_connected",
            "model": model.id,
            "provider": key.provider,
            "alias": key.alias,
            "normalized_params": normalized,
            "inputs": [item.model_dump(mode="json") for item in inputs],
            "mask_version_id": None,
            "submitted_at": timestamp,
            "submitted_by": CanvasActor(kind="user").model_dump(mode="json"),
        }
        snapshot = CanvasGenerationSnapshot(
            **snapshot_payload,
            request_fingerprint=_canonical_sha(snapshot_payload),
        )
        context = CanvasJobContext(
            run_id=run_id,
            snapshot=snapshot,
            result_node_id=surface.id,
            candidates=[candidate],
        )
        paths = _input_paths(project_id, current, inputs)
        job_params = JobParams(
            n=1,
            size=surface.data.resolution,
            ratio=layer_ratio,
            thinking_level=layer_thinking,
            reference_images=paths["image"],
            layer_decomposition=True,
            layer_max_images=max_images,
        )
        if key.provider == "atelier":
            job_params = job_params.model_copy(
                update=_gateway_reattach(project_id, surface.id, key.alias))
        if borrow:
            borrow.attribute(key, model, job_params)
        job = Job(
            job_id=job_id,
            character_id=key.alias,
            prompt=surface.data.prompt,
            submitted_at=timestamp,
            model=model.id,
            params=job_params,
            output_paths=[],
            status=JobStatus.PENDING,
            error=None,
            kind=JobKind.IMAGE,
            namespace="canvas",
            canvas_project_id=project_id,
            canvas_run=context,
            alias=key.alias,
            provider=key.provider,
        )
        updated = current.model_copy(update={
            "revision": current.revision + 1,
            "updated_at": timestamp,
            "nodes": [
                node.model_copy(update={
                    "data": node.data.model_copy(update={
                        "active_run_id": run_id,
                        "error": None,
                    })
                })
                if isinstance(node, CanvasLayerStackNode) and node.id == surface.id
                else node
                for node in current.nodes
            ],
        })
        _commit_transaction_unlocked(
            project_id,
            run_id,
            "layer_decomposition",
            current.revision,
            job,
            updated,
        )
        return job, updated


def submit_image_edit_run(
    project_id: str,
    surface_node_id: str,
    expected_revision: int,
    requested_count: int,
    *, borrow: BorrowedGeneration | None = None,
) -> tuple[Job, CanvasDocument]:
    """Freeze only a saved edit configuration into a fresh, recoverable result Run."""
    import io
    from PIL import Image
    from character_workflow.lib.callers.image_edit import edit_transport_for_key, outpaint_geometry
    from character_workflow.lib.canvas_image_edits import edit_size_params
    from character_workflow.lib.canvas_masks import (
        normalize_canvas_mask, _source_display_size, NormalizedCanvasMask,
    )
    from character_workflow.lib.image_size_catalog import image_size_options

    if requested_count < 1 or requested_count > 4:
        raise CanvasRunCommandError(
            "canvas_mask_count_invalid",
            "局部编辑一次只能生成 1–4 张候选图。",
        )
    run_id = f"run-{secrets.token_hex(12)}"
    staged_path: Path | None = None
    try:
        with file_lock(canvas_project_lock_path(project_id)):
            recover_canvas_transactions_unlocked(project_id)
            current = _read_document_unlocked(project_id)
            if current.revision != expected_revision:
                raise RuntimeError(f"revision_conflict:{current.revision}")
            surface = next(
                (node for node in current.nodes if node.id == surface_node_id),
                None,
            )
            if not isinstance(surface, CanvasImageEditNode):
                raise CanvasRunCommandError(
                    "canvas_mask_source_missing",
                    "请先保存图片编辑节点再生成。",
                )
            if borrow:
                surface = borrow.surface(surface)
            if surface.data.active_run_id:
                raise CanvasRunCommandError("canvas_image_edit_busy", "这个编辑节点正在生成，请稍后再试。")
            options = CanvasImageEditOptions(
                **surface.data.options.model_dump(), source_version_id=surface.data.source_version_id,
                reference_node_id=surface.data.reference_node_id,
            )
            source = current.content_versions.get(surface.data.source_version_id)
            if not isinstance(source, CanvasMediaVersion) or source.kind != "image":
                raise CanvasRunCommandError(
                    "canvas_mask_source_missing",
                    "图片节点当前没有可读取的项目内版本。",
                )
            draft = surface.data.generation_draft
            if options.source_version_id and options.source_version_id != source.version_id:
                raise ValueError("源图版本已经变化，请重新打开编辑器")
            if draft is None or draft.mode != "image":
                raise CanvasRunCommandError(
                    "canvas_mask_draft_missing",
                    "请先填写局部编辑提示词并选择图片模型。",
                )
            if draft.alias is None:
                raise ValueError("图片编辑需要明确选择模型渠道，不能使用自动路由")
            key, model, kind = _resolve_key_and_model(draft)
            if not draft.prompt.strip() and model.workflow_inputs is None:
                draft = draft.model_copy(update={"prompt": (
                    "自然延展画面" if options.mode == "outpaint" else "自然修复选区内容"
                )})
            transport = edit_transport_for_key(key, model.id, options.mode)
            if not transport:
                raise CanvasRunCommandError(
                    "canvas_media_capability_missing",
                    "当前模型不支持图片编辑，请选择兼容模型。",
                )
            edit = options.model_dump(exclude_none=True)
            if transport == "evolink" and surface.data.reference_version_id:
                raise ValueError("EvoLink MJ 编辑只接受当前源图与选区，不支持额外参考素材")
            size_key, size_model = size_channel(key, model)
            use_resolution = options.mode == "outpaint" or (model.id == "gemini-nano-banana-3" and transport == "mask")
            if use_resolution and draft.params.resolution:
                resolutions = image_size_options(size_key.provider, size_key.base_url, size_model.id)["resolutions"]
                resolution = draft.params.resolution.upper()
                if resolution not in resolutions:
                    resolution = None
                draft = draft.model_copy(update={"params": draft.params.model_copy(update={"resolution": resolution})})
            normalized, job_params, effective_count = _normalized_params(
                draft,
                requested_count,
                key,
                model,
            )
            if transport == "workflow":
                from character_workflow.lib.comfyui_workflows import validate_values, validate_value

                job_params.estimated_cost_cny = 0.0
                job_params.actual_cost_cny = 0.0
                values = validate_values(model.workflow_inputs, job_params.workflow_inputs or {})
                for item in model.workflow_inputs:
                    if item.type == "prompt":
                        validate_value(item, draft.prompt)
                    if item.type == "seed" and values[item.id] is not None and effective_count != 1:
                        raise ValueError("固定种子时每次只能生成 1 张")
            unsupported_mentions = [
                node_id for node_id in _MENTION.findall(draft.prompt)
                if node_id not in {surface.id, surface.data.source_node_id}
            ]
            if unsupported_mentions:
                raise CanvasRunCommandError(
                    "canvas_mask_prompt_invalid",
                    "局部编辑提示词不能引用其它节点；本次输入只冻结当前源图。",
                )
            inputs = [CanvasSnapshotInput(
                order=0,
                source="explicit_source",
                node_id=surface.data.source_node_id or surface.id,
                version_id=source.version_id,
                kind="image",
            )]
            if surface.data.reference_version_id:
                reference = current.content_versions.get(surface.data.reference_version_id)
                if not isinstance(reference, CanvasMediaVersion) or reference.kind != "image":
                    raise ValueError("替换参考素材不可用")
                inputs.append(CanvasSnapshotInput(
                    order=1, source="explicit_source",
                    node_id=surface.data.reference_node_id or surface.id,
                    version_id=reference.version_id, kind="image",
                ))
            _validate_input_capabilities(model, kind, inputs, job_params, key.provider)
            final_prompt = (draft.prompt if transport == "workflow"
                            else _render_final_prompt(current, draft, inputs))
            media_paths = _input_paths(project_id, current, inputs)
            if not media_paths["image"]:
                raise CanvasRunCommandError(
                    "canvas_mask_source_missing",
                    "源图片文件不存在，无法创建局部编辑。",
                )
            source_path = Path(media_paths["image"][0])
            width, height = _source_display_size(source_path, source)
            if surface.data.reference_version_id:
                _source_display_size(Path(media_paths["image"][1]), reference)
            edit.update(source_width=width, source_height=height)
            if options.mode == "inpaint":
                saved_mask = current.content_versions.get(surface.data.mask_version_id)
                if not isinstance(saved_mask, CanvasMediaVersion):
                    raise ValueError("请先绘制并保存需要编辑的选区")
                mask_path = canvas_project_dir(project_id) / saved_mask.path
                try:
                    mask_body = mask_path.read_bytes()
                except OSError as error:
                    raise ValueError("保存的蒙版文件不可读取，请重新保存选区") from error
                if hashlib.sha256(mask_body).hexdigest() != saved_mask.sha256:
                    raise ValueError("保存的蒙版文件已经变化，请重新保存选区")
                normalized_mask = normalize_canvas_mask(source_path, source, mask_body)
            else:
                if options.width is None or options.height is None:
                    raise ValueError("扩图需要目标宽高")
                geometry = outpaint_geometry(edit, (width, height), native_mj=transport == "evolink")
                if transport == "evolink":
                    # Native MJ receives the unexpanded source and its source-sized mask.
                    mask = Image.new("L", (width, height), 255)
                else:
                    mask = geometry.full_mask()
                    width, height = geometry.work_size
                buffer = io.BytesIO()
                mask.save(buffer, format="PNG")
                body = buffer.getvalue()
                normalized_mask = NormalizedCanvasMask(
                    body, mask.width, mask.height, hashlib.sha256(body).hexdigest(),
                )
            edit.update(source_version_id=source.version_id)
            if transport not in {"evolink", "workflow"}:
                size_params = edit_size_params(size_key, size_model.id, width, height)
                if use_resolution and job_params.resolution:
                    size_params["resolution"] = job_params.resolution
                job_params = job_params.model_copy(update={
                    "ratio": None, "resolution": None, **size_params,
                })
                for field in ("ratio", "resolution", "custom_size"):
                    normalized.pop(field, None)
                normalized.update(size_params)
            elif transport == "evolink":
                effective_count = 4
                job_params.n = effective_count
                normalized["n"] = effective_count
            job_params.image_edit = edit
            normalized["image_edit"] = edit
            version_id = (surface.data.mask_version_id if options.mode == "inpaint"
                          else f"version-{secrets.token_hex(12)}")
            final_path = mask_path if options.mode == "inpaint" else (
                canvas_project_dir(project_id) / "uploads" / f"mask-{secrets.token_hex(12)}.png"
            )
            additional_versions = []
            artifacts = []
            if options.mode != "inpaint":
                staged_path = canvas_project_dir(project_id) / ".runtime" / "run-inputs" / f"{run_id}.png"
                atomic_write_bytes(staged_path, normalized_mask.body)
                additional_versions.append(CanvasMediaVersion(
                    version_id=version_id,
                    created_at=_now(),
                    sha256=normalized_mask.sha256,
                    origin=CanvasUserMaskOrigin(
                        kind="user_mask",
                        source_version_id=source.version_id,
                        expanded_canvas=options.mode == "outpaint" and transport != "evolink",
                    ),
                    kind="image",
                    path=final_path.relative_to(canvas_project_dir(project_id)).as_posix(),
                    mime_type="image/png",
                    bytes=len(normalized_mask.body),
                    width=normalized_mask.width,
                    height=normalized_mask.height,
                ))
                artifacts.append({
                    "staged_path": staged_path.relative_to(canvas_project_dir(project_id)).as_posix(),
                    "final_path": final_path.relative_to(canvas_project_dir(project_id)).as_posix(),
                    "bytes": len(normalized_mask.body),
                    "sha256": normalized_mask.sha256,
                })
            job_params.reference_images = media_paths["image"]
            job_params.reference_videos = None
            job_params.reference_audios = None
            job_params.mask_image = str(final_path.resolve())
            if borrow:
                borrow.attribute(key, model, job_params)
            return _commit_frozen_run(
                project_id,
                current,
                surface,
                key,
                model,
                kind,
                mode="image",
                final_prompt=final_prompt,
                input_policy="all_connected",
                normalized=normalized,
                job_params=job_params,
                inputs=inputs,
                requested_count=effective_count,
                result_title={"inpaint": "局部修改", "outpaint": "扩图"}[options.mode],
                result_draft=draft,
                allow_surface_reuse=False,
                transaction_kind="mask_edit",
                job_id=borrow.job_id if borrow else None,
                mask_version_id=version_id,
                run_id=run_id,
                additional_versions=additional_versions,
                artifacts=artifacts,
            )
    except BaseException:
        if staged_path is not None and not _transaction_path(project_id, run_id).exists():
            staged_path.unlink(missing_ok=True)
        raise


def _angle_label(
    horizontal_angle: int,
    pitch_angle: int,
    camera_distance: float,
    wide_angle: bool,
) -> str:
    horizontal = (
        "正面"
        if horizontal_angle == 0
        else f"向右旋转 {horizontal_angle}°"
        if horizontal_angle > 0
        else f"向左旋转 {abs(horizontal_angle)}°"
    )
    pitch = (
        "平视"
        if pitch_angle == 0
        else f"俯视 {pitch_angle}°"
        if pitch_angle > 0
        else f"仰视 {abs(pitch_angle)}°"
    )
    lens = "广角镜头" if wide_angle else "标准镜头"
    return f"{horizontal}，{pitch}，相机距离 {camera_distance:.1f}，{lens}"


def _angle_prompt(
    horizontal_angle: int,
    pitch_angle: int,
    camera_distance: float,
    wide_angle: bool,
) -> str:
    label = _angle_label(horizontal_angle, pitch_angle, camera_distance, wide_angle)
    return (
        "基于唯一附带的参考图片，生成同一主体在新摄影机视角下的完整图像。"
        f"相机设置：{label}。"
        "只改变摄影机方位、俯仰、距离与镜头透视；严格保持主体身份、造型结构、服饰、材质、"
        "色彩、背景内容、光线方向和原画风格，不增加新主体，不重设计现有元素。"
    )


def _angle_result_title(
    horizontal_angle: int,
    pitch_angle: int,
    wide_angle: bool,
) -> str:
    horizontal = (
        "正面"
        if horizontal_angle == 0
        else f"右{horizontal_angle}°"
        if horizontal_angle > 0
        else f"左{abs(horizontal_angle)}°"
    )
    pitch = (
        "平视"
        if pitch_angle == 0
        else f"俯{pitch_angle}°"
        if pitch_angle > 0
        else f"仰{abs(pitch_angle)}°"
    )
    lens = " · 广角" if wide_angle else ""
    return f"新角度 · {horizontal} · {pitch}{lens}"


def submit_angle_run(
    project_id: str,
    surface_node_id: str,
    expected_revision: int,
    requested_count: int,
    horizontal_angle: int,
    pitch_angle: int,
    camera_distance: float,
    wide_angle: bool,
) -> tuple[Job, CanvasDocument]:
    """Freeze one owned image and structured camera controls into an Image Run."""
    if requested_count < 1 or requested_count > 4:
        raise CanvasRunCommandError(
            "canvas_angle_count_invalid",
            "多角度生成一次只能创建 1–4 张候选图。",
        )
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        surface = next((node for node in current.nodes if node.id == surface_node_id), None)
        if not isinstance(surface, CanvasImageNode) or not surface.data.current_version_id:
            raise CanvasRunCommandError(
                "canvas_angle_source_missing",
                "请选择一个已有内容的图片节点再生成新角度。",
            )
        source = current.content_versions.get(surface.data.current_version_id)
        if not isinstance(source, CanvasMediaVersion) or source.kind != "image":
            raise CanvasRunCommandError(
                "canvas_angle_source_missing",
                "图片节点当前没有可读取的项目内版本。",
            )
        key, model = _resolve_default_image_edit_model()
        inputs = [CanvasSnapshotInput(
            order=0,
            source="explicit_source",
            node_id=surface.id,
            version_id=source.version_id,
            kind="image",
        )]
        job_params = JobParams(
            n=requested_count,
            angle_horizontal=horizontal_angle,
            angle_pitch=pitch_angle,
            angle_distance=camera_distance,
            angle_wide=wide_angle,
        )
        _validate_input_capabilities(model, JobKind.IMAGE, inputs, job_params)
        paths = _input_paths(project_id, current, inputs)
        job_params.reference_images = paths["image"]
        normalized = job_params.model_dump(mode="json", exclude_none=True)
        normalized.pop("reference_images", None)
        normalized.update({
            "preset_id": _ANGLE_PROMPT_PRESET_ID,
            "preset_version": _ANGLE_PROMPT_PRESET_VERSION,
        })
        final_prompt = _angle_prompt(
            horizontal_angle,
            pitch_angle,
            camera_distance,
            wide_angle,
        )
        result_draft = CanvasGenerationDraft(
            mode="image",
            prompt=final_prompt,
            input_policy="all_connected",
            model=model.id,
            alias=key.alias,
            params=job_params.model_copy(update={"reference_images": None}),
            updated_at=_now(),
        )
        return _commit_frozen_run(
            project_id,
            current,
            surface,
            key,
            model,
            JobKind.IMAGE,
            mode="image",
            final_prompt=final_prompt,
            input_policy="all_connected",
            normalized=normalized,
            job_params=job_params,
            inputs=inputs,
            requested_count=requested_count,
            result_title=_angle_result_title(
                horizontal_angle,
                pitch_angle,
                wide_angle,
            ),
            result_draft=result_draft,
            allow_surface_reuse=False,
            transaction_kind="angle",
        )


def _resolve_smart_upscale_key() -> tuple[KeySpec, ModelSpec]:
    """智能超清的任务渠道：密钥是 keys.json 的 jimeng（不是供应商），这里只造一份不落盘的渠道描述，
    让 Job 记下固定的 alias / provider / model；caller 运行时再读密钥。"""
    from character_workflow.lib.keys import read_jimeng_credentials
    from character_workflow.lib.smart_upscale import (
        SMART_UPSCALE_ALIAS, SMART_UPSCALE_BASE_URL, SMART_UPSCALE_MODEL_ID,
    )

    if read_jimeng_credentials() is None:
        raise CanvasRunCommandError(
            "canvas_smart_upscale_unconfigured",
            "未配置即梦密钥，请先填写 Access Key ID 与 Secret Access Key。",
        )
    model = ModelSpec(name="智能超清", id=SMART_UPSCALE_MODEL_ID, modality="image", input_modalities=["image"])
    key = KeySpec(alias=SMART_UPSCALE_ALIAS, provider="custom", base_url=SMART_UPSCALE_BASE_URL,
                  models=[model], created_at=_now())
    return key, model


def _resolve_nb3_upscale_key(engine: str, alias: str | None) -> tuple[KeySpec, ModelSpec]:
    for key in read_keys_db().keys:
        if not key.enabled or (alias is not None and key.alias != alias):
            continue
        if engine == "evolink" and key.provider == "evolink":
            return key, ModelSpec(name="Nano Banana 3 超清", id=NB3_UPSCALE_EVOLINK_MODEL_ID,
                                  modality="image", protocol="evolink", input_modalities=["image"])
        if engine == "gemini" and key.provider not in {"openrouter", "evolink", "atelier"}:
            is_google = urlsplit(key.base_url or "").hostname == "generativelanguage.googleapis.com"
            for model in key.active_models:
                if model.id.removeprefix("models/") == "gemini-nano-banana-3" and (is_google or model.protocol == "gemini-interactions"):
                    return key, model
    message = "未配置 EvoLink 密钥。" if engine == "evolink" else "未配置 Google Gemini 直连的 Nano Banana 3 密钥。"
    raise CanvasRunCommandError("canvas_smart_upscale_unconfigured", message)


def _plan_smart_upscale_unlocked(
    project_id: str,
    current: CanvasDocument,
    surface_node_id: str,
    target: str,
    detail: int,
    engine: str,
    alias: str | None,
) -> tuple[CanvasImageNode, list[CanvasSnapshotInput], KeySpec, ModelSpec, JobParams]:
    """智能超清的源图、KEY 与参数（提交前全部校验完，任何一项不合格都不建任务、不计费）。"""
    from character_workflow.lib.smart_upscale import (
        NB3_UPSCALE_TARGETS, SMART_UPSCALE_LONG_EDGES, SMART_UPSCALE_TARGETS, aspect_supported,
        nb3_upscale_input_error, nb3_upscale_needed,
    )

    if engine not in {"jimeng", "gemini", "evolink"}:
        raise CanvasRunCommandError("canvas_upscale_engine_invalid", "未知的智能超清引擎。")
    targets = SMART_UPSCALE_TARGETS if engine == "jimeng" else NB3_UPSCALE_TARGETS
    if target not in targets:
        raise CanvasRunCommandError("canvas_upscale_target_invalid", f"智能超清只支持 {' / '.join(targets)}。")
    surface = next((node for node in current.nodes if node.id == surface_node_id), None)
    if not isinstance(surface, CanvasImageNode) or not surface.data.current_version_id:
        raise CanvasRunCommandError(
            "canvas_upscale_source_missing",
            "请选择一个已有内容的图片节点再超清。",
        )
    source = current.content_versions.get(surface.data.current_version_id)
    if not isinstance(source, CanvasMediaVersion) or source.kind != "image":
        raise CanvasRunCommandError(
            "canvas_upscale_source_missing",
            "图片节点当前没有可读取的项目内版本。",
        )
    inputs = [CanvasSnapshotInput(
        order=0,
        source="explicit_source",
        node_id=surface.id,
        version_id=source.version_id,
        kind="image",
    )]
    paths = _input_paths(project_id, current, inputs)
    width, height = source.width, source.height
    if not width or not height:
        from PIL import Image

        with Image.open(paths["image"][0]) as image:
            width, height = image.size
    if engine == "jimeng":
        if max(width, height) >= SMART_UPSCALE_LONG_EDGES[target]:
            raise CanvasRunCommandError(
                "canvas_upscale_not_needed",
                f"原图长边已达到 {max(width, height)}px，不需要超清到 {target}。",
            )
        if not aspect_supported(width, height):
            raise CanvasRunCommandError(
                "canvas_upscale_ratio_unsupported",
                "原图宽高比超出 1:3 – 3:1，智能超清不支持。",
            )
        key, model = _resolve_smart_upscale_key()
        job_params = JobParams(n=1, resolution=target, smart_upscale_detail=detail,
                               reference_images=paths["image"])
    else:
        if not nb3_upscale_needed(width, height, target):
            raise CanvasRunCommandError("canvas_upscale_not_needed", f"原图像素已达到 {target}，无需超清。")
        if error := nb3_upscale_input_error(width, height, target):
            raise CanvasRunCommandError(*error)
        key, model = _resolve_nb3_upscale_key(engine, alias)
        job_params = JobParams(n=1, resolution=target, reference_images=paths["image"],
                               image_task="upscale" if engine == "gemini" else None)
    return surface, inputs, key, model, job_params


def submit_upscale_run(
    project_id: str,
    surface_node_id: str,
    expected_revision: int,
    target: str,
    detail: int,
    engine: str = "jimeng",
    alias: str | None = None,
) -> tuple[Job, CanvasDocument]:
    """Freeze one owned image into an upscale Run at the requested resolution."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        surface, inputs, key, model, job_params = _plan_smart_upscale_unlocked(
            project_id, current, surface_node_id, target, detail, engine, alias,
        )
        normalized = job_params.model_dump(mode="json", exclude_none=True)
        normalized.pop("reference_images", None)
        normalized.update({
            "preset_id": _SMART_UPSCALE_PRESET_ID,
            "preset_version": _SMART_UPSCALE_PRESET_VERSION,
            "upscale_target": target,
            "upscale_engine": engine,
            "upscale_alias": key.alias,
        })
        return _commit_frozen_run(
            project_id,
            current,
            surface,
            key,
            model,
            JobKind.IMAGE,
            mode="image",
            # 不发给厂商（智能超清不吃提示词），只让生成记录与历史里看得出这是哪一档超清。
            final_prompt=f"智能超清 {target}" if engine == "jimeng" else f"Nano Banana 3 超清 {target}",
            input_policy="all_connected",
            normalized=normalized,
            job_params=job_params,
            inputs=inputs,
            requested_count=1,
            result_title=f"{surface.title} {target}",
            # 结果节点不带生成草稿：智能超清的模型不能用来生成，再超清从工具栏发起。
            result_draft=None,
            allow_surface_reuse=False,
            transaction_kind="upscale",
        )


def _is_reverse_prompt_snapshot(snapshot: CanvasGenerationSnapshot) -> bool:
    return (
        snapshot.mode == "text"
        and snapshot.normalized_params.get("preset_id") == _REVERSE_PROMPT_PRESET_ID
        and snapshot.normalized_params.get("preset_version") == _REVERSE_PROMPT_PRESET_VERSION
    )


def _reverse_prompt_config_ids(result_node_id: str) -> tuple[str, str]:
    return f"image-reverse-{result_node_id}", f"connection-reverse-{result_node_id}"


def create_reverse_prompt_config(
    project_id: str,
    run_id: str,
    expected_revision: int,
) -> CanvasDocument:
    """Idempotently connect a successful reverse-prompt text result to an image config node."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        job = _job_for_run(project_id, run_id)
        context = job.canvas_run
        if context is None or not _is_reverse_prompt_snapshot(context.snapshot):
            raise CanvasRunCommandError(
                "canvas_reverse_prompt_run_invalid",
                "这个生成记录不是图片反推提示词任务。",
            )
        if job.status not in {JobStatus.DONE, JobStatus.PARTIAL} or not any(
            candidate.status == "succeeded" for candidate in context.candidates
        ):
            raise CanvasRunCommandError(
                "canvas_reverse_prompt_not_ready",
                "反推提示词尚未成功完成，暂时不能创建图片配置。",
            )
        result = next(
            (node for node in current.nodes if node.id == context.result_node_id),
            None,
        )
        version_id = result.data.current_version_id if isinstance(result, CanvasTextNode) else None
        version = current.content_versions.get(version_id) if version_id else None
        if not isinstance(result, CanvasTextNode) or not isinstance(version, CanvasTextVersion):
            raise CanvasRunCommandError(
                "canvas_reverse_prompt_result_missing",
                "反推生成的文本节点或内容版本已经不存在。",
            )

        config_id, connection_id = _reverse_prompt_config_ids(result.id)
        existing_config = next((node for node in current.nodes if node.id == config_id), None)
        existing_connection = next(
            (
                connection for connection in current.connections
                if connection.role == "input"
                and connection.source_node_id == result.id
                and connection.target_node_id == config_id
            ),
            None,
        )
        if existing_config is not None and not isinstance(existing_config, CanvasImageNode):
            raise CanvasRunCommandError(
                "canvas_reverse_prompt_config_conflict",
                "画布中已有同标识但类型不兼容的节点，无法恢复图片配置。",
            )
        if existing_config is not None and existing_connection is not None:
            return current
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")

        timestamp = _now()
        nodes = list(current.nodes)
        if existing_config is None:
            key, model, params = _resolve_default_image_model()
            width = result.size.width if result.size is not None else 320
            nodes.append(CanvasImageNode(
                id=config_id,
                type="image",
                title="图片生成",
                position=result.position.model_copy(update={"x": result.position.x + width + 120}),
                z_index=result.z_index,
                data=CanvasMediaNodeData(generation_draft=CanvasGenerationDraft(
                    mode="image",
                    prompt=f"@[node:{result.id}]",
                    input_policy="all_connected",
                    model=model.id,
                    alias=key.alias,
                    params=params,
                    updated_at=timestamp,
                )),
            ))
        connections = list(current.connections)
        if existing_connection is None:
            if any(connection.id == connection_id for connection in connections):
                raise CanvasRunCommandError(
                    "canvas_reverse_prompt_config_conflict",
                    "画布中已有同标识但指向不同节点的连接。",
                )
            connections.append(CanvasInputConnection(
                id=connection_id,
                role="input",
                source_node_id=result.id,
                target_node_id=config_id,
            ))
        updated = current.model_copy(update={
            "revision": current.revision + 1,
            "updated_at": timestamp,
            "nodes": nodes,
            "connections": connections,
        })
        _write_canvas_document_unlocked(project_id, updated.sync_layer_materials(), timestamp=timestamp, current=current)
        return updated


def _job_for_run(project_id: str, run_id: str) -> Job:
    job = next(
        (
            item for item in list_jobs()
            if item.namespace == "canvas"
            and item.canvas_project_id == project_id
            and item.canvas_run is not None
            and item.canvas_run.run_id == run_id
        ),
        None,
    )
    if job is None:
        raise KeyError(run_id)
    return job


def _resumed_edit_nodes(current, context):
    """Resume the old result without replacing a newly saved configuration."""
    nodes = []
    for node in current.nodes:
        if isinstance(node, CanvasImageEditNode) and node.id == context.snapshot.surface_node_id:
            if node.data.active_run_id not in {None, context.run_id}:
                raise ValueError("编辑节点正在执行另一任务，请稍后再续查")
            node = _with_active_run(node, context.run_id)
        elif node.id == context.result_node_id:
            node = _with_active_run(node, context.run_id)
        nodes.append(node)
    return nodes


def _clear_edit_run(node, context):
    if (isinstance(node, CanvasImageEditNode) and node.id == context.snapshot.surface_node_id
            and node.data.active_run_id == context.run_id):
        return node.model_copy(update={"data": node.data.model_copy(update={"active_run_id": None})})
    return node


def resume_mj_edit_run(project_id: str, run_id: str, expected_revision: int) -> tuple[Job, CanvasDocument]:
    """Resume polling a paused EvoLink MJ edit; never clone or create a provider order."""
    from .canvas_image_edits import has_resumable_mj_task

    original = _job_for_run(project_id, run_id)
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        with job_lock(original.job_id):
            job = read_job(original.job_id)
            context = job.canvas_run
            native_state = job.params.evolink_state or {}
            if (job.status != JobStatus.FAILED or not context or job.cancel_requested_at
                    or job.provider != "evolink" or not has_resumable_mj_task(job)
                    or not native_state.get("poll_paused")):
                raise ValueError("这个任务没有可续查的 MJ 订单")
            result = next((node for node in current.nodes if node.id == context.result_node_id), None)
            if (not isinstance(result, CanvasImageNode) or result.data.current_version_id
                    or canvas_node_has_pending_run(current, result)):
                raise ValueError("原结果节点已删除、已有内容或正在生成，不能继续查询")
            context = context.model_copy(update={"candidates": [
                candidate.model_copy(update={"status": "pending", "error": None})
                for candidate in context.candidates
            ]})
            updated_job = job.model_copy(update={
                "status": JobStatus.PENDING, "error": None, "completed_at": None,
                "progress_phase": "sent", "canvas_run": context,
            })
            updated_document = current.model_copy(update={
                "revision": current.revision + 1, "updated_at": _now(),
                "nodes": _resumed_edit_nodes(current, context),
            })
            _commit_transaction_unlocked(project_id, run_id, "resume_mj_edit", current.revision,
                                         updated_job, updated_document, job_locked=True)
            return updated_job, updated_document


def request_canvas_run_cancel(project_id: str, run_id: str) -> Job:
    """Persist an idempotent stop request without pretending the provider already stopped."""
    original = _job_for_run(project_id, run_id)
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        with job_lock(original.job_id):
            job = read_job(original.job_id)
            if job.status in {
                JobStatus.DONE,
                JobStatus.PARTIAL,
                JobStatus.FAILED,
                JobStatus.CANCELED,
            }:
                return job
            if job.cancel_requested_at is not None:
                return job
            updated = job.model_copy(update={"cancel_requested_at": _now()})
            write_job_under_lock(updated)
            return updated


def dismiss_canvas_candidate(
    project_id: str,
    run_id: str,
    candidate_id: str,
    expected_revision: int,
) -> tuple[Job, CanvasDocument]:
    """Hide one failed/canceled slot without deleting its immutable provenance."""
    original = _job_for_run(project_id, run_id)
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        if current.revision != expected_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")
        with job_lock(original.job_id):
            job = read_job(original.job_id)
            context = job.canvas_run
            if context is None or context.run_id != run_id:
                raise KeyError(run_id)
            candidate = next(
                (item for item in context.candidates if item.candidate_id == candidate_id),
                None,
            )
            if candidate is None:
                raise KeyError(candidate_id)
            if candidate.status not in {"failed", "canceled"}:
                raise ValueError("只能隐藏失败或已停止的候选")
            if candidate.dismissed_at is not None:
                return job, current
            candidates = [
                item.model_copy(update={"dismissed_at": _now()})
                if item.candidate_id == candidate_id else item
                for item in context.candidates
            ]
            updated = job.model_copy(update={
                "canvas_run": context.model_copy(update={"candidates": candidates})
            })
            write_job_under_lock(updated)
            return updated, current


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _output_version(
    project_id: str,
    job: Job,
    candidate: CanvasResultCandidate,
    output_path: str,
    *,
    origin: CanvasLayerDecompositionOrigin | None = None,
    role: str | None = None,
) -> CanvasTextVersion | CanvasMediaVersion:
    root = canvas_project_dir(project_id).resolve()
    raw = Path(output_path)
    target = (
        raw if raw.is_absolute() else data_root.resolve_data_root() / raw
    ).resolve()
    owned = (root / "outputs" / job.job_id).resolve()
    if not target.is_relative_to(owned) or not target.is_file():
        raise ValueError("Canvas Job 产物不属于当前 Run")
    subtitle = role in {"subtitle", "subtitle_source"}
    kind = JobKind.VIDEO if role == "video" else job.kind
    if kind == JobKind.TEXT or subtitle:
        if target.suffix.lower() != (".srt" if subtitle else ".txt"):
            raise ValueError("Canvas 文本 Job 返回了不支持的格式")
        raw_text = target.read_bytes().decode("utf-8")
        text = raw_text[:40_000] if subtitle else raw_text.strip()
        if (not subtitle and not text) or len(text) > 40_000:
            raise ValueError("Canvas 文本 Job 返回了无效文本")
        return CanvasTextVersion(
            version_id=f"version-{secrets.token_hex(12)}",
            created_at=_now(),
            sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
            origin=CanvasJobOutputOrigin(
                kind="job_output",
                job_id=job.job_id,
                candidate_id=candidate.candidate_id,
            ),
            kind="text",
            text=text,
        )
    mime_type = _OUTPUT_MIME.get(target.suffix.lower())
    if mime_type is None:
        raise ValueError("Canvas Job 返回了不支持的媒体格式")
    width: int | None = None
    height: int | None = None
    duration_ms: int | None = None
    if job.kind == JobKind.IMAGE:
        dimensions = image_dimensions(target)
        if dimensions is None:
            raise ValueError("Canvas Job 返回了无效图片")
        width, height = dimensions
    if kind == JobKind.VIDEO:
        # 没探出像素就按请求的比例 × 分辩率给一个名义尺寸：节点比例由它决定，不能空着。
        dimensions = video_dimensions(target) or _nominal_video_dimensions(job.params)
        if dimensions is not None:
            width, height = dimensions
        duration_ms = video_duration_ms(target)
    if kind == JobKind.AUDIO and not is_valid_audio(target):
        raise ValueError("Canvas Job 返回了无效音频")
    return CanvasMediaVersion(
        version_id=f"version-{secrets.token_hex(12)}",
        created_at=_now(),
        sha256=_sha256_file(target),
        origin=origin or CanvasJobOutputOrigin(
            kind="job_output", job_id=job.job_id, candidate_id=candidate.candidate_id,
        ),
        kind=kind.value,
        path=target.relative_to(root).as_posix(),
        mime_type=mime_type,
        bytes=target.stat().st_size,
        width=width,
        height=height,
        duration_ms=duration_ms,
    )


def _failed_candidates(job: Job) -> Job:
    context = job.canvas_run
    if context is None:
        return job
    candidates = [
        candidate.model_copy(update={"status": "failed", "error": job.error})
        if candidate.status == "pending" else candidate
        for candidate in context.candidates
    ]
    return job.model_copy(update={
        "canvas_run": context.model_copy(update={"candidates": candidates})
    })


def _canceled_candidates(job: Job) -> Job:
    context = job.canvas_run
    if context is None:
        return job
    candidates = [
        candidate.model_copy(update={"status": "canceled", "error": job.error})
        if candidate.status == "pending" else candidate
        for candidate in context.candidates
    ]
    return job.model_copy(update={
        "canvas_run": context.model_copy(update={"candidates": candidates})
    })


def _candidate_aggregate(
    candidates: list[CanvasResultCandidate],
) -> tuple[JobStatus, str | None]:
    if any(candidate.status == "pending" for candidate in candidates):
        return JobStatus.PENDING, None
    successful = sum(candidate.status == "succeeded" for candidate in candidates)
    if candidates and successful == len(candidates):
        return JobStatus.DONE, None
    errors = list(dict.fromkeys(
        candidate.error.strip() for candidate in candidates
        if candidate.status == "failed" and candidate.error and candidate.error.strip()
    ))
    detail = "；".join(errors)
    if successful:
        return JobStatus.PARTIAL, "部分候选没有生成成功" + (f"：{detail}" if detail else "")
    if candidates and all(candidate.status == "canceled" for candidate in candidates):
        return JobStatus.CANCELED, None
    return JobStatus.FAILED, detail or "Canvas Job 没有可登记的结果"


def _uses_incremental_candidates(job: Job) -> bool:
    context = job.canvas_run
    if context is None or len(context.candidates) <= 1 or job.kind != JobKind.IMAGE:
        return False
    from character_workflow.lib.callers.openai_image import image_family

    # Interactions batches already persist each submission and may return several images per call.
    if job.model.removeprefix("models/") == "gemini-nano-banana-3":
        from character_workflow.lib.keys import find_by_alias
        key = find_by_alias(job.alias or "")
        if key and any(m.id == job.model and m.protocol == "gemini-interactions" for m in key.models):
            return False
    # Midjourney returns one paid four-image grid from one request.
    return job.provider not in {"jimeng_cli", "web_account"} and image_family(job.model) != "midjourney"


def _keep_group_frame(document, node, context):
    if (not context.snapshot.normalized_params.get("group_run")
            or node.type not in {"image", "video"} or node.data.display.free_resize):
        return node
    # A new aspect ratio must not eject a member from a tightly fitted group.
    from character_workflow.lib.canvas_agent_layout import DEFAULT_SIZE, node_rect
    rect = node_rect(node, document)
    size = node.size
    if (rect.width, rect.height) != ((size.width, size.height) if size else DEFAULT_SIZE):
        size = CanvasSize(width=max(1, int(rect.width + 0.5)), height=max(1, int(rect.height + 0.5)))
    return node.model_copy(update={"size": size, "data": node.data.model_copy(update={
        "display": node.data.display.model_copy(update={"free_resize": True}),
    })})


def _commit_canvas_candidate_attempt(
    project_id: str,
    job_id: str,
    candidate_id: str,
    *,
    original_params: JobParams,
    accumulated_paths: list[str],
    output_path: str | None,
    attempt_error: str | None,
) -> Job:
    """Commit one independently completed slot and expose its Version immediately."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        current = _read_document_unlocked(project_id)
        with job_lock(job_id):
            job = read_job(job_id)
            context = job.canvas_run
            if context is None:
                raise ValueError("canvas job is missing run context")
            target = next(
                (candidate for candidate in context.candidates if candidate.candidate_id == candidate_id),
                None,
            )
            if target is None:
                raise KeyError(candidate_id)
            if target.status != "pending":
                return job

            version: CanvasContentVersion | None = None
            if output_path is not None:
                try:
                    version = _revised_candidate_version(
                        current, context, _output_version(project_id, job, target, output_path),
                    )
                    completed = target.model_copy(update={
                        "status": "succeeded",
                        "version_id": version.version_id,
                        "error": None,
                    })
                except (OSError, ValueError) as error:
                    completed = target.model_copy(update={
                        "status": "failed",
                        "error": str(error),
                    })
            else:
                completed = target.model_copy(update={
                    "status": "failed",
                    "error": attempt_error or "厂商没有返回这个候选结果",
                })
            shared = is_borrowed(job) or staged_canvas_name(job)
            if shared:
                completed = completed.model_copy(update={
                    "actual_cost_cny": job.params.actual_cost_cny,
                    "estimated_cost_cny": job.params.estimated_cost_cny if version else None,
                })
            had_success = any(candidate.status == "succeeded" for candidate in context.candidates)
            candidates = [
                completed if candidate.candidate_id == candidate_id else candidate
                for candidate in context.candidates
            ]
            status, aggregate_error = _candidate_aggregate(candidates)
            output_paths = list(accumulated_paths)
            if version is not None and output_path is not None and output_path not in output_paths:
                output_paths.append(output_path)
            restored_params = original_params.model_copy(update={
                **(candidate_costs(candidates) if shared else {}),
                **({"comfyui_resume": None, "provider_task_ids": None}
                   if job.params.comfyui_resume else {}),
                "actual_size": job.params.actual_size or original_params.actual_size,
                "warnings": job.params.warnings or original_params.warnings,
                # 每个候选发出的编辑输入相同，保留第一份记录。
                "edit_inputs": original_params.edit_inputs or job.params.edit_inputs,
                "edit_prompt": original_params.edit_prompt or job.params.edit_prompt,
            })
            updated_job = job.model_copy(update={
                "status": status,
                "error": aggregate_error,
                "params": restored_params,
                "output_paths": output_paths,
                "progress_phase": None,
                "completed_at": _now() if status in {
                    JobStatus.DONE,
                    JobStatus.PARTIAL,
                    JobStatus.FAILED,
                    JobStatus.CANCELED,
                } else None,
                "canvas_run": context.model_copy(update={"candidates": candidates}),
            })
            terminal = status != JobStatus.PENDING
            if version is None and not terminal:
                write_job_under_lock(updated_job)
                return updated_job

            nodes: list[CanvasNode] = []
            for node in current.nodes:
                if (
                    node.id == context.result_node_id
                    and node.type in {"text", "image", "video", "audio"}
                    and node.data.active_run_id == context.run_id
                    and version is not None and not had_success
                ):
                    node = _keep_group_frame(current, node, context)
                    node = node.model_copy(update={
                        "data": node.data.model_copy(update={
                            "current_version_id": version.version_id,
                        })
                    })
                if terminal:
                    node = _clear_edit_run(node, context)
                    if (node.id == context.result_node_id and node.type == "image"
                            and node.data.active_run_id == context.run_id):
                        node = node.model_copy(update={"data": node.data.model_copy(update={"active_run_id": None})})
                nodes.append(node)
            timestamp = _now()
            updated_document = current.model_copy(update={
                "revision": current.revision + 1,
                "updated_at": timestamp,
                "nodes": nodes,
                "content_versions": {
                    **current.content_versions,
                    **({version.version_id: version} if version is not None else {}),
                },
            })
            _commit_transaction_unlocked(
                project_id,
                context.run_id,
                "candidate_finalize",
                current.revision,
                updated_job,
                updated_document,
                job_locked=True,
            )
            return updated_job


def _settle_pending_canvas_candidates(
    project_id: str,
    job_id: str,
    *,
    candidate_status: Literal["failed", "canceled"],
    error: str | None,
) -> Job:
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        with job_lock(job_id):
            job = read_job(job_id)
            context = job.canvas_run
            if context is None:
                raise ValueError("canvas job is missing run context")
            if job.cancel_requested_at is not None:
                candidate_status = "canceled"
            candidates = [
                candidate.model_copy(update={"status": candidate_status, "error": error})
                if candidate.status == "pending" else candidate
                for candidate in context.candidates
            ]
            status, aggregate_error = _candidate_aggregate(candidates)
            updated = job.model_copy(update={
                "status": status,
                "error": aggregate_error or error,
                "params": job.params.model_copy(update={"n": len(candidates)}),
                "progress_phase": None,
                "completed_at": _now(),
                "canvas_run": context.model_copy(update={"candidates": candidates}),
            })
            if job.params.layer_decomposition:
                terminal, _document = _finalize_layer_stack_failure(
                    project_id,
                    _read_document_unlocked(project_id),
                    job,
                    canceled=candidate_status == "canceled",
                    error=error,
                )
                return terminal
            if job.params.image_edit or context.snapshot.normalized_params.get("group_run"):
                terminal, _document = _release_result_node(
                    project_id, _read_document_unlocked(project_id), context, updated,
                )
                return terminal
            write_job_under_lock(updated)
            return updated


def _cancel_pending_canvas_candidates(project_id: str, job_id: str) -> Job:
    return _settle_pending_canvas_candidates(
        project_id,
        job_id,
        candidate_status="canceled",
        error=None,
    )


def _fail_pending_canvas_candidates(project_id: str, job_id: str, error: str) -> Job:
    return _settle_pending_canvas_candidates(
        project_id,
        job_id,
        candidate_status="failed",
        error=error,
    )


def _run_canvas_candidates_incrementally(job: Job) -> Job:
    context = job.canvas_run
    if context is None or not job.canvas_project_id:
        raise ValueError("canvas job is missing run context")
    original_params = job.params
    while True:
        with job_lock(job.job_id):
            latest = read_job(job.job_id)
            latest_context = latest.canvas_run
            if latest_context is None:
                raise ValueError("canvas job is missing run context")
            pending = next(
                (candidate for candidate in latest_context.candidates if candidate.status == "pending"),
                None,
            )
            if pending is None:
                return latest
            cancel_requested = latest.cancel_requested_at is not None
            accumulated_paths = list(latest.output_paths)
            if not cancel_requested:
                attempt_values = {"n": 1}
                if is_borrowed(job) or staged_canvas_name(job):
                    attempt_values.update(actual_cost_cny=None, estimated_cost_cny=None)
                attempt_params = original_params.model_copy(update=attempt_values)
                write_job_under_lock(latest.model_copy(update={
                    "status": JobStatus.PENDING,
                    "error": None,
                    "params": attempt_params,
                    "progress_phase": None,
                    "completed_at": None,
                }))
        if cancel_requested:
            return _cancel_pending_canvas_candidates(job.canvas_project_id, job.job_id)

        output_path: str | None = None
        attempt_error: str | None = None
        cause = None
        from character_workflow.lib.callers.tuzi_async import TuziAsyncPendingError

        try:
            attempt = run_job(job.job_id, defer_terminal=True)
            output_path = next(
                (path for path in attempt.output_paths if path not in accumulated_paths),
                None,
            )
        except JobExecutionBusy:
            # Another process owns this exact paid attempt. Leave the shared Job untouched;
            # the lock owner will commit the candidate when it finishes.
            return read_job(job.job_id)
        except TuziAsyncPendingError:
            raise
        except Exception as error:
            cause = error.__cause__ or error
            attempt = read_job(job.job_id)
            attempt_error = attempt.error
        committed = _commit_canvas_candidate_attempt(
            job.canvas_project_id,
            job.job_id,
            pending.candidate_id,
            original_params=original_params,
            accumulated_paths=accumulated_paths,
            output_path=output_path,
            attempt_error=attempt_error,
        )
        record_terminal_health(committed, cause)
        if has_resumable_comfyui_task(job) and committed.status == JobStatus.PENDING:
            return _fail_pending_canvas_candidates(job.canvas_project_id, job.job_id,
                                                   "主机重启，没有已登记的 ComfyUI 订单可以续查")
        original_params = committed.params


def finalize_canvas_run(
    project_id: str,
    job_id: str,
) -> tuple[Job, CanvasDocument | None]:
    """Commit runner outputs as immutable versions; safe to call more than once."""
    with file_lock(canvas_project_lock_path(project_id)):
        recover_canvas_transactions_unlocked(project_id)
        with job_lock(job_id):
            return _finalize_canvas_run_under_locks(project_id, job_id)


def _finalize_layer_stack_failure(
    project_id: str,
    current: CanvasDocument,
    job: Job,
    *,
    canceled: bool,
    error: str | None,
) -> tuple[Job, CanvasDocument | None]:
    context = job.canvas_run
    if context is None:
        raise ValueError("canvas job is missing run context")
    terminal = _canceled_candidates(job) if canceled else _failed_candidates(job)
    terminal = terminal.model_copy(update={
        "status": JobStatus.CANCELED if canceled else JobStatus.FAILED,
        "error": None if canceled else (error or job.error or "图层拆分失败"),
        "progress_phase": None,
        "completed_at": job.completed_at or _now(),
    })
    nodes: list[CanvasNode] = []
    changed = False
    for node in current.nodes:
        if (
            isinstance(node, CanvasLayerStackNode)
            and node.id == context.result_node_id
            and node.data.active_run_id == context.run_id
        ):
            node = node.model_copy(update={
                "data": node.data.model_copy(update={
                    "active_run_id": None,
                    "error": terminal.error,
                })
            })
            changed = True
        nodes.append(node)
    if not changed:
        write_job_under_lock(terminal)
        return terminal, None
    updated = current.model_copy(update={
        "revision": current.revision + 1,
        "updated_at": _now(),
        "nodes": nodes,
    })
    _commit_transaction_unlocked(
        project_id,
        context.run_id,
        "finalize",
        current.revision,
        terminal,
        updated,
        job_locked=True,
    )
    return terminal, updated


def _finalize_layer_stack_under_locks(
    project_id: str,
    current: CanvasDocument,
    job: Job,
) -> tuple[Job, CanvasDocument | None]:
    context = job.canvas_run
    if context is None:
        raise ValueError("canvas job is missing run context")
    if job.status == JobStatus.CANCELED:
        return _finalize_layer_stack_failure(
            project_id, current, job, canceled=True, error=None,
        )
    if job.status == JobStatus.FAILED:
        return _finalize_layer_stack_failure(
            project_id, current, job, canceled=False, error=job.error,
        )
    if job.status not in {JobStatus.DONE, JobStatus.PARTIAL}:
        return job, None
    result_node = next(
        (
            node for node in current.nodes
            if isinstance(node, CanvasLayerStackNode) and node.id == context.result_node_id
        ),
        None,
    )
    result = job.params.layer_decomposition_result
    already_settled = all(candidate.status != "pending" for candidate in context.candidates)
    can_recover_done = (
        result_node is not None
        and result_node.data.active_run_id == context.run_id
        and result_node.data.base_version_id is None
        and result is not None
        and len(result.outputs) == len(job.output_paths)
        and all(candidate.status != "succeeded" for candidate in context.candidates)
    )
    if already_settled and not can_recover_done:
        return job, current
    try:
        if result_node is None or result_node.data.active_run_id != context.run_id:
            raise ValueError("图层拆分结果节点已不存在")
        if result is None or len(result.outputs) != len(job.output_paths):
            raise ValueError("厂商返回的图层文件与元数据数量不一致")
        candidate = context.candidates[0]
        versions: list[CanvasMediaVersion] = []
        versions_by_index: dict[int, CanvasMediaVersion] = {}
        for output in result.outputs:
            version = _output_version(
                project_id,
                job,
                candidate,
                job.output_paths[output.output_index],
                origin=(
                    None
                    if output.z_index == 0
                    else CanvasLayerDecompositionOrigin(
                        kind="layer_decomposition",
                        job_id=job.job_id,
                        output_index=output.output_index,
                    )
                ),
            )
            if not isinstance(version, CanvasMediaVersion) or version.kind != "image":
                raise ValueError("图层拆分返回了非图片产物")
            versions.append(version)
            versions_by_index[output.output_index] = version
        base_output = next(output for output in result.outputs if output.z_index == 0)
        base = versions_by_index[base_output.output_index]
        if base.width is None or base.height is None:
            raise ValueError("图层拆分底图缺少尺寸")
        layers: list[CanvasLayerStackLayer] = []
        for output in result.outputs:
            if output.z_index == 0:
                continue
            bounds = output.bounding_box
            if bounds is None:
                raise ValueError("图层拆分产物缺少边界框")
            left, top, right, bottom = bounds.absolute
            if right > base.width or bottom > base.height:
                raise ValueError("图层边界框超出底图范围")
            layers.append(CanvasLayerStackLayer(
                id=f"layer-{secrets.token_hex(10)}",
                version_id=versions_by_index[output.output_index].version_id,
                z_index=output.z_index,
                name=output.name,
                description=output.description,
                bounding_box=bounds,
                visible=True,
            ))
    except (IndexError, OSError, StopIteration, ValueError) as error:
        return _finalize_layer_stack_failure(
            project_id,
            current,
            job,
            canceled=False,
            error=str(error),
        )

    completed_candidate = context.candidates[0].model_copy(update={
        "status": "succeeded",
        "version_id": base.version_id,
        "error": None,
    })
    updated_job = job.model_copy(update={
        "status": JobStatus.DONE,
        "error": None,
        "progress_phase": None,
        "completed_at": job.completed_at or _now(),
        "canvas_run": context.model_copy(update={"candidates": [completed_candidate]}),
    })
    nodes = [
        node.model_copy(update={
            "data": node.data.model_copy(update={
                "base_version_id": base.version_id,
                "base_z_index": 0,
                "layers": layers,
                "active_run_id": None,
                "error": None,
            })
        })
        if isinstance(node, CanvasLayerStackNode) and node.id == result_node.id
        else node
        for node in current.nodes
    ]
    updated = current.model_copy(update={
        "revision": current.revision + 1,
        "updated_at": _now(),
        "nodes": nodes,
        "content_versions": {
            **current.content_versions,
            **{version.version_id: version for version in versions},
        },
    })
    _commit_transaction_unlocked(
        project_id,
        context.run_id,
        "finalize",
        current.revision,
        updated_job,
        updated,
        job_locked=True,
    )
    return updated_job, updated


def _release_result_node(
    project_id: str,
    current: CanvasDocument,
    context,
    terminal: Job,
) -> tuple[Job, CanvasDocument | None]:
    """run 终结但没有产物可挂时，把结果节点的 active_run_id 清掉。

    active_run_id 只在 run 进行中非空（#96）：不清的话字段语义漂成「最近一次 run」，任何按
    「非空 = 正在生成」读它的地方都会误判；「最近一次生成」由 job.canvas_run.result_node_id 反查。
    """
    nodes: list[CanvasNode] = []
    changed = False
    for node in current.nodes:
        cleared = _clear_edit_run(node, context)
        if cleared is not node:
            changed = True
            node = cleared
        if (
            node.id == context.result_node_id
            and node.type in {"text", "image", "video", "audio"}
            and node.data.active_run_id == context.run_id
        ):
            node = node.model_copy(update={
                "data": node.data.model_copy(update={"active_run_id": None}),
            })
            changed = True
        nodes.append(node)
    if not changed:
        write_job_under_lock(terminal)
        return terminal, None
    updated = current.model_copy(update={
        "revision": current.revision + 1,
        "updated_at": _now(),
        "nodes": nodes,
    })
    _commit_transaction_unlocked(
        project_id,
        context.run_id,
        "finalize",
        current.revision,
        terminal,
        updated,
        job_locked=True,
    )
    return terminal, updated


def place_audio_nodes(project_id, current, anchor, outputs, descriptions, nodes, connections):
    width = anchor.size.width if anchor.size else 256
    height = anchor.size.height if anchor.size else 144
    track_y = anchor.position.y + height + 40
    right_y = anchor.position.y
    locked = effective_locked_node_ids(current, _read_locks_unlocked(project_id).node_ids)
    for index, (role, version) in enumerate(outputs, 1):
        if role == "audio":
            number = index + 1
            description = descriptions[index] if index < len(descriptions) else ""
            title = description.strip()[:120] or f"音轨 {number}"
            prefix, key = "track", f"track:{number}"
            node_type, data_type = CanvasAudioNode, CanvasContentNodeData
            left, top = anchor.position.x, track_y
        else:
            prefix, key = ("video" if role == "video" else "subtitle"), role
            title = {"video": "成品视频", "subtitle": "字幕", "subtitle_source": "原文字幕"}[role]
            node_type, data_type = ((CanvasVideoNode, CanvasMediaNodeData) if role == "video"
                                    else (CanvasTextNode, CanvasTextNodeData))
            left, top = anchor.position.x + width + 120, right_y
        digest = hashlib.sha256(f"{anchor.id}:{key}".encode()).hexdigest()[:20]
        node_id = f"audio-{prefix}-{digest}"
        position = anchor.position.model_copy(update={"x": left, "y": top})
        old = next((i for i, node in enumerate(nodes) if node.id == node_id), None)
        if old is None:
            node = node_type(id=node_id, type=version.kind, title=title, position=position,
                             data=data_type(current_version_id=version.version_id),
                             created_by=anchor.created_by, created_by_client=anchor.created_by_client)
            nodes.append(node)
        else:
            node = nodes[old]
            node = node.model_copy(update={"position": node.position if node_id in locked else position,
                                           "title": title, "data": node.data.model_copy(update={
                                               "current_version_id": version.version_id})})
            nodes[old] = node
        bottom = node.position.y + (node.size.height if node.size else 144) + 40
        if role == "audio":
            track_y = bottom
        else:
            right_y = bottom
        if not any(edge.role == "input" and edge.source_node_id == anchor.id
                   and edge.target_node_id == node_id for edge in connections):
            connections.append(CanvasInputConnection(id=f"connection-{secrets.token_hex(12)}", role="input",
                                                     source_node_id=anchor.id, target_node_id=node_id))


def _finalize_canvas_run_under_locks(
    project_id: str,
    job_id: str,
) -> tuple[Job, CanvasDocument | None]:
    current = _read_document_unlocked(project_id)
    job = read_job(job_id)
    if job.namespace != "canvas" or job.canvas_project_id != project_id:
        raise ValueError("job does not belong to this canvas project")
    context = job.canvas_run
    if context is None:
        raise ValueError("canvas job is missing run context")
    if job.params.layer_decomposition:
        return _finalize_layer_stack_under_locks(project_id, current, job)
    if job.status == JobStatus.CANCELED:
        canceled = _canceled_candidates(job)
        return _release_result_node(project_id, current, context, canceled)
    if job.status == JobStatus.FAILED:
        terminal = _canceled_candidates(job) if job.cancel_requested_at else _failed_candidates(job)
        terminal_status = JobStatus.CANCELED if job.cancel_requested_at else JobStatus.FAILED
        terminal = terminal.model_copy(update={"status": terminal_status})
        return _release_result_node(project_id, current, context, terminal)
    if job.status not in {JobStatus.DONE, JobStatus.PARTIAL}:
        return job, None
    if all(candidate.status != "pending" for candidate in context.candidates):
        return _release_result_node(project_id, current, context, job)

    versions: list[CanvasContentVersion] = []
    candidates: list[CanvasResultCandidate] = []
    slots = list(context.candidates)
    if job.kind == JobKind.IMAGE and (
        job.provider == "web_account" or getattr(job.params, "actual_n", None) == len(job.output_paths)
    ):
        for index in range(len(slots), len(job.output_paths)):
            slots.append(CanvasResultCandidate(candidate_id=f"{context.run_id}-output-{index}",
                                               index=index, status="pending"))
    for index, candidate in enumerate(slots):
        if index >= len(job.output_paths):
            candidates.append(candidate.model_copy(update={
                "status": "canceled" if job.cancel_requested_at else "failed",
                "error": None if job.cancel_requested_at else "厂商没有返回这个候选结果",
            }))
            continue
        try:
            version = _revised_candidate_version(
                current, context,
                _output_version(project_id, job, candidate, job.output_paths[index]),
            )
            versions.append(version)
            candidates.append(candidate.model_copy(update={
                "status": "succeeded",
                "version_id": version.version_id,
                "error": None,
            }))
        except (OSError, ValueError) as error:
            candidates.append(candidate.model_copy(update={
                "status": "failed",
                "error": str(error),
            }))
    successful = [candidate for candidate in candidates if candidate.status == "succeeded"]
    if not successful:
        canceled = all(candidate.status == "canceled" for candidate in candidates)
        terminal = job.model_copy(update={
            "status": JobStatus.CANCELED if canceled else JobStatus.FAILED,
            "error": None if canceled else "Canvas Job 没有可登记的结果",
            "progress_phase": None,
            "completed_at": job.completed_at or _now(),
            "canvas_run": context.model_copy(update={"candidates": candidates}),
        })
        return _release_result_node(project_id, current, context, terminal)

    partial = any(candidate.status != "succeeded" for candidate in candidates)
    updated_job = job.model_copy(update={
        "status": JobStatus.PARTIAL if partial else JobStatus.DONE,
        "error": "部分候选没有生成成功" if partial else None,
        "progress_phase": None,
        "completed_at": job.completed_at or _now(),
        "canvas_run": context.model_copy(update={"candidates": candidates})
    })
    primary_version_id = successful[0].version_id
    text_primary = next(
        (candidate for candidate in successful if candidate.index == 0),
        None,
    )
    nodes: list[CanvasNode] = []
    result_node: CanvasTextNode | CanvasAudioNode | None = None
    for node in current.nodes:
        node = _clear_edit_run(node, context)
        if (
            node.id == context.result_node_id
            and node.type in {"text", "image", "video", "audio"}
            and node.data.active_run_id == context.run_id
        ):
            # For text batches only candidate 0 owns the anchor node; the other indices
            # get their own nodes.
            should_display_version = (
                job.kind != JobKind.TEXT
                or text_primary is not None
            )
            # run 已终结：active_run_id 归 None（#96），产物挂在 current_version_id 上。
            data_update: dict[str, object] = {"active_run_id": None}
            if should_display_version:
                node = _keep_group_frame(current, node, context)
                data_update["current_version_id"] = (
                    text_primary.version_id
                    if job.kind == JobKind.TEXT and text_primary is not None
                    else primary_version_id
                )
            node = node.model_copy(update={"data": node.data.model_copy(update=data_update)})
            if node.type in {"text", "audio"}:
                result_node = node
        nodes.append(node)
    connections = list(current.connections)
    if isinstance(result_node, CanvasAudioNode) and job.params.output_roles:
        extras = []
        for index, role in enumerate(job.params.output_roles[1:], 1):
            primary = successful[0]
            origin_slot = primary.model_copy(update={"candidate_id": f"{primary.candidate_id}-output-{index}"})
            version = _output_version(project_id, job, origin_slot, job.output_paths[index], role=role)
            extras.append((role, version))
            versions.append(version)
        place_audio_nodes(project_id, current, result_node, extras,
                          [track.description for track in job.params.audio_tracks or []], nodes, connections)
    if (
        job.kind == JobKind.TEXT
        and result_node is not None
        and not context.snapshot.normalized_params.get("group_run")
        and len(candidates) > 1
    ):
        node_width = result_node.size.width if result_node.size is not None else 256
        node_height = result_node.size.height if result_node.size is not None else 144
        offsets = {
            1: (node_width + 120, 0),
            2: (0, node_height + 120),
            3: (node_width + 120, node_height + 120),
        }
        source_inputs = context.snapshot.inputs
        for candidate in successful:
            if candidate.index not in offsets:
                continue
            offset_x, offset_y = offsets[candidate.index]
            slot_key = hashlib.sha256(
                f"{result_node.id}:{candidate.index}".encode("utf-8")
            ).hexdigest()[:20]
            candidate_node_id = f"text-result-{slot_key}"
            candidate_node = CanvasTextNode(
                id=candidate_node_id,
                title=f"{result_node.title[:118]}-{candidate.index + 1}",
                type="text",
                position=result_node.position.model_copy(update={
                    "x": result_node.position.x + offset_x,
                    "y": result_node.position.y + offset_y,
                }),
                size=result_node.size,
                z_index=result_node.z_index,
                data=result_node.data.model_copy(update={
                    "current_version_id": candidate.version_id,
                    "active_run_id": None,
                }),
            )
            existing_index = next(
                (index for index, node in enumerate(nodes) if node.id == candidate_node_id),
                None,
            )
            if existing_index is None:
                nodes.append(candidate_node)
            else:
                existing = nodes[existing_index]
                locked = effective_locked_node_ids(current, _read_locks_unlocked(project_id).node_ids)
                if existing.id in locked:
                    candidate_node = candidate_node.model_copy(update={
                        "position": existing.position,
                    })
                nodes[existing_index] = candidate_node
            for item in source_inputs:
                if item.node_id not in {node.id for node in nodes}:
                    continue
                if any(
                    existing.role == "input"
                    and existing.source_node_id == item.node_id
                    and existing.target_node_id == candidate_node_id
                    for existing in connections
                ):
                    continue
                connections.append(CanvasInputConnection(
                    id=f"connection-{secrets.token_hex(12)}",
                    role="input",
                    source_node_id=item.node_id,
                    target_node_id=candidate_node_id,
                ))
    timestamp = _now()
    updated = current.model_copy(update={
        "revision": current.revision + 1,
        "updated_at": timestamp,
        "nodes": nodes,
        "connections": connections,
        "content_versions": {
            **current.content_versions,
            **{version.version_id: version for version in versions},
        },
    })
    _commit_transaction_unlocked(
        project_id,
        context.run_id,
        "finalize",
        current.revision,
        updated_job,
        updated,
        job_locked=True,
    )
    return updated_job, updated


def run_canvas_job(job_id: str) -> Job:
    with job_lock(job_id):
        job = read_job(job_id)
        if job.namespace != "canvas" or not job.canvas_project_id:
            raise ValueError("job is not a Canvas Run")
        if job.status in {
            JobStatus.DONE,
            JobStatus.PARTIAL,
            JobStatus.FAILED,
            JobStatus.CANCELED,
        }:
            return job
        if job.cancel_requested_at is not None:
            canceled = _canceled_candidates(job).model_copy(update={
                "status": JobStatus.CANCELED,
                "error": None,
                "progress_phase": None,
                "completed_at": _now(),
            })
            write_job_under_lock(canceled)
            job = canceled
        else:
            job = job.model_copy(update={"runner_started_at": _now()})
            write_job_under_lock(job)
    if job.status == JobStatus.CANCELED:
        finalized, _document = finalize_canvas_run(job.canvas_project_id, job_id)
        return finalized
    from character_workflow.lib.callers.tuzi_async import TuziAsyncPendingError

    try:
        if _uses_incremental_candidates(job):
            _run_canvas_candidates_incrementally(job)
        else:
            run_job(job_id)
    except JobExecutionBusy:
        # A duplicate scheduler must never mark the lock owner's in-flight Job as failed.
        return read_job(job_id)
    except TuziAsyncPendingError as error:
        failed = _fail_pending_canvas_candidates(
            job.canvas_project_id, job_id,
            f"已停止本地等待：{error}。请核对厂商订单，重新生成可能重复计费。",
        )
        record_terminal_health(failed, error)
        finalized, _document = finalize_canvas_run(job.canvas_project_id, job_id)
        return finalized
    except Exception as error:
        latest = read_job(job_id)
        if latest.status not in {
            JobStatus.DONE,
            JobStatus.PARTIAL,
            JobStatus.FAILED,
            JobStatus.CANCELED,
        }:
            update_job_status(job_id, status=JobStatus.FAILED, error=str(error))
        finalize_canvas_run(job.canvas_project_id, job_id)
        raise
    finalized, _document = finalize_canvas_run(job.canvas_project_id, job_id)
    return finalized


def _recover_incremental_candidate_output(job: Job) -> Job:
    """Register a paid slot saved by the runner before a process interruption."""
    context = job.canvas_run
    if context is None or not job.canvas_project_id:
        return job
    successful_count = sum(
        candidate.status == "succeeded" for candidate in context.candidates
    )
    if len(job.output_paths) <= successful_count:
        return job
    pending = next(
        (candidate for candidate in context.candidates if candidate.status == "pending"),
        None,
    )
    if pending is None:
        return job
    original_params = job.params.model_copy(update={"n": len(context.candidates)})
    return _commit_canvas_candidate_attempt(
        job.canvas_project_id,
        job.job_id,
        pending.candidate_id,
        original_params=original_params,
        accumulated_paths=job.output_paths[:successful_count],
        output_path=job.output_paths[successful_count],
        attempt_error=None,
    )


def reconcile_canvas_jobs(
    *,
    fail_pending: bool = False,
    project_id: str | None = None,
    jobs: list[Job] | None = None,
) -> list[str]:
    """Repair terminal Canvas Jobs; optionally fail orphaned in-flight requests on startup.

    jobs 可以传一份已经读好的列表。list_jobs() 会把 `.runtime/jobs/` 下每一个 job 文件读出来
    解析一遍（全仓所有角色、Studio、画布的 job 都在同一个目录），而画布轮询原来一次请求要跑
    两遍：这里一遍，路由拼列表时又一遍。
    """
    from character_workflow.lib.canvas_image_edits import has_resumable_mj_task
    from character_workflow.lib.jobs import has_resumable_gateway_task, has_resumable_music_task, has_resumable_xai_video, has_resumable_minimax_video, has_resumable_agnes_video, has_resumable_modelscope_task
    reconciled: list[str] = []
    for job in (list_jobs() if jobs is None else jobs):
        if job.namespace != "canvas" or not job.canvas_project_id:
            continue
        if project_id is not None and job.canvas_project_id != project_id:
            continue
        context = job.canvas_run
        if context is None:
            continue
        recoverable_layer_done = (
            bool(job.params.layer_decomposition)
            and job.status in {JobStatus.DONE, JobStatus.PARTIAL}
            and job.params.layer_decomposition_result is not None
            and len(job.output_paths) == len(job.params.layer_decomposition_result.outputs)
            and all(candidate.status != "succeeded" for candidate in context.candidates)
        )
        if all(candidate.status != "pending" for candidate in context.candidates) and not recoverable_layer_done:
            continue
        if job.status in {JobStatus.PENDING, JobStatus.PENDING_CONFIRM}:
            if not fail_pending:
                continue
            if job.provider == "web_account":
                from .web_bridge.errors import RESTARTED
                _fail_pending_canvas_candidates(job.canvas_project_id, job.job_id, RESTARTED)
                reconciled.append(job.job_id)
                continue
            if job.runner_started_at is not None and _uses_incremental_candidates(job):
                job = _recover_incremental_candidate_output(job)
                context = job.canvas_run
                if context is not None and all(
                    candidate.status != "pending" for candidate in context.candidates
                ):
                    reconciled.append(job.job_id)
                    continue
            if job.cancel_requested_at:
                _cancel_pending_canvas_candidates(job.canvas_project_id, job.job_id)
                reconciled.append(job.job_id)
                continue
            elif re.fullmatch(r"canvas-collab-[a-f0-9]{24}", job.canvas_project_id):
                # Staged guest jobs only have a live lease while their originating process runs.
                _fail_pending_canvas_candidates(job.canvas_project_id, job.job_id,
                                                "共享画布连接已中断，请回到画布重新生成")
            elif (has_resumable_comfyui_task(job) or has_resumable_jimeng_task(job) or has_resumable_mj_task(job) or has_resumable_gateway_task(job)
                  or has_resumable_music_task(job) or has_resumable_xai_video(job) or has_resumable_minimax_video(job) or has_resumable_agnes_video(job) or has_resumable_modelscope_task(job) or has_resumable_pippit_task(job) or has_resumable_runninghub_task(job)):
                # Only resume a known order. The caller reuses its durable task ID.
                reconciled.append(job.job_id)
                continue
            elif job.runner_started_at is None:
                # The durable command exists but no provider call was claimed. Startup may resume
                # it without risking a duplicate charge.
                reconciled.append(job.job_id)
                continue
            else:
                _fail_pending_canvas_candidates(
                    job.canvas_project_id,
                    job.job_id,
                    "服务已重启，原生成请求状态未知；未自动重试以避免重复扣费",
                )
        else:
            finalize_canvas_run(job.canvas_project_id, job.job_id)
        reconciled.append(job.job_id)
    return reconciled
