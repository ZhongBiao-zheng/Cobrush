"""画布内置 Agent：一轮对话 = OpenAI Agents SDK 跑到结束或停在待确认。

- 工具直接调用 canvas_agent_tools（principal=local），和外部 MCP 共用一套业务层与校验。
- 权限：「审查」每次改动都确认；「Auto」放行普通写操作，生成按本轮累计估价与金额门槛确认。
- 待确认时不保存 SDK 内部状态：会话里只存 input items + 待确认清单；用户裁决后由这里执行或拒绝，
  把 function_call_output 补进历史，再从历史续跑一轮。
- 图片在历史里只存 atelier-media://<version_id>，每轮发给模型前才换成缩略图 data URL。
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import asdict, dataclass, field, replace
from functools import cached_property
from pathlib import PurePosixPath
from types import SimpleNamespace
from typing import Any, Awaitable, Callable

from character_workflow.lib.agent_thumbnails import image_preview
from character_workflow.lib.image_metadata_unpack import redact_recipe_text
from character_workflow.lib.agent_instructions import CORE
from character_workflow.lib.agent_skill_catalog import SKILL_TOOLS, SkillCatalog
from character_workflow.lib import agent_output, agent_waits
from character_workflow.lib import agent_context, agent_context_budget as budget, agent_usage, canvas_templates
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib import canvas_agent_cost as cost
from character_workflow.lib import canvas_agent_layout as layout
from character_workflow.lib import canvas_group_runs as group_runs
from character_workflow.lib.canvas_group_plan import agent_group_quote
from character_workflow.lib.canvas_runs import STALE_AGENT_DRAFT, generation_draft_digest, prepare_canvas_generation, CanvasRunCommandError
from character_workflow.lib import canvas_agent_skills as skills
from character_workflow.lib import canvas_agent_tools as tools
from character_workflow.lib import canvas_recipes
from character_workflow.lib import canvas_agent_vision as vision
from character_workflow.lib import keys, canvas_specs, team_library_specs
from character_workflow.lib.net_env import SOCKS_PROXY_MESSAGE, UNSUPPORTED_SOCKS_PREFIXES
from character_workflow.lib.canvas_agent_models import agent_can_use, chat_base_url
from character_workflow.lib.canvas_agent_schema import (
    MAX_BATCH_GENERATIONS, ApplyChangesInput, CanvasChange, CanvasListModelsInput, CanvasGetDocumentInput,
    CanvasReadMediaInput, CanvasReadSpecInput, CanvasReadVideoFramesInput, CanvasSearchLibraryInput, CanvasSearchTeamInput,
    CurrentRevisionRunInput, GetRunInput, RequestHostInput, RequestPathInput,
)
from character_workflow.lib.canvas_agent_sessions import (
    canvas_agent_submissions_dir, context_budget_path, mutate_canvas_agent_session, read_canvas_agent_session,
    canvas_agent_upload_path, skill_catalog as session_skill_catalog, with_appended_messages,
)
from character_workflow.lib.canvas_projects import read_canvas_document, read_canvas_project
from character_workflow.lib.schemas import (
    AgentChoices, CanvasAgentApproval, CanvasAgentMessageCreate, CanvasAgentReference, CanvasAgentSession, CanvasPoint,
    canvas_allowed_draft_params, redact_canvas_agent_private_text as redact,
)
from character_workflow.lib.canvas_tool_common import CanvasToolError

logger = logging.getLogger(__name__)

Notify = Callable[[str, dict], None]

MAX_TURNS = 30
TOOL_OUTPUT_LIMIT = 20_000
DELTA_FLUSH_SECONDS = 0.15
LOCAL = SimpleNamespace(kind="local", session_id="canvas-chat", grant_id=None)

READ_TOOLS = frozenset({"get_canvas", "list_templates", "list_recipes", "list_models", "get_run", "check_run", "read_media",
                        "read_video_frames",
                        "list_skills", "load_skill",
                        "read_skill_file", "wait_for_run", "wait_for_runs", "read_spec",
                        "search_library", "update_plan", "request_path", "request_host",
                        "search_team", "ask_user_choice"})

INSTRUCTIONS = CORE + """

