"""Strict external inputs for the canvas_* MCP tools; the canvas document itself never crosses raw."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import ConfigDict, Field, StringConstraints

from character_workflow.lib.canvas_tool_common import Identifier, StrictInput

NodeId = Annotated[str, StringConstraints(min_length=1, max_length=120)]
EdgeId = Annotated[str, StringConstraints(min_length=1, max_length=160)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Text = Annotated[str, StringConstraints(max_length=40_000)]


class CanvasListProjectsInput(StrictInput):
    pass


class CanvasProjectInput(StrictInput):
    project_id: Identifier


class CanvasGetDocumentInput(CanvasProjectInput):
    include_versions: bool = False


class CanvasPointInput(StrictInput):
    x: float
    y: float


class AddTextChange(StrictInput):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)
    op: Literal["add_text"]
    title: Title
    text: Text
    position: CanvasPointInput
    node_id: NodeId | None = None
    as_ref: NodeId | None = Field(default=None, alias="as")


class AddMediaNodeChange(StrictInput):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)
    op: Literal["add_media_node"]
    title: Title
    version_id: EdgeId
    position: CanvasPointInput
    node_id: NodeId | None = None
    as_ref: NodeId | None = Field(default=None, alias="as")


class AddAssetNodeChange(StrictInput):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)
    op: Literal["add_asset_node"]
    asset_id: EdgeId
    node_id: NodeId | None = None
    as_ref: NodeId | None = Field(default=None, alias="as")
    position: CanvasPointInput = Field(default_factory=lambda: CanvasPointInput(x=0, y=0))


class CanvasSearchLibraryInput(CanvasProjectInput):
    category: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=24)] | None = None
    limit: int = Field(default=12, ge=1, le=12)


class CanvasSearchTeamInput(CanvasProjectInput):
    query: Annotated[str, StringConstraints(strip_whitespace=True, max_length=60)] | None = None
    category: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=24)] | None = None
    limit: int = Field(default=12, ge=1, le=12)


class CanvasReadSpecInput(CanvasProjectInput):
    category: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=24)]


class AddSurfaceChange(StrictInput):
    """空的图片 / 视频 / 音频节点：Web 的生成面就是它，跑完产物直接落在同一个节点上。"""
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)
    op: Literal["add_surface"]
    kind: Literal["image", "video", "audio"]
    title: Title
    position: CanvasPointInput
    node_id: NodeId | None = None
    as_ref: NodeId | None = Field(default=None, alias="as")


class SetTextChange(StrictInput):
    op: Literal["set_text"]
    node_id: NodeId
    text: Text


class SetDraftChange(StrictInput):
    op: Literal["set_draft"]
    node_id: NodeId
    mode: Literal["text", "image", "video", "audio"]
    prompt: Text
    model: Annotated[str, StringConstraints(max_length=200)]
    alias: Annotated[str, StringConstraints(min_length=1, max_length=120)] | None = None
    input_policy: Literal["all_connected"] | None = None
    # 只接受标量；服务端再按 CANVAS_DRAFT_PARAM_FIELDS 过滤，路径类字段永远进不来。
    params: dict[str, str | int | float | bool] = Field(default_factory=dict, max_length=40)


class ConnectChange(StrictInput):
    op: Literal["connect"]
    source_node_id: NodeId
    target_node_id: NodeId
    slot: Literal["first_frame", "last_frame", "before", "after"] | None = None


class DisconnectChange(StrictInput):
    op: Literal["disconnect"]
    connection_id: EdgeId


class MoveChange(StrictInput):
    op: Literal["move"]
    node_id: NodeId
    position: CanvasPointInput


class RemoveNodeChange(StrictInput):
    op: Literal["remove_node"]
    node_id: NodeId


CanvasChange = Annotated[
    AddTextChange | AddMediaNodeChange | AddAssetNodeChange | AddSurfaceChange | SetTextChange | SetDraftChange | ConnectChange
    | DisconnectChange | MoveChange | RemoveNodeChange,
    Field(discriminator="op"),
]


class ApplyChangesInput(CanvasProjectInput):
    expected_revision: int = Field(ge=0)
    changes: list[CanvasChange] = Field(min_length=1, max_length=50)


class ImportMediaInput(CanvasProjectInput):
    expected_revision: int = Field(ge=0)
    path: Annotated[str, StringConstraints(min_length=1, max_length=4096)]
    title: Title | None = None
    position: CanvasPointInput | None = None


class RequestPathInput(StrictInput):
    path: str = Field(min_length=1, max_length=4096)
    access: Literal["read", "write"] = "read"
    reason: str = Field(default="", max_length=1000)


class RequestHostInput(StrictInput):
    host: str = Field(min_length=1, max_length=255)
    reason: str = Field(default="", max_length=1000)


class CurrentRevisionRunInput(CanvasProjectInput):
    """Internal submission using the draft read under the project lock."""
    surface_node_id: NodeId
    requested_count: int = Field(default=1, ge=1, le=6)


class RunInput(CurrentRevisionRunInput):
    expected_revision: int = Field(ge=0)


MAX_BATCH_GENERATIONS = 20


class GenerationItem(StrictInput):
    surface_node_id: NodeId
    count: int = Field(default=1, ge=1, le=4)


class RunBatchInput(CanvasProjectInput):
    expected_revision: int = Field(ge=0)
    items: list[GenerationItem] = Field(min_length=1, max_length=MAX_BATCH_GENERATIONS)


class GetRunInput(CanvasProjectInput):
    run_id: EdgeId


class CanvasReadMediaInput(CanvasProjectInput):
    version_id: EdgeId


class CanvasReadVideoFramesInput(CanvasProjectInput):
    version_id: EdgeId
    count: int = Field(default=6, ge=1, le=12)
    start_ms: int | None = Field(default=None, ge=0)
    end_ms: int | None = Field(default=None, ge=1)


class CanvasListModelsInput(CanvasProjectInput):
    mode: Literal["image", "video"] = "image"


# 工具名 = "canvas_" + key.replace("-", "_")；HTTP 端点 = /api/canvas-agent/<key>。
CANVAS_TOOL_INPUT_MODELS: dict[str, type[StrictInput]] = {
    "list-projects": CanvasListProjectsInput,
    "get-document": CanvasGetDocumentInput,
    "search-library": CanvasSearchLibraryInput,
    "search-team": CanvasSearchTeamInput,
    "read-spec": CanvasReadSpecInput,
    "list-models": CanvasListModelsInput,
    "apply-changes": ApplyChangesInput,
    "import-media": ImportMediaInput,
    "request-path": RequestPathInput,
    "request-host": RequestHostInput,
    "run": RunInput,
    "run-batch": RunBatchInput,
    "get-run": GetRunInput,
    "wait-for-run": GetRunInput,
    "check-run": GetRunInput,
    "read-video-frames": CanvasReadVideoFramesInput,
    "read-media": CanvasReadMediaInput,
}
