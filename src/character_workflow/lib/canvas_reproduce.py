"""画布复刻：把一条生成资产展开成「参考输入节点 + 带生成设置的空节点 + 连线」，不自动 Run。

浏览器不能新建媒体版本（`save_canvas_document` 只放行手动文本版本），所以参考媒体由服务端
在一次画布锁内拷进 uploads/、登记版本、建节点与连线。配方里的模型由前端匹配本机 key 后传入，
匹配不到传 null：配置节点模型位留空，画布现有的「先选模型」阻断生效。
"""
from __future__ import annotations

import secrets
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from character_workflow.lib.atomic_io import atomic_write_bytes
from character_workflow.lib.canvas_library import _content_node
from character_workflow.lib.canvas_projects import (
    _display_image_dimensions,
    _write_canvas_document_unlocked,
    _now,
    _read_canvas_document_unlocked,
    _recover_canvas_transactions_unlocked,
    canvas_project_dir,
    canvas_project_lock_path,
)
from character_workflow.lib.project_reference_assets import (
    CreationAssetStateError,
    creation_asset_input_path,
    get_creation_asset,
    mark_creation_asset_used,
)
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.media_probe import mp4_track_dimensions
from character_workflow.lib.schemas import (
    CANVAS_DRAFT_PARAM_FIELDS,
    MEDIA_SUFFIXES,
    CanvasCreationAssetSnapshotOrigin,
    CanvasDocument,
    CanvasGenerationDraft,
    CanvasInputConnection,
    MJ_REFERENCE_ROLES,
    CanvasImageNode,
    CanvasMediaNodeData,
    CanvasMediaVersion,
    CanvasPoint,
    CanvasReproduceResponse,
    CanvasVideoNode,
    GenerationRecipe,
    JobParams,
    RecipeInput,
)

_FRAME_SLOTS: dict[str, tuple[str, ...]] = {
    "first": ("first_frame",),
    "last": ("last_frame",),
    "firstlast": ("first_frame", "last_frame"),
}
_SKIPPED_ROLE_LABELS = {
    "mask": "蒙版",
    "mj_sref": "Midjourney 风格参考",
    "mj_cref": "Midjourney 角色参考",
    "mj_oref": "Midjourney 全能参考",
}
_MODE_LABELS = {"image": "图片", "video": "视频"}

# 与前端 canvasEditorModel 的节点尺寸规则保持一致，只用于排布，不写进节点。
_NODE_WIDTH = 320.0
_NODE_MIN_HEIGHT = 150.0
_DEFAULT_NODE_HEIGHT = 176.0
_NODE_GAP = 48.0
_COLUMN_GAP = 96.0


@dataclass(frozen=True)
class _PreparedInput:
    row: RecipeInput
    body: bytes


def _prepare_inputs(asset_id: str, recipe: GenerationRecipe) -> tuple[list[_PreparedInput], list[str]]:
    """带上 role == reference 的参考；其余按角色汇总成 warnings。首尾帧模式只接图片、按槽数截断。"""
    references = [row for row in recipe.inputs if row.role == "reference"]
    warnings = []
    for role, label in _SKIPPED_ROLE_LABELS.items():
        count = sum(1 for row in recipe.inputs if row.role == role)
        if count:
            warnings.append(f"没有带上{label}（{count} 份）")
    slots = _frame_slots(recipe)
    if slots:
        images = [row for row in references if row.kind == "image"]
        kept = images[:len(slots)]
        dropped = len(references) - len(kept)
        if dropped:
            warnings.append(f"首尾帧模式只接 {len(slots)} 张图片，另 {dropped} 份参考没有带上")
        references = kept
    prepared = []
    for row in references:
        try:
            path, _mime = creation_asset_input_path(asset_id, row.order)
        except FileNotFoundError as error:
            raise CreationAssetStateError("生成资产的参考文件缺失") from error
        prepared.append(_PreparedInput(row=row, body=path.read_bytes()))
    return prepared, warnings


def _frame_slots(recipe: GenerationRecipe) -> tuple[str, ...]:
    if recipe.mode != "video":
        return ()
    return _FRAME_SLOTS.get(str(recipe.params.get("frame_mode") or ""), ())


def _media_dimensions(kind: str, body: bytes) -> tuple[int | None, int | None]:
    if kind == "image":
        return _display_image_dimensions(body)
    if kind == "video":
        dimensions = mp4_track_dimensions(body)
        if dimensions:
            return dimensions
    return None, None


def _rendered_size(width: int | None, height: int | None) -> tuple[float, float]:
    """画布渲染时按版本比例锁定的节点尺寸（canvasNodeRenderedSize 的默认宽度分支）。"""
    if not width or not height:
        return _NODE_WIDTH, _DEFAULT_NODE_HEIGHT
    ratio = width / height
    rendered_height = _NODE_WIDTH / ratio
    if rendered_height < _NODE_MIN_HEIGHT:
        return _NODE_MIN_HEIGHT * ratio, _NODE_MIN_HEIGHT
    return _NODE_WIDTH, rendered_height