## 画布操作
先读 get_canvas 看清已有内容。出图前读类别规范并搜索项目库和团队库。
用 apply_changes 建节点、写草稿、连接参考，再提交生成；多方案的每一条是一个节点。改已有结果时把那个结果节点连为新节点的参考。
多个节点用 run_generations 一次提交，再用 wait_for_runs 一起等待并查看 checks。"""


@dataclass(frozen=True)
class ModelScope:
    """会话的创作模式与模型偏好：决定 Agent 能看到、能用哪些生成模型。"""
    creation_mode: str = "all"
    # None = 自动（全部可用）；否则只能用这些（空集 = 不能生成）。
    preferred: frozenset[tuple[str, str]] | None = None

    @classmethod
    def of(cls, session: CanvasAgentSession) -> "ModelScope":
        preferred = None if session.auto_models else frozenset(
            (ref.alias, ref.model) for ref in session.preferred_models)
        # 画布 Agent 去掉了创作模式（D14）：类别由 Agent 从需求推断，旧会话里存的模式不再生效。
        mode = "all" if isinstance(session, CanvasAgentSession) else session.creation_mode
        return cls(mode, preferred)

    def kinds(self) -> tuple[str, ...]:
        return ("image", "video") if self.creation_mode == "all" else (self.creation_mode,)

    def models(self, kind: str) -> list[dict]:
        """该类型可用的生成模型。"""
        if kind not in self.kinds():
            return []
        from character_workflow.lib.canvas_model_catalog import model_rows
        rows = [row for row in model_rows(kind) if row.get("provider") != "web_account"]
        if self.preferred is None:
            return rows
        return [row for row in rows if (row["alias"], row["model"]) in self.preferred]


ALL_MODELS = ModelScope()

MODELS_NOTE_PREFIX = "[可用生成模型]"


def _caps_text(caps: dict) -> str:
    parts = []
    count = caps.get("count") or {}
    if count.get("max", 1) > 1:
        parts.append(f"count {count.get('min', 1)}–{count['max']}")
    for name in ("ratio", "resolution", "quality", "complexity", "thinking_level"):
        if caps.get(name):
            parts.append(f"{name} " + "/".join(caps[name]))
    if caps.get("transparent_background"):
        parts.append("background transparent")
    if caps.get("duration"):
        parts.append(f"duration {caps['duration']['min']}–{caps['duration']['max']}s")
    return "；".join(parts)


def models_note(rows_by_kind: dict[str, list[dict]], history: list) -> str | None:
    """每轮把当前设置下能用的生成模型附在用户消息里，模型按最新一份选，不沿用旧轮次的 alias。

    和上一份相同就不再附：只追加在新消息里，不改写已发历史，缓存前缀不变。"""
    lines = [
        MODELS_NOTE_PREFIX
        + '（提交时 alias 与 model 取同一行；比例写 params.ratio，透明背景须选带 background transparent 的模型并传 params.background="transparent"，数量写顶层 count）'
    ]
    for kind, rows in rows_by_kind.items():
        label = "图片" if kind == "image" else "视频"
        if not rows:
            lines.append(f"- {label}：没有可用模型，请用户到「模型偏好」选择")
        for row in rows:
            caps = _caps_text(row.get("capabilities") or {})
            lines.append(f"- {label} alias={row['alias']} model={row['model']}" + (f"：{caps}" if caps else ""))
    text = "\n".join(lines)
    for item in reversed(history):
        if item.get("role") != "user" or not isinstance(item.get("content"), list):
            continue
        previous = next((part.get("text") for part in item["content"]
                         if part.get("type") == "input_text"
                         and str(part.get("text", "")).startswith(MODELS_NOTE_PREFIX)), None)
        if previous is not None:
            return None if previous == text else text
    return text

CREATION_MODE_PROMPTS = {
    "all": "",
    "image": "\n\n当前是「图像创作」模式：只生成图片，不要生成视频。",
    "video": "\n\n当前是「视频创作」模式：只生成视频；需要参考图时用画布上已有的图片。",
}


GENERATION_CALLS = frozenset({*cost.GENERATION_TOOLS, "run_group"})


@dataclass
class TurnContext:
    project_id: str
    permission_mode: str
    created_node_ids: set[str] = field(default_factory=set)
    scope: ModelScope = ALL_MODELS
    # 用量记录用：每次模型请求结束记一行（usage_hooks）。
    session_id: str = ""
    model_alias: str = ""
    model: str = ""
    # 工具在本轮里推送面板事件用（update_plan 写完待办推 kind=plan）；测试里不传就不推。
    notify: Notify | None = None
    spend: cost.TurnSpend = field(default_factory=cost.TurnSpend)
    preview_refs: set[str] = field(default_factory=set)
    media: vision.TurnMedia | None = None
    started_calls: set[str] = field(default_factory=set)
    # 本轮是会话里第几个用户轮次：厂商的 call_id 可能跨轮复用，回执按（轮次，call_id）区分。
    turn: int = 0
    # 用户停止后置位：批量生成每项提交前检查，已在提交中的项照常完成并留回执。
    stop: threading.Event = field(default_factory=threading.Event)

    choices: AgentChoices | None = None
    # 本轮更早的模型响应里是否调用过生成（含待确认、失败）；为真时 ask_user_choice 被拒，
    # 见 agent_output.ask_choice。同一次响应里并发的生成不算：那里选项生效、生成被拦（CHOICE_BLOCK）。
    generation_tried: bool = False
    last_response_generated: bool = False
    submissions: agent_output.NodeSubmissions = field(default_factory=agent_output.NodeSubmissions)

    # 本轮最后一次 get_canvas 读到的修订号：用于协同模式下检测目标节点是否已被他人改写。
    last_read_revision: int | None = None

    # An SDK cancellation cannot cancel a filesystem transaction already running in a thread.
    writes: dict[str, asyncio.Task] = field(default_factory=dict)
    waits: agent_waits.TurnWaits | None = None

    async def write(self, call_id, operation):
        task = asyncio.create_task(operation)
        self.writes[call_id] = task
        return await asyncio.shield(task)


# ── 权限 ────────────────────────────────────────────────────────────────────────

def needs_confirmation(tool: str, mode: str) -> bool:
    """审查模式确认写操作，插件可声明每次都要确认。生成费用另按本轮累计判断。"""
    if tool.startswith(PLUGIN_TOOL_PREFIX):
        spec = plugin_tools().get(tool, {})
        if spec.get("always_confirm"):
            return True
        if spec.get("read_only"):
            return False
    return tool not in READ_TOOLS and mode != "auto"


def _node_estimate(project_id, document, node, count):
    draft = getattr(getattr(node, "data", None), "generation_draft", None)
    if draft is None:
        return None
    try:
        prepared = prepare_canvas_generation(project_id, document, node, count, resolve_media_paths=False)
    except (ValueError, KeyError, CanvasRunCommandError):
        # A partially configured draft can still show a provisional price on its card.
        return cost.generation_estimate(project_id, node.id, count, [{
            "op": "set_draft", "node_id": node.id, "mode": draft.mode, "model": draft.model,
            "alias": draft.alias, "params": canvas_allowed_draft_params(draft.mode, draft.params),
        }])["estimate_cny"]
    return cost.prepared_estimate(prepared)


def generation_quote(project_id, arguments, changes=(), scope=ALL_MODELS, *, quote_credits=False, excluded=frozenset()):
    """One document snapshot drives the accepted price, card preview and transaction check."""
    document = read_canvas_document(project_id)
    saved_versions = document.content_versions
    if changes:
        try:
            projected = layout.with_auto_positions(document, _with_draft_aliases(changes, scope), frozenset())
            payload = ApplyChangesInput(project_id=project_id, expected_revision=document.revision, changes=projected)
            if any(change.op == "add_asset_node" for change in payload.changes):
                from character_workflow.lib.canvas_agent_library import apply_asset_changes
                document = apply_asset_changes(payload, preview_only=True)
            else:
                document, _ = tools._apply(document, payload.changes, tools._now(), [])
        except (ValueError, KeyError, CanvasToolError):
            document = None  # A projection we cannot verify requires a fresh quote after the edit.
    nodes = {node.id: node for node in document.nodes} if document else {}
    rows, digests = [], {}
    for i, item in enumerate(_generation_items(arguments) if "items" in arguments else [arguments]):
        nid, count = item.get("surface_node_id", ""), _count(item)
        node = nodes.get(nid)
        draft = getattr(getattr(node, "data", None), "generation_draft", None)
        digest = ""
        if draft is not None:
            try:
                digest = generation_draft_digest(document, node, count)
            except (KeyError, ValueError):
                pass
        digests[nid] = digest
        price = _node_estimate(project_id, document, node, count)
        preview = _generation_preview(document, nid, [])
        if draft is not None:
            from . import jimeng_quotes
            from .canvas_runs import _resolve_key_and_model
            try:
                key, _, _ = _resolve_key_and_model(draft, consume_route=False)
            except (ValueError, KeyError):
                key = None
            if key and key.provider == "jimeng_cli":
                preview["jimeng"] = True
                if quote_credits and i not in excluded:
                    p = prepare_canvas_generation(project_id, document, node, count)
                    from .library_subjects import expand
                    prompt = expand(p.final_prompt, p.job_params, p.model.id, mode=p.kind.value)
                    preview["credit_quote"] = jimeng_quotes.create(
                        key.alias, p.model.id, p.kind.value, prompt, p.job_params)
        preview["references"] = [ref for ref in preview["references"] if ref["version_id"] in saved_versions]
        rows.append({"index": i, "node_id": nid, "count": count, "title": _one_line(node.title if node else nid),
                     "model": _one_line(draft.model) if draft else None, "estimate_cny": price,
                     **preview})
    return {"rows": rows, "digests": digests}


def _generations_estimate(project_id: str, arguments: dict, batch_changes: list[dict]) -> dict:
    """{rows: [{node_id, count, model, estimate_cny}], total, unpriced}；total 只算有价格的项，全部未计价时为 None。"""
    rows = []
    for item in _generation_items(arguments):
        try:
            estimate = cost.generation_estimate(project_id, item["surface_node_id"], item["count"],
                                                batch_changes)
        except Exception:  # noqa: BLE001 — 估价只用于展示和金额判断，读不到 draft 按未计价
            logger.warning("canvas agent generation estimate failed", exc_info=True)
            estimate = {"model": None, "estimate_cny": None}
        rows.append({"node_id": item["surface_node_id"], "count": item["count"],
                     "model": estimate["model"], "estimate_cny": estimate["estimate_cny"]})
    priced = [row["estimate_cny"] for row in rows if row["estimate_cny"] is not None]
    return {"rows": rows, "total": round(sum(priced), 6) if priced else None,
            "unpriced": len(rows) - len(priced)}


def _generation_items(arguments: dict) -> list[dict]:
    return [{"surface_node_id": str(item.get("surface_node_id", "")), "count": _count(item)}
            for item in arguments.get("items") or [] if isinstance(item, dict)]


def _count(arguments: dict) -> int:
    value = arguments.get("count", 1)
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 1


# ── 插件贡献的工具（ADR-0037）────────────────────────────────────────────────────

PLUGIN_TOOL_PREFIX = "plugin_"


def plugin_tools() -> dict[str, dict]:
    """已启用插件在清单里声明的 Agent 工具。沙箱插件只读清单；宿主插件登记了 hidden_agent_tools 时
    加载它的服务端模块问一次此刻要藏起哪些（ADR-0043）。"""
    from character_workflow.lib import plugin_registry, plugin_server
    enabled = plugin_registry.enabled_ids()
    found: dict[str, dict] = {}
    for record in plugin_registry.scan():
        if record.lock is None or record.plugin_id not in enabled:
            continue
        hidden = plugin_server.hidden_agent_tools(record.plugin_id) if record.lock.contributes.agent_tools else set()
        for tool in record.lock.contributes.agent_tools:
            if tool.name in hidden:
                continue
            name = f"{PLUGIN_TOOL_PREFIX}{record.plugin_id.replace('-', '_')}_{tool.name}"
            found[name] = {
                "plugin_id": record.plugin_id, "tool": tool.name, "route": tool.route,
                "read_only": tool.read_only,
                "description": f"（插件：{record.lock.name}）{tool.description}",
                "parameters": tool.parameters,
                "always_confirm": tool.always_confirm, "summary_field": tool.summary_field,
            }
    return found


def _execute_plugin_tool(project_id: str, tool: str, arguments: dict) -> tuple[dict, list[str]]:
    from character_workflow.lib import plugin_server
    from character_workflow.lib.plugin_registry import PluginError
    spec = plugin_tools().get(tool)
    if spec is None:
        raise CanvasToolError("INVALID_TARGET", f"未知工具 {tool}（插件可能已停用）", 422)
    tools.authorize(LOCAL, project_id, "canvas_read" if spec["read_only"] else "canvas_edit")
    try:
        result, created = plugin_server.call(spec["plugin_id"], "POST", spec["route"], project_id=project_id,
                                             origin="agent", params=arguments, caller="画布 Agent")
    except PluginError as error:
        raise CanvasToolError(error.code, error.message, error.status) from None
    # 插件返回的预览图（如 PS 文档的样子）不进工具结果文本：存进临时图片，由 vision 在调模型前附上。
    preview = result.pop("preview", None)
    if preview is not None:
        ref = vision.store_preview(preview)
        if ref is not None:
            result[vision.ATTACH_KEY] = [ref]
    return result, created


# ── 工具执行（同步，跑在线程里）──────────────────────────────────────────────────

def _current_revision(project_id: str) -> int:
    return read_canvas_document(project_id).revision


def _schedule_canvas_job(job_id: str) -> None:
    from character_workflow.lib import canvas_run_queue

    def report(future) -> None:
        # run_canvas_job 已把失败写进 job 与候选
        if future.exception() is not None:
            logger.warning("canvas agent run failed: %s", job_id)

    canvas_run_queue.submit(job_id).add_done_callback(report)


def _has_destructive_change(tool: str, arguments: dict) -> bool:
    """Auto 模式下删除节点仍需人工确认（disconnect 可逆，不打断）。"""
    if tool != "apply_changes":
        return False
    changes = arguments.get("changes")
    return isinstance(changes, list) and any(
        isinstance(item, dict) and item.get("op") == "remove_node"
        for item in changes
    )


def _target_node_ids(changes: list) -> set[str]:
    """Extract existing node IDs targeted by mutating ops in apply_changes."""
    created_refs: set[str] = set()
    targets: set[str] = set()
    for item in changes:
        if not isinstance(item, dict):
            continue
        op = item.get("op")
        if op in {"add_text", "add_media_node", "add_asset_node", "add_surface"}:
            for key in ("node_id", "as", "as_ref"):
                val = item.get(key)
                if isinstance(val, str) and val:
                    created_refs.add(val)
                    created_refs.add(f"${val}")
            continue
        for key in ("node_id", "source_node_id", "target_node_id"):
            val = item.get(key)
            if isinstance(val, str) and val and val not in created_refs:
                targets.add(val)
    return targets


def _with_fresh_revision(project_id: str, call: Callable[[int], dict], *,
                         target_node_ids: set[str] | None = None,
                         since_revision: int | None = None,
                         actor_client_id: str = "agent") -> dict:
    """确认可能等了很久，画布早已被用户改过：执行时取当前修订号，撞车时仅在不冲突的节点上重试一次。"""
    from character_workflow.lib import collab_ops

    if since_revision is not None and target_node_ids:
        conflicted = collab_ops.conflicting_nodes_since(
            project_id, since_revision, target_node_ids, exclude_client=actor_client_id,
        )
        if conflicted:
            raise CanvasToolError("DOCUMENT_CONFLICT", "目标节点已被协同成员修改，请重新读取画布后再改", 409)
    first_rev = _current_revision(project_id)
    try:
        return call(first_rev)
    except CanvasToolError as error:
        if error.code != "DOCUMENT_CONFLICT":
            raise
        if target_node_ids:
            conflicted = collab_ops.conflicting_nodes_since(
                project_id, first_rev, target_node_ids, exclude_client=actor_client_id,
            )
            if conflicted:
                raise CanvasToolError("DOCUMENT_CONFLICT", "目标节点已被协同成员修改，请重新读取画布后再改", 409) from error
        return call(_current_revision(project_id))


def _check_generation_allowed(project_id: str, node_id: str, scope: ModelScope, *,
                              expected_draft=None, count=1) -> None:
    """发起生成前按会话的创作模式与模型偏好把关（set_draft 不拦，付费的这一步拦）。"""
    document = read_canvas_document(project_id)
    node = next((n for n in document.nodes if n.id == node_id), None)
    if expected_draft is not None:
        try:
            digest = generation_draft_digest(document, node, count) if node else ""
        except (ValueError, KeyError):
            digest = ""
        if not digest or digest != expected_draft:
            raise CanvasToolError("INVALID_PARAMETERS", STALE_AGENT_DRAFT, 422)
    if node is None:
        return  # 交给 run 报「找不到这个生成节点」
    draft = getattr(node.data, "generation_draft", None) or getattr(node.data, "draft", None)
    if draft is None or draft.mode not in ("image", "video"):
        return
    if draft.mode not in scope.kinds():
        raise CanvasToolError("INVALID_PARAMETERS",
                            f"当前创作模式不能生成{'视频' if draft.mode == 'video' else '图片'}", 422)
    allowed = {(row["alias"], row["model"]) for row in scope.models(draft.mode)}
    if not allowed:
        raise CanvasToolError("INVALID_PARAMETERS", "模型偏好里没有可用的"
                            f"{'视频' if draft.mode == 'video' else '图片'}模型，请用户先在模型偏好里选择", 422)
    if (draft.alias, draft.model) not in allowed:
        if draft.alias is None:
            raise CanvasToolError("INVALID_PARAMETERS", "set_draft 缺少 alias：alias 与 model 是两个"
                                "字段，都要填 list_models 返回的值", 422)
        raise CanvasToolError("INVALID_PARAMETERS",
                            f"模型 {draft.alias}/{draft.model} 不在可用范围内，请从 list_models 里选", 422)


def _with_draft_aliases(changes: list, scope: ModelScope) -> list:
    """set_draft 漏填 alias 时，在可用模型里按 model 唯一匹配补上。

    不补的话 run 会回落到默认 Key（可能是欠费 / 不含这个模型的那家）。"""
    result = []
    for change in changes:
        if isinstance(change, dict) and change.get("op") == "set_draft" and not change.get("alias") \
                and change.get("mode") in scope.kinds():
            aliases = {row["alias"] for row in scope.models(change["mode"])
                       if row["model"] == change.get("model")}
            if len(aliases) == 1:
                change = {**change, "alias": aliases.pop()}
        result.append(change)
    return result


def execute_tool(project_id: str, tool: str, arguments: dict, scope: ModelScope = ALL_MODELS,
                 created_ids: frozenset[str] = frozenset(),
                 rejected: frozenset[int] = frozenset(), submission_key: str = "",
                 expected_drafts=None, check_price=None, skill_catalog=None,
                 blocked_nodes=frozenset(), group_credits=None,
                 last_read_revision: int | None = None, session_id: str = "") -> tuple[dict, list[str]]:
    """Run one tool call; returns (result, node ids it created). Raises CanvasToolError.

    created_ids: 本会话已建的节点，新节点排位时用来找「上一次出图」。
    rejected: run_generations 里用户在确认卡上拒绝的项（下标）。"""
    if tool in SKILL_TOOLS:
        return (skill_catalog or SkillCatalog.capture()).execute(tool, arguments), []
    if tool == "request_path":
        return tools.request_path(LOCAL, RequestPathInput.model_validate(arguments)), []
    if tool == "request_host":
        return tools.request_host(LOCAL, RequestHostInput.model_validate(arguments)), []
    if tool == "search_library":
        return tools.search_library(LOCAL, CanvasSearchLibraryInput(project_id=project_id, **arguments)), []
    if tool == "search_team":
        return tools.search_team(LOCAL, CanvasSearchTeamInput(project_id=project_id, **arguments)), []
    if tool == "read_spec":
        return tools.read_spec(LOCAL, CanvasReadSpecInput(project_id=project_id, **arguments)), []
    if tool == "append_lesson":
        return canvas_specs.append_lesson(project_id, arguments["text"]), []
    if tool == "get_canvas":
        return canvas_view(project_id, arguments.get("node_ids"), arguments.get("include_versions", False),
                           arguments.get("limit", 50), arguments.get("cursor", 0)), []
    if tool == "list_recipes":
        tools.authorize(LOCAL, project_id, "canvas_read")
        fields = ("id", "name", "description", "node_count", "params")
        return {"recipes": [{key: row[key] for key in fields} for row in canvas_recipes.list_recipes()]}, []
    if tool == "apply_recipe":
        args = canvas_recipes.ApplyRecipeArguments.model_validate(arguments)
        ctx_rev, ctx_sid = _AGENT_EDIT_CONTEXT.get()
        effective_rev = last_read_revision if last_read_revision is not None else ctx_rev
        effective_sid = session_id or ctx_sid
        actor_client_id = f"agent:{effective_sid}" if effective_sid else "agent"

        def apply_saved_recipe(revision):
            return canvas_recipes.apply_recipe(
                project_id, **args.model_dump(), expected_revision=revision,
                actor_client_id=actor_client_id, actor_name="Agent", base_revision=effective_rev,
            )

        result = _with_fresh_revision(project_id, apply_saved_recipe, actor_client_id=actor_client_id)
        result.pop("document")
        return result, result["node_ids"]
    if tool == "list_templates":
        tools.authorize(LOCAL, project_id, "canvas_read")
        return {"templates": [{"id": row["id"], "name": row["name"], "node_count": row["node_count"],
                               "owner": "mine", "online": True} for row in canvas_templates.list_templates()]}, []
    if tool == "add_template":
        tools.authorize(LOCAL, project_id, "canvas_edit")
        center = CanvasPoint.model_validate(arguments["center"]) if "center" in arguments else None

        def insert(revision):
            try:
                gid, doc = canvas_templates.paste_template(project_id, arguments["template_id"], center, revision)
            except FileNotFoundError:
                raise CanvasToolError("INVALID_TARGET", "找不到模板或其媒体", 404) from None
            except RuntimeError as error:
                if not str(error).startswith("revision_conflict:"):
                    raise
                raise CanvasToolError("DOCUMENT_CONFLICT", "画布已更新", 409) from error
            members = next(n.data.member_node_ids for n in doc.nodes if n.id == gid)
            return {"group_id": gid, "node_ids": [gid, *members]}
        result = _with_fresh_revision(project_id, insert)
        return result, result["node_ids"]
    if tool == "list_models":
        payload = CanvasListModelsInput(project_id=project_id, mode=arguments.get("mode", "image"))
        tools.authorize(LOCAL, payload.project_id, "canvas_read")
        return {"models": scope.models(payload.mode)}, []
    if tool == "check_run":
        return tools.check_run(LOCAL, GetRunInput(project_id=project_id, run_id=arguments["run_id"])), []
    if tool == "get_run":
        payload = GetRunInput(project_id=project_id, run_id=arguments["run_id"])
        return tools.get_run(LOCAL, payload), []
    if tool == "read_media":
        payload = CanvasReadMediaInput(project_id=project_id, version_id=arguments["version_id"])
        result = tools.read_media(LOCAL, payload)
        result.pop("preview", None)  # 工具结果只收文本；图片由 vision 在调模型前附上
        if result.get("kind") == "image":
            result[vision.ATTACH_KEY] = [payload.version_id]
        return result, []
    if tool == "read_video_frames":
        payload = CanvasReadVideoFramesInput(project_id=project_id, **arguments)
        result = tools.read_video_frames(LOCAL, payload)
        # 联系表落临时文件（.runtime/agent-images/，与插件工具附图同一机制），调模型前再附上。
        ref = vision.store_preview(result.pop("preview"))
        if ref is None:
            raise CanvasToolError("CONTENT_TOO_LARGE", "联系表太大，减少帧数后重试", 413)
        result[vision.ATTACH_KEY] = [ref]
        return result, []
    if tool == "apply_changes":
        ctx_rev, ctx_sid = _AGENT_EDIT_CONTEXT.get()
        effective_rev = last_read_revision if last_read_revision is not None else ctx_rev
        effective_sid = session_id or ctx_sid
        raw_changes = arguments.get("changes") or []
        actor_client_id = f"agent:{effective_sid}" if effective_sid else "agent"

        def apply(revision: int) -> dict:
            # 新节点的位置不用模型给的，按「上一次出图右侧、不重叠」重新排（见 canvas_agent_layout）。
            document = read_canvas_document(project_id)
            changes = layout.with_auto_positions(
                document,
                _with_draft_aliases(raw_changes, scope), created_ids)
            payload = ApplyChangesInput(project_id=project_id, expected_revision=revision, changes=changes)
            result = tools.apply_changes(
                LOCAL, payload, actor_client_id=actor_client_id, actor_name="Agent",
                base_revision=effective_rev,
            )
            # A disconnected edge and a removed node cannot be looked up after the edit.
            edges = {edge.id: edge for edge in document.connections}
            titles = {node.id: node.title for node in document.nodes}
            for change in payload.changes:
                if change.op == "disconnect" and (edge := edges.get(change.connection_id)):
                    result.setdefault("disconnected_nodes", []).extend([edge.source_node_id, edge.target_node_id])
                if change.op == "remove_node":
                    result.setdefault("removed_nodes", {})[change.node_id] = titles.get(change.node_id)
            return result
        result = _with_fresh_revision(
            project_id, apply,
            target_node_ids=_target_node_ids(raw_changes),
            since_revision=effective_rev,
            actor_client_id=actor_client_id,
        )
        return result, list(result.get("node_ids") or [])
    if tool == "run_group":
        group_id = arguments["group_id"]
        run_id = "grun_" + submission_key[:24] if submission_key else None
        if run_id:
            try:
                run = group_runs._load(project_id, run_id)
            except FileNotFoundError:
                pass
            else:
                return _group_receipt(run), []
        plan, quote, _ = agent_group_quote(project_id, group_id)
        if not arguments.get("quote_id"):
            return {"quote_id": quote, **plan}, []
        if arguments["quote_id"] != quote:
            raise CanvasToolError("REVISION_CONFLICT", STALE_AGENT_DRAFT, 409)
        if plan["blocked"]:
            raise CanvasToolError("INVALID_PARAMETERS", plan["blocked"][0]["reason"], 422)
        if blocked_nodes.intersection(plan["order"]):
            raise CanvasToolError("RETRY_LIMIT", agent_output.RETRY_LIMIT, 422)
        for node_id in plan["order"]:
            _check_generation_allowed(project_id, node_id, scope)
        if tools.turn_stopped():
            raise CanvasToolError("TURN_STOPPED", tools.STOPPED_SUBMISSION, 409)
        try:
            run = group_runs.start(project_id, group_id, plan["order"], plan["total_cny"],
                                   confirmed_quote=quote, run_id=run_id, agent_quote=True, **({"jimeng_quotes": group_credits} if group_credits else {}))
        except RuntimeError as error:
            raise CanvasToolError("REVISION_CONFLICT", str(error), 409) from error
        return _group_receipt(run), []
    if tool == "run_generation":
        job_id = "canvas-agent-" + submission_key if submission_key else None
        if job_id:
            # Under the call lock, recover even a crash between the job transaction and receipt.
            from character_workflow.lib.canvas_runs import recover_canvas_transactions
            from character_workflow.lib.jobs import read_job
            recover_canvas_transactions(project_id)
            try:
                job = read_job(job_id)
            except FileNotFoundError:
                pass
            else:
                view = tools._job_view(job, agent=False)
                return {"revision": _current_revision(project_id), **view}, [view["result_node_id"]]
        if arguments["surface_node_id"] in blocked_nodes:
            raise CanvasToolError("RETRY_LIMIT", agent_output.RETRY_LIMIT, 422)
        expected = expected_drafts.get(arguments["surface_node_id"], "") if expected_drafts is not None else None
        _check_generation_allowed(project_id, arguments["surface_node_id"], scope,
                                  expected_draft=expected, count=_count(arguments))

        if tools.turn_stopped():
            raise CanvasToolError("TURN_STOPPED", tools.STOPPED_SUBMISSION, 409)
        result, job = tools.run(LOCAL, CurrentRevisionRunInput(
            project_id=project_id, surface_node_id=arguments["surface_node_id"],
            requested_count=arguments.get("count", 1)), **({"job_id": job_id} if job_id else {}),
            **({"expected_draft": expected} if expected is not None else {}),
            **({"check_price": check_price} if check_price else {}))
        _schedule_canvas_job(job.job_id)
        return result, [result["result_node_id"]] if result.get("result_node_id") else []
    if tool == "run_generations":
        items = _generation_items(arguments)
        indexes = {item["surface_node_id"]: index for index, item in enumerate(items)}

        def submit(item):
            key = f"{submission_key}-{indexes[item['surface_node_id']]}" if submission_key else ""
            return execute_tool(project_id, "run_generation", item, scope, submission_key=key,
                                expected_drafts=expected_drafts, check_price=check_price, blocked_nodes=blocked_nodes)

        return tools.submit_batch(items, submit,
                                  wait_tool="wait_for_runs", document_tool="get_canvas", rejected=rejected)
    if tool.startswith(PLUGIN_TOOL_PREFIX):
        return _execute_plugin_tool(project_id, tool, arguments)
    raise CanvasToolError("INVALID_TARGET", f"未知工具 {tool}", 422)


def generations_outcome(text: str) -> str | None:
    """run_generations 结果在面板上的一行说明；不是这个形状时返回 None。"""
    try:
        result = json.loads(text)
    except ValueError:
        return None
    if not isinstance(result, dict) or "items" not in result:
        return None
    parts = [f"{label} {result.get(key, 0)} 项"
             for key, label in (("submitted", "已提交"), ("rejected", "已拒绝"), ("failed", "失败"))
             if result.get(key)]
    return "，".join(parts) or "没有执行任何项"


def canvas_view(project_id: str, node_ids: list[str] | None, include_versions: bool = False,
                limit: int = 50, cursor: int = 0) -> dict:
    """Bound each built-in tool result. MCP keeps its complete document contract."""
    view = tools.get_document(LOCAL, CanvasGetDocumentInput(project_id=project_id, include_versions=include_versions),
                              node_ids=node_ids)
    if include_versions:
        pool = view.pop("media_versions")
        if type(limit) is not int or not 1 <= limit <= 100 or type(cursor) is not int or not 0 <= cursor <= len(pool):
            raise CanvasToolError("INVALID_PARAMETERS", "版本分页参数无效", 422)
        page = pool[cursor:cursor + limit]
        def page_fields():
            end = cursor + len(page)
            return {"media_versions": page, "next_cursor": end if end < len(pool) else None}
        metadata = {"revision": view["revision"]}
        if cursor == 0:
            combined = {**view, **page_fields()}
            if len(json.dumps(combined, ensure_ascii=False)) <= TOOL_OUTPUT_LIMIT:
                return combined
            # Nodes or edges alone can exceed the limit on the first page.
            metadata.update(project_id=project_id, hint="本页只列媒体版本。用 next_cursor 续读；要读节点请用 node_ids。")
        while len(json.dumps({**metadata, **page_fields()}, ensure_ascii=False)) > TOOL_OUTPUT_LIMIT:
            if len(page) <= 1:
                raise CanvasToolError("CONTENT_TOO_LARGE", "单条版本元数据超过读取上限", 413)
            page.pop()
        return {**metadata, **page_fields()}
    if len(json.dumps(view, ensure_ascii=False)) <= TOOL_OUTPUT_LIMIT:
        return view
    group_of = {member: node["id"] for node in view["nodes"] for member in node.get("member_node_ids", [])}
    rows = [[node["id"], node["type"], node["title"],
             node["version_id"] is not None if "version_id" in node else None,
             node["draft"] is not None if "draft" in node else None,
             group_of.get(node["id"])] for node in view["nodes"]]
    overview = {"project_id": view["project_id"], "revision": view["revision"], "overview": True,
                "hint": "画布较大，这是概览：省略了版本 ID、文本正文、生成配置、位置和连线 ID。"
                        "has_content 为 false 才表示节点没有内容（分组为 null）；要引用或修改节点前，"
                        "先用 get_canvas 的 node_ids 读取这些节点的完整信息。",
                "node_columns": ["id", "type", "title", "has_content", "has_draft", "group"],
                "nodes": rows,
                "connections": [[edge["source_node_id"], edge["target_node_id"], edge["slot"]]
                                for edge in view["connections"]]}
    overview.update({k: view[k] for k in ("other_versions", "versions_hint") if k in view})
    # 仍超限时只列最新的节点，并明说省略了多少，避免模型把没列出的节点当成不存在。
    while len(json.dumps(overview, ensure_ascii=False)) > TOOL_OUTPUT_LIMIT and overview["nodes"]:
        keep = len(overview["nodes"]) * 3 // 4
        overview["nodes"] = overview["nodes"][-keep:] if keep else []
        overview["omitted_nodes"] = len(rows) - len(overview["nodes"])
    while len(json.dumps(overview, ensure_ascii=False)) > TOOL_OUTPUT_LIMIT and overview["connections"]:
        keep = len(overview["connections"]) * 3 // 4
        overview["connections"] = overview["connections"][:keep]
        overview["omitted_connections"] = len(view["connections"]) - keep
    return overview


def _group_receipt(run):
    return {"group_run_id": run["run_id"], "order": run["order"], "status": "running",
            "submitted_estimate_cny": run["estimate_cny"], **({"unpriced": run["unpriced"]} if run.get("unpriced") else {})}


def _turn_index(history) -> int:
    return sum(1 for item in history if agent_context.is_user_turn(item))


def _receipt_path(project_id, session_id, call_id, turn=0):
    """生成类调用的回执：按会话放在项目目录里，删会话一起进回收站，不进项目导出包。"""
    digest = agent_output.canvas_submission_key(project_id, session_id, turn, call_id)
    return canvas_agent_submissions_dir(project_id, session_id) / f"{digest}.json"


def _read_receipt(path):
    try:
        return json.loads(read_text_with_retry(path))
    except FileNotFoundError:
        return None


def _submitted_by_key(project_id, digest):
    """按回执摘要找已建的生成：任务 ID 与分组运行 ID 都由摘要确定（见 execute_tool）。"""
    from character_workflow.lib.jobs import list_jobs
    prefix = f"canvas-agent-{digest}"
    runs, groups = {}, {}
    try:
        for job in list_jobs():
            if job.canvas_run and (job.job_id == prefix or job.job_id.startswith(prefix + "-")):
                runs[job.canvas_run.run_id] = tools._job_view(job, agent=False).get("result_node_id")
    except (OSError, ValueError):
        pass
    try:
        run = group_runs._load(project_id, "grun_" + digest[:24])
    except (OSError, KeyError, ValueError):
        pass
    else:
        groups[run["run_id"]] = run.get("group_id")
    return runs, groups


_AGENT_EDIT_CONTEXT: ContextVar[tuple[int | None, str]] = ContextVar(
    "cobrush_agent_edit_context", default=(None, ""),
)


def run_canvas_call(project_id, session_id, call_id, name, args, scope, created, rejected, prices,
                    turn=0, expected_drafts=None, spend=None, skill_catalog=None, submissions=None, credit_quotes=None,
                    last_read_revision=None):
    if name in SKILL_TOOLS:
        if skill_catalog is None and session_id:
            skill_catalog = session_skill_catalog(project_id, session_id)
        return run_tool_safely(project_id, name, args, skill_catalog=skill_catalog)

    def execute(rejected, key="", saved=None, persist=None, blocked=frozenset()):
        if paid and tools.turn_stopped() and not saved and not key:
            return tools.STOPPED_SUBMISSION, []
        check_price = None
        if spend is not None and prices and name in cost.GENERATION_TOOLS:
            items = _generation_items(args) if name == "run_generations" else [args]
            selected = {item["surface_node_id"]: i for i, item in enumerate(items)
                        if i not in rejected and item["surface_node_id"] not in blocked}
            priced_on_card = {i for i in selected.values() if prices[i] is not None}
            card = sum(prices[i] for i in priced_on_card)
            if len(selected) > 1:
                document = read_canvas_document(project_id)
                nodes = {node.id: node for node in document.nodes}
            for nid, i in selected.items():
                if saved is not None and nid in saved:
                    prices[i] = saved[nid]  # May already have a Job from an interrupted submission.
                elif len(selected) > 1:
                    prices[i] = _node_estimate(project_id, document, nodes.get(nid), _count(items[i]))

            def reserve():
                if any(prices[i] is None for i in priced_on_card):
                    raise ValueError("执行时已无法报价，请重新调用生成并确认")
                spend.check_execution(call_id, card, sum(prices[i] or 0 for i in selected.values()))

            if len(selected) > 1 and not saved:
                try:
                    reserve()
                except ValueError as error:
                    return f"参数错误：{error}", []

            def check_price(nid, prepared):
                if credit_quotes and nid in credit_quotes:
                    prepared.job_params.jimeng_quote_id = credit_quotes[nid]
                prices[selected[nid]] = cost.prepared_estimate(prepared)
                reserve()
                if persist:
                    persist(nid, prices[selected[nid]])

        token = _AGENT_EDIT_CONTEXT.set((last_read_revision, session_id or ""))
        try:
            text, nodes = run_tool_safely(
                project_id, name, args, scope, created, rejected, key, expected_drafts,
                check_price, None, blocked,
                **({"group_credits": credit_quotes} if name == "run_group" and credit_quotes else {}),
            )
        finally:
            _AGENT_EDIT_CONTEXT.reset(token)
        return cost.with_submitted_estimate(text, prices) if prices else text, nodes

    paid = name in cost.GENERATION_TOOLS or (name == "run_group" and args.get("quote_id"))

    def limited_execute(*receipt_args, recovering=False):
        if not paid or submissions is None:
            return execute(rejected, *receipt_args)
        with submissions.lock:
            if tools.turn_stopped() and not recovering:
                return tools.STOPPED_SUBMISSION, []
            blocked = submissions.blocked()
            if name == "run_group" and submissions.repair.active and not submissions.repair.duplicates(name, args):
                protected = submissions.repair.protected_nodes()
                if protected:
                    blocked.update(protected)
                    try:
                        plan, _, _ = agent_group_quote(project_id, args["group_id"])
                    except (KeyError, ValueError, OSError):
                        pass  # Normal execution supplies the tool's validation error.
                    else:
                        overlap = {node: protected[node] for node in plan["order"] if node in protected}
                        if overlap:
                            return json.dumps({"reused": True, "note": agent_output.REUSED,
                                               "receipts": overlap, "group_started": False,
                                               "remaining": [n for n in plan["order"] if n not in overlap]},
                                              ensure_ascii=False), []
            text, nodes = submissions.repair.submit(
                name, args, rejected, lambda excluded: execute(excluded, *receipt_args, blocked=blocked))
            submissions.record(call_id, name, args, text)
            return text, nodes

    if not paid or not session_id or not call_id:
        return limited_execute()
    path = _receipt_path(project_id, session_id, call_id, turn)
    with file_lock(path.with_suffix(".lock")):
        receipt = _read_receipt(path)
        if receipt is not None and "output" in receipt:
            if receipt.get("prices"):
                prices[:] = receipt["prices"]
            if submissions is not None:
                with submissions.lock:
                    submissions.record(call_id, name, args, receipt["output"])
            return receipt["output"], receipt["created"]
        # 先登记「已开始」（连同用户在确认卡上拒绝的项）：执行到一半进程退出，恢复时按摘要找回
        # 已建的任务；再执行一次时任务 ID 不变，已建的直接复用，拒绝过的项仍不提交。
        if receipt is not None:
            rejected = rejected | frozenset(receipt.get("rejected") or ())
            prices[:] = receipt.get("card_prices", prices)
            expected_drafts = receipt.get("digests", expected_drafts)
        started = {"call_id": call_id, "turn": turn, "tool": name, "rejected": sorted(rejected),
                   "card_prices": list(prices), "digests": expected_drafts}
        saved = started["execution_prices"] = (receipt or {}).get("execution_prices", {})
        atomic_write_json(path, started)
        def persist(nid, price):
            saved[nid] = price
            atomic_write_json(path, started)
        text, nodes = limited_execute(path.stem, saved, persist, recovering=receipt is not None)
        atomic_write_json(path, {**started, "output": text, "created": nodes, "prices": prices})
        return text, nodes


def run_tool_safely(project_id: str, tool: str, arguments: dict, scope: ModelScope = ALL_MODELS,
                    created_ids: frozenset[str] = frozenset(),
                    rejected: frozenset[int] = frozenset(), submission_key: str = "",
                    expected_drafts=None, check_price=None, skill_catalog=None,
                    blocked_nodes=frozenset(), group_credits=None) -> tuple[str, list[str]]:
    """Tool output text for the model; errors become text the model can react to."""
    try:
        result, created = execute_tool(project_id, tool, arguments, scope, created_ids, rejected, submission_key,
                                      expected_drafts, check_price, skill_catalog, blocked_nodes,
                                      **({"group_credits": group_credits} if group_credits else {}))
    except CanvasToolError as error:
        return f"错误（{error.code}）：{error.message}", []
    except (KeyError, TypeError, ValueError) as error:
        return f"参数错误：{error}", []
    except Exception as error:  # noqa: BLE001 — 穿出去会让 Auto 整轮失败、确认路径返回 500 后被重复执行
        logger.exception("canvas agent tool %s failed unexpectedly", tool)
        return redact(UNEXPECTED_ERROR.format(kind=type(error).__name__)), []
    text = json.dumps(result, ensure_ascii=False)
    if (tool not in {"read_spec", "load_skill"} and len(text) > TOOL_OUTPUT_LIMIT
            and not (tool == "read_media" and result.get("kind") == "text")):
        text = text[:TOOL_OUTPUT_LIMIT] + "…（已截断）"
    return text, created


# 工具执行中出现未预期的异常：操作可能已部分生效（任务已建、改动已提交、外部脚本已跑），不能重跑。
# 只写异常类型名，不带异常原文（可能含本机路径或密钥）；完整堆栈在日志里。
UNEXPECTED_ERROR = ("错误（UNEXPECTED）：执行时出现未预期错误（{kind}），这个操作可能已经部分生效。"
                    "先用 get_canvas / get_run 查看现状，再告诉用户；不要重试。")
UNEXPECTED_LABEL = "执行出错，可能已部分生效，请查看画布"
INTERRUPTED_OUTPUT = ("服务中断，这个操作已中断、结果未知，可能已经部分生效。"
                      "先用 get_canvas / get_run 查看现状，再告诉用户；不要重试。")


def is_tool_error(text: str) -> bool:
    return text == tools.STOPPED_SUBMISSION or text.startswith(("错误", "参数错误"))


def tool_error_label(text: str) -> str:
    """面板上的一行说明；完整的校验信息只给模型看（它要靠这个改参数）。"""
    if cost.RECONFIRM_PRICE in text:
        return cost.RECONFIRM_PRICE
    if text.startswith("参数错误"):
        return "参数不合规，已退回模型修正"
    if text.startswith("错误（UNEXPECTED）"):
        return UNEXPECTED_LABEL
    return text.splitlines()[0][:200]


# ── 工具定义（给模型看的 schema）─────────────────────────────────────────────────

TOOL_SPECS: dict[str, tuple[str, dict]] = {
    "request_path": ("申请本机绝对路径的读写权限。聊天中的口头同意不构成授权，必须等待用户在前端审批卡片手动批准。",
                     RequestPathInput.model_json_schema()),
    "request_host": ("申请访问一个确切域名。聊天中的口头同意不构成授权，必须等待用户在前端审批卡片手动批准。",
                     RequestHostInput.model_json_schema()),
    "ask_user_choice": ("发出主体选项并结束本轮。recommended 从 0 起。", agent_output.CHOICE_SCHEMA),
    "search_library": ("搜索本项目参考库中已定稿的图片，返回资产 ID、标题、类别和尺寸，并附编号联系表，用 read_media 细看单张。",
                       {"type": "object", "properties": {
                           "category": {"type": "string"},
                           "limit": {"type": "integer", "minimum": 1, "maximum": 12}}}),
    "search_team": ("搜索本画布挂载的团队库里的图片，按类别或标题关键词，返回资产 ID（team:…）、标题、类别、"
                    "标签、作者和团队库名，并附编号联系表，用 read_media 细看单张。合并两库结果优先选 3–5 张同类、0–2 张相关类，总数不超过模型参考图上限。无匹配时说明并按规范继续。",
                    {"type": "object", "properties": {
                        "query": {"type": "string", "maxLength": 60},
                        "category": {"type": "string"},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 12}}}),
    "read_spec": ("读取类别规范全文：项目规范与本画布团队库的同名类别规范，冲突以项目为准；不存在返回空文本。出图前先读类别规范，同时用 search_library 和 search_team 搜素材，按需再搜相关类别。",
                  {"type": "object", "required": ["category"],
                   "properties": {"category": {"type": "string"}}}),
    "append_lesson": ("用户纠正规律性问题时记录一条待审项目经验，用户采纳后才生效。",
                      {"type": "object", "required": ["text"],
                       "properties": {"text": {"type": "string", "minLength": 1, "maxLength": 300}}}),
    "get_canvas": ("节点 id、版本 id 以读到的为准。读取当前画布：节点、文本、生成配置、连线、媒体版本。不传 node_ids 读整张画布"
                   "（画布较大时返回概览）；默认只列当前媒体版本，include_versions 为 true 时分页列全局版本池，limit 默认 50，next_cursor 非空时用 cursor 续页。node_ids 只能填画布上已有节点的 id，用来读概览里的具体节点。",
                   {"type": "object", "properties": {
                       "include_versions": {"type": "boolean"},
                       "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                       "cursor": {"type": "integer", "minimum": 0},
                       "node_ids": {"type": "array", "items": {"type": "string"},
                                    "minItems": 1, "maxItems": 20}}}),
    "list_models": ("列出可用于生成配置的图片 / 视频模型（alias + model + 参数能力）。两字段取自同一行，优先 alias 为 null 的自动路由。列表为空时提示用户到「模型偏好」选择模型，停止创建生成节点。",
                    {"type": "object", "properties": {
                        "mode": {"type": "string", "enum": ["image", "video"]}}}),
    "apply_changes": (
        "在当前画布上批量改动：add_text / add_media_node / add_asset_node / add_surface / set_text / set_draft / "
        "connect / disconnect / move / remove_node。整批原子提交。同一次调用 add_surface 指定 node_id，后续 set_draft / connect 引用这个 id，不能用标题。新节点 position 填 {x: 0, y: 0}，系统排位。尺寸选固定像素 size 或 ratio（可带 resolution），二选一。已有图直接连线，不复制。多个已有角色或元素都连上，总数不超过 reference_limits.image。库中参考逐个 add_asset_node（team:… 可直接用），复用已有节点和冻结版本，每张都要有可见节点和 input 连线。对比节点只接 before / after 两槽，默认依次填充，指定已占槽会替换。", {}),
    "list_templates": ("列出模板的编号、名称、归属、节点数与在线状态。", {"type": "object", "properties": {}}),
    "list_recipes": ("列出本机画布配方及其参数。", {"type": "object", "properties": {}}),
    "apply_recipe": ("按参数在画布上新建配方节点与连线。可指定中心坐标。", {}),
    "add_template": ("将模板作为新组加入当前画布，返回 group_id。可指定中心坐标，默认放在已有节点右侧。",
                     {"type": "object", "required": ["template_id"], "properties": {
                         "template_id": {"type": "string", "pattern": canvas_templates.TEMPLATE_ID},
                         "center": CanvasPoint.model_json_schema()}}),
    "run_group": ("整体执行分组：先传 group_id 取顺序、估价、quote_id。"
                  "执行时传回两个 ID，遵循权限与金额确认。",
                  {"type": "object", "required": ["group_id"], "properties": {
                      "group_id": {"type": "string"}, "quote_id": {"type": "string"}}}),
    "run_generation": ("在已写好生成配置的图片 / 视频节点上发起生成（付费）。",
                       {"type": "object", "required": ["surface_node_id"], "properties": {
                           "surface_node_id": {"type": "string"},
                           "count": {"type": "integer", "minimum": 1, "maximum": 4}}}),
    "run_generations": ("逐节点付费生成。同节点多张用 count。各项独立返回 submitted / rejected / failed；部分成功保留，不自动重试。",
                        {"type": "object", "required": ["items"], "properties": {
                            "items": {"type": "array", "minItems": 1, "maxItems": 20, "items": {
                                "type": "object", "required": ["surface_node_id"], "properties": {
                                    "surface_node_id": {"type": "string"},
                                    "count": {"type": "integer", "minimum": 1, "maximum": 4}}}}}}),
    "get_run": ("查询一次生成的状态与产物版本。",
                {"type": "object", "required": ["run_id"],
                 "properties": {"run_id": {"type": "string"}}}),
    "read_media": ("按版本 ID 读取文本正文，或查看媒体元数据及可用预览。",
                   {"type": "object", "required": ["version_id"],
                    "properties": {"version_id": {"type": "string"}}}),
    "check_run": ("核对一次生成的结果：每个成功的候选给出尺寸 / 比例、视频时长是否符合配置，"
                  "有没有透明通道与格式（ok=null 只报事实）。只读。",
                  {"type": "object", "required": ["run_id"],
                   "properties": {"run_id": {"type": "string"}}}),
    "read_video_frames": ("看一个视频版本的画面：等间隔取 count 帧（1–12，默认 6，最多 4×3 联系表）拼成一张带时间码的"
                          "联系表附给你；可用 start_ms / end_ms 限定时间范围。只读。",
                          {"type": "object", "required": ["version_id"], "properties": {
                              "version_id": {"type": "string"},
                              "count": {"type": "integer", "minimum": 1, "maximum": 9},
                              "start_ms": {"type": "integer", "minimum": 0},
                              "end_ms": {"type": "integer", "minimum": 1}}}),
    "wait_for_run": ("等一次生成跑完（最多约 4 分钟），返回状态与产物版本；成功的图片会附给你看。",
                     {"type": "object", "required": ["run_id"],
                      "properties": {"run_id": {"type": "string"}}}),
    "wait_for_runs": ("一起等多个生成跑完（1–20 个 run_id，最多约 4 分钟），逐项返回状态、产物版本、checks "
                      "与失败原因。附图最多 4 张：总数不超过 4 张时全附，否则每个 run 只附第一张。只读。",
                      {"type": "object", "required": ["run_ids"], "properties": {
                          "run_ids": {"type": "array", "minItems": 1, "maxItems": 20,
                                      "items": {"type": "string"}}}}),
    "update_plan": ("三步以上的任务开工时列计划，每完成一步整份更新。写下或更新这次任务的待办清单，面板顶部显示给用户：最多 12 条，每条 title + status"
                    "（pending / in_progress / completed），每次整份替换。不改画布，不需要确认。",
                    {"type": "object", "required": ["items"], "properties": {
                        "items": {"type": "array", "maxItems": 12, "items": {
                            "type": "object", "required": ["title", "status"], "properties": {
                                "title": {"type": "string", "minLength": 1, "maxLength": 80},
                                "status": {"type": "string",
                                           "enum": ["pending", "in_progress", "completed"]}}}}}}),
    "list_skills": ("列技能及描述，续传 next_cursor。",
                    {"type": "object", "properties": {"cursor": {"type": "string"}}}),
    "load_skill": ("读取技能正文。",
                   {"type": "object", "required": ["names"], "properties": {
                       "names": {"type": "array", "minItems": 1, "maxItems": 3,
                                 "items": {"type": "string"}}}}),
    "read_skill_file": ("按资源清单读取文本或图片。",
                        {"type": "object", "required": ["name", "path"],
                         "properties": {"name": {"type": "string"},
                                        "path": {"type": "string"}}}),
}


def _inline_refs(schema: dict) -> dict:
    """展开 $ref / $defs、去掉 discriminator：聚合商把工具转给 Claude 等模型时常丢掉 $defs，
    模型看不到真实结构就自己编字段（实测 Tuzi 的 Claude 把 op 写成 action）。"""
    defs = schema.get("$defs", {})

    def walk(value):
        if isinstance(value, dict):
            if "$ref" in value:
                return walk(defs[value["$ref"].rsplit("/", 1)[-1]])
            return {key: walk(item) for key, item in value.items()
                    if key not in {"$defs", "discriminator"}}
        if isinstance(value, list):
            return [walk(item) for item in value]
        return value

    return walk(schema)


def _params_schema(name: str, base: dict) -> dict:
    if name == "apply_recipe":
        return _inline_refs(canvas_recipes.ApplyRecipeArguments.model_json_schema())
    if name != "apply_changes":
        return base
    from pydantic import TypeAdapter
    changes = _inline_refs(TypeAdapter(list[CanvasChange]).json_schema())
    return {"type": "object", "required": ["changes"], "properties": {"changes": changes}}


def arguments_valid(project_id: str, tool: str, arguments: dict) -> bool:
    """写操作的参数先按真实入参模型校验：不合格的调用不打扰用户，直接把校验错误回给模型去改。"""
    from pydantic import ValidationError
    try:
        if tool == "apply_recipe":
            canvas_recipes.ApplyRecipeArguments.model_validate(arguments)
        if tool == "add_template":
            if not re.fullmatch(canvas_templates.TEMPLATE_ID, arguments.get("template_id", "")):
                return False
            if "center" in arguments:
                CanvasPoint.model_validate(arguments["center"])
        if tool == "append_lesson":
            canvas_specs.validate_lesson(arguments.get("text"))
        if tool == "apply_changes":
            ApplyChangesInput(project_id=project_id, expected_revision=0,
                              changes=arguments.get("changes") or [])
        elif tool == "run_generation":
            CurrentRevisionRunInput(
                project_id=project_id, surface_node_id=arguments.get("surface_node_id", ""),
                requested_count=arguments.get("count", 1))
        elif tool == "run_generations":
            items = arguments.get("items")
            if not isinstance(items, list) or not 1 <= len(items) <= MAX_BATCH_GENERATIONS:
                return False
            for item in items:
                CurrentRevisionRunInput(
                    project_id=project_id, surface_node_id=item.get("surface_node_id", ""),
                    requested_count=item.get("count", 1))
            if tools.repeated_nodes(_generation_items(arguments)):
                return False
    except (ValidationError, TypeError, ValueError, AttributeError):
        return False
    return True


async def _wait_for_run(project_id: str, run_id: str) -> str:
    """轮询期间不占线程：每次查询进线程池，等待用 asyncio.sleep。"""
    try:
        result = await tools.wait_for_run(LOCAL, GetRunInput(project_id=project_id, run_id=run_id))
        if result["status"] in vision.TERMINAL_STATUSES:
            result = await asyncio.to_thread(_with_run_checks, project_id, run_id, result)
    except CanvasToolError as error:
        return f"错误（{error.code}）：{error.message}"
    return json.dumps(result, ensure_ascii=False)


async def _wait_for_runs(project_id: str, run_ids: list) -> str:
    """多个 run 一起等；每个 run 跑完附上 checks，附图按 vision.pick_attachments 挑。"""
    wanted = list(dict.fromkeys(str(run_id) for run_id in run_ids or []))
    if not 1 <= len(wanted) <= MAX_BATCH_GENERATIONS:
        return f"错误（INVALID_PARAMETERS）：run_ids 需为 1–{MAX_BATCH_GENERATIONS} 个"
    views = await vision.wait_for_runs(
        {run_id: (lambda run_id=run_id: _lookup_run(project_id, run_id)) for run_id in wanted})
    result = await asyncio.to_thread(_runs_result, project_id, views)
    return json.dumps(result, ensure_ascii=False)


def _update_plan(turn: TurnContext, arguments: dict) -> str:
    from pydantic import ValidationError

    from character_workflow.lib import canvas_agent_plans as plans
    try:
        plan = plans.write_plan(turn.project_id, turn.session_id, arguments.get("items"))
    except ValidationError as error:
        return f"参数错误：{error}"
    if turn.notify is not None:
        turn.notify("canvas-agent", {"project_id": turn.project_id, "session_id": turn.session_id,
                                     "kind": "plan"})
    done = sum(1 for item in plan.items if item.status == "completed")
    return json.dumps({"ok": True, "items": len(plan.items), "completed": done}, ensure_ascii=False)


def _lookup_run(project_id: str, run_id: str) -> dict:
    try:
        return tools.get_run(LOCAL, GetRunInput(project_id=project_id, run_id=run_id))
    except CanvasToolError as error:
        return {"run_id": run_id, "lookup_error": f"{error.code}：{error.message}"}


def _runs_result(project_id: str, views: dict[str, dict]) -> dict:
    runs: list[dict] = []
    media: dict[str, list[str]] = {}
    for run_id, view in views.items():
        if view.get("status") in vision.TERMINAL_STATUSES:
            # 联系表只给可能附得上的 run 做：附图最多 4 个 run。
            view = _with_run_checks(project_id, run_id, view,
                                    sheet=len(media) < vision.MAX_ATTACH_IMAGES)
            refs = tools.image_versions(project_id, vision.succeeded_version_ids(view)) + view.pop(vision.ATTACH_KEY, [])
            if refs:
                media[run_id] = refs
        runs.append({"run_id": run_id, **view})
    attached, skipped = vision.pick_attachments(media)
    statuses = [run.get("status") or "lookup_error" for run in runs]
    result: dict = {"runs": runs, "counts": {status: statuses.count(status)
                                              for status in dict.fromkeys(statuses)}}
    if attached:
        result[vision.ATTACH_KEY] = attached
    if sum(len(refs) for refs in media.values()) > len(attached):
        note = f"附图最多 {vision.MAX_ATTACH_IMAGES} 张，每个 run 只附了第一张"
        if skipped:
            note += f"，这些 run 没有附图：{', '.join(skipped)}"
        result["note"] = note + "；要看其余结果用 read_media。"
    return result


def _with_run_checks(project_id: str, run_id: str, result: dict, sheet: bool = True) -> dict:
    result, video = tools.with_run_checks(LOCAL, GetRunInput(project_id=project_id, run_id=run_id),
                                         result, sheet=sheet)
    return _attach_video_preview(result, video)


def _attach_video_preview(result, video):
    if video and (ref := vision.store_preview(video["preview"])):
        result[vision.ATTACH_KEY] = [*result.get(vision.ATTACH_KEY, []), ref]
    return result


async def read_session_preview(ref, turn, read_session):
    if ref not in turn.preview_refs:
        session = await asyncio.to_thread(read_session)
        if not any(ref in vision.attached_ids(item) for item in session.history):
            return "参数错误：预览不属于当前会话"
    pinned = turn.media.pinned if turn.media else {}
    url = pinned[ref] if ref in pinned else await asyncio.to_thread(vision.preview_data_url, ref)
    if not url:
        return "参数错误：预览已过期"
    return json.dumps({vision.ATTACH_KEY: [ref]})


def build_tools(skill_catalog=None) -> list:
    from agents import FunctionTool

    if skill_catalog is None:
        skill_catalog = SkillCatalog.capture()

    def make(name: str, description: str, schema: dict) -> FunctionTool:
        quotes = {}

        async def invoke(ctx, raw: str) -> str:
            turn: TurnContext = ctx.context
            call_id = getattr(ctx, "tool_call_id", None)
            if call_id:
                turn.started_calls.add(call_id)
            arguments = json.loads(raw or "{}")
            if name == "ask_user_choice":
                return agent_output.ask_choice(turn, arguments)
            if turn.choices and (name in cost.GENERATION_TOOLS or name == "run_group"):
                return agent_output.CHOICE_BLOCK
            if name in {"wait_for_run", "wait_for_runs"}:
                with agent_waits.tool(turn.waits, call_id):
                    try:
                        if name == "wait_for_run":
                            return await _wait_for_run(turn.project_id, str(arguments.get("run_id", "")))
                        run_ids = arguments.get("run_ids")
                        return await _wait_for_runs(turn.project_id, run_ids if isinstance(run_ids, list) else [])
                    except agent_waits.WaitDetached as detached:
                        return json.dumps(detached.receipt, ensure_ascii=False)
            if name == "read_media" and str(arguments.get("version_id", "")).startswith(vision.PREVIEW_PREFIX):
                return await read_session_preview(
                    arguments["version_id"], turn, lambda: read_canvas_agent_session(turn.project_id, turn.session_id))
            if name == "update_plan":
                return await asyncio.to_thread(_update_plan, turn, arguments)
            tools.TURN_STOP.set(turn.stop)
            quote = quotes.pop(call_id, {})
            prices = [row["estimate_cny"] for row in quote.get("rows", [])]
            text, created = await asyncio.to_thread(
                run_canvas_call, turn.project_id, turn.session_id, call_id, name, arguments,
                turn.scope, frozenset(turn.created_node_ids), frozenset(), prices,
                turn.turn, quote.get("digests", {}) if name in cost.GENERATION_TOOLS else None,
                turn.spend, skill_catalog, turn.submissions, None, turn.last_read_revision)
            if name in {"get_canvas", "apply_changes", "apply_recipe"}:
                try:
                    parsed = json.loads(text)
                    if isinstance(parsed, dict) and isinstance(parsed.get("revision"), int):
                        turn.last_read_revision = parsed["revision"]
                except ValueError:
                    pass
            if name in cost.GENERATION_TOOLS:
                turn.spend.finish(call_id, text)
            elif name == "run_group" and arguments.get("quote_id"):
                turn.spend.finish(ctx.tool_call_id, text)
            turn.created_node_ids.update(created)
            return text

        async def tracked_invoke(ctx, raw):
            if name in READ_TOOLS or name in read_only_plugin_tools:
                text = await invoke(ctx, raw)
            else:
                text = await ctx.context.write(ctx.tool_call_id, invoke(ctx, raw))
            refs = vision.attached_ids({"type": "function_call_output", "output": text})
            ctx.context.preview_refs.update(ref for ref in refs if ref.startswith(vision.PREVIEW_PREFIX))
            return text

        async def approval(ctx, arguments: dict, call_id: str) -> bool:
            turn: TurnContext = ctx.context
            if turn.choices and (name in cost.GENERATION_TOOLS or name == "run_group"):
                return False  # A valid choice closes this response before another approval.
            if (turn.session_id and (name in cost.GENERATION_TOOLS or name == "run_group")
                    and _receipt_path(turn.project_id, turn.session_id, call_id, turn.turn).is_file()):
                return False
            if not arguments_valid(turn.project_id, name, arguments):
                return False  # 执行时会因校验失败直接返回错误，没有任何副作用
            if name == "run_group" and not arguments.get("quote_id"):
                return False  # 首次只取报价
            duplicates = {}
            if turn.submissions.repair.active and (name in cost.GENERATION_TOOLS or name == "run_group"):
                duplicates = await asyncio.to_thread(turn.submissions.repair.duplicates, name, arguments)
            if duplicates and len(duplicates) == len(arguments.get("items", [arguments])):
                return False
            if name in cost.GENERATION_TOOLS or name == "run_group":
                blocked = await asyncio.to_thread(turn.submissions.blocked_before_approval)
                if name == "run_group" and turn.submissions.repair.active:
                    blocked.update(await asyncio.to_thread(turn.submissions.repair.protected_nodes))
                if blocked and name == "run_group":
                    try:
                        plan, _, _ = await asyncio.to_thread(agent_group_quote, turn.project_id, arguments["group_id"])
                    except (KeyError, FileNotFoundError):
                        pass
                    else:
                        if blocked.intersection(plan["order"]):
                            return False
                elif blocked:
                    items = _generation_items(arguments) if name == "run_generations" else [arguments]
                    if items and all(item.get("surface_node_id") in blocked for item in items):
                        return False
            review = await asyncio.to_thread(needs_confirmation, name, turn.permission_mode)
            if _has_destructive_change(name, arguments):
                return True
            if name == "run_group":
                try:
                    group_id = arguments["group_id"]
                    plan, quote, _ = await asyncio.to_thread(agent_group_quote, turn.project_id, group_id)
                except (KeyError, FileNotFoundError):
                    return True
                if arguments["quote_id"] != quote:
                    return True
                if plan["blocked"]:
                    return False
                if review or plan["unpriced"] or any(step.get("jimeng_cli") for step in plan["steps"]):
                    return True
                prices = [plan["total_cny"]]
            elif review:
                return True
            elif name in cost.GENERATION_TOOLS:
                quote = await asyncio.to_thread(generation_quote, turn.project_id, arguments)
                if any(row.get("jimeng") for i, row in enumerate(quote["rows"]) if i not in duplicates):
                    return True
                quotes[call_id] = quote
                prices = [row["estimate_cny"] for i, row in enumerate(quote["rows"]) if i not in duplicates]
            else:
                return False
            return turn.spend.requires_approval(call_id, prices)

        # 只读工具直接给 False：部分模型（Tuzi 的 Claude）对无参工具传空字符串参数，SDK 判为
        # 「参数无法解析」后会无视回调、一律要求人工确认，读画布也弹确认卡。
        return FunctionTool(name=name, description=description, params_json_schema=schema,
                            on_invoke_tool=tracked_invoke, strict_json_schema=False,
                            needs_approval=False if name in READ_TOOLS or name in read_only_plugin_tools
                            else approval)

    # 每次组装 Agent 时读一遍已启用的插件：启停在下一轮对话生效。
    contributed = plugin_tools()
    read_only_plugin_tools = {name for name, spec in contributed.items() if spec["read_only"]}
    return [make(name, desc, skill_catalog.schema(name, _params_schema(name, schema)))
            for name, (desc, schema) in TOOL_SPECS.items()
            if skill_catalog.descriptions or name not in {"load_skill", "read_skill_file"}] + [
        make(name, spec["description"], spec["parameters"]) for name, spec in contributed.items()]


# ── 历史 ↔ 模型输入 ──────────────────────────────────────────────────────────────

def _media_data_url(project_id: str, version_id: str) -> str | None:
    from character_workflow.lib.canvas_agent_library import ASSET_IMAGE_PREFIX, TEAM_ASSET_PREFIX, reference_preview
    if version_id.startswith(vision.PREVIEW_PREFIX):
        return vision.preview_data_url(version_id)
    if version_id.startswith((ASSET_IMAGE_PREFIX, TEAM_ASSET_PREFIX)):
        return reference_preview(project_id, version_id)
    try:
        media = tools.read_media(LOCAL, CanvasReadMediaInput(project_id=project_id,
                                                             version_id=version_id))
    except CanvasToolError:
        return None
    preview = media.get("preview")
    return f"data:{preview['mime_type']};base64,{preview['data_base64']}" if preview else None


def _jsonable(items: list) -> list[dict]:
    return json.loads(json.dumps(items, ensure_ascii=False, default=str))


def user_item(project_id: str, text: str, node_ids: list[str]) -> tuple[dict, list[dict]]:
    """User message item plus display references for the nodes the user attached."""
    document = read_canvas_document(project_id)
    by_id = {node.id: node for node in document.nodes}
    content: list[dict] = [{"type": "input_text", "text": text}]
    references: list[dict] = []
    for node_id in node_ids:
        node = by_id.get(node_id)
        if node is None:
            continue
        version_id = getattr(node.data, "current_version_id", None)
        references.append({"reference_id": node_id, "kind": "node", "node_id": node_id,
                           "version_id": version_id, "title": node.title})
        content.append({"type": "input_text",
                        "text": f"[引用节点 {node_id}「{node.title}」类型 {node.type}]"})
        version = document.content_versions.get(version_id or "")
        if version is not None and version.kind == "image":
            content.append({"type": "input_image", "detail": "auto",
                            "image_url": f"{agent_context.MEDIA_SCHEME}{version_id}"})
    return {"role": "user", "content": content}, references


def composer_context_parts(
    referenced_project_ids: list[str] | None, recipe_contexts: list[str] | None,
    *, project_id: str | None = None,
) -> list[dict]:
    parts = []
    for ref_pid in dict.fromkeys(referenced_project_ids or ()):
        if ref_pid == project_id:
            continue
        if not re.fullmatch(r"canvas-[a-z0-9-]{8,64}", ref_pid):
            raise CanvasToolError("INVALID_TARGET", "参考画布 ID 无效", 422)
        try:
            document = read_canvas_document(ref_pid)
            title = redact_recipe_text(read_canvas_project(ref_pid).name)
        except (KeyError, FileNotFoundError):
            continue
        lines = [f"[只读参考画布「{title}」({ref_pid})：仅用于参数与结构对照，禁止修改该画布]"]
        for node in document.nodes[:20]:
            row = {"id": node.id, "title": node.title, "type": node.type}
            version = document.content_versions.get(getattr(node.data, "current_version_id", None))
            if version and version.kind == "text":
                row["text"] = redact_recipe_text(version.text)[:200]
            if draft := getattr(node.data, "generation_draft", None):
                row["draft"] = {
                    "model": draft.model, "prompt": redact_recipe_text(draft.prompt)[:200],
                    "params": canvas_allowed_draft_params(draft.mode, draft.params),
                }
            line = json.dumps(row, ensure_ascii=False, separators=(",", ":"))
            lines.append(redact_recipe_text(line))
        parts.append({"type": "input_text", "text": "\n".join(lines)[:3000]})
    for recipe in recipe_contexts or ():
        if recipe.strip():
            snippet = redact_recipe_text(recipe.strip())[:4000]
            parts.append({"type": "input_text", "text": f"[用户附带的图像生成配方]\n{snippet}"})
    return parts


def _attachment_part(project_id, session_id, aid):
    try:
        path = canvas_agent_upload_path(project_id, session_id, aid)
        url, _, _ = image_preview(path)
    except (KeyError, FileNotFoundError):
        raise CanvasToolError("INVALID_TARGET", "附件不存在或不属于当前对话", 422) from None
    except (OSError, ValueError):
        raise CanvasToolError("INVALID_PARAMETERS", "无法读取附件预览", 422) from None
    ref = vision.store_preview({"mime_type": "image/jpeg", "data_base64": url.partition(",")[2]})
    if not ref:
        raise CanvasToolError("INVALID_PARAMETERS", "无法保存附件预览", 422)
    return {"type": "input_image", "detail": "auto", "image_url": agent_context.MEDIA_SCHEME + ref}


def _output_text(item: dict) -> str:
    return "".join(part.get("text") or "" for part in item.get("content") or []
                   if isinstance(part, dict) and part.get("type") == "output_text")


def _reasoning_text(item: dict) -> str:
    return "\n".join(part.get("text", "") for part in item.get("summary") or []
                     if isinstance(part, dict))


def _credit_summary(quotes):
    total = sum(q["credits"] for q in quotes.values())
    return f"将消耗 {total} 积分" if len(quotes) == 1 else f"{len(quotes)} 条，共 {total} 积分"


def _approval_credits(approval):
    if "_cobrush_credit_quotes" not in (approval.arguments or ""):
        return {}
    return json.loads(approval.arguments).get("_cobrush_credit_quotes", {})


def _arguments(raw: str | None) -> dict:
    try:
        value = json.loads(raw or "{}")
    except json.JSONDecodeError:
        return {}
    if isinstance(value, dict):
        value.pop("_cobrush_credit_quotes", None)
        return value
    return {}


READ_LABELS = {"list_recipes": "查看画布配方", "ask_user_choice": "询问创作主体", "list_skills": "查看技能目录", "list_templates": "查看模板", "get_canvas": "读取画布", "list_models": "查看可用模型", "get_run": "查询生成进度",
               "read_video_frames": "查看视频画面", "check_run": "核对生成结果",
               "read_media": "读取媒体信息", "wait_for_run": "等待生成结果",
               "wait_for_runs": "等待多个生成结果", "update_plan": "更新待办",
               "search_library": "查找参考素材", "search_team": "查找团队库参考", "search_history": "查找对话生成记录",
               "read_spec": "读取类别规范"}


def _money(value: float) -> str:
    """与前端 formatGenerationCost 同一写法：两位小数去尾零，不足一分写 <0.01¥。"""
    rounded = round(value + 1e-12, 2)
    if value > 0 and rounded == 0:
        return "<0.01¥"
    return f"{rounded:.2f}".rstrip("0").rstrip(".") + "¥"


def generation_summary(project_id: str, arguments: dict, batch_changes: list[dict]) -> str:
    """确认卡上的生成摘要：节点、张数、模型、估价。"""
    return _quote_summary("run_generation", generation_rows(project_id, arguments, batch_changes))


def _node_titles(project_id: str) -> dict[str, str]:
    try:
        return {node.id: node.title for node in read_canvas_document(project_id).nodes}
    except Exception:  # noqa: BLE001 — 只是展示，读不到就显示节点 id
        return {}


# 确认卡上每项的提示词只露一行开头，参考缩略图最多这么几张。
PREVIEW_PROMPT_CHARS = 120
PREVIEW_REFERENCES = 4


def _generation_preview(document, node_id: str, batch_changes: list[dict]) -> dict:
    """确认卡上一项生成的提示词开头与参考图：同一批待确认里的 set_draft / connect 优先，其余读画布。"""
    if document is None:
        return {"prompt": None, "references": []}
    nodes = {node.id: node for node in document.nodes}
    prompt = None
    for change in batch_changes:
        if isinstance(change, dict) and change.get("op") == "set_draft" and change.get("node_id") == node_id:
            prompt = str(change.get("prompt") or "")
    if prompt is None:
        draft = getattr(getattr(nodes.get(node_id), "data", None), "generation_draft", None)
        prompt = draft.prompt if draft is not None else ""
    sources = [edge.source_node_id for edge in document.connections
               if edge.role == "input" and edge.target_node_id == node_id]
    sources += [str(change.get("source_node_id")) for change in batch_changes
                if isinstance(change, dict) and change.get("op") == "connect"
                and change.get("target_node_id") == node_id]
    references = []
    for source_id in dict.fromkeys(sources):
        source = nodes.get(source_id)
        version_id = getattr(getattr(source, "data", None), "current_version_id", None) if source else None
        if source is None or source.type != "image" or not version_id:
            continue
        references.append({"node_id": source_id, "version_id": version_id, "title": _one_line(source.title)})
        if len(references) == PREVIEW_REFERENCES:
            break
    text = " ".join(prompt.split())
    return {"prompt": (text[:PREVIEW_PROMPT_CHARS] + "…" if len(text) > PREVIEW_PROMPT_CHARS else text) or None,
            "references": references}


def generation_rows(project_id: str, arguments: dict, batch_changes: list[dict]) -> list[dict]:
    """每一项生成：{index, node_id, title, model, count, estimate_cny, prompt, references}；估价按调用时的
    draft 与价格现算。单次生成（run_generation）按一项算。确认卡（逐项接口）、待确认摘要、执行记录都用这一份，
    Auto 判断用同一个 _generations_estimate。"""
    try:
        document = read_canvas_document(project_id)
    except Exception:  # noqa: BLE001 — 只是展示，读不到就显示节点 id
        document = None
    titles = {node.id: node.title for node in document.nodes} if document is not None else {}
    if "items" not in arguments and "surface_node_id" in arguments:
        arguments = {"items": [{"surface_node_id": arguments["surface_node_id"], "count": _count(arguments)}]}
    return [{"index": index, "node_id": row["node_id"],
             "title": _one_line(titles.get(row["node_id"], row["node_id"])),
             "model": _one_line(row["model"]) if row["model"] else None,
             "count": row["count"], "estimate_cny": row["estimate_cny"],
             **_generation_preview(document, row["node_id"], batch_changes)}
            for index, row in enumerate(_generations_estimate(project_id, arguments, batch_changes)["rows"])]


def _row_line(row: dict) -> str:
    price = row["estimate_cny"]
    unit = "即梦积分" if row.get("jimeng") else "未计价" if price is None else f"预计 {_money(price)}"
    return " · ".join([f"{row['index'] + 1}. {row['title']}", row["model"] or "读不到生成配置",
                       f"{row['count']} 张", unit])


def _rows_total(rows: list[dict], label: str) -> str:
    priced = [row["estimate_cny"] for row in rows if row["estimate_cny"] is not None]
    if not priced:
        return f"{label}未计价"
    text = f"{label}预计 {_money(round(sum(priced), 6))}"
    return text + (f"（{len(rows) - len(priced)} 项未计价）" if len(priced) < len(rows) else "")


def _quote_summary(name, rows):
    if name == "run_generation" and rows:
        row = rows[0]
        lines = [f"在节点 {row['title']} 上生成 {row['count']} 个结果"]
        if row["model"]:
            price = row["estimate_cny"]
            unit = "即梦积分" if row.get("jimeng") else "未计价" if price is None else "预计 " + _money(price)
            lines.append(f"{row['model']} · {unit}")
    else:
        lines = [f"批量生成 {len(rows)} 项，共 {sum(row['count'] for row in rows)} 张",
                 *(_row_line(row) for row in rows)]
        if monetary := [row for row in rows if not row.get("jimeng")]:
            lines.append(_rows_total(monetary, "合计"))
    if cost.needs_cost_confirmation(sum(row["estimate_cny"] or 0 for row in rows)):
        lines.append(f"超过确认金额 {_money(cost.confirm_above_cny())}")
    return "\n".join(lines)


def generations_summary(project_id: str, arguments: dict, batch_changes: list[dict]) -> str:
    """批量生成待确认的文字摘要：首行总数，每项一行，末尾合计。面板的勾选与重算走逐项接口
    （batch_items），这段文字只在逐项接口拿不到时整段显示，并写进会话里的执行记录。"""
    return _quote_summary("run_generations", generation_rows(project_id, arguments, batch_changes))


def batch_items(project_id: str, session_id: str, call_id: str) -> dict:
    """返回此确认卡保存的报价和本轮已提交金额。"""
    session = read_canvas_agent_session(project_id, session_id)
    approval = next((item for item in session.pending_approvals if item.call_id == call_id), None) \
        if session.status == "awaiting_approval" else None
    if approval is None or approval.tool not in cost.GENERATION_TOOLS:
        raise CanvasToolError("NOT_FOUND", "没有这个待确认的生成", 404)
    path = _receipt_path(project_id, session_id, call_id, _turn_index(session.history))
    quote = _read_receipt(path.with_suffix(".quote")) or {}
    prior = cost.TurnSpend(session.history).submitted if session.permission_mode == "auto" else 0
    return {**({"turn_estimate_cny": prior} if session.permission_mode == "auto" else {}),
            "confirm_above_cny": cost.confirm_above_cny(),
            "items": public_credit_rows(quote.get("rows", []), approval)}


def public_credit_rows(rows, approval):
    quotes = _approval_credits(approval)
    return [{**{k: v for k, v in row.items() if k not in {"credit_quote", "jimeng", "provider"}},
             **({"credits": quotes[str(row["index"])]["credits"]} if str(row["index"]) in quotes else {})}
            for row in rows]


def generations_record(rows: list[dict], text: str) -> str | None:
    """执行记录：每项标出已提交 / 已拒绝 / 失败，末行按执行估价汇总已提交项。
    text 不是批量结果的形状（整批被退回等）时返回 None。"""
    try:
        result = json.loads(text)
    except ValueError:
        return None
    if not isinstance(result, dict) or not isinstance(result.get("items"), list):
        return None
    status = {item.get("index"): item for item in result["items"] if isinstance(item, dict)}
    labels = {"submitted": "已提交", "rejected": "已拒绝"}
    lines = [generations_outcome(text) or "没有执行任何项"]
    for row in rows:
        item = status.get(row["index"], {})
        mark = labels.get(item.get("status")) or f"失败：{item.get('error') or '未执行'}"
        lines.append(f"{_row_line(row)} — {mark}")
    submitted = [row for row in rows if status.get(row["index"], {}).get("status") == "submitted"]
    lines.append(_rows_total(submitted, "已提交项合计") if submitted else "没有提交任何项")
    return "\n".join(lines)


def _one_line(text: str, limit: int = 40) -> str:
    """确认卡里一项占一行：标题、模型名去掉换行并截到 limit 字。20 项最长约 2300 字，
    不会碰到摘要 4000 字的上限把合计行截掉；也不会让标题里的换行伪造出「序号. 」开头的行。"""
    return " ".join(str(text).split())[:limit]


def summarize_call(tool: str, arguments: dict, titles: dict[str, str] | None = None) -> str:
    if tool == "apply_recipe":
        try:
            name = canvas_recipes.get_recipe(arguments.get("recipe_id"))["name"]
        except (OSError, ValueError, KeyError, TypeError):
            return "应用画布配方"
        return f"应用配方「{_one_line(name, 80)}」"
    if tool == "load_skill":
        return "、".join(str(name) for name in arguments.get("names") or [])
    if tool == "read_skill_file":
        # 只显示文件名：带目录的相对路径会被落盘前的隐私替换当成本机路径藏掉。
        return f"{arguments.get('name', '')} · {PurePosixPath(str(arguments.get('path', ''))).name}"
    if tool == "add_template":
        try:
            name = canvas_templates.template_summary(arguments.get("template_id"))["name"]
        except (OSError, ValueError, KeyError, TypeError):
            return "将模板添加到当前画布"
        return f"添加模板「{_one_line(name, 120)}」"
    if tool in READ_LABELS:
        return READ_LABELS[tool]
    if tool.startswith(PLUGIN_TOOL_PREFIX):
        spec = plugin_tools().get(tool, {})
        field = spec.get("summary_field")
        if field and isinstance(arguments.get(field), str):
            # 确认卡显示这个参数的原文（PS 联动：脚本全文），前面一行说明是哪个工具。
            return f"{spec.get('description', tool)}\n{arguments[field]}"
    if tool == "run_generation":
        node = str(arguments.get("surface_node_id", ""))
        return f"在节点 {(titles or {}).get(node, node)} 上生成 {arguments.get('count', 1)} 个结果"
    if tool == "apply_changes":
        return describe_changes(arguments.get("changes") or [], titles or {})
    return json.dumps(arguments, ensure_ascii=False)[:500]


_SURFACE_KINDS = {"image": "图片", "video": "视频", "audio": "音频"}
# 确认卡与执行记录里，删除排第一行（面板标危险色），其余按模型给出的顺序。
DELETE_PREFIX = "删除"


def describe_changes(changes: list, titles: dict[str, str]) -> str:
    """apply_changes 的每一步翻成一行人话：「删除「角色正面」」「连接「A」→「B」」「改提示词「B」：…」。
    titles 是画布上已有节点的标题；同一批新建的节点用它自己的 title。读不到标题时退回节点 id。"""
    known = dict(titles)
    for change in changes:
        if isinstance(change, dict) and change.get("node_id") and change.get("title"):
            known.setdefault(str(change["node_id"]), str(change["title"]))

    def name(node_id) -> str:
        return f"「{_one_line(known.get(str(node_id), str(node_id or '')))}」"

    removals: list[str] = []
    lines: list[str] = []
    for change in changes:
        if not isinstance(change, dict):
            continue
        op = change.get("op")
        node = change.get("node_id")
        if op == "remove_node":
            removals.append(f"{DELETE_PREFIX}{name(node)}")
        elif op == "add_text":
            lines.append(f"新建文本「{_one_line(change.get('title', ''))}」")
        elif op == "add_media_node":
            lines.append(f"放入图片「{_one_line(change.get('title', ''))}」")
        elif op == "add_asset_node":
            lines.append("放入一项资产")
        elif op == "add_surface":
            kind = _SURFACE_KINDS.get(str(change.get("kind")), "")
            lines.append(f"新建{kind}节点「{_one_line(change.get('title', ''))}」")
        elif op == "set_text":
            lines.append(f"改写{name(node)}的文字")
        elif op == "set_draft":
            prompt = _one_line(change.get("prompt", ""), 80)
            model = _one_line(change.get("model", ""))
            lines.append(f"改提示词{name(node)}：{prompt}（{model}）" if prompt else f"改生成设置{name(node)}（{model}）")
        elif op == "connect":
            lines.append(f"连接{name(change.get('source_node_id'))} → {name(change.get('target_node_id'))}")
        elif op == "disconnect":
            lines.append("断开一条连线")
        elif op == "move":
            lines.append(f"移动{name(node)}")
    return "\n".join([*removals, *lines])


def display_messages(items: list[dict], turn_id: str, *, describe=summarize_call, project_id=None) -> list[CanvasAgentMessageCreate]:
    """Model-side items (this run's new ones) → messages the panel shows.

    待确认的调用（还没有 output）不在这里出现：面板用确认卡展示它，裁决后由 resolve_approvals
    补一条带结果的工具消息，同一个操作只显示一次。"""
    item_by_call = {item.get("call_id"): item for item in items
                    if item.get("type") == "function_call_output"}
    outputs = {call_id: str(item.get("output", "")) for call_id, item in item_by_call.items()}
    messages: list[CanvasAgentMessageCreate] = []
    reasoning: list[str] = []
    versions = None
    for item in items:
        kind = item.get("type")
        if kind == "reasoning":
            reasoning.append(_reasoning_text(item))
        elif kind == "message" and item.get("role") == "assistant":
            text = _output_text(item).strip()
            summary = redact("\n".join(part for part in reasoning if part))[:40_000]
            if text or summary:
                messages.append(CanvasAgentMessageCreate(
                    role="assistant", turn_id=turn_id, text=redact(text),
                    reasoning_summary=summary or None,
                ))
            reasoning = []
        elif kind == "function_call" and item.get("call_id") in outputs:
            name = str(item.get("name"))
            output = outputs[item.get("call_id")]
            text = describe(name, _arguments(item.get("arguments")))
            if is_tool_error(output):
                text = f"{tool_error_label(output)}\n{text}"
            # 附给模型看的图同时作为引用显示在对话里（面板按 version_id 出缩略图）。
            images = vision.attached_ids(item_by_call.get(item.get("call_id"), {})) if project_id else []
            if images:
                if versions is None:
                    versions = read_canvas_document(project_id).content_versions
                images = [vid for vid in images if vid in versions]
            messages.append(CanvasAgentMessageCreate(
                role="tool", turn_id=turn_id, title=name, text=redact(text),
                references=[CanvasAgentReference(reference_id=vid, kind="content", version_id=vid,
                                                 title="生成结果") for vid in images],
            ))
    return messages


# ── 一轮对话 ────────────────────────────────────────────────────────────────────

def call_tag_for(session: CanvasAgentSession) -> str:
    """经网关时每轮带的关联标记：会话 id + 会话 revision（每次写会话都 +1，同一轮内不变）。"""
    prefix = "" if hasattr(session, "project_id") else "studio:"
    return f"{prefix}{session.session_id}:{session.revision}"


def start_host_settlement(session: CanvasAgentSession) -> None:
    """经网关的会话：登记这一轮的关联标记，后台向主机查结算额（查不到就留到下一轮或下次打开面板）。"""
    key = keys.find_by_alias(session.model_alias or "")
    if key is None or key.provider != agent_usage.GATEWAY_PROVIDER:
        return

    def work() -> None:
        try:
            agent_usage.add_pending(project_id=getattr(session, "project_id", None), session_id=session.session_id,
                                    call_tag=call_tag_for(session), alias=key.alias,
                                    model=session.model or "")
            agent_usage.settle_pending(getattr(session, "project_id", None), session.session_id)
        except Exception:  # noqa: BLE001 — 结算只是显示用，失败下次补查
            logger.warning("canvas agent host settlement failed", exc_info=True)

    threading.Thread(target=work, name="agent-host-settlement", daemon=True).start()


def _agent_client(key: keys.KeySpec, protocol: str | None,
                  on_gateway_wait: Callable[[], None] | None, call_tag: str | None, session_id: str = "",
                  cache_policy=None):
    from openai import AsyncOpenAI, DefaultAsyncHttpxClient

    from character_workflow.lib import llm_protocols
    # 局域网网关：直连不读本机代理；SDK 自带重试关掉（读超时也会重发，可能重复计费），
    # 只保留「主机确定没收下才重发」（gateway_text_wait，第 5 批 5-4）。
    if key.provider == "chatgpt":
        import httpx
        from character_workflow.lib import chatgpt_auth
        from character_workflow.lib.callers.chatgpt_text import SubscriptionAuth

        return AsyncOpenAI(base_url=chatgpt_auth.BASE_URL, api_key="subscription", max_retries=0,
                           http_client=httpx.AsyncClient(auth=SubscriptionAuth(), follow_redirects=False))
    if key.provider == "atelier":
        from character_workflow.lib.gateway_text_wait import UpdatingAwareTransport
        transport = UpdatingAwareTransport(on_wait=on_gateway_wait)
    else:
        from character_workflow.lib.direct_text_retry import DirectTextTransport
        from character_workflow.lib.llm_protocols.transport import ProtocolTransport, direct_or_proxied

        transport = DirectTextTransport(direct_or_proxied(chat_base_url(key)), cache_policy=cache_policy,
                                        session_id=session_id)
        if protocol in (llm_protocols.ANTHROPIC_MESSAGES, llm_protocols.GEMINI_GENERATE_CONTENT):
            base_url = (key.base_url or "").strip()
            if not base_url:
                raise CanvasToolError("MODEL_UNAVAILABLE", "供应商缺少 API 地址", 422)
            transport = ProtocolTransport(protocol=protocol, base_url=base_url,
                                          access_key=key.access_key, inner=transport)
    http_client = DefaultAsyncHttpxClient(trust_env=False, transport=transport)
    # 经网关时带关联标记，主机把它记在这把密钥的用量行上，成员每轮结束按它查回结算额。
    headers = {"X-Atelier-Call-Tag": call_tag} if key.provider == "atelier" and call_tag else None
    return AsyncOpenAI(base_url=chat_base_url(key), api_key=key.access_key.strip() or "local", max_retries=0,
                       http_client=http_client, default_headers=headers)


def build_agent(session: CanvasAgentSession, on_gateway_wait: Callable[[], None] | None = None,
                call_tag: str | None = None, *, workspace=None):
    if workspace is None:
        workspace = CanvasWorkspace(session.project_id, getattr(session, "session_id", ""))
    from agents import (
        Agent, ModelSettings, OpenAIChatCompletionsModel, OpenAIResponsesModel, set_tracing_disabled,
    )
    from openai.types.shared import Reasoning

    from character_workflow.lib import llm_protocols
    key = keys.find_by_alias(session.model_alias or "")
    if key is None or not session.model:
        raise CanvasToolError("INVALID_PARAMETERS", "请先选择对话模型", 422)
    if not key.enabled:
        raise CanvasToolError("MODEL_UNAVAILABLE", "供应商已停用", 422)
    spec = next((m for m in key.models if m.id == session.model), None)
    if not agent_can_use(spec):
        raise CanvasToolError("MODEL_UNAVAILABLE", "该模型的接口暂不支持 Agent", 422)
    from character_workflow.lib.llm_protocols import detect
    if detect.agent_tools_unverified(key, spec):
        # 列表里本来就不列；已有会话正选着它、或直接调接口构造时给明确原因与去哪里改。
        raise CanvasToolError("MODEL_UNAVAILABLE", detect.AGENT_UNVERIFIED, 422)
    protocol = spec.protocol if spec is not None else None
    from character_workflow.lib.llm_protocols.agent_cache import CachePolicy
    workspace.context_window = budget.DEFAULT_WINDOW
    # The gateway receives SDK Chat/Responses; native translation happens on its host.
    workspace.budget_protocol = (llm_protocols.OPENAI_CHAT
                                 if key.provider == "atelier" and protocol != llm_protocols.OPENAI_RESPONSES
                                 else protocol)
    workspace.budget_model = session.model
    cache_policy = CachePolicy(key.provider, chat_base_url(key), session.model, protocol)
    try:
        set_tracing_disabled(True)  # SDK 首次构造 tracing 客户端也会读取代理环境。
        client = _agent_client(key, protocol, on_gateway_wait, call_tag, getattr(session, "session_id", ""), cache_policy)
    except ValueError as error:
        detail = str(error).lower()
        if not (detail.startswith("unknown scheme for proxy url")
                and any(prefix in detail for prefix in UNSUPPORTED_SOCKS_PREFIXES)):
            raise
        raise CanvasToolError("MODEL_UNAVAILABLE", SOCKS_PROXY_MESSAGE, 422) from None
    settings = ModelSettings(reasoning=Reasoning(effort=session.effort)) if session.effort \
        else ModelSettings()
    if key.provider == "chatgpt":
        settings.store = False
    if cache_policy.capabilities.parallel:
        settings.parallel_tool_calls = True
    settings.preserve_raw_usage = True
    # SDK 只为 OpenAI 官方地址默认请求流式用量；兼容地址也必须显式请求末尾的 usage 块。
    if llm_protocols.speaks_openai(protocol) and protocol != llm_protocols.OPENAI_RESPONSES:
        settings.include_usage = True
    model_class = (OpenAIResponsesModel if protocol == llm_protocols.OPENAI_RESPONSES
                   else OpenAIChatCompletionsModel)
    if adapt_model := getattr(workspace, "model_class", None):
        model_class = adapt_model(model_class)
    return Agent(
        name=workspace.event,
        instructions=workspace.instructions(session),
        tools=workspace.tools(),
        tool_use_behavior=_choice_ends_turn,
        model=model_class(model=session.model, openai_client=client),
        model_settings=settings,
    )


def _choice_ends_turn(context, _results):
    from agents.agent import ToolsToFinalOutputResult
    if context.context.waits and context.context.waits.detached:
        return ToolsToFinalOutputResult(is_final_output=True, final_output="")
    choices = context.context.choices
    return ToolsToFinalOutputResult(is_final_output=choices is not None,
                                    final_output=choices.question if choices else None)


# 上游明确说模型不支持工具调用的句式（样例与来源见 tests/test_canvas_agent_errors.py）。
_NO_TOOL_SUPPORT = re.compile(
    r"(does not|doesn't|do not) support (tools?|tool[ _-]?(use|calling|calls?)|function[ _-]?call(ing|s)?)"
    r"|(function[ _-]?calling|tool[ _-]?(use|calling)|tools?)( parameter)? (is|are) not (supported|enabled)"
    r"|function calling is not enabled for"
    r"|no endpoints found that support tool use"
    r"|unsupported parameter:? '?tools'?"
    r"|\"?auto\"? tool choice requires --enable-auto-tool-choice"
    r"|不支持(工具|函数|function|tool)",
    re.IGNORECASE)
# 上游明确说模型不能接收图片的句式。
_NO_IMAGE_SUPPORT = re.compile(
    r"(does not|doesn't|do not) support (images?|image inputs?|vision|multi-?modal)"
    r"|(images?|image inputs?|vision|multi-?modal)( content)? (is|are) not supported"
    r"|image_url is only supported by certain models"
    r"|unknown variant .?image_url.?, expected .?text"
    r"|not a (multi-?modal|vision) model"
    r"|不支持(图片|图像|视觉|多模态|image)",
    re.IGNORECASE)


def friendly_error(error: BaseException) -> str:
    from agents.exceptions import MaxTurnsExceeded, ModelBehaviorError, ModelRefusalError
    from openai import APIConnectionError, APIError, APIStatusError, APITimeoutError
    from character_workflow.lib.direct_text_retry import INTERRUPTED, TextInterrupted

    from .jimeng_cli_contract import CliError
    if isinstance(error, CliError):
        return str(error)
    if isinstance(error, TextInterrupted) or isinstance(error.__cause__, TextInterrupted):
        return INTERRUPTED
    if isinstance(error, CanvasToolError):
        return error.message
    if isinstance(error, MaxTurnsExceeded):
        return "这一轮步骤太多，已停下；可以让它继续"
    if isinstance(error, ModelRefusalError):
        return ("模型拒绝了这次请求（服务商内容审核），可以换个说法或换个模型"
                f"（原始报错：{redact(str(error.refusal))[:300]}）")
    if isinstance(error, ModelBehaviorError):
        raw = redact(str(error.message))[:300]
        if "finish_reason='length'" in error.message:
            return f"模型的输出额度在给出内容前用完了，可以重试、关掉思考或换个模型（原始报错：{raw}）"
        if "`response.incomplete`" in error.message or "`response.failed`" in error.message:
            return f"对话模型返回错误：{raw}"
    if isinstance(error, APITimeoutError):
        return "对话模型响应超时"
    if isinstance(error, APIConnectionError):
        return "连不上对话模型的服务商"
    if isinstance(error, APIStatusError):
        message = ""
        if isinstance(error.body, dict):
            detail = error.body.get("error", error.body)
            message = str(detail.get("message") if isinstance(detail, dict) else detail)
        raw = f"{error.status_code} {redact(message)[:300]}"
        # 只有上游明确说「不支持」时才给换模型的提示，并附上原文；签名缺失、调用与结果不配对、
        # 图片太大这类工具 / 图片相关的错误不是模型的问题，原样显示，不猜原因。
        if _NO_IMAGE_SUPPORT.search(message):
            return f"该模型不能看图，请换一个支持图片输入的模型（原始报错：{raw}）"
        if _NO_TOOL_SUPPORT.search(message):
            return f"该模型不支持工具调用，请换一个（原始报错：{raw}）"
        return f"对话模型返回错误 {error.status_code}：{redact(message)[:300]}"
    if isinstance(error, APIError):  # 流式响应里的错误不带状态码（如模型已下线的 410）
        return f"对话模型返回错误：{redact(str(error.message))[:300]}"
    return "对话出错，详情见服务日志"


@dataclass
class CanvasWorkspace:
    project_id: str
    session_id: str
    event = "canvas-agent"

    def read(self):
        return read_canvas_agent_session(self.project_id, self.session_id)

    def mutate(self, update):
        return mutate_canvas_agent_session(self.project_id, self.session_id, update)

    @cached_property
    def catalog(self):
        return session_skill_catalog(self.project_id, self.session_id) if self.session_id else SkillCatalog.capture()

    def instructions(self, session):
        return INSTRUCTIONS + self.catalog.directory()[0] + team_library_specs.agent_instructions(self.project_id)

    def tools(self):
        return build_tools(self.catalog)

    def media(self, ref):
        return _media_data_url(self.project_id, ref)

    def messages(self, items, turn_id):
        return display_messages(items, turn_id, project_id=self.project_id)

    missing_image = "（引用的图片已不在画布上）"

    def budget_path(self):
        return context_budget_path(self.project_id, self.session_id)

    def turn_id(self, session):
        return f"turn-{int(time.time() * 1000)}"

    def address(self):
        return {"project_id": self.project_id, "session_id": self.session_id}

    def summary(self, tool, arguments, changes):
        if tool == "run_group":
            try:
                group_id = arguments["group_id"]
                plan, quote, _ = agent_group_quote(self.project_id, group_id)
                if arguments.get("quote_id") != quote:
                    return group_runs.STALE
                lines = [f"整体执行 {len(plan['order'])} 个节点 · 合计 {_money(plan['total_cny'])}"]
                if plan["unpriced"]:
                    lines[0] += f" · {plan['unpriced']} 个未计价"
                for i, row in enumerate(plan["steps"], 1):
                    price = "未计价" if row["estimate_cny"] is None else _money(row['estimate_cny'])
                    lines.append(f"{i}. {_one_line(row['name'])} · {_one_line(row['model'])} · {price}")
                return "\n".join(lines)
            except (KeyError, ValueError, FileNotFoundError):
                return group_runs.STALE
        if tool == "run_generation":
            return generation_summary(self.project_id, arguments, changes)
        if tool == "run_generations":
            return generations_summary(self.project_id, arguments, changes)
        return summarize_call(tool, arguments, _node_titles(self.project_id))

    def created_fields(self, current, created):
        return {"created_node_ids": sorted(set(current.created_node_ids) | created)}

    def save_approval_quote(self, session, call_id, arguments, changes):
        repair = agent_output.RepairReceipts(_current_turn_items(session.history), self.project_id)
        name = "run_generations" if "items" in arguments else "run_generation"
        excluded = repair.duplicates(name, arguments) if repair.active else ()
        quote = generation_quote(self.project_id, arguments, changes, ModelScope.of(session),
                                 quote_credits=True, excluded=excluded)
        if repair.active:
            quote = {**quote, "rows": repair.quote_rows(name, arguments, quote["rows"])}
        path = _receipt_path(self.project_id, self.session_id, call_id, _turn_index(session.history))
        atomic_write_json(path.with_suffix(".quote"), quote)
        return quote

    def credit_quotes(self, name, args, session):
        if name != "run_group" or not args.get("quote_id"):
            return {}
        plan, token, _ = agent_group_quote(self.project_id, args["group_id"])
        if token != args["quote_id"] or plan["blocked"] or plan["cycle"]:
            return {}
        items = [{"surface_node_id": step["node_id"], "count": step["count"]}
                 for step in plan["steps"] if step.get("jimeng_cli")]
        if not items:
            return {}
        rows = generation_quote(self.project_id, {"items": items}, scope=ModelScope.of(session),
                                quote_credits=True)["rows"]
        return {str(r["index"]): {**r["credit_quote"], "node_id": r["node_id"]}
                for r in rows if r.get("credit_quote")}

    def execute_approved(self, session, approval, created, rejected, *, spend=None, submissions=None):
        arguments = _arguments(approval.arguments)
        turn = _turn_index(getattr(session, "history", ()))
        quote = {}
        if approval.tool in cost.GENERATION_TOOLS:
            path = _receipt_path(self.project_id, self.session_id, approval.call_id, turn).with_suffix(".quote")
            quote = _read_receipt(path) or {}
        rows = quote.get("rows", [])
        prices = [row["estimate_cny"] for row in rows]
        credits = {row["node_id"]: row["credit_quote"]["quote_id"] for row in rows if row.get("credit_quote")}
        if approval.tool == "run_group":
            credits = {q["node_id"]: q["quote_id"] for q in _approval_credits(approval).values()}
        text, nodes = run_canvas_call(self.project_id, self.session_id, getattr(approval, "call_id", None),
                                      approval.tool, arguments, ModelScope.of(session),
                                      frozenset(session.created_node_ids) | created, rejected, prices,
                                      turn, quote.get("digests", {}) if approval.tool in cost.GENERATION_TOOLS else None,
                                      spend or cost.TurnSpend(getattr(session, "history", ())), submissions=submissions,
                                      credit_quotes=credits)
        rows = [{**row, "estimate_cny": price} for row, price in zip(rows, prices)]
        record = None
        if rows and not is_tool_error(text):
            if approval.tool == "run_generations":
                record = generations_record(rows, text)
            elif approval.tool == "run_generation":
                record = "已执行\n" + _quote_summary(approval.tool, rows)
        return text, nodes, record


class DeltaBuffer:
    def __init__(self, notify: Notify, workspace):
        self.notify = notify
        self.workspace = workspace
        self.waits = agent_waits.TurnWaits(workspace, notify)
        self.turn_media = vision.TurnMedia()
        self.pending = ""
        self.last = 0.0
        self.context: TurnContext | None = None
        self.sdk_setup = None
        # SDK 已接收的每次模型响应（on_llm_end），工具回执由 on_tool_end 追加在同一组后面。
        self.responses: list[list[dict]] = []
        self.base_length = 0
        # 流式文字：读流的任务与 SDK hook 不在同一个任务里，二者谁先谁后都可能。
        # 按「流里已结束的响应数」与「hook 收到的响应数」对齐，只补 hook 还没收到的那部分文字。
        self.partial_text = ""
        self.stream_completed = 0
        self.completed_text = ""

    def observe_response(self, response):
        # Inspect the full SDK response before parallel tools or approval checks can run.
        self.waits.pending.clear()
        self.waits.pending.update(item.call_id for item in response.output if item.type == "function_call")
        if self.context:
            for call in response.output:
                if getattr(call, "name", None) == "ask_user_choice":
                    if agent_output.ask_choice(self.context, _arguments(call.arguments)) == agent_output.CHOICE_RECEIPT:
                        break
        self.responses.append(_jsonable(response.to_input_items()))
        if observe := getattr(self.workspace, "observe_response", None):
            observe(response)

    async def settle_writes(self):
        if self.context and self.context.writes:
            await asyncio.gather(*self.context.writes.values(), return_exceptions=True)

    def interrupted_items(self):
        """中断时本轮已发生的条目。调用只取 SDK 已接收的响应里的；hook 还没收到的响应
        （流已结束或只流了一半）只留文字：它的调用没有执行过，参数也可能不完整。"""
        items = [item for block in self.responses for item in block]
        for cid, write in (self.context.writes.items() if self.context else ()):
            # 写操作已落盘、on_tool_end 还没来得及记：回执以落盘结果为准。
            if write.done() and not write.cancelled() and write.exception() is None:
                items.append({"type": "function_call_output", "call_id": cid, "output": write.result()})
        texts = []
        if self.stream_completed > len(self.responses):
            texts.append(self.completed_text)
        if self.stream_completed >= len(self.responses):
            texts.append(self.partial_text)
        for text in texts:
            if text.strip():
                items.append({"role": "assistant", "content": redact(text)})
        return items

    def add(self, text: str) -> None:
        self.partial_text += text
        self.pending += text
        if time.monotonic() - self.last >= DELTA_FLUSH_SECONDS:
            self.flush()

    def tool(self, name: str) -> None:
        """模型开始调用工具：先把已有文字推出去，再告诉面板正在做哪一步。"""
        self.flush()
        self.notify(self.workspace.event, {**self.workspace.address(),
                                          "kind": "tool", "text": name})

    def flush(self) -> None:
        if self.pending:
            self.notify(self.workspace.event, {**self.workspace.address(),
                                               "kind": "delta", "text": self.pending})
            self.pending = ""
        self.last = time.monotonic()


# 每个会话上一次请求的分段摘要，用来记「可命中上限」（cacheable_tokens）。只在本进程内：
# 服务重启后的第一次请求按 0 记。prepare 在线程里跑，读写持锁。
_PREFIX_SESSIONS = 64
_last_segments: OrderedDict = OrderedDict()
_cacheable_ratio: dict = {}
_prefix_lock = threading.Lock()


def _note_request(key, segments) -> None:
    with _prefix_lock:
        _cacheable_ratio[key] = budget.shared_prefix_ratio(_last_segments.pop(key, None), segments)
        _last_segments[key] = segments
        while len(_last_segments) > _PREFIX_SESSIONS:
            stale, _ = _last_segments.popitem(last=False)
            _cacheable_ratio.pop(stale, None)


def _run_config(workspace, media=None, replay_budget=None, save_budget=None, turn_attachments=()):
    """Shape each request while keeping canonical history and same-turn media decisions intact."""
    from agents import RunConfig
    from agents.run_config import ModelInputData

    media = media or vision.TurnMedia()
    state = replay_budget or budget.ReplayBudget()
    window = getattr(workspace, "context_window", budget.DEFAULT_WINDOW)
    target = {"protocol": getattr(workspace, "budget_protocol", None), "model": getattr(workspace, "budget_model", "")}
    cached_boundary = None
    prefix, offset, resident_sizes = [], 0, []
    first_request = True

    def prepare(items, instructions, tools):
        nonlocal first_request, state
        from agents.models.chatcmpl_converter import Converter
        definitions = [Converter.tool_to_openai(tool) for tool in tools]
        if first_request:
            target["uncached_calls"] = {item.get("call_id") for item in items
                                        if isinstance(item, dict) and item.get("type") == "function_call"}

        def wire_bytes(value):
            return len(budget.compact_json(value).encode())

        overhead = wire_bytes(definitions) + wire_bytes(instructions) + vision.WIRE_HEADROOM
        starts = agent_context.user_turn_starts(items)
        turn = len(starts)

        def render(candidate):
            nonlocal cached_boundary, prefix, offset, resident_sizes
            boundary = (candidate.compacted, candidate.summarized)
            if boundary != cached_boundary:
                prefix, offset, resident_sizes = budget.compact_prefix(items, *boundary, turn_attachments)
                cached_boundary = boundary
            source = items[offset:]
            user_boundary = max(0, agent_context.fold_boundary(turn) - candidate.compacted)
            tail = agent_context.fold_tool_outputs(source, boundary=user_boundary)
            media.image_limit = vision.WIRE_LIMIT - overhead - wire_bytes(budget.projected_metadata([*prefix, *tail], **target))
            hydrated = media.hydrate(tail, workspace.media, workspace.missing_image, boundary=user_boundary)
            tail = vision.with_attached_images(hydrated, workspace.media, attachment_source=source, media=media)
            result = [*prefix, *tail]
            return (result, budget.estimate_input(instructions, definitions, result, **target),
                    overhead + wire_bytes(budget.projected_metadata(result, **target)))

        opening = first_request and starts and starts[-1] == len(items) - 1
        first_request = False
        candidate = replace(state)
        eligible = turn - agent_context.RECENT_USER_TURNS
        pending = 0 < state.pending_turn < turn
        result, estimate, byte_size = render(candidate)
        initial_estimate = estimate
        if opening and eligible > 0:
            # Reserve the observed cost of one more tool step, using the previous
            # turn's actual calls/results. This estimate only selects the boundary.
            step_cost = budget.estimate_input("", [], items[starts[-2] + 1:starts[-1]], **target)
            peak = estimate + step_cost
            batch_ready = not state.compacted or eligible - state.compacted >= agent_context.FOLD_BATCH
            over_skills = budget.skill_overflow(resident_sizes, items[offset:starts[-2]], items[starts[-2]:])
            pressure = (pending or estimate * 5 > window * 3) and (batch_ready or peak * 5 >= window * 4)
            if eligible > state.compacted and (over_skills or pressure):
                candidate.compacted = eligible
                candidate.pending_turn = 0
                media.reset()
                result, estimate, byte_size = render(candidate)
            if estimate * 5 > window * 4 and candidate.compacted > candidate.summarized:
                candidate.summarized = candidate.compacted
                media.reset()
                result, estimate, byte_size = render(candidate)
            if candidate != state and (estimate > initial_estimate or byte_size > vision.WIRE_LIMIT):
                candidate = replace(state)
                media.reset()
                result, estimate, byte_size = render(candidate)
        if estimate * 5 > window * 4 or byte_size > vision.WIRE_LIMIT:
            raise CanvasToolError("CONTEXT_TOO_LONG", budget.TOO_LONG, 422)
        if estimate * 5 > window * 3:
            candidate.pending_turn = turn
        if candidate != state:
            if save_budget:
                save_budget(asdict(candidate))
            state = candidate
        _note_request((getattr(workspace, "project_id", None), getattr(workspace, "session_id", "")),
                      budget.request_segments(instructions, definitions, result, **target))
        return result

    async def attach(data) -> ModelInputData:
        items = list(data.model_data.input)
        tools = getattr(getattr(data, "agent", None), "tools", ())
        items = await asyncio.to_thread(prepare, items, data.model_data.instructions, tools)
        return ModelInputData(input=items, instructions=data.model_data.instructions)

    return RunConfig(call_model_input_filter=attach)


async def _prepare_sdk(session, history, buffer):
    from character_workflow.lib.gateway_text_wait import WAITING_LABEL
    agent = build_agent(session, on_gateway_wait=lambda: buffer.tool(WAITING_LABEL),
                        call_tag=call_tag_for(session), workspace=buffer.workspace)
    context = TurnContext(buffer.workspace.project_id, session.permission_mode,
                          set(getattr(session, "created_node_ids", ())), ModelScope.of(session),
                          session.session_id, session.model_alias or "", session.model or "",
                          buffer.notify, cost.TurnSpend(session.history), turn=_turn_index(history), media=buffer.turn_media,
                          waits=buffer.waits,
                          generation_tried=any(item.get("type") == "function_call" and item.get("name") in GENERATION_CALLS
                                               for item in _current_turn_items(history)))
    # 中断不返回结果，保留上下文以便核对已启动的调用和正在落盘的写操作。
    if buffer.workspace.project_id:
        context.submissions = await asyncio.to_thread(
            agent_output.NodeSubmissions, _current_turn_items(history), context.project_id, context.session_id, context.turn)
    buffer.context = context
    def save_budget(value):
        def update(current, _now):
            if current.status == "running" and _turn_index(current.history) == context.turn:
                atomic_write_json(checkpoint, value)
            return {}
        buffer.workspace.mutate(update)

    checkpoint = buffer.workspace.budget_path()
    replay_budget = await asyncio.to_thread(budget.ReplayBudget.load, checkpoint)
    turn_attachments = [
        [*("upload:" + aid for aid in turn.attachment_ids), *("asset:" + aid for aid in turn.asset_ids)]
        for turn in getattr(session, "turns", ())
    ]
    config = _run_config(buffer.workspace, buffer.turn_media, replay_budget, save_budget, turn_attachments)
    return agent, context, config


async def _run_model(session: CanvasAgentSession, history: list[dict], buffer: DeltaBuffer):
    from agents import Runner

    # A repair continues with exactly the same tools, media, native signature cache,
    # cost reservations and model input filter as the first request.
    if buffer.sdk_setup is None:
        buffer.sdk_setup = await _prepare_sdk(session, history, buffer)
    agent, context, config = buffer.sdk_setup
    result = Runner.run_streamed(agent, history, context=context, max_turns=MAX_TURNS,
                                 hooks=usage_hooks(buffer.observe_response, buffer.responses), run_config=config)
    async for event in result.stream_events():
        data = getattr(event, "data", None)
        if getattr(event, "type", "") == "raw_response_event" \
                and getattr(data, "type", "") == "response.output_text.delta":
            buffer.add(data.delta)
        elif getattr(data, "type", "") == "response.completed":
            buffer.stream_completed += 1
            buffer.completed_text, buffer.partial_text = buffer.partial_text, ""
        elif getattr(event, "type", "") == "run_item_stream_event" \
                and getattr(event, "name", "") == "tool_called":
            buffer.tool(str(getattr(getattr(event.item, "raw_item", None), "name", "")))
    buffer.flush()
    return result, context


def usage_hooks(observe_response=None, responses=None):
    """每次对话模型请求结束就记一行用量：中途失败、被停止的轮次，已经发生的请求也记得上。"""
    from agents import RunHooks

    class UsageHooks(RunHooks):
        async def on_tool_end(self, context, agent, tool, result):
            if waits := getattr(context.context, "waits", None):
                waits.answered(context.tool_call_id)
            if responses:
                responses[-1].append({"type": "function_call_output", "call_id": context.tool_call_id,
                                      "output": str(result)})
                context.context.writes.pop(context.tool_call_id, None)

        async def on_llm_end(self, context, agent, response) -> None:
            turn = context.context
            if isinstance(turn, TurnContext):
                turn.generation_tried |= turn.last_response_generated
                turn.last_response_generated = any(
                    getattr(item, "type", None) == "function_call" and getattr(item, "name", None) in GENERATION_CALLS
                    for item in getattr(response, "output", None) or [])
            if observe_response is not None:
                observe_response(response)
            from character_workflow.lib.llm_protocols.usage import cache_fields_reported
            reported = cache_fields_reported(getattr(response, "raw_usage", None) or {})
            await asyncio.to_thread(record_usage, context.context, response.usage, reported)

    return UsageHooks()


def record_usage(turn: TurnContext, usage: Any, cache_reported: bool | None = None) -> None:
    details = getattr(usage, "input_tokens_details", None)
    input_tokens = int(getattr(usage, "input_tokens", 0) or 0)
    with _prefix_lock:
        ratio = _cacheable_ratio.pop((turn.project_id, turn.session_id), None)
    try:
        agent_usage.record_request(
            project_id=turn.project_id, session_id=turn.session_id,
            key=keys.find_by_alias(turn.model_alias), alias=turn.model_alias, model=turn.model,
            input_tokens=input_tokens,
            output_tokens=int(getattr(usage, "output_tokens", 0) or 0),
            cached_tokens=int(getattr(details, "cached_tokens", 0) or 0),
            cache_write_tokens=int(getattr(details, "cache_write_tokens", 0) or 0),
            cache_reported=cache_reported if cache_reported is not None else details is not None,
            cacheable_tokens=None if ratio is None else round(ratio * input_tokens),
        )
    except Exception:  # noqa: BLE001 — 记账失败不能打断对话；日志里留原因
        logger.warning("canvas agent usage not recorded", exc_info=True)


# 测试替换点：(session, original history, buffer) → (RunResult-like, TurnContext)
run_model: Callable[..., Awaitable[Any]] = _run_model


def notify_session(notify: Notify, project_id: str, session_id: str) -> None:
    notify("canvas-agent", {"project_id": project_id, "session_id": session_id,
                            "kind": "session"})


async def run_turn(project_id: str, session_id: str, notify: Notify) -> None:
    """Continue the session from its stored history until done or awaiting approval."""
    await run_workspace_turn(CanvasWorkspace(project_id, session_id), notify)


# Retain only turns paused at a confirmation; active runners own their snapshot locally.
MAX_PAUSED_MEDIA_BYTES = 64 * 1024 * 1024
_paused_media = OrderedDict()
_paused_media_lock = threading.Lock()


def _save_paused_media(key, user_turn, media):
    size = media.snapshot_size()
    with _paused_media_lock:
        _paused_media.pop(key, None)
        if size <= MAX_PAUSED_MEDIA_BYTES:
            _paused_media[key] = (user_turn, media, size)
            total = sum(entry[2] for entry in _paused_media.values())
            while total > MAX_PAUSED_MEDIA_BYTES:
                _, evicted = _paused_media.popitem(last=False)
                total -= evicted[2]


def discard_paused_media(project_id, session_id=None, user_turn=None):
    with _paused_media_lock:
        if session_id is None:
            for key in [k for k in _paused_media if k[0] == project_id]:
                del _paused_media[key]
            return
        key = (project_id, session_id)
        saved = _paused_media.get(key)
        if saved and (user_turn is None or user_turn == saved[0]):
            del _paused_media[key]


async def run_workspace_turn(workspace, notify):
    session = await asyncio.to_thread(workspace.read)
    billing_session = session
    turn_id = workspace.turn_id(session)
    base = list(session.history)
    buffer = DeltaBuffer(notify, workspace)
    buffer.base_length = len(base)
    key = (workspace.project_id, workspace.session_id)
    user_turn = _turn_index(base)
    with _paused_media_lock:
        saved = _paused_media.pop(key, None)
    if saved and saved[0] == user_turn:
        buffer.turn_media = saved[1]
    try:
        if wait_for_approved := getattr(workspace, "wait_for_approved", None):
            await wait_for_approved(base, buffer.waits)
        if buffer.waits.detached:
            await _finish_model_result(workspace, session, turn_id, base, None, None, detached=True)
        while not buffer.waits.detached:
            result, context = await run_model(session, base, buffer)
            if result.interruptions and not getattr(context, "choices", None):
                _save_paused_media(key, user_turn, buffer.turn_media)
            try:
                continuation = await _finish_model_result(workspace, session, turn_id, base, result,
                                                          context, detached=buffer.waits.detached)
            except BaseException:
                with _paused_media_lock:
                    if (saved := _paused_media.get(key)) and saved[1] is buffer.turn_media:
                        del _paused_media[key]
                raise
            if continuation is None:
                break
            session = continuation
            base = list(session.history)
            repair = agent_output.RepairReceipts(_current_turn_items(base), workspace.project_id)
            if workspace.project_id:
                context.submissions.repair = repair
            else:
                workspace.repair = repair
            buffer.base_length = len(base)
            buffer.responses.clear()
            buffer.stream_completed = 0
            buffer.partial_text = buffer.completed_text = ""
        notify(workspace.event, {**workspace.address(), "kind": "session"})
    except asyncio.CancelledError:
        if buffer.context is not None:
            buffer.context.stop.set()
        await buffer.settle_writes()
        await asyncio.to_thread(finish_failed, workspace, turn_id,
                                "interrupted", "已停止", buffer)
        notify(workspace.event, {**workspace.address(), "kind": "session"})
        raise
    except Exception as error:  # noqa: BLE001 — 任何失败都要落到会话里，面板才看得到
        await buffer.settle_writes()
        logger.warning("canvas agent turn failed: %s", type(error).__name__, exc_info=True)
        await asyncio.to_thread(finish_failed, workspace, turn_id,
                                "failed", friendly_error(error), buffer)
        notify(workspace.event, {**workspace.address(), "kind": "session"})
        return
    finally:
        # 成功、失败、被停止都查：已经发生的请求主机都结算了。
        buffer.waits.close()
        start_host_settlement(billing_session)


async def _finish_model_result(workspace, session, turn_id, base, result, context, *, detached=False):
    # A resumed, approved submission can finish its wait before starting an SDK request.
    new_items = [_sanitize(item) for item in _jsonable(result.to_input_list()[len(base):])] if result else []
    choices = getattr(context, "choices", None)
    pending = []
    calls = [interruption.raw_item for interruption in result.interruptions] if result else []
    if choices and calls:
        # The SDK can pause on a sibling write even after the choice executed.
        answered = _answered_call_ids(new_items)
        for call in calls:
            if call.call_id not in answered:
                new_items.append({"type": "function_call_output", "call_id": call.call_id,
                                  "output": agent_output.CHOICE_BLOCK if call.name in cost.GENERATION_TOOLS
                                  else "本轮已发出选项，未执行该操作。"})
        calls = []
    batch_changes = [change for call in calls if call.name == "apply_changes"
                     for change in _arguments(call.arguments).get("changes") or []]
    for call in calls:
        arguments = _arguments(call.arguments)
        credits = {}
        if isinstance(workspace, CanvasWorkspace) and call.name in cost.GENERATION_TOOLS:
            quote = await asyncio.to_thread(workspace.save_approval_quote, session, call.call_id,
                                            arguments, batch_changes)
            summary = _quote_summary(call.name, quote["rows"])
            credits = {str(row["index"]): row["credit_quote"] for row in quote["rows"] if row.get("credit_quote")}
        else:
            summary = await asyncio.to_thread(workspace.summary, call.name, arguments, batch_changes)
            if call.name in GENERATION_CALLS and hasattr(workspace, "credit_quotes"):
                credits = await asyncio.to_thread(workspace.credit_quotes, call.name, arguments, session)
        if credits:
            summary = _credit_summary(credits) + "\n" + summary
        if (not credits and session.permission_mode == "auto"
                and call.name in cost.GENERATION_TOOLS and context.spend.submitted > 0):
            summary = f"{summary}\n本轮已提交预计 {_money(context.spend.submitted)}"
        pending.append(CanvasAgentApproval(
            call_id=call.call_id, tool=call.name, arguments=(json.dumps({**arguments, "_cobrush_credit_quotes": credits}) if credits
                                           else json.dumps(arguments) if "_cobrush_credit_quotes" in (call.arguments or "")
                                           else call.arguments or "{}"),
            summary=redact(summary)[:4000],
        ))
    usage = result.context_wrapper.usage if result else None
    notes: list[CanvasAgentMessageCreate] = []
    status = "awaiting_approval" if pending else "idle"
    error = None
    turn_result = None
    repair = None
    if not pending:
        responses = getattr(result, "raw_responses", None)
        if responses:
            final_output = [item.model_dump() for item in responses[-1].output]
            has_reply = any(item.get("role") == "assistant" and not _empty_assistant(item) for item in final_output)
        else:
            has_reply = bool(new_items) and not _ended_without_reply(new_items)
        new_items = _drop_trailing_empty_output(new_items)
        items = [*base, *new_items]
        current_items = _current_turn_items(items)
        turn_result, repair = await asyncio.to_thread(
            agent_output.finish, workspace, current_items, turn=_turn_index(base),
            allow_repair=has_reply and not choices and not detached)
        if detached:
            if turn_result.running and turn_result.status == "verified":
                turn_result.status = "incomplete"
        elif choices:
            notes = [CanvasAgentMessageCreate(role="assistant", turn_id=turn_id, choices=choices)]
        elif repair:
            status = "running"
        elif not has_reply:
            # 模型正常结束但最后一次响应既没有文字也没有工具调用（各协议都会出现，SDK 照常结束）。
            # 这一轮执行过工具：只是少了总结，加一条面板提示；没执行过：算失败。都不自动重试。
            if _tools_ran_this_turn(items):
                notes = [CanvasAgentMessageCreate(role="system", turn_id=turn_id, text=NO_SUMMARY_NOTE)]
            else:
                status = "failed"
                error = _empty_reply_message(session, result)
                notes = [CanvasAgentMessageCreate(role="error", turn_id=turn_id, text=error)]

    def update(current: CanvasAgentSession, now: str) -> dict:
        if current.status != "running" or current.history != base:
            return {}
        messages = workspace.messages(new_items, turn_id)
        if repair and messages and messages[-1].role == "assistant":
            messages.pop()  # Keep the premature conclusion in replay, not as the panel's final answer.
        messages.extend(notes)
        if turn_result is not None and not repair:
            last = next((m for m in reversed(messages) if m.role == "assistant"), None)
            if last is None and status == "idle":
                last = CanvasAgentMessageCreate(role="assistant", turn_id=turn_id)
                messages.append(last)
            if last:
                last.turn_result = turn_result
            elif notes and status == "failed":
                notes[-1].turn_result = turn_result
        return {
            **with_appended_messages(current, messages, now),
            "history": [*current.history, *new_items, *([repair] if repair else [])],
            "pending_approvals": pending,
            "status": status,
            "error": error,
            **workspace.created_fields(current, context.created_node_ids if context else set()),
            "token_usage": {
                "input_tokens": current.token_usage.input_tokens + (usage.input_tokens if usage else 0),
                "output_tokens": current.token_usage.output_tokens + (usage.output_tokens if usage else 0),
            },
        }

    updated = await asyncio.to_thread(workspace.mutate, update)
    if repair and updated.status == "running" and updated.history[-1:] == [repair]:
        return updated


NO_SUMMARY_NOTE = "模型没有补充说明"


def _drop_trailing_empty_output(items: list) -> list:
    """去掉这一轮末尾没有内容的模型输出（空的 assistant 消息、单独的 reasoning）：它们留在历史里，
    下一轮发给上游时会变成空内容消息（Anthropic 拒收）或没有后续条目的 reasoning（Responses 拒收）。"""
    end = len(items)
    while end > 0:
        item = items[end - 1]
        if not isinstance(item, dict):
            break
        if not (_empty_assistant(item) or item.get("type") == "reasoning"):
            break
        end -= 1
    return items[:end]


def _has_refusal(item: dict) -> bool:
    return any(isinstance(part, dict) and part.get("type") == "refusal"
               for part in item.get("content") or [])


def _ended_without_reply(items: list) -> bool:
    """去掉末尾空输出后，最后一条不是有文字的 assistant 消息 = 这一轮模型最后什么都没说。"""
    if not items:
        return False
    last = items[-1]
    return not (isinstance(last, dict) and last.get("role") == "assistant"
                and (_output_text(last).strip() or _has_refusal(last)))


def _tools_ran_this_turn(items: list) -> bool:
    """最后一条用户消息之后有工具输出：包括确认后续跑时、确认那一步执行的工具。"""
    for item in reversed(items):
        if not isinstance(item, dict):
            continue
        if item.get("type") == "function_call_output":
            return True
        if agent_context.is_user_turn(item):
            return False
    return False


def _empty_reply_message(session: CanvasAgentSession, result: Any) -> str:
    responses = getattr(result, "raw_responses", None) or []
    usage = getattr(responses[-1], "usage", None) if responses else None
    output = int(getattr(usage, "output_tokens", 0) or 0)
    details = getattr(usage, "output_tokens_details", None)
    reasoning = int(getattr(details, "reasoning_tokens", 0) or 0)
    tokens = f"输出 {output} token" + (f"，其中思考 {reasoning}" if reasoning else "")
    return f"模型没有返回内容，可以重试或换个模型（{session.model_alias} / {session.model} · {tokens}）"


def _finish_failed(project_id, session_id, turn_id, status, message):
    return finish_failed(CanvasWorkspace(project_id, session_id), turn_id, status, message)


def _current_turn_items(history):
    start = next((i + 1 for i in range(len(history) - 1, -1, -1)
                  if agent_context.is_user_turn(history[i])), 0)
    return history[start:]


STOPPED_OUTPUT = "调用已中断，未执行。"
_PLACEHOLDER_OUTPUTS = frozenset({STOPPED_OUTPUT, INTERRUPTED_OUTPUT})


_DATA_URL_PAYLOAD = re.compile(r"data:[a-z0-9.+-]+/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]*", re.IGNORECASE)


def _clean_text(text: str) -> str:
    return redact(_DATA_URL_PAYLOAD.sub(" [已隐藏]", text))


def _sanitize(item: dict) -> dict:
    """模型输出不受我们控制：正文与工具回执里会被会话拒收的片段（整段 data URL 等）落盘前替换掉。
    只动文字字段：调用参数、协议签名（provider_data）等不透明字段原样保留。"""
    item = dict(item)
    if isinstance(item.get("output"), str):
        item["output"] = _clean_text(item["output"])
    content = item.get("content")
    if isinstance(content, str):
        item["content"] = _clean_text(content)
    elif isinstance(content, list):
        item["content"] = [{**part, "text": _clean_text(part["text"])}
                           if isinstance(part, dict) and isinstance(part.get("text"), str) else part
                           for part in content]
    return item


def _json_object(raw) -> bool:
    try:
        return isinstance(json.loads(raw or "{}"), dict)
    except (TypeError, ValueError):
        return False


def _empty_assistant(item: dict) -> bool:
    content = item.get("content")
    text = content if isinstance(content, str) else _output_text(item)
    return (item.get("type") in (None, "message") and item.get("role") == "assistant"
            and not text.strip() and (isinstance(content, str) or not _has_refusal(item)))


_REPLAYABLE = frozenset({None, "message", "function_call", "function_call_output", "reasoning"})


def _paired(items: list[dict], fill: Callable[[dict], str]) -> list[dict]:
    """把本轮条目整理成任何协议都能重放的形状。

    每串连续的调用后面紧跟这串调用的回执（按调用顺序）：Chat 协议要求工具消息直接跟在带
    tool_calls 的 assistant 消息后面，中间隔一段文字就会被拒。同一 call_id 只留第一对；
    没有回执的调用用 fill(call) 补；参数不是 JSON 对象的调用改成空参数（回执照旧说明结果）；
    空 assistant、响应末尾孤立的 reasoning、找不到调用的回执都去掉。"""
    outputs: dict[str, dict] = {}
    for item in items:
        if item.get("type") == "function_call_output":
            outputs.setdefault(item.get("call_id"), item)
    segments: list[list[dict]] = []
    current: list[dict] = []
    for index, item in enumerate(items):
        if item.get("type") not in _REPLAYABLE:
            continue  # 本地没有配置的条目（如 computer_call）各协议转换器都不认
        if item.get("type") != "function_call_output":
            current.append(item)
        elif current and (index + 1 == len(items) or items[index + 1].get("type") != "function_call_output"):
            segments.append(current)
            current = []
    if current:
        segments.append(current)
    seen: set[str] = set()
    result: list[dict] = []
    for segment in segments:
        kept, run, has_calls = [], [], False

        def flush():
            kept.extend(outputs.get(call["call_id"]) or {
                "type": "function_call_output", "call_id": call["call_id"], "output": fill(call)}
                for call in run)
            run.clear()

        for item in segment:
            if item.get("type") == "function_call":
                if item.get("call_id") in seen:
                    continue
                seen.add(item.get("call_id"))
                if not _json_object(item.get("arguments")):
                    item = {**item, "arguments": "{}"}
                run.append(item)
                has_calls = True
                kept.append(item)
                continue
            if _empty_assistant(item):
                continue
            flush()
            kept.append(item)
        flush()
        result.extend(kept if has_calls else _drop_trailing_empty_output(kept))
    return _drop_trailing_empty_output(result)


def _rows_runs(result: dict, fallback_node=None) -> dict:
    """回执里已提交的生成：批量看每项 status=submitted；单个回执的 status 是任务状态，有 run_id 就算。"""
    batch = isinstance(result.get("items"), list)
    runs = {}
    for row in result["items"] if batch else [result]:
        if not isinstance(row, dict) or not (rid := row.get("run_id") or row.get("job_id")):
            continue
        if (row.get("status") == "submitted") if batch else (
                row.get("status") not in {"rejected", "failed", "stopped"}):
            runs[rid] = row.get("result_node_id") or row.get("surface_node_id") or fallback_node
    return runs


def _lost_submissions(workspace, history):
    """回执已经写下、会话历史里却没有这次调用：进程在保存历史前退出（Auto 下直接提交的生成）。"""
    if not workspace.project_id:
        return [], {}, {}
    known, turn = set(), 0
    for item in history:
        turn += agent_context.is_user_turn(item)
        if item.get("type") == "function_call":
            known.add((turn, item.get("call_id")))
    folder = canvas_agent_submissions_dir(workspace.project_id, workspace.session_id)
    paths, runs, groups = [], {}, {}
    for path in sorted(folder.glob("*.json")) if folder.is_dir() else []:
        try:
            receipt = _read_receipt(path)
        except (OSError, ValueError):
            continue
        if (not isinstance(receipt, dict) or receipt.get("reported")
                or (receipt.get("turn"), receipt.get("call_id")) in known):
            continue
        found_runs, found_groups = _submitted_by_key(workspace.project_id, path.stem)
        runs.update(found_runs)
        runs.update(_rows_runs(_arguments(receipt.get("output"))))
        groups.update(found_groups)
        paths.append(path)
    return paths, runs, groups


def _mark_reported(paths) -> None:
    for path in paths:
        with file_lock(path.with_suffix(".lock")):
            receipt = _read_receipt(path)
            if isinstance(receipt, dict):
                atomic_write_json(path, {**receipt, "reported": True})


def _execution_record(workspace, history, items, pending, context):
    """整理本轮条目并按配对后的回执登记副作用。返回 (整理后的条目, 记录行, 仍在跑的生成数, 引用, 已登记的遗失回执)。"""
    titles = _node_titles(workspace.project_id) if workspace.project_id else {}
    interrupted, uncertain = [], []
    runs, groups = {}, {}

    def call_label(call):
        args = _arguments(call.get("arguments"))
        return call["name"] + (f"（{args['surface_node_id']}）" if args.get("surface_node_id") else "")

    def fill(call):
        cid, name = call["call_id"], call["name"]
        if workspace.project_id and name in cost.GENERATION_TOOLS | {"run_group"}:
            # 确认后执行时回执先于会话历史落盘：中途重启，回执里有真实结果或至少知道建了哪些任务。
            path = _receipt_path(workspace.project_id, workspace.session_id, cid, _turn_index(history))
            try:
                receipt = _read_receipt(path)
            except (OSError, ValueError):
                receipt = None
            if isinstance(receipt, dict) and "output" in receipt:
                return receipt["output"]
            if receipt is not None:
                found_runs, found_groups = _submitted_by_key(workspace.project_id, path.stem)
                runs.update(found_runs)
                groups.update(found_groups)
                uncertain.append(call_label(call))
                return INTERRUPTED_OUTPUT
        known = cid in pending or (context is not None and cid not in context.started_calls)
        (interrupted if known else uncertain).append(call_label(call))
        return STOPPED_OUTPUT if known else INTERRUPTED_OUTPUT

    repaired = _paired(items, fill)
    outputs = {item["call_id"]: item["output"] for item in repaired
               if item.get("type") == "function_call_output"}
    created, modified, removed = {}, {}, {}
    for call in repaired:
        if call.get("type") != "function_call":
            continue
        name, args = call["name"], _arguments(call.get("arguments"))
        result = _arguments(outputs.get(call["call_id"]))
        if name == "add_template" and result.get("group_id"):
            created.update(dict.fromkeys(result.get("node_ids") or [result["group_id"]]))
        if name == "apply_recipe":
            created.update(dict.fromkeys(result.get("node_ids", [])))
        if name == "apply_changes" and "node_ids" in result:
            created.update(dict.fromkeys(result["node_ids"]))
            modified.update(dict.fromkeys(result.get("disconnected_nodes", [])))
            removed.update(result.get("removed_nodes", {}))
            for change in args.get("changes", []):
                if not isinstance(change, dict) or change.get("op") == "remove_node":
                    continue
                for key in ("node_id", "target_node_id", "source_node_id"):
                    if node := change.get(key):
                        modified[node] = change.get("title")
        if name in cost.GENERATION_TOOLS:
            runs.update(_rows_runs(result, args.get("surface_node_id")))
        if name == "run_group" and result.get("group_run_id"):
            groups[result["group_run_id"]] = args.get("group_id")
    lost, lost_runs, lost_groups = _lost_submissions(workspace, history)
    for rid, node in lost_runs.items():
        runs.setdefault(rid, node)
    for rid, gid in lost_groups.items():
        groups.setdefault(rid, gid)
    lines = []

    def label(node):
        title = titles.get(node) or removed.get(node) or modified.get(node)
        return f"{node}「{_one_line(title, 120)}」" if title else node

    for verb, nodes in (("新建 ", created), ("修改 ", [n for n in modified if n not in created]),
                        ("删除 ", removed)):
        if nodes:
            lines.append("已改画布：" + verb + "、".join(label(n) for n in nodes))
    submitted, running, refs = _generation_record(workspace, runs, groups, titles)
    if submitted:
        lines.append("已提交生成：" + "、".join(submitted))
    if interrupted:
        lines.append("未执行：" + "、".join(interrupted))
    if uncertain:
        lines.append("中断，结果未知：" + "、".join(uncertain))
    return repaired, lines, running, refs, lost


def _generation_record(workspace, runs, groups, titles):
    from character_workflow.lib.jobs import list_jobs
    running = 0
    refs = {}
    submitted = []
    if workspace.project_id is None:
        # Job 文件也覆盖已提交但尚未返回工具回执（或仍在等待结果）的窗口。
        try:
            statuses = workspace.turn_job_statuses()
        except (ValueError, OSError):
            statuses = {}
        for jid in statuses:
            runs.setdefault(jid, None)
    elif runs:
        try:
            statuses = {job.canvas_run.run_id: tools._job_view(job, agent=False)["status"] for job in list_jobs()
                        if job.canvas_project_id == workspace.project_id and job.canvas_run
                        and job.canvas_run.run_id in runs}
        except (ValueError, OSError):
            statuses = {}
    else:
        statuses = {}
    for rid, node in runs.items():
        status = statuses.get(rid)
        fields = [node] if node else []
        submitted.append(f"{rid}（{'，'.join([*fields, status or '状态未知'])}）")
        if status and status not in vision.TERMINAL_STATUSES:
            running += 1
            if node:
                refs[node] = CanvasAgentReference(reference_id=node, kind="node", node_id=node,
                                                  title=redact(_one_line(titles.get(node, node))) or "生成节点")
            elif workspace.project_id is None:
                ref = f"output:{rid}:0"
                refs[rid] = CanvasAgentReference(reference_id=ref, kind="content", version_id=ref, title=rid)
    for rid, gid in groups.items():
        try:
            status = group_runs._load(workspace.project_id, rid)["status"]
        except (OSError, KeyError, ValueError):
            status = "状态未知"
        submitted.append(f"{rid}（{gid}，{status}）")
        if status == "running":
            running += 1
            if gid:
                refs[gid] = CanvasAgentReference(reference_id=gid, kind="node", node_id=gid,
                                                 title=redact(_one_line(titles.get(gid, gid))) or "分组")
    return submitted, running, list(refs.values())[:32]


TERMINABLE = frozenset({"running", "awaiting_approval"})


def finish_failed(workspace, turn_id, status, message, buffer=None, expect=TERMINABLE):
    """停止、失败、步数超限、服务重启的收尾：本轮已发生的条目写进历史并补齐回执，追加执行记录。

    expect：调用方看到的状态。读到的不是这些状态，或写入前会话已被别处改过（例如同时点了确认），
    什么都不做，交给对方的流程收尾。"""
    snapshot = workspace.read()
    if (snapshot.status not in expect
            or (workspace.project_id is None and workspace.active_turn != turn_id)):
        return snapshot
    # 查任务与节点标题放在会话锁外（锁顺序：项目 → 会话）。
    new_items = ([_sanitize(item) for item in buffer.interrupted_items()]
                 if buffer and len(snapshot.history) == buffer.base_length else [])
    history = [*snapshot.history, *new_items]
    items = _current_turn_items(history)
    context = buffer.context if buffer else None
    repaired, lines, running, refs, lost = _execution_record(
        workspace, history, items, {a.call_id for a in snapshot.pending_approvals}, context)
    if items or lines:
        history[len(history) - len(items):] = repaired
        record = "\n".join(["[本轮已停止的执行记录]", *(lines or ["已收到本轮模型输出，详见前面的消息与工具回执。"])])
        history.append({"role": "assistant", "content": record})
    conclusion = f"已停止，{running} 个生成仍在运行" if message == "已停止" and running else message
    error = CanvasAgentMessageCreate(role="error", turn_id=turn_id, text=conclusion,
                                     references=refs if message == "已停止" else [])

    def unchanged(current):
        return (current.status == snapshot.status and current.history == snapshot.history
                and current.pending_approvals == snapshot.pending_approvals)

    def update(current, now):
        if not unchanged(current):
            return {}
        return {**with_appended_messages(current, [error], now), "status": status,
                "error": conclusion, "pending_approvals": [], "history": history,
                **workspace.created_fields(current, context.created_node_ids if context else set())}

    try:
        result = workspace.mutate(update)
    except ValueError:
        # 整理后的历史仍存不下：至少落终态，并给已存历史里没有回执的调用补上，下一轮发得出去。
        logger.warning("agent interrupted history not persisted", exc_info=True)
        kept = _current_turn_items(snapshot.history)
        fixed = [*snapshot.history[:len(snapshot.history) - len(kept)],
                 *_paired(kept, lambda _call: INTERRUPTED_OUTPUT)]

        def fallback(current, now):
            if not unchanged(current):
                return {}
            return {**with_appended_messages(current, [error], now), "status": status,
                    "error": conclusion, "pending_approvals": [], "history": fixed}
        result = workspace.mutate(fallback)
    if result.status == status:
        discard_paused_media(workspace.project_id, workspace.session_id, _turn_index(snapshot.history))
    if lost and result.status == status and result.history == history:
        _mark_reported(lost)
    return result


# ── 会话入口（路由在线程里调用；之后由路由调度 run_turn）────────────────────────

def begin_user_turn(project_id: str, session_id: str, text: str, node_ids: list[str],
                    skill: str | None = None, *, referenced_project_ids: list[str] | None = None,
                    attachment_ids: list[str] | None = None,
                    recipe_contexts: list[str] | None = None) -> CanvasAgentSession:
    """Append the user's message and mark the session running.

    用户在输入框点选了 Skill：把它的正文直接附在本条消息里，不靠模型自己判断要不要 load_skill。"""
    item, references = user_item(project_id, text, node_ids)
    item["content"].extend(composer_context_parts(
        referenced_project_ids, recipe_contexts, project_id=project_id))
    scope = ModelScope.of(read_canvas_agent_session(project_id, session_id))
    for aid in attachment_ids or ():
        item["content"].append(_attachment_part(project_id, session_id, aid))
    rows = {kind: scope.models(kind) for kind in scope.kinds()}

    def update(current: CanvasAgentSession, now: str) -> dict:
        if current.status in {"running", "awaiting_approval"}:
            raise CanvasToolError("SESSION_BUSY", "上一轮还没结束", 409)
        if not current.model or not current.model_alias:
            raise CanvasToolError("INVALID_PARAMETERS", "请先选择对话模型", 422)
        if note := models_note(rows, current.history):
            # 紧跟用户原话，图片仍在末尾。
            item["content"].insert(1, {"type": "input_text", "text": note})
        if skill:
            checkpoint = budget.ReplayBudget.load(context_budget_path(project_id, session_id))
            prompt = skills.selected_skill_prompt(skill, current.history, compacted=checkpoint.compacted)
            item["content"].append({"type": "input_text", "text": prompt})
        message = CanvasAgentMessageCreate(
            role="user", text=redact(text), title=skill,
            references=[CanvasAgentReference(**ref) for ref in references],
        )
        title = current.title
        if not current.messages and current.title == "新对话":
            title = re.sub(r"\s+", " ", redact(text)).strip()[:40] or current.title
        return {**with_appended_messages(current, [message], now), "title": title,
                "history": [*current.history, item], "status": "running", "error": None}

    return mutate_canvas_agent_session(project_id, session_id, update)


def resolve_approvals(project_id: str, session_id: str, decisions: dict[str, bool],
                      items: dict[str, list[int]] | None = None) -> CanvasAgentSession:
    """Execute approved calls, reject the rest, append their outputs, mark running.

    items：run_generations 调用里用户勾选执行的项（下标）；没给就是全部执行。

    先认领再执行：在会话锁里把 awaiting_approval 改成 running、清空待确认，之后才执行。执行过的调用
    不能再执行（任务已建、改动已提交），所以并发的第二个裁决拿到 409；执行中出现任何异常都变成
    那个调用的错误输出，会话照常 running 让模型继续。认领后进程退出的，mark_interrupted 补输出。"""
    return resolve_workspace_approvals(CanvasWorkspace(project_id, session_id), decisions, items)


def resolve_workspace_approvals(workspace, decisions, items=None):
    items = items or {}
    from . import jimeng_quotes

    session = workspace.read()
    if session.status != "awaiting_approval":
        raise CanvasToolError("SESSION_BUSY", "没有待确认的操作", 409)
    approvals = session.pending_approvals
    if set(decisions) != {approval.call_id for approval in approvals}:
        raise CanvasToolError("INVALID_PARAMETERS", "请对每个待确认操作都给出决定", 422)
    rejected_items = _rejected_items(approvals, items)
    if _missing_dependencies(approvals, decisions, rejected_items):
        raise CanvasToolError("INVALID_PARAMETERS", "生成要用到的画布修改需要一起执行", 422)

    pending = []
    discarded = []
    changed = False
    for approval in approvals:
        quotes = _approval_credits(approval)
        for i, old in quotes.items():
            if not decisions[approval.call_id] or int(i) in rejected_items.get(approval.call_id, ()):
                discarded.append(old["quote_id"])
                continue
            if time.time() - old["quoted_at"] > jimeng_quotes.TTL:
                try:
                    fresh = jimeng_quotes.refresh(old["quote_id"], since=old["quoted_at"])
                except (ValueError, TimeoutError) as error:
                    code = error.code if isinstance(error, jimeng_quotes.QuoteError) else "QUOTE_UNAVAILABLE"
                    raise CanvasToolError(code, str(error), 422) from error
                changed |= fresh["credits"] != old["credits"]
                quotes[i] = {**old, **fresh}
        if quotes:
            raw = {**_arguments(approval.arguments), "_cobrush_credit_quotes": quotes}
            summary = _credit_summary(quotes) + "\n" + approval.summary.partition("\n")[2]
            approval = approval.model_copy(update={"arguments": json.dumps(raw), "summary": summary})
        pending.append(approval)

    def claim(current, _now):
        if current.status != "awaiting_approval" or current.pending_approvals != approvals:
            raise CanvasToolError("SESSION_BUSY", "确认状态已更新，请查看当前操作", 409)
        if changed:
            return {"pending_approvals": pending}
        return {"status": "running", "pending_approvals": []}

    updated = workspace.mutate(claim)
    if changed:
        return updated
    for identifier in discarded:
        jimeng_quotes.delete(identifier)
    spend = cost.TurnSpend(session.history) if isinstance(workspace, CanvasWorkspace) else None
    submissions = (agent_output.NodeSubmissions(_current_turn_items(session.history), workspace.project_id,
                                                workspace.session_id, _turn_index(session.history))
                   if spend is not None else None)
    if not workspace.project_id:
        workspace.repair = agent_output.RepairReceipts(_current_turn_items(session.history))
    outputs: dict[str, dict] = {}
    results: dict[str, CanvasAgentMessageCreate] = {}
    created: set[str] = set()
    # 生成排在最后执行：确认卡按同批修改预览生成的提示词、模型与参考，执行也要先让修改落地。
    # 输出与执行记录仍按调用原顺序写回。
    for approval in sorted(session.pending_approvals, key=lambda item: item.tool in cost.GENERATION_TOOLS):
        record = None
        if decisions[approval.call_id]:
            # 执行记录的估价取执行这一刻的（等待确认期间 draft 可能改过），不复用卡片上的数。
            text, new_nodes, record = workspace.execute_approved(
                session, approval, created, rejected_items.get(approval.call_id, frozenset()),
                **({"spend": spend, "submissions": submissions} if spend is not None else {}))
            if spend is not None:
                spend.finish(approval.call_id, text)
            created.update(new_nodes)
            if is_tool_error(text):
                label = tool_error_label(text)
            else:
                label = "已执行"
        else:
            text, label = "用户拒绝了这个操作。", "已拒绝"
        if record_decision := getattr(workspace, "record_decision", None):
            record_decision(approval, decisions[approval.call_id], text)
        outputs[approval.call_id] = {"type": "function_call_output", "call_id": approval.call_id,
                                     "output": text}
        results[approval.call_id] = CanvasAgentMessageCreate(role="tool", title=approval.tool, text=redact(
            record if record is not None else f"{label}\n{approval.summary}"))
    order = [approval.call_id for approval in session.pending_approvals]

    def update(current: CanvasAgentSession, now: str) -> dict:
        # 认领之后状态应仍是 running；万一已被别处改掉，也要把输出写回，不能留下没有输出的调用。
        # 已被收尾补成「中断」占位的，换成真实回执。
        start = len(current.history) - len(_current_turn_items(current.history))
        entries = [*current.history[:start], *(
            outputs[item["call_id"]] if item.get("type") == "function_call_output"
            and item.get("call_id") in outputs and item.get("output") in _PLACEHOLDER_OUTPUTS
            else item for item in current.history[start:])]
        answered = _answered_call_ids(entries[start:])
        return {**with_appended_messages(current, [results[call_id] for call_id in order], now),
                "history": [*entries,
                            *(outputs[call_id] for call_id in order if call_id not in answered)],
                **workspace.created_fields(current, created)}

    return workspace.mutate(update)


def _rejected_items(approvals: list, items: dict[str, list[int]]) -> dict[str, frozenset[int]]:
    rejected: dict[str, frozenset[int]] = {}
    for approval in approvals:
        if approval.call_id not in items:
            continue
        total = len(_generation_items(_arguments(approval.arguments)))
        chosen = set(items[approval.call_id])
        if approval.tool != "run_generations" or not chosen or not chosen <= set(range(total)):
            raise CanvasToolError("INVALID_PARAMETERS", "逐项选择只适用于批量生成，且至少选一项", 422)
        rejected[approval.call_id] = frozenset(set(range(total)) - chosen)
    return rejected


def _feeds_generation(change, node_id: str) -> bool:
    """这条修改会改变节点 node_id 上生成的输入：确认卡按它预览提示词、模型（set_draft）与参考（connect），
    见 _generation_preview 与 cost.generation_estimate。"""
    return isinstance(change, dict) and (
        (change.get("op") == "set_draft" and change.get("node_id") == node_id)
        or (change.get("op") == "connect" and change.get("target_node_id") == node_id))


def generation_dependencies(approvals: list, call_id: str,
                            rejected: frozenset[int] = frozenset()) -> set[str]:
    """生成调用 call_id（批量时只算没被去掉的项）依赖的同批 apply_changes 调用。确认卡按同批修改预览，
    所以执行这个生成必须连同这些修改一起执行。前端 CanvasAgentApprovalCard 的 generationDependencies
    是同一条规则。"""
    approval = next(item for item in approvals if item.call_id == call_id)
    arguments = _arguments(approval.arguments)
    if approval.tool == "run_generation":
        targets = [str(arguments.get("surface_node_id", ""))]
    else:
        targets = [item["surface_node_id"] for index, item in enumerate(_generation_items(arguments))
                   if index not in rejected]
    return {item.call_id for item in approvals if item.tool == "apply_changes"
            and any(_feeds_generation(change, node) for node in targets
                    for change in _arguments(item.arguments).get("changes") or [])}


def _missing_dependencies(approvals: list, decisions: dict[str, bool],
                          rejected: dict[str, frozenset[int]]) -> set[str]:
    """执行了的生成所依赖、却被拒绝的修改。"""
    return {dependency for approval in approvals
            if approval.tool in cost.GENERATION_TOOLS and decisions.get(approval.call_id)
            for dependency in generation_dependencies(approvals, approval.call_id,
                                                      rejected.get(approval.call_id, frozenset()))
            if not decisions.get(dependency)}


def _answered_call_ids(history: list) -> set[str]:
    return {item.get("call_id") for item in history
            if isinstance(item, dict) and item.get("type") == "function_call_output"}


def mark_interrupted(project_id: str, session_id: str) -> CanvasAgentSession:
    """running with no live task (server restarted mid-turn) → interrupted.

    确认后执行到一半进程退出时，历史里有调用没有输出：补一条「已中断、可能已部分生效、不要重试」，
    否则下一轮请求会因为缺少工具输出被上游拒绝。"""
    return finish_failed(CanvasWorkspace(project_id, session_id), f"turn-{int(time.time() * 1000)}",
                         "interrupted", "服务重启，这一轮已中断", expect=frozenset({"running"}))
