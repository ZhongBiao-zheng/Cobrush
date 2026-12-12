"""本机用量与网关账本查询，授权由 LOCAL_MANAGEMENT 管理。"""
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from character_workflow.lib import canvas_projects, gateway_keys, gateway_tasks, jobs
from character_workflow.lib.generation_pricing import VideoRate, video_rate
from character_workflow.lib.schemas import JobParams, UsageResponse, UsageTasksResponse
from character_workflow.lib.usage_stats import (
    aggregate_usage, mine_records, range_start, team_records, usage_tasks,
)

usage_router = APIRouter(prefix="/api")


class PricingEstimateRequest(BaseModel):
    alias: str
    model: str
    kind: Literal["image", "video"]
    params: JobParams = Field(default_factory=JobParams)


class PricingBatchItem(BaseModel):
    alias: str
    model: str


class PricingBatchRequest(BaseModel):
    # 音频返回单价：语音每千字、音乐每首（模型菜单展示用）。
    kind: Literal["image", "video", "audio"]
    params: JobParams = Field(default_factory=JobParams)
    items: list[PricingBatchItem] = Field(max_length=500)


class VideoRateItem(BaseModel):
    alias: str
    model_id: str


class VideoRatesRequest(BaseModel):
    items: list[VideoRateItem] = Field(max_length=200)


class VideoRatesResponse(BaseModel):
    rates: dict[str, VideoRate | None]


@usage_router.post("/pricing/video-rates")
def pricing_video_rates(body: VideoRatesRequest) -> VideoRatesResponse:
    from character_workflow.lib.keys import read_keys_db

    models = {(key.alias, model.id): (key, model) for key in read_keys_db().keys
              for model in key.models}
    rates = {}
    for item in body.items:
        selected = models.get((item.alias, item.model_id))
        rates[f"{item.alias}:{item.model_id}"] = video_rate(*selected) if selected else None
    return VideoRatesResponse(rates=rates)


@usage_router.get("/models/durations")
def get_model_durations() -> dict[str, float]:
    from character_workflow.lib.model_durations import model_durations

    return model_durations()


def _auto_estimate(kind: str, model: str, params: dict) -> float | None:
    from character_workflow.lib.model_routes import find_route, member_estimate, ordered_members

    try:
        members = ordered_members(find_route(kind, model), params=params)
        return member_estimate(members[0], kind, params) if members else None
    except LookupError:
        return None


@usage_router.post("/pricing/estimate-batch")
def pricing_estimate_batch(body: PricingBatchRequest) -> dict[str, float | None]:
    from character_workflow.lib.generation_pricing import estimate_submission
    from character_workflow.lib.keys import find_by_alias

    params = body.params.model_dump(exclude_none=True)
    result = {}
    for item in body.items:
        cost = None
        if item.alias == "@auto":
            cost = _auto_estimate(body.kind, item.model, params)
        else:
            key = find_by_alias(item.alias)
            if key is not None:
                cost = estimate_submission(key, item.model, body.kind, params)
        result[f"{item.alias}:{item.model}"] = cost
    return result


@usage_router.post("/pricing/estimate")
def pricing_estimate(body: PricingEstimateRequest) -> dict:
    from character_workflow.lib.generation_pricing import estimate_submission
    from character_workflow.lib.keys import find_by_alias

    params = body.params.model_dump(exclude_none=True)
    if body.alias == "@auto":
        return {"estimated_cost_cny": _auto_estimate(body.kind, body.model, params)}
    key = find_by_alias(body.alias)
    if key is None:
        raise HTTPException(404, "渠道不存在")
    return {"estimated_cost_cny": estimate_submission(key, body.model, body.kind, params)}


@usage_router.get("/pricing/tokendance")
def tokendance_pricing() -> dict:
    """TokenDance 价格快照（服务启动时同步），前端估价与服务端冻结共用这一份。"""
    from character_workflow.lib.tokendance_prices import load_snapshot

    return load_snapshot()


@usage_router.get("/usage/key-last-used")
def key_last_used() -> dict[str, str]:
    """供应商列表的「最近使用」：alias → 最近一次提交时间。"""
    return jobs.last_used_by_alias()


def _agent_records(projects, names: dict[str, str], now: datetime) -> list[dict]:
    """画布内置 Agent 调对话模型的花费（.runtime/agent-usage），按会话、日期、模型合成一条。"""
    from character_workflow.lib import agent_usage
    from character_workflow.lib.canvas_agent_sessions import list_canvas_agent_sessions

    rows = agent_usage.read_rows()
    if not rows:
        return []
    titles = {(item.project_id, item.session_id): item.title for project in projects
              for item in list_canvas_agent_sessions(project.project_id).sessions}
    if any(row.get("workspace") == "studio" for row in rows):
        from character_workflow.lib.studio_agent_sessions import summaries
        titles.update({(None, row["session_id"]): row["title"] for row in summaries()})
    return agent_usage.usage_records(rows, titles, names, now)


def _usage_records(scope: str, period: str, now: datetime) -> tuple[list[dict], list[dict]]:
    members = []
    if scope == "mine":
        projects = canvas_projects.list_canvas_projects()
        names = {project.project_id: project.name for project in projects}
        records = mine_records(jobs.list_jobs(), names, jobs.list_usage_archive()) \
            + _agent_records(projects, names, now)
    else:
        config = gateway_keys.read_config()
        if not config.enabled:
            raise HTTPException(404, "网关未开启")
        members = [{"id": key.id, "name": key.name} for key in config.keys if not key.revoked_at]
        start = range_start(period, now)
        if start is None:
            months = sorted(path.stem for path in gateway_tasks.usage_file("_").parent.glob("*.jsonl"))
            start = datetime.strptime(months[0], "%Y-%m").astimezone() if months else now
        else:
            start -= now - start
        rows = gateway_tasks.read_usage_range(start, now)
        records = team_records(rows, set())
    return records, members


@usage_router.get("/usage", response_model=UsageResponse, response_model_exclude_unset=True)
def get_usage(
    scope: Literal["mine", "team"] = "mine",
    range: Literal["today", "7d", "30d", "90d", "all"] = "30d",
    source: Literal["all", "local", "lan"] = "all", member: str | None = None,
) -> dict:
    now = datetime.now().astimezone()
    records, members = _usage_records(scope, range, now)
    return aggregate_usage(
        records, scope=scope, period=range, now=now, source=source, member=member, members=members,
    )


@usage_router.get("/usage/tasks", response_model=UsageTasksResponse, response_model_exclude_unset=True)
def get_usage_tasks(
    scope: Literal["mine", "team"] = "mine",
    range: Literal["today", "7d", "30d", "90d", "all"] = "30d",
    source: Literal["all", "local", "lan"] = "all", member: str | None = None,
    status: Literal["all", "done", "failed", "unpriced"] = "all",
    offset: int = Query(default=0, ge=0), limit: int = Query(default=50, ge=1, le=200),
    project: str | None = None, model: str | None = None,
    alias: str | None = None, kind: str | None = None,
) -> dict:
    now = datetime.now().astimezone()
    records, _ = _usage_records(scope, range, now)
    return usage_tasks(records, scope=scope, period=range, now=now, source=source,
                       member=member, status=status, offset=offset, limit=limit,
                       project=project, model=model, alias=alias, kind=kind)