def _reproduction_params(mode: str, values: dict, model: str | None, alias: str | None) -> dict:
    allowed = CANVAS_DRAFT_PARAM_FIELDS[mode]
    extra = {"loras", "negative_prompt", "guidance", "steps"}
    if mode == "image":
        extra.add("seed")
    elif mode == "video":
        extra.add("size")
    if mode in {"image", "video"} and extra.intersection(values):
        from character_workflow.lib.keys import find_by_alias

        key = find_by_alias(alias) if alias else None
        spec = next((item for item in key.active_models if item.id == model), None) if key else None
        if spec is None or spec.protocol != f"modelscope-{mode}":
            allowed = allowed - extra
    return {key: value for key, value in values.items() if key in allowed}


def _draft(recipe: GenerationRecipe, title: str, model: str | None, alias: str | None,
           has_inputs: bool, timestamp: str) -> CanvasGenerationDraft:
    params = _reproduction_params(recipe.mode, recipe.params, model, alias)
    params["creation_asset_source_title"] = title
    if recipe.mode == "video" and has_inputs and not _frame_slots(recipe):
        # 画布视频的全能参考正式写法是 frame_mode="auto"；缺省时前端会按首尾帧处理并拦住 Run。
        params["frame_mode"] = "auto"
    return CanvasGenerationDraft(
        mode=recipe.mode,
        # 画布 Run 补的编号前缀已由 generation_recipe 建配方时精确去掉，这里原样写入。
        prompt=recipe.params.get("subject_prompt") or recipe.final_prompt,
        input_policy="all_connected",
        model=model or "",
        alias=alias,
        params=JobParams(**params),
        updated_at=timestamp,
    )


def _commit(project_id: str, document: CanvasDocument, writes: list[tuple[Path, bytes]],
            timestamp: str, *, before_write: Callable[[], None] | None = None) -> None:
    """先落全部参考字节与 project.json，canvas.json 最后写（命令提交点）；中途失败清掉已写字节。"""
    document.sync_layer_materials()

    def write_files() -> None:
        if before_write is not None:
            before_write()
        for target, body in writes:
            atomic_write_bytes(target, body)

    try:
        _write_canvas_document_unlocked(project_id, document, timestamp=timestamp, before_write=write_files)
    except BaseException:
        for target, _body in writes:
            target.unlink(missing_ok=True)
        raise


def reproduce_generation_asset_into_canvas(
    *,
    project_id: str,
    asset_id: str,
    position: CanvasPoint,
    alias: str | None,
    model: str | None,
    document_revision: int,
) -> CanvasReproduceResponse:
    """position 是新建节点整体的左上角：参考节点一列在左，配置节点在右，与第一个参考顶对齐。"""
    asset = get_creation_asset(asset_id)
    if asset.content.kind != "generation":
        raise ValueError("只有生成资产能复刻到画布")
    recipe = asset.content.snapshot
    prepared, warnings = _prepare_inputs(asset_id, recipe)
    slots = _frame_slots(recipe)

    with file_lock(canvas_project_lock_path(project_id)):
        _recover_canvas_transactions_unlocked(project_id)
        current = _read_canvas_document_unlocked(project_id)
        if current.revision != document_revision:
            raise RuntimeError(f"revision_conflict:{current.revision}")

        timestamp = _now()
        origin = CanvasCreationAssetSnapshotOrigin(kind="creation_asset_snapshot", title=asset.title)
        versions = []
        writes: list[tuple[Path, bytes]] = []
        for item in prepared:
            relative = Path("uploads") / (
                f"creation-asset-{secrets.token_hex(12)}{MEDIA_SUFFIXES[item.row.mime_type]}"
            )
            width, height = _media_dimensions(item.row.kind, item.body)
            versions.append(CanvasMediaVersion(
                version_id=f"version-{secrets.token_hex(12)}",
                created_at=timestamp,
                sha256=item.row.sha256,
                origin=origin,
                kind=item.row.kind,
                path=relative.as_posix(),
                mime_type=item.row.mime_type,
                bytes=len(item.body),
                width=width,
                height=height,
            ))
            writes.append((canvas_project_dir(project_id) / relative, item.body))

        sizes = [_rendered_size(version.width, version.height) for version in versions]
        column_width = max((width for width, _height in sizes), default=0.0)
        input_nodes = []
        y = position.y
        for index, (version, (_width, height)) in enumerate(zip(versions, sizes, strict=True)):
            input_nodes.append(_content_node(
                version.version_id,
                f"参考 {index + 1}",
                CanvasPoint(x=position.x, y=y),
                version.kind,
            ))
            y += height + _NODE_GAP

        config_x = position.x + column_width + _COLUMN_GAP if input_nodes else position.x
        surface_type = CanvasVideoNode if recipe.mode == "video" else CanvasImageNode
        config = surface_type(
            id=f"{recipe.mode}-{secrets.token_hex(8)}",
            type=recipe.mode,
            title=f"{_MODE_LABELS[recipe.mode]}生成",
            position=CanvasPoint(x=config_x, y=position.y),
            z_index=0,
            data=CanvasMediaNodeData(generation_draft=_draft(
                recipe, asset.title, model, alias, bool(input_nodes), timestamp,
            )),
        )
        connections = [
            CanvasInputConnection(
                id=f"connection-{secrets.token_hex(10)}",
                role="input",
                source_node_id=node.id,
                target_node_id=config.id,
                slot=slots[index] if slots else None,
            )
            for index, node in enumerate(input_nodes)
        ]
        updated = current.model_copy(update={
            "revision": current.revision + 1,
            "updated_at": timestamp,
            "nodes": [*current.nodes, *input_nodes, config],
            "connections": [*current.connections, *connections],
            "content_versions": {
                **current.content_versions,
                **{version.version_id: version for version in versions},
            },
        })
        # model_copy 不跑校验：落盘前按 CanvasDocument 整体校验一次，坏文档不能写进 canvas.json。
        document = CanvasDocument.model_validate(updated.model_dump(mode="json"))
        _commit(project_id, document, writes, timestamp)

    # 画布已经落盘：资产若在此期间被删，不记使用就是，别把已成功的复刻报成 404。
    try:
        mark_creation_asset_used(asset_id, project_id)
    except KeyError:
        pass
    return CanvasReproduceResponse.model_validate(
        {**document.model_dump(mode="json"), "warnings": warnings}
    )


