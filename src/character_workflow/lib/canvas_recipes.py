"""Portable canvas workflows. A recipe owns only parameters and local incremental operations."""
from __future__ import annotations

import logging
import math
import re
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, ValidationInfo, field_validator,
    model_validator,
)

from character_workflow.lib import canvas_agent_tools, data_root, trash
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.canvas_agent_schema import ApplyChangesInput, Text, Title
from character_workflow.lib.canvas_projects import _now, read_canvas_document
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.schemas import (
    CANVAS_DRAFT_PARAM_FIELDS, CanvasDocument, CanvasPoint, canvas_allowed_draft_params,
)

logger = logging.getLogger(__name__)
RECIPE_ID = r"rcp_[0-9a-f]{24}"
PARAM_NAME_RE = r"^[a-zA-Z_][a-zA-Z0-9_]{0,47}$"
PLACEHOLDER_RE = re.compile(r"\$\{([a-zA-Z_][a-zA-Z0-9_]{0,47})\}")
MENTION_RE = re.compile(r"@\[node:([^\]]+)\]")
LOCAL = SimpleNamespace(kind="local")
Scalar = str | int | float | bool
ParamName = Annotated[str, Field(pattern=PARAM_NAME_RE)]


class ApplyRecipeArguments(BaseModel):
    model_config = ConfigDict(extra="forbid")
    recipe_id: str = Field(pattern=rf"^{RECIPE_ID}$")
    param_values: dict[str, Any] = Field(default_factory=dict)
    center: CanvasPoint | None = None


