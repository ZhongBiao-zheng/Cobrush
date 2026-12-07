"""Studio 工作区给共用对话引擎提供会话、工具、媒体和确认摘要。"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
from collections import defaultdict, deque
from contextlib import aclosing
from datetime import datetime
from functools import cached_property
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from character_workflow.lib import agent_context, agent_output, agent_waits, data_root
from character_workflow.lib import canvas_agent_cost as cost
from character_workflow.lib import canvas_agent_library as library
from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.lib.agent_skill_catalog import SKILL_TOOLS, SkillCatalog
from character_workflow.lib import canvas_agent_vision as vision
from character_workflow.lib import studio_agent_sessions as sessions
from character_workflow.lib.canvas_agent_schema import MAX_BATCH_GENERATIONS
from character_workflow.lib.canvas_agent_tools import STOPPED_ITEM, STOPPED_SUBMISSION, TURN_STOP, _size_checks, _transparency, turn_stopped
from character_workflow.lib.canvas_tool_common import CanvasToolError
from character_workflow.lib.project_reference_assets import (
    asset_media_content,
    creation_asset_media_path,
    get_creation_asset,
)
from character_workflow.lib.jobs import list_jobs, output_slots, read_job, removed_output_slots
from character_workflow.lib.schemas import (
    CANVAS_DRAFT_PARAM_FIELDS,
    JobParams,
    StudioAgentStep,
)

INSTRUCTIONS = runtime.CORE + """