def reproduce_frozen_version(project_id: str, version_id: str, position: CanvasPoint,
                             alias: str | None, model: str | None, revision: int) -> CanvasDocument:
    """Expand the immutable inputs already owned by this canvas without duplicating media files."""
    import hashlib

    from character_workflow.lib.schemas import (
        CanvasAudioNode, CanvasTextNode, CanvasTextVersion, CanvasUserEditOrigin,
    )
    with file_lock(canvas_project_lock_path(project_id)):
        _recover_canvas_transactions_unlocked(project_id)
        document = _read_canvas_document_unlocked(project_id)
        if document.revision != revision:
            raise RuntimeError(f"revision_conflict:{document.revision}")
        version = document.content_versions.get(version_id)
        frozen = version.frozen_generation if version else None
        if not frozen:
            raise KeyError(version_id)
        stamp = _now()
        params = _reproduction_params(frozen.mode, frozen.params, model, alias)
        draft = CanvasGenerationDraft(mode=frozen.mode, prompt=frozen.prompt, model=model or "",
                                      alias=alias, params=JobParams(**params), updated_at=stamp)
        inputs, links = [], []
        config_id = f"{frozen.mode}-{secrets.token_hex(8)}"
        y = position.y
        column_width = 0.0
        for row in sorted(frozen.inputs, key=lambda item: item.order):
            content = document.content_versions.get(row.version_id or "")
            if content is None and row.kind == "text" and row.text is not None:
                content = CanvasTextVersion(
                    version_id=f"version-{secrets.token_hex(12)}", created_at=stamp, kind="text",
                    text=row.text, sha256=hashlib.sha256(row.text.encode()).hexdigest(),
                    origin=CanvasUserEditOrigin(kind="user_edit"),
                )
                document.content_versions[content.version_id] = content
            if content is None or content.kind != row.kind:
                raise ValueError("复刻参考版本缺失")
            node = _content_node(content.version_id, f"{_SKIPPED_ROLE_LABELS.get(row.role, '参考')} {row.order + 1}",
                                 CanvasPoint(x=position.x, y=y), content.kind)
            inputs.append(node)
            width, height = _rendered_size(getattr(content, "width", None), getattr(content, "height", None))
            y += height + _NODE_GAP
            column_width = max(column_width, width)
            if row.role in {"reference", "source", "first_frame", "last_frame", *MJ_REFERENCE_ROLES}:
                links.append(CanvasInputConnection(
                    id=f"connection-{secrets.token_hex(10)}", role="input", source_node_id=node.id,
                    target_node_id=config_id, slot=row.role if row.role.endswith("_frame") else None,
                    mj_role=row.role if row.role in MJ_REFERENCE_ROLES else None,
                ))
        node_type = {"image": CanvasImageNode, "video": CanvasVideoNode,
                     "audio": CanvasAudioNode, "text": CanvasTextNode}[frozen.mode]
        config = node_type.model_validate({
            "id": config_id, "type": frozen.mode, "title": "复刻生成", "position": {
                "x": position.x + (column_width + _COLUMN_GAP if inputs else 0), "y": position.y,
            }, "data": {"generation_draft": draft.model_dump()},
        })
        document.nodes.extend([*inputs, config])
        document.connections.extend(links)
        document.revision += 1
        document.updated_at = stamp
        checked = CanvasDocument.model_validate(document.model_dump(mode="json"))
        _commit(project_id, checked, [], stamp)
        return checked