class RecipeParamSpec(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    name: ParamName
    label: str = ""
    type: Literal["string", "number", "boolean"] = "string"
    default: Scalar | None = ""
    description: str = ""


class _AddNode(BaseModel):
    as_ref: ParamName = Field(alias="as")
    title: Title
    offset: CanvasPoint


class _AddText(_AddNode):
    op: Literal["add_text"]
    text: Text


class _AddSurface(_AddNode):
    op: Literal["add_surface"]
    kind: Literal["image", "video", "audio"]


class _SetDraft(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    op: Literal["set_draft"]
    node_id: str
    mode: Literal["text", "image", "video", "audio"]
    prompt: Text
    model: str = Field(max_length=200)
    alias: str | None = Field(default=None, max_length=120)
    params: dict[str, Scalar] = Field(default_factory=dict, max_length=40)


class _Connect(BaseModel):
    op: Literal["connect"]
    source_node_id: str
    target_node_id: str
    slot: Literal["first_frame", "last_frame", "before", "after"] | None = None


RecipeOp = Annotated[_AddText | _AddSurface | _SetDraft | _Connect, Field(discriminator="op")]
_OPS = TypeAdapter(list[RecipeOp])


class CanvasRecipe(BaseModel):
    schema_version: int = 1
    id: str = Field(pattern=rf"^{RECIPE_ID}$")
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    description: str = Field(default="", max_length=400)
    created_at: str
    updated_at: str
    source_project_id: str | None = None
    node_count: int = 0
    connection_count: int = 0
    stripped_count: int = 0
    stripped_titles: list[str] = Field(default_factory=list)
    params: list[RecipeParamSpec] = Field(default_factory=list)
    ops: list[dict[str, Any]]

    @field_validator("ops")
    @classmethod
    def validate_ops(cls, ops, info: ValidationInfo):
        if len(ops) > 50:
            raise ValueError("单个配方最多支持 50 个操作，请缩小选区")
        parsed = _OPS.validate_python(ops, extra="ignore" if info.mode == "json" else "forbid")
        return [op.model_dump(mode="json", by_alias=True) for op in parsed]

    @model_validator(mode="after")
    def validate_workflow(self, info: ValidationInfo):
        aliases = {}
        draft_mentions = set()
        specs = {p.name: p for p in self.params}
        connections = 0
        for op in self.ops:
            kind = op["op"]
            if kind in ("add_text", "add_surface"):
                ref = "$" + op["as"]
                if ref in aliases:
                    raise ValueError(f"配方节点别名重复：{ref}")
                aliases[ref] = op.get("kind", "text")
                fields = [op["title"], op.get("text", "")]
            elif kind == "set_draft":
                if aliases.get(op["node_id"]) != op["mode"]:
                    raise ValueError("草稿必须引用配方内已创建的同类型节点")
                allowed = CANVAS_DRAFT_PARAM_FIELDS[op["mode"]]
                if info.mode == "json":
                    op["params"] = {k: v for k, v in op["params"].items() if k in allowed}
                elif op["params"].keys() - allowed:
                    raise ValueError("草稿包含不支持的参数")
                draft_mentions.update(MENTION_RE.findall(op["prompt"]))
                fields = [op["prompt"], *op["params"].values()]
            else:
                if any(op[key] not in aliases for key in ("source_node_id", "target_node_id")):
                    raise ValueError("连线必须引用配方内已创建的节点")
                connections += 1
                fields = []
            for value in fields:
                if isinstance(value, str):
                    for name in PLACEHOLDER_RE.findall(value):
                        if name not in specs:
                            specs[name] = RecipeParamSpec(name=name)
        if not aliases:
            raise ValueError("选中的节点里没有可捕获的工作流节点")
        if draft_mentions - aliases.keys():
            raise ValueError("草稿提示词只能引用配方内的节点别名")
        self.params = list(specs.values())
        self.node_count = len(aliases)
        self.connection_count = connections
        return self


def _root() -> Path:
    return data_root.resolve_data_root() / "library" / "recipes"


def _lock():
    return file_lock(data_root.runtime_dir() / "locks" / "recipes.lock")


def _path(recipe_id: str) -> Path:
    if not isinstance(recipe_id, str) or not re.fullmatch(RECIPE_ID, recipe_id):
        raise ValueError("配方编号无效")
    return _root() / recipe_id / "recipe.json"


def _read(recipe_id: str) -> dict:
    try:
        record = CanvasRecipe.model_validate_json(read_text_with_retry(_path(recipe_id)))
    except FileNotFoundError:
        raise KeyError(recipe_id) from None
    if record.id != recipe_id:
        raise ValueError("配方编号与目录不符")
    return record.model_dump(mode="json")


def _save(raw: dict) -> dict:
    record = CanvasRecipe.model_validate(raw, extra="forbid").model_dump(mode="json")
    atomic_write_json(_path(record["id"]), record)
    return record


def list_recipes() -> list[dict]:
    rows = []
    with _lock():
        for path in _root().glob("rcp_*"):
            try:
                rows.append(_read(path.name))
            except (OSError, ValueError, KeyError):
                logger.warning("跳过无法读取的配方 %s", path.name, exc_info=True)
    return sorted(rows, key=lambda row: (row["updated_at"], row["id"]), reverse=True)


def get_recipe(recipe_id: str) -> dict:
    with _lock():
        return _read(recipe_id)


def update_recipe(recipe_id: str, *, name=None, description=None, params=None, ops=None) -> dict:
    with _lock():
        record = _read(recipe_id)
        for key, value in (("name", name), ("description", description), ("params", params), ("ops", ops)):
            if value is not None:
                record[key] = value
        return _save({**record, "updated_at": _now()})


def delete_recipe(recipe_id: str) -> dict:
    with _lock():
        record = _read(recipe_id)
        trash_id = trash.move_to_trash("recipe", record["name"], [_path(recipe_id).parent],
                                       {"recipe_id": recipe_id})
        return {"deleted": recipe_id, "trash_id": trash_id}


def _selection(document: CanvasDocument, node_ids: list[str]):
    if not node_ids:
        raise ValueError("请先选择要捕获的节点")
    by_id = {node.id: node for node in document.nodes}
    selected = set(node_ids)
    for node_id in node_ids:
        node = by_id[node_id]
        if node.type == "group":
            selected.update(node.data.member_node_ids)
    retained = {key for key in selected if by_id[key].type in {"text", "image", "video", "audio"}}
    plain_text = {key for key in retained if by_id[key].type == "text"
                  and by_id[key].data.generation_draft is None}
    if retained - plain_text:
        # Trim dangling chains of notes as well as isolated notes.
        while True:
            sources = {edge.source_node_id for edge in document.connections
                       if edge.role == "input" and edge.target_node_id in retained}
            dangling = (retained & plain_text) - sources
            if not dangling:
                break
            retained -= dangling
    if not retained:
        raise ValueError("选中的节点里没有可捕获的工作流节点")
    nodes = sorted((by_id[key] for key in retained), key=lambda n: (n.position.y, n.position.x, n.id))
    removed = selected - retained
    stripped = [n.title for n in document.nodes if n.id in removed]
    return nodes, stripped


def _literal_replacements(replacements, params):
    literals = {}
    specs = {}
    for row in params or []:
        spec = RecipeParamSpec.model_validate(row, extra="forbid")
        specs[spec.name] = spec.model_dump(exclude_unset=True)
    for row in replacements or []:
        find, name = row.get("find"), row.get("param")
        if not isinstance(find, str) or not find or not isinstance(name, str) or not re.fullmatch(PARAM_NAME_RE, name):
            raise ValueError("替换规则需要非空原词和有效的参数名")
        literals[find] = "${" + name + "}"
        specs.setdefault(name, {"name": name}).setdefault("default", find)
    if not literals:
        return str, list(specs.values())
    # A single pass preserves both existing tokens and the placeholders just inserted.
    tokens = [PLACEHOLDER_RE.pattern, MENTION_RE.pattern, *map(re.escape, literals)]
    pattern = re.compile("|".join(tokens))
    return lambda value: pattern.sub(lambda m: literals.get(m[0], m[0]), value), list(specs.values())


def capture_recipe(project_id: str, node_ids: list[str], name: str, *, description: str = "",
                   params: list[dict[str, Any]] | None = None,
                   replacements: list[dict[str, str]] | None = None) -> dict:
    document = read_canvas_document(project_id)
    nodes, stripped = _selection(document, node_ids)
    substitute, specs = _literal_replacements(replacements, params)
    aliases = {n.id: f"n{i}" for i, n in enumerate(nodes)}
    left, top = min(n.position.x for n in nodes), min(n.position.y for n in nodes)
    ops = []
    for node in nodes:
        alias = aliases[node.id]
        base = {"as": alias, "title": node.title, "offset": {
            "x": round(node.position.x - left, 1), "y": round(node.position.y - top, 1)}}
        if node.type == "text":
            version = document.content_versions.get(node.data.current_version_id)
            ops.append({**base, "op": "add_text", "text": substitute(version.text if version else "")})
        else:
            ops.append({**base, "op": "add_surface", "kind": node.type})
        if draft := node.data.generation_draft:
            prompt = MENTION_RE.sub(lambda m: f"@[node:${aliases[m[1]]}]" if m[1] in aliases else "", draft.prompt)
            fields = canvas_allowed_draft_params(draft.mode, draft.params)
            ops.append({"op": "set_draft", "node_id": "$" + alias, "mode": draft.mode,
                        "prompt": substitute(prompt), "model": draft.model, "alias": draft.alias or None,
                        "params": {k: substitute(v) if isinstance(v, str) else v for k, v in fields.items()
                                   if isinstance(v, (str, int, float, bool))}})
    for edge in document.connections:
        if edge.role == "input" and edge.source_node_id in aliases and edge.target_node_id in aliases:
            ops.append({"op": "connect", "source_node_id": "$" + aliases[edge.source_node_id],
                        "target_node_id": "$" + aliases[edge.target_node_id], "slot": edge.slot})
    now = _now()
    with _lock():
        return _save({"id": "rcp_" + uuid.uuid4().hex[:24], "name": name, "description": description,
                      "source_project_id": project_id, "created_at": now, "updated_at": now,
                      "stripped_count": len(stripped),
                      "stripped_titles": stripped, "params": specs, "ops": ops})


def _param_values(specs: list[dict], supplied: dict) -> dict:
    values = {}
    for spec in specs:
        name, kind = spec["name"], spec["type"]
        value = supplied.get(name, spec["default"])
        if value is None:
            raise ValueError(f"缺少必填参数：{name}")
        if kind == "number":
            try:
                if isinstance(value, bool):
                    raise ValueError
                if isinstance(value, str) and re.fullmatch(r"[+-]?[0-9]+", value.strip()):
                    value = int(value)
                elif not isinstance(value, int):
                    value = float(value)
                    if not math.isfinite(value):
                        raise ValueError
            except (TypeError, ValueError, OverflowError):
                raise ValueError(f"参数 {name} 必须是数值") from None
        elif kind == "boolean" and not isinstance(value, bool):
            raise ValueError(f"参数 {name} 必须是布尔值")
        elif kind == "string" and not isinstance(value, str):
            raise ValueError(f"参数 {name} 必须是字符串")
        values[name] = value
    if unknown := supplied.keys() - values.keys():
        raise ValueError("未知配方参数：" + "、".join(sorted(unknown)))
    return values


def apply_recipe(project_id: str, recipe_id: str, param_values: dict[str, Any] | None = None, *,
                 center: dict[str, float] | None = None, expected_revision: int | None = None,
                 actor_client_id: str = "host", actor_name: str = "房主", base_revision: int | None = None) -> dict:
    recipe = get_recipe(recipe_id)
    values = _param_values(recipe["params"], param_values if param_values is not None else {})
    ops = recipe["ops"]
    adds = [op for op in ops if op["op"] in ("add_text", "add_surface")]
    aliases = {op["as"]: "rcp-" + uuid.uuid4().hex[:12] for op in adds}
    document = read_canvas_document(project_id)
    if center is not None:
        point = CanvasPoint.model_validate(center)
        x = point.x - (max(op["offset"]["x"] for op in adds) + 320) / 2
        y = point.y - (max(op["offset"]["y"] for op in adds) + 240) / 2
    elif document.nodes:
        x = max(n.position.x for n in document.nodes) + 420
        y = min(n.position.y for n in document.nodes)
    else:
        x, y = 120, 120

    def render(value: str) -> str:
        def mention(match):
            ref = match[1]
            if not ref.startswith("$"):
                return match[0]
            if ref[1:] not in aliases:
                raise ValueError(f"找不到配方节点别名：{ref}")
            return f"@[node:{aliases[ref[1:]]}]"
        return PLACEHOLDER_RE.sub(lambda m: str(values[m[1]]), MENTION_RE.sub(mention, value))

    def render_param(value: Scalar) -> Scalar:
        if not isinstance(value, str):
            return value
        match = PLACEHOLDER_RE.fullmatch(value)
        return values[match[1]] if match else render(value)

    changes = []
    for op in ops:
        change = op.copy()
        if op["op"] in ("add_text", "add_surface"):
            offset = change.pop("offset")
            change.update(position={"x": x + offset["x"], "y": y + offset["y"]},
                          node_id=aliases[op["as"]], title=render(op["title"]))
            if op["op"] == "add_text":
                change["text"] = render(op["text"])
        elif op["op"] == "set_draft":
            change.update(prompt=render(op["prompt"]), params={k: render_param(v) for k, v in op["params"].items()})
        changes.append(change)
    payload = ApplyChangesInput(project_id=project_id, expected_revision=(
        document.revision if expected_revision is None else expected_revision), changes=changes)
    result = canvas_agent_tools.apply_changes(LOCAL, payload, actor_client_id=actor_client_id,
                                              actor_name=actor_name, base_revision=base_revision)
    saved = read_canvas_document(project_id)
    return {"project_id": project_id, "revision": result["revision"], "recipe_id": recipe_id,
            "node_ids": result["node_ids"], "connection_ids": result["connection_ids"],
            "aliases": aliases, "document": saved.model_dump(mode="json")}