## 创作台
参考素材使用用户附件、资产或本会话结果的 media_ref；本会话结果写作 `output:<job_id>:<序号>`，序号从 0 起。
用户说「之前」「上次」「刚才那张」时，先用 search_history 找本对话的生成记录，再考虑 search_library。参考库保存已定稿素材。
用 run_generation 或 run_generations 提交，设 wait=true 一起等待并看图；超时后按 job_id 继续等待。"""


REFERENCE_FIELDS = {
    "image": "reference_images",
    "video": "reference_videos",
    "audio": "reference_audios",
}


class Message(BaseModel):
    model_config = ConfigDict(extra="forbid")
    client_message_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,100}$")
    text: str = Field(default="", max_length=40_000)
    skill: str | None = Field(default=None, max_length=64)
    attachment_ids: list[str] = Field(default_factory=list, max_length=16)
    asset_ids: list[str] = Field(default_factory=list, max_length=16)
    referenced_project_ids: list[str] = Field(default_factory=list, max_length=4)
    recipe_contexts: list[str] = Field(default_factory=list, max_length=8)


class Reference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    media_ref: str = Field(min_length=1, max_length=200)
    slot: Literal["reference", "first_frame", "last_frame"] = "reference"


def _provider_sets_resolution(row):
    # Match the Studio editor: OpenRouter omits the tier until the user selects one.
    # For a route, the editor takes the first underlying channel for this decision.
    provider = row["provider"]
    if provider is None:
        from character_workflow.lib.model_routes import find_route

        first = find_route("image", row["model"]).members[0]
        provider = first.via[0]["provider"] if first.via else first.provider
    elif provider == "atelier":
        from character_workflow.lib import keys

        key = keys.find_by_alias(row["alias"])
        model = next((m for m in key.models if m.id == row["model"]), None) if key else None
        if model and model.via:
            provider = model.via[0].provider
    return provider == "openrouter"


class Generation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["image", "video"]
    alias: str | None = None
    model: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=40_000)
    params: dict[str, str | int | float | bool] = Field(default_factory=dict, max_length=40)
    references: list[Reference] = Field(default_factory=list, max_length=16)
    count: int = Field(default=1, ge=1, le=4)

    def parameters(self, sid, model_row=None):
        allowed = CANVAS_DRAFT_PARAM_FIELDS[self.kind] - {
            "workflow_inputs",
            "creation_asset_source_title",
            "n",
        }
        unknown = self.params.keys() - allowed
        if unknown:
            hint = "。数量用顶层 count" if unknown & {"count", "n"} else ""
            raise ValueError("生成参数包含未开放的字段：" + "、".join(sorted(unknown)) + hint)
        values = {**self.params, "n": self.count}
        if self.kind == "image" and "ratio" in values:
            ratio = values["ratio"]
            if model_row:
                caps = model_row["capabilities"]
                if ratio not in (caps["ratio"] or []):
                    available = "、".join(caps["ratio"] or []) or "无"
                    raise ValueError(f"不支持图片比例 {ratio}。可用比例：{available}")
                resolutions = caps["resolution"] or []
                if (resolutions and "resolution" not in values and ratio != "auto"
                        and not _provider_sets_resolution(model_row)):
                    values["resolution"] = "2K" if "2K" in resolutions else resolutions[0]
            values.setdefault("size_mode", "auto" if ratio == "auto" else "ratio")
        params = JobParams.model_validate(values).model_dump(
            exclude_none=True
        )
        refs = sorted(
            self.references,
            key=lambda ref: {"first_frame": 0, "reference": 1, "last_frame": 2}[ref.slot],
        )
        frame_slots = [ref.slot for ref in refs if ref.slot != "reference"]
        if frame_slots:
            if (
                self.kind != "video"
                or len(frame_slots) != len(refs)
                or len(set(frame_slots)) != len(frame_slots)
            ):
                raise ValueError("首尾帧只适用于视频且每个位置只能指定一张图")
            params["frame_mode"] = (
                "firstlast" if len(frame_slots) == 2 else frame_slots[0].split("_")[0]
            )
        for ref in refs:
            path, kind = media_path(sid, ref.media_ref)
            if (frame_slots or self.kind == "image") and kind != "image":
                raise ValueError("这个参考位置需要图片")
            if not path.is_file():
                raise ValueError("参考素材文件不存在")
            field = REFERENCE_FIELDS[kind]
            params.setdefault(field, []).append(str(path))
        return params


class Submission(Generation):
    wait: bool = False


class Batch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    wait: bool = False
    items: list[Generation] = Field(min_length=1, max_length=MAX_BATCH_GENERATIONS)


class HistorySearch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str | None = None
    kind: Literal["image", "video"] | None = None
    limit: int = Field(default=8, ge=1, le=12)


def search_history(sid, search: HistorySearch):
    def submitted(job):
        try:
            return datetime.fromisoformat(job.submitted_at).timestamp()
        except (OSError, OverflowError, ValueError):
            return float("-inf")

    query = (search.query or "").casefold()
    matches = (job for job in list_jobs() if sessions.owns_job(sid, job)
               and job.status == "done" and job.output_paths
               and (search.kind is None or job.kind == search.kind)
               and query in job.prompt.casefold())
    rows, previews = [], []
    root = data_root.resolve_data_root()
    for job in sorted(matches, key=submitted, reverse=True):
        outputs = [{"media_ref": f"output:{job.job_id}:{slot}"} for slot, path in output_slots(job)
                   if (root / path).is_file()]
        if not outputs:
            continue
        rows.append({"number": len(rows) + 1, "job_id": job.job_id, "kind": job.kind.value,
                     "prompt": runtime.redact(job.prompt)[:200], "model": job.model,
                     **job.params.model_dump(include={"ratio", "size"}, exclude_none=True),
                     "submitted_at": job.submitted_at, "outputs": outputs,
                     "from_agent": bool(job.studio_agent_turn_id)})
        ref = outputs[0]["media_ref"]
        previews.append("frames:" + json.dumps({"media_ref": ref, "count": 1})
                        if job.kind == "video" else ref)
        if len(rows) == search.limit:
            break
    return {"jobs": rows, "attach_images": previews}


def items_for(tool, args):
    return (
        Batch.model_validate(args).items
        if tool == "run_generations"
        else [Submission.model_validate(args)]
    )


def studio_models(scope, kind):
    rows = scope.models(kind)
    if kind != "video":
        return rows
    # 即梦按报价生成，其余内置视频 caller 按 n 逐条提交。
    return [
        row
        if row["protocol"] == "jimeng_cli"
        else {**row, "capabilities": {**row["capabilities"], "count": {"min": 1, "max": 4}}}
        for row in rows
    ]


def check_models(items, scope):
    by_kind = {}
    for item in items:
        if item.kind not in by_kind:
            by_kind[item.kind] = {
                (row["alias"], row["model"]): row
                for row in studio_models(scope or runtime.ALL_MODELS, item.kind)
            }
        row = by_kind[item.kind].get((item.alias, item.model))
        if scope is not None and row is None:
            allowed = "、".join(f"{alias or '自动'} / {model}" for alias, model in by_kind[item.kind]) or "无"
            raise ValueError(f"当前创作设置不允许使用这个类型或模型。可用：{allowed}")
        if row is not None and item.kind == "video":
            maximum = row["capabilities"]["count"]["max"]
            if item.count > maximum:
                raise ValueError(f"该视频模型一次最多生成 {maximum} 条")
    return by_kind


def model_row(models, item):
    # 能力行只用于校验比例；查不到（含测试里替换掉的校验）就按未知能力处理。
    return ((models or {}).get(item.kind) or {}).get((item.alias, item.model))


def item_estimate(item, params):
    params = dict(params)
    alias, model = item.alias, item.model
    if item.kind == "video":
        if alias is None:
            from character_workflow.lib.model_routes import resolve_auto

            key, selected = resolve_auto("video", model, params=params, consume=False)
            alias, model = key.alias, selected.id
        params["n"] = 1
    amount = cost._estimate(item.kind, alias, model, params)
    if item.kind == "video" and amount is not None:
        amount *= item.count
    return amount


def estimate_rows(items, sid, scope=None):
    models = check_models(items, scope)
    rows = []
    for index, item in enumerate(items):
        model = model_row(models, item) or {}
        params = item.parameters(sid, model)
        amount = item_estimate(item, params)
        prompt = " ".join(runtime.redact(item.prompt).split())
        rows.append(
            {
                "index": index,
                "provider": model.get("provider"),
                "title": prompt[:40] + ("…" if len(prompt) > 40 else ""),
                "model": model.get("name") or item.model,
                "count": item.count,
                "estimate_cny": amount,
            }
        )
    return rows


def job_for(sid, job_id):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", job_id):
        raise ValueError("无效的任务 ID")
    job = read_job(job_id)
    if not sessions.owns_job(sid, job):
        raise ValueError("任务不属于当前对话")
    return job


def media_path(sid, ref):
    session = sessions.read(sid)
    if ref.startswith("upload:"):
        aid = ref[7:]
        if aid not in session.uploads or not re.fullmatch(r"[a-f0-9]{32}\.[a-z0-9]{1,8}", aid):
            raise ValueError("附件不属于当前对话")
        return sessions.upload_dir(sid) / aid, "image"
    if ref.startswith("asset:"):
        asset_id = ref[6:]
        asset = get_creation_asset(asset_id)
        media = asset_media_content(asset)
        mentioned = any(asset_id in turn.asset_ids for turn in session.turns)
        if not media or not (
            mentioned or (asset.category and not asset.project_ids
                          and media.mime_type.startswith("image/"))
        ):
            raise ValueError("素材不在本机参考库或本轮引用中")
        return creation_asset_media_path(asset_id), media.mime_type.split("/")[0]
    match = re.fullmatch(r"output:([A-Za-z0-9_-]+):(\d{1,5})", ref)
    if not match:
        raise ValueError("无法识别的媒体引用")
    job = job_for(sid, match[1])
    # 序号是稳定序号：删掉这一轮里的别的单张后，旧引用仍指向原图；指向已删的那张时明确报错。
    slot = int(match[2])
    if slot in removed_output_slots(job):
        raise ValueError("这张结果已删除")
    path = dict(output_slots(job)).get(slot)
    if path is None:
        raise ValueError("结果序号超出范围")
    return data_root.resolve_data_root() / path, job.kind.value


def result_view(sid, job_id, check=False):
    job = job_for(sid, job_id)
    outputs = []
    for index, output in output_slots(job):
        ref = f"output:{job_id}:{index}"
        row = {"index": index, "media_ref": ref, "kind": job.kind.value}
        if check:
            try:
                path = Path(output)
                if job.kind == "video":
                    from character_workflow.lib import canvas_agent_video as video

                    info = video.probe(path)
                    checks = _size_checks(job.params, info["width"], info["height"])
                    if job.params.duration:
                        ms = info["duration_ms"]
                        checks.append(
                            {
                                "name": "duration",
                                "actual": ms,
                                "expected": job.params.duration * 1000,
                                "ok": abs(ms - job.params.duration * 1000) <= 1000,
                            }
                        )
                else:
                    _, width, height = library.image_preview(path)
                    checks = [*_size_checks(job.params, width, height), _transparency(path)]
                row["checks"] = [
                    *checks,
                    {"name": "format", "actual": path.suffix.lower(), "ok": None},
                ]
            except (ValueError, OSError):
                row["error"] = "无法读取结果媒体"
        outputs.append(row)
    return {
        "job_id": job_id,
        "status": job.status.value,
        "error": runtime.redact(job.error or ""),
        "outputs": outputs,
    }


def submission_job_id(workspace, call_id, index, item, params):
    # 使用已校验的参数与引用路径，复制参考素材前取键，避免临时 UUID 破坏重入去重。
    identity = json.dumps(
        [
            workspace.session_id,
            workspace.active_turn,
            call_id,
            index,
            item.kind,
            item.alias,
            item.model,
            item.prompt,
            {k: v for k, v in params.items() if k != "jimeng_quote_id"},
        ],
        sort_keys=True,
        separators=(",", ":"),
    )
    return "studio-" + hashlib.sha256(identity.encode()).hexdigest()[:32]


def submit(workspace, item, params, call_id, index):
    from viewer_server.routes import _StudioJobCreate, _create_user_job, _store_runtime_upload

    if not call_id:
        raise ValueError("生成调用缺少唯一标识")
    jid = submission_job_id(workspace, call_id, index, item, params)
    # 与删除/停止共用外部会话锁：已取消的后台工作不能在会话清理后再创建 Job。
    with sessions.locked_session(workspace.session_id) as session:
        if session.status != "running" or session.turns[-1].turn_id != workspace.active_turn:
            raise ValueError("这一轮已结束")
        try:
            existing = job_for(workspace.session_id, jid)
        except FileNotFoundError:
            existing = None
        if existing:
            return jid
        if turn_stopped():
            raise ValueError(STOPPED_SUBMISSION)
        for field in REFERENCE_FIELDS.values():
            if paths := params.get(field):
                params[field] = [
                    str(_store_runtime_upload(path.suffix.lower(), path.read_bytes()).resolve())
                    for path in map(Path, paths)
                ]
        body = _StudioJobCreate(
            prompt=item.prompt, alias=item.alias, model=item.model, kind=item.kind, params=params
        )
        if turn_stopped():
            raise ValueError(STOPPED_SUBMISSION)
        job = _create_user_job(
            body,
            namespace="studio",
            job_id=jid,
            studio_agent_session_id=workspace.session_id,
            studio_agent_turn_id=workspace.active_turn,
        )
        runner = workspace.schedule(job.job_id)
        if runner is not None:
            workspace.runners[job.job_id] = runner
    return jid


def tool_error(error):
    if isinstance(error, ValidationError):
        return "参数错误：生成工具参数不符合要求"
    if isinstance(error, OSError):
        return "错误：无法访问本机素材或任务文件"
    return "错误：" + runtime.redact(str(getattr(error, "detail", error)))[:800]


def generation_signature(name, arguments):
    """工具重入比较使用校验后的默认值和参数类型。无效参数仍交给工具正常报错。"""
    try:
        items = items_for(name, json.loads(arguments))
        normalized = [
            item.model_dump(exclude={"wait"})
            | {"params": JobParams.model_validate(item.params).model_dump(exclude_defaults=True)}
            for item in items
        ]
    except (TypeError, ValueError):
        normalized = arguments
    return json.dumps([name, normalized], sort_keys=True, separators=(",", ":"))


class StudioWorkspace:
    event = "studio-agent"
    project_id = None

    def __init__(self, sid, schedule, notify=None):
        self.session_id = sid
        self.schedule = schedule
        self.runners = {}
        self.notify = notify
        self.active_turn = None
        self.response_times: dict[str, deque[str]] = defaultdict(deque)
        self.provider_call_ids: dict[str, str] = {}
        self.used_call_ids: set[str] = set()
        self.generation_calls: dict[tuple[str, str], tuple[str, str]] = {}
        self.generation_outputs: dict[str, str] = {}
        self.repair = agent_output.RepairReceipts()

    def model_class(self, base):
        # SDK 在执行工具和询问授权之前校验调用 ID。只为 Studio 生成的冲突分配本地 ID。
        # 继续请求厂商时恢复原始调用 / 结果配对，保留原生协议签名和 Responses item.id。
        workspace = self

        class StudioModel(base):
            async def stream_response(self, system_instructions, input, *args, **kwargs):
                stream = super().stream_response(
                    system_instructions, workspace.provider_input(input), *args, **kwargs
                )
                done = []
                async with aclosing(stream):
                    async for event in stream:
                        if event.type == "response.output_item.done":
                            done.append(event.item)
                        elif event.type == "response.completed":
                            for item in event.response.output or done:
                                workspace.identify_call(item)
                        yield event

        return StudioModel

    def provider_input(self, items):
        if not self.provider_call_ids or isinstance(items, str):
            return items
        output = []
        for item in items:
            if isinstance(item, dict) and item.get("call_id") in self.provider_call_ids:
                item = {**item, "call_id": self.provider_call_ids[item["call_id"]]}
                item.pop("studio_provider_call_id", None)
            output.append(item)
        return output

    def identify_call(self, item):
        if item.type != "function_call":
            return
        provider_id = item.call_id
        if item.name in {"run_generation", "run_generations"} and provider_id:
            signature = generation_signature(item.name, item.arguments)
            key = provider_id, signature
            if key in self.generation_calls:
                item.call_id, item.arguments = self.generation_calls[key]
            else:
                if provider_id in self.used_call_ids:
                    identity = json.dumps([self.active_turn, *key])
                    item.call_id = "call_" + hashlib.sha256(identity.encode()).hexdigest()[:32]
                self.generation_calls[key] = (item.call_id, item.arguments)
            if item.call_id != provider_id:
                item.studio_provider_call_id = provider_id
                self.provider_call_ids[item.call_id] = provider_id
        self.used_call_ids.add(item.call_id)

    def observe_response(self, response):
        # SDK 等 on_llm_end 返回才执行本次响应里的工具。重复的正文按出现顺序匹配。
        received_at = sessions.now()
        for item in response.output:
            if item.type == "message" and item.role == "assistant":
                text = runtime.redact(runtime._output_text(item.model_dump()).strip())
                self.response_times[text].append(received_at)

    def read(self):
        session = sessions.read(self.session_id)
        self.active_turn = session.turns[-1].turn_id if session.turns else None
        self.provider_call_ids.clear()
        self.used_call_ids.clear()
        self.generation_calls.clear()
        self.generation_outputs.clear()
        self.repair = agent_output.RepairReceipts(runtime._current_turn_items(session.history))
        current_turn = True
        for item in reversed(session.history):
            if agent_context.is_user_turn(item):
                current_turn = False
            if current_turn and item.get("type") == "function_call_output":
                self.generation_outputs.setdefault(item["call_id"], item["output"])
            if item.get("type") != "function_call":
                continue
            call_id = item["call_id"]
            self.used_call_ids.add(call_id)
            provider_id = item.get("studio_provider_call_id", call_id)
            if provider_id != call_id:
                self.provider_call_ids[call_id] = provider_id
            if current_turn and item["name"] in {"run_generation", "run_generations"}:
                signature = generation_signature(item["name"], item["arguments"])
                self.generation_calls[provider_id, signature] = (call_id, item["arguments"])
        return session

    def mutate(self, update):
        step_events = []

        def scoped(current, now):
            if self.active_turn and current.turns[-1].turn_id != self.active_turn:
                raise CanvasToolError("SESSION_BUSY", "对话已切换轮次", 409)
            fields = update(current, now)
            if "messages" in fields:
                for message in fields["messages"][len(current.messages) :]:
                    if message.turn_id is None:
                        message.turn_id = self.active_turn
                    if message.role == "assistant" and (
                        times := self.response_times.get(message.text)
                    ):
                        message.created_at = times.popleft()
            if current.turns and "status" in fields:
                turns = list(current.turns)
                steps = list(turns[-1].steps)
                for approval in fields.get("pending_approvals", []):
                    if not any(step.step_id == approval.call_id for step in steps):
                        steps.append(
                            StudioAgentStep(
                                step_id=approval.call_id,
                                tool=approval.tool,
                                status="running",
                                summary=approval.summary,
                            )
                        )
                if fields["status"] in {"failed", "interrupted"}:
                    terminal = fields["status"]
                    if any(step.status == "running" for step in steps):
                        steps = [
                            step.model_copy(update={"status": terminal})
                            if step.status == "running"
                            else step
                            for step in steps
                        ]
                    else:
                        steps.append(
                            StudioAgentStep(
                                step_id=f"model-{turns[-1].turn_id}",
                                tool="model",
                                status=terminal,
                                summary=runtime.redact(fields.get("error") or ""),
                            )
                        )
                turns[-1] = turns[-1].model_copy(
                    update={"status": fields["status"], "steps": steps}
                )
                fields["turns"] = turns
            if self.notify and "turns" in fields:
                previous = {step.step_id: step for step in current.turns[-1].steps}
                step_events.extend(
                    step for step in fields["turns"][-1].steps if previous.get(step.step_id) != step
                )
            return fields

        session = sessions.mutate(self.session_id, scoped)
        for step in step_events:
            self.notify(self.event, {**self.address(), "kind": "step", "step": step.model_dump()})
        return session

    def budget_path(self):
        return sessions.context_budget_path(self.session_id)

    def turn_id(self, session):
        return session.turns[-1].turn_id

    def address(self):
        return {"session_id": self.session_id, "turn_id": self.active_turn}

    @cached_property
    def catalog(self):
        return sessions.skill_catalog(self.session_id) if self.session_id else SkillCatalog.capture()

    def instructions(self, session):
        return INSTRUCTIONS + runtime.CREATION_MODE_PROMPTS[session.creation_mode] + self.catalog.directory()[0]

    missing_image = "（引用的素材已不可用）"

    def media(self, ref):
        try:
            if ref.startswith(vision.PREVIEW_PREFIX):
                return vision.preview_data_url(ref)
            if ref.startswith("frames:"):
                from character_workflow.lib import canvas_agent_video as video

                payload = json.loads(ref[7:])
                path, kind = media_path(self.session_id, payload["media_ref"])
                if kind != "video":
                    return None
                _, _, body = video.contact_sheet_for(
                    path, payload.get("count", 6), payload.get("start_ms"), payload.get("end_ms")
                )
                return "data:image/jpeg;base64," + base64.b64encode(body).decode("ascii")
            path, kind = media_path(self.session_id, ref)
            return library.image_preview(path)[0] if kind == "image" else None
        except (KeyError, OSError, ValueError):
            return None

    def record_decision(self, approval, approved, output):
        if approved:
            self.finish_step(approval.call_id, approval.tool, output)
        else:
            self.record_step(approval.call_id, approval.tool, "rejected", approval.summary)

    def finish_step(self, call_id, tool, output):
        status, summary = "completed", ""
        if runtime.is_tool_error(output):
            status, summary = "failed", runtime.tool_error_label(output)
        elif tool == "run_generations":
            result = json.loads(output)
            summary = runtime.generations_outcome(output) or ""
            if result.get("failed"):
                status = "failed"
        self.record_step(call_id, tool, status, summary)

    def record_step(self, call_id, tool, status, summary):
        def update(current, now):
            if current.status != "running":
                return {}
            turns = list(current.turns)
            steps = {step.step_id: step for step in turns[-1].steps}
            old = steps.get(call_id)
            steps[call_id] = StudioAgentStep(
                step_id=call_id,
                tool=tool,
                status=status,
                summary=runtime.redact(summary)[:800] or (old.summary if old else ""),
            )
            turns[-1] = turns[-1].model_copy(update={"steps": list(steps.values())})
            return {"turns": turns}

        self.mutate(update)

    def turn_job_statuses(self):
        return {job.job_id: job.status.value for job in list_jobs()
                if job.studio_agent_session_id == self.session_id
                and job.studio_agent_turn_id == self.active_turn}

    def messages(self, items, turn_id):
        return runtime.display_messages(
            items, turn_id, describe=self.describe_tool
        )

    @staticmethod
    def describe_tool(tool, args):
        if tool == "run_generation":
            return "提交生成任务"
        if tool == "run_generations":
            return "批量提交生成任务"
        return runtime.summarize_call(tool, args)

    def created_fields(self, current, created):
        return {}

    def summary(self, tool, args, changes):
        if tool in {"run_generation", "run_generations"}:
            try:
                rows = self.repair.quote_rows(tool, args, estimate_rows(items_for(tool, args), self.session_id))
            except (OSError, ValueError, TypeError, LookupError):
                return "生成参数或参考素材无效，无法估价"
            amount = sum(row["estimate_cny"] or 0 for row in rows)
            priced = sum(row["estimate_cny"] is not None for row in rows)
            label = f"预计 {amount:g} 元" if priced else "未计价"
            total = f"{len(rows)} 项生成，{label}" + (
                f"（{len(rows) - priced} 项未计价）" if 0 < priced < len(rows) else ""
            )
            return "\n".join(
                [
                    total,
                    *(f"{row['model']} · {row['count']} 份 · {row['title']}" for row in rows),
                ]
            )
        return self.describe_tool(tool, args)

    def credit_quotes(self, name, args, session):
        from . import jimeng_quotes
        from .keys import find_by_alias
        from .image_size import normalize_image_size_params
        from .library_subjects import expand
        items = items_for(name, args)
        duplicates = self.repair.duplicates(name, args) if self.repair.active else {}
        quotes = {}
        for i, item in enumerate(items):
            if i in duplicates or item.alias is None:
                continue
            key = find_by_alias(item.alias)
            if key is None or key.provider != "jimeng_cli":
                continue
            models = check_models([item], runtime.ModelScope.of(session))
            params = item.parameters(self.session_id, model_row(models, item))
            if item.kind == "image":
                params = normalize_image_size_params(key, item.model, params)
            frozen = JobParams(**params)
            prompt = expand(item.prompt, frozen, item.model, mode=item.kind)
            quotes[str(i)] = jimeng_quotes.create(key.alias, item.model, item.kind, prompt, frozen)
        return quotes

    def execute_approved(self, session, approval, created, rejected):
        self.approved_credits = {approval.call_id: runtime._approval_credits(approval)}
        return (
            self.invoke_sync(
                approval.tool,
                runtime._arguments(approval.arguments),
                runtime.ModelScope.of(session),
                approval.call_id,
                rejected,
            ),
            set(),
            None,
        )

    def invoke_sync(self, name, args, scope, call_id, rejected=frozenset()):
        def invoke(excluded):
            try:
                result = self.execute(name, args, scope, call_id, excluded)
                return json.dumps(result, ensure_ascii=False), []
            except Exception as error:
                return tool_error(error), []

        if name in cost.GENERATION_TOOLS:
            return self.repair.submit(name, args, rejected, invoke)[0]
        return invoke(rejected)[0]

    def execute(self, name, args, scope, call_id, rejected):
        sid = self.session_id
        if name in {"run_generation", "run_generations"}:
            items = items_for(name, args)
            chosen = {index: item for index, item in enumerate(items) if index not in rejected}
            models = check_models(chosen.values(), scope)
            prepared = {index: item.parameters(sid, model_row(models, item))
                        for index, item in chosen.items()}
            prices = [None] * len(items)
            rows = []
            for index, item in enumerate(items):
                row = {"index": index, "status": "rejected"}
                if index not in rejected and name == "run_generations" and turn_stopped():
                    row.update(status="stopped", reason=STOPPED_ITEM)
                elif index not in rejected:
                    try:
                        prices[index] = item_estimate(item, prepared[index])
                        if quote := getattr(self, "approved_credits", {}).get(call_id, {}).get(str(index)):
                            prepared[index]["jimeng_quote_id"] = quote["quote_id"]
                        jid = submit(self, item, prepared[index], call_id, index)
                        row.update(status="submitted", job_id=jid, submitted_estimate_cny=prices[index])
                    except Exception as error:
                        if name == "run_generation":
                            raise
                        row.update(
                            status="failed",
                            error=tool_error(error),
                        )
                rows.append(row)
            amount = sum(prices[row["index"]] or 0 for row in rows if row["status"] == "submitted")
            estimate = {"submitted_estimate_cny": round(amount, 6)} if amount else {}
            if name == "run_generation":
                return {**rows[0], **estimate}
            return {
                "items": rows,
                **estimate,
                **{
                    state: sum(row["status"] == state for row in rows)
                    for state in ("submitted", "failed", "rejected", "stopped")
                    if state != "stopped" or any(row["status"] == "stopped" for row in rows)
                },
            }
        if name == "list_models":
            kinds = [args["mode"]] if args.get("mode") else scope.kinds()
            return {"models": [row for kind in kinds for row in studio_models(scope, kind)]}
        if name == "search_library":
            limit = int(args.get("limit", 12))
            if not 1 <= limit <= 12:
                raise ValueError("limit 需为 1–12")
            # 创作台对话不属于任何画布项目：项目里的定稿素材只有用户引用了才用。
            return library.search_library(None, args.get("category"), limit, unassigned_only=True)
        if name == "search_history":
            return search_history(sid, HistorySearch.model_validate(args))
        if name in SKILL_TOOLS:
            return self.catalog.execute(name, args)
        if name in {"get_run", "check_run"}:
            return result_view(sid, args["job_id"], name == "check_run")
        if name in {"read_media", "read_video_frames"}:
            path, kind = media_path(sid, args["media_ref"])
            if kind == "video":
                from character_workflow.lib import canvas_agent_video as video

                info = video.probe(path)
                if name == "read_media":
                    return {"kind": kind, **info}
                if not 1 <= args.get("count", 6) <= 12:
                    raise ValueError("需要视频素材与 1–12 帧")
                frames = video.sample_indices(
                    info, args.get("count", 6), args.get("start_ms"), args.get("end_ms")
                )
                return {**info, "frames": frames, "attach_images": ["frames:" + json.dumps(args)]}
            if name == "read_video_frames":
                raise ValueError("需要视频素材与 1–12 帧")
            if kind == "image":
                _, width, height = library.image_preview(path)
                return {
                    "kind": kind,
                    "width": width,
                    "height": height,
                    "attach_images": [args["media_ref"]],
                }
            if kind == "audio":
                from character_workflow.lib import canvas_agent_audio as audio
                try:
                    return {"kind": kind, "audio_metrics": audio.inspect_audio(path)}
                except audio.AudioReadError as error:
                    return {"kind": kind, "audio_error": str(error)}
            return {"kind": kind}
        raise ValueError("这个工具不属于创作台")

    async def wait(self, ids):
        if not isinstance(ids, list) or not 1 <= len(ids) <= MAX_BATCH_GENERATIONS:
            raise ValueError("需要 1–20 个任务 ID")

        def lookup(jid):
            try:
                return result_view(self.session_id, jid)
            except (OSError, ValueError) as error:
                return {"lookup_error": runtime.redact(str(error))}

        try:
            views = await vision.wait_for_runs({jid: lambda jid=jid: lookup(jid) for jid in ids},
                                               id_field="job_id",
                                               wake_on=[self.runners[jid] for jid in ids if jid in self.runners])
        except agent_waits.WaitDetached as detached:
            return detached.receipt
        images = {}
        for jid, view in views.items():
            if view.get("outputs"):
                view.update(await asyncio.to_thread(result_view, self.session_id, jid, True))
                images[jid] = [
                    row["media_ref"]
                    if row["kind"] == "image"
                    else "frames:" + json.dumps({"media_ref": row["media_ref"]})
                    for row in view["outputs"]
                ]
        attached, omitted = vision.pick_attachments(images)
        return {"runs": views, "attach_images": attached, "omitted": omitted}

    async def waited_output(self, output):
        if runtime.is_tool_error(output):
            return output
        receipt = runtime._arguments(output)
        ids = [row["job_id"] for row in receipt.get("items", [receipt]) if row.get("job_id")]
        if not ids or "runs" in receipt:
            return output
        try:
            result = await self.wait(ids)
        except (OSError, ValueError, KeyError) as error:
            result = {"runs": {jid: {"lookup_error": tool_error(error)} for jid in ids}}
        return json.dumps({**receipt, **result}, ensure_ascii=False)

    async def wait_for_approved(self, history, waits):
        # Approval handlers commit receipts before returning to the event loop. Replace each
        # receipt in-place before the resumed model request, keeping even an interrupted wait safe.
        waiting = set()
        start = len(history) - len(runtime._current_turn_items(history))
        for index in range(start, len(history)):
            item = history[index]
            cid = item.get("call_id")
            if item.get("type") == "function_call" and item["name"] in cost.GENERATION_TOOLS:
                if runtime._arguments(item.get("arguments")).get("wait") is True:
                    waiting.add(cid)
            elif item.get("type") == "function_call_output" and cid in waiting:
                waiting.discard(cid)
                with agent_waits.tool(waits, cid):
                    text = await self.waited_output(item["output"])
                if text != item["output"]:
                    history[index] = {**item, "output": text}
                    def replace(current, now):
                        entries = list(current.history)
                        entries[index] = history[index]
                        return {"history": entries}
                    await asyncio.to_thread(self.mutate, replace)
                    self.generation_outputs[cid] = text

    def tools(self):
        from agents import FunctionTool

        names = (
            "ask_user_choice",
            "list_models",
            "search_library",
            "search_history",
            "list_skills",
            "load_skill",
            "read_skill_file",
            "get_run",
            "check_run",
            "wait_for_run",
            "wait_for_runs",
            "read_media",
            "read_video_frames",
            "run_generation",
            "run_generations",
        )

        def build(name):
            # SDK 继续派发无需确认的工具；估价失败的这一次调用只能返回错误，不能执行任何生成。
            invalid_calls = {}
            if name == "search_history":
                description = "按提示词和类型查找本对话已完成的生成记录，附编号联系表，可用 media_ref 引用。"
                schema = HistorySearch.model_json_schema()
            else:
                description, schema = runtime.TOOL_SPECS[name]
            if name in {"run_generation", "run_generations"}:
                schema = runtime._inline_refs(
                    (Submission if name == "run_generation" else Batch).model_json_schema()
                )
                description = (
                    "提交付费 Studio 生成，数量用生成项顶层 count。图片的 params.ratio、params.resolution "
                    "按 list_models 的可用值填写。返回 job_id，wait=true 时同时返回结果和预览；部分成功保留，禁止自动重试。"
                )
            else:
                schema = json.loads(
                    json.dumps(schema)
                    .replace('"version_id"', '"media_ref"')
                    .replace('"run_id"', '"job_id"')
                    .replace('"run_ids"', '"job_ids"')
                )
                description = description.replace("本项目", "本机").replace("run_id", "job_id")

            async def invoke(ctx, raw):
                call_id = ctx.tool_call_id
                ctx.context.started_calls.add(call_id)
                if name in cost.GENERATION_TOOLS and not ctx.context.choices and call_id in self.generation_outputs:
                    return self.generation_outputs[call_id]
                try:
                    args = json.loads(raw or "{}")
                    await asyncio.to_thread(
                        self.record_step, call_id, name, "running", self.describe_tool(name, args)
                    )
                    if name == "ask_user_choice":
                        output = agent_output.ask_choice(ctx.context, args)
                    elif name in cost.GENERATION_TOOLS and ctx.context.choices:
                        output = agent_output.CHOICE_BLOCK
                    elif call_id in invalid_calls:
                        output = invalid_calls.pop(call_id)
                    elif name == "read_media" and str(args.get("media_ref", "")).startswith(vision.PREVIEW_PREFIX):
                        output = await runtime.read_session_preview(
                            args["media_ref"], ctx.context, lambda: sessions.read(self.session_id))
                    elif name.startswith("wait_for_"):
                        ids = args["job_ids"] if name == "wait_for_runs" else [args["job_id"]]
                        with agent_waits.tool(ctx.context.waits, call_id):
                            output = json.dumps(await self.wait(ids), ensure_ascii=False)
                    else:
                        TURN_STOP.set(ctx.context.stop)
                        work = asyncio.to_thread(self.invoke_sync, name, args, ctx.context.scope, call_id)
                        if name in cost.GENERATION_TOOLS:
                            output = await ctx.context.write(call_id, work)
                            if args.get("wait") is True:
                                with agent_waits.tool(ctx.context.waits, call_id):
                                    output = await self.waited_output(output)
                            self.generation_outputs[call_id] = output
                        else:
                            output = await work
                except (OSError, ValueError, KeyError, TypeError) as error:
                    output = tool_error(error)
                if name == "read_skill_file":
                    refs = vision.attached_ids({"type": "function_call_output", "output": output})
                    ctx.context.preview_refs.update(ref for ref in refs if ref.startswith(vision.PREVIEW_PREFIX))
                if name in cost.GENERATION_TOOLS:
                    ctx.context.spend.finish(call_id, output)
                await asyncio.to_thread(self.finish_step, call_id, name, output)
                return output

            async def approval(ctx, args, call_id):
                # 用户裁决后从已存历史开启新 SDK run；同一调用重放原结果，含拒绝与部分成功。
                if ctx.context.choices or call_id in self.generation_outputs:
                    return False
                duplicates = await asyncio.to_thread(self.repair.duplicates, name, args) if self.repair.active else {}
                if duplicates and len(duplicates) == len(args.get("items", [args])):
                    return False
                try:
                    rows = await asyncio.to_thread(
                        estimate_rows, items_for(name, args), self.session_id, ctx.context.scope
                    )
                except (OSError, ValueError, TypeError, LookupError) as error:
                    invalid_calls[call_id] = tool_error(error)
                    return False
                if any(row.get("provider") == "jimeng_cli" for i, row in enumerate(rows) if i not in duplicates):
                    return True
                return ctx.context.permission_mode != "auto" or ctx.context.spend.requires_approval(
                    call_id, [row["estimate_cny"] for i, row in enumerate(rows) if i not in duplicates]
                )

            return FunctionTool(
                name=name,
                description=description,
                params_json_schema=self.catalog.schema(name, schema),
                strict_json_schema=False,
                on_invoke_tool=invoke,
                needs_approval=approval if name.startswith("run_generation") else False,
            )

        return [build(name) for name in names
                if self.catalog.descriptions or name not in {"load_skill", "read_skill_file"}]
