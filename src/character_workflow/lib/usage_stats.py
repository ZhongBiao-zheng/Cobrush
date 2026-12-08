"""用量归一化与聚合。纯计算，不读取文件，也不改变任务状态。"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta
from urllib.parse import quote, urlencode

from .collab_borrow import is_borrowed, staged_canvas_name
from .canvas_runs import canvas_numbering_prefix
from .schemas import Job


def local_time(value: str, now: datetime) -> datetime:
    return datetime.fromisoformat(value).astimezone(now.tzinfo)


def range_start(period: str, now: datetime) -> datetime | None:
    if period == "all":
        return None
    days = {"today": 1, "7d": 7, "30d": 30, "90d": 90}[period]
    return now.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=days - 1)


def assist_project_id(job: Job) -> str | None:
    value = (job.params.model_extra or {}).get("assist_project_id") if job.namespace == "assist" else None
    return value if isinstance(value, str) and value else None


def job_location(job: Job) -> str | None:
    def q(value: str) -> str:
        return quote(value, safe="")
    project_id = job.canvas_project_id or assist_project_id(job)
    if project_id:
        return f"/canvas/{q(project_id)}"
    if job.namespace == "studio":
        return "/studio"
    return None


def user_prompt(job: Job) -> str:
    """画布冻结时补在开头的参考素材编号是内部模板，展示时只留画师自己写的内容。"""
    if job.canvas_run is None:
        return job.prompt
    return job.prompt.removeprefix(canvas_numbering_prefix(job.canvas_run.snapshot.inputs))


def mine_records(
    jobs: list[Job], canvas_names: dict[str, str], archived: list[Job] | None = None,
) -> list[dict]:
    """`archived` 是删除时留在用量侧的任务记录：产物已进回收站或已清空，花费照样计入；
    仍在任务列表里的（已还原）以现存记录为准。"""
    live = {job.job_id for job in jobs}
    gone = {job.job_id for job in archived or [] if job.job_id not in live}
    records = []
    for job in [*jobs, *(job for job in archived or [] if job.job_id in gone)]:
        guest_name = job.params.collab_guest_name if is_borrowed(job) else None
        stage_name = staged_canvas_name(job)
        assist = job.namespace == "assist"
        # 已停止的任务一般不计；但停止后主机仍跑完并扣了费、回写到这条上的（第 6 批 6-2a）按实际扣费计入。
        settled_charge = job.status == "canceled" and (job.params.actual_cost_cny or 0) > 0
        if (job.kind not in {"image", "video", "audio"} and not (assist or guest_name or stage_name or job.provider == "workbuddy")) \
                or job.status == "pending_confirm" or (job.status == "canceled" and not settled_charge):
            continue
        cost = job.params.actual_cost_cny
        if cost is None and job.status != "failed":
            cost = job.params.estimated_cost_cny
        if job.provider == "jimeng_cli":
            cost = None
        # 「项目」回答这笔钱花在哪：画布按项目，创作台本身没有项目，整体算「创作台」；
        # 画布项目被删后找不到名字，单独标出来，不和创作台混在一起。
        # 画布里发起的辅助调用（剧本解析）把项目记在 params 里：Job.canvas_project_id 只给画布生成用。
        project_id = job.canvas_project_id or (assist_project_id(job) if assist else None)
        if project_id:
            project_key = f"canvas:{project_id}"
            label = stage_name or canvas_names.get(project_id, "已删除的项目")
        elif assist:
            project_key, label = "assist", "接口配置"
        else:
            project_key, label = "studio", "创作台"
        records.append({
            # 没有价格的成功任务记 None（未计价），不能当成免费；失败且无实际账单按 0 计。
            "id": job.job_id, "cost_cny": cost if cost is not None or job.status != "failed" else 0,
            **({"subscription": True} if job.provider in {"chatgpt", "workbuddy"} else {}),
            **{name: value for name in ("runninghub_money", "runninghub_coins")
               if (value := getattr(job.params, name)) is not None},
            **({"jimeng_credits": job.params.jimeng_credits if job.status in {"done", "partial"} else None}
               if job.provider == "jimeng_cli" else {}),
            "at": job.submitted_at, "alias": job.alias, "status": job.status.value,
            "duration_s": max(0, (datetime.fromisoformat(job.completed_at)
                - datetime.fromisoformat(job.submitted_at)).total_seconds())
            if job.completed_at and job.status in {"done", "failed"} else None,
            "project_label": label, "member_label": f"共享画布 · {guest_name}" if guest_name else None,
            "kind": job.kind.value, "model": job.model, "label": label,
            "project": project_key, "source": "lan" if job.provider == "atelier" else "local",
            "failed": job.status == "failed", "prompt": user_prompt(job)[:120],
            "thumb_url": "/api/raw?" + urlencode({"job_id": job.job_id, "path": job.output_paths[0]})
            if job.output_paths and job.job_id not in gone else None,
            "href": job_location(job) if job.job_id not in gone else None,
        })
    return records


def team_records(rows: list[dict], available_outputs: set[str]) -> list[dict]:
    from .gateway_tasks import is_unpriced

    # 未计价的成功任务记 None（计入「未计价」），不能按配额账本里的 0 当成免费。
    return [{
        "id": row.get("task_id", ""),
        "cost_cny": None if is_unpriced(row) else row.get("charged_cny") or 0,
        "at": row["time"], "kind": row.get("kind", "image"),
        "model": row.get("model_id") or row.get("route_id") or "未知模型",
        "label": row.get("key_name", "未知成员"), "member": row.get("key_id", ""),
        "source": "lan", "failed": row.get("status") == "failed",
        "alias": row.get("member_alias"), "status": row.get("status", "done"),
        "duration_s": row.get("duration_s"), "project_label": None,
        "member_label": row.get("key_name", "未知成员"),
        "thumb_url": f"/api/gateway/tasks/{quote(row['task_id'], safe='')}/outputs/0"
        if row.get("task_id") in available_outputs else None, "href": None,
    } for row in rows]


def select_usage(
    records: list[dict], *, scope: str, period: str, now: datetime,
    source: str = "all", member: str | None = None,
) -> tuple:
    start = range_start(period, now)
    dated = [(row, local_time(row["at"], now)) for row in records]
    start = start or min((at for _, at in dated if at <= now), default=now).replace(
        hour=0, minute=0, second=0, microsecond=0)
    sources = sorted({row["source"] for row, at in dated if start <= at <= now})
    selected = [(row, at) for row, at in dated
                if (scope != "mine" or source == "all" or row["source"] == source)
                and (scope != "team" or not member or row.get("member") == member)]
    current = [(row, at) for row, at in selected if start <= at <= now]

    return start, sources, selected, current


def usage_kind(kind: str) -> str:
    return "image" if kind in {"image_edit", "layer_split"} else kind


def _unpriced(row):
    return row["cost_cny"] is None and "jimeng_credits" not in row


def usage_tasks(
    records: list[dict], *, scope: str, period: str, now: datetime,
    source: str = "all", member: str | None = None, status: str = "all",
    offset: int = 0, limit: int = 50,
    project: str | None = None, model: str | None = None,
    alias: str | None = None, kind: str | None = None,
) -> dict:
    _, _, _, current = select_usage(records, scope=scope, period=period, now=now,
                                     source=source, member=member)
    filtered = [(row, at) for row, at in current if (status == "all"
                or (status == "unpriced" and _unpriced(row))
                or row["status"] == status)
                and (not project or row.get("project") == project)
                and (not model or row["model"] == model)
                and (not alias or row.get("alias") == alias)
                and (not kind or usage_kind(row["kind"]) == kind)]
    filtered.sort(key=lambda pair: (-pair[1].timestamp(), pair[0]["id"]))
    rows = []
    for row, at in filtered[offset:offset + limit]:
        item = {key: value for key, value in row.items() if key not in {"project", "member", "failed"}}
        item["at"] = at.isoformat()
        item["project_key"] = row.get("project")
        item["member_key"] = row.get("member")
        rows.append(item)
    end = offset + len(rows)
    return {"rows": rows, "total": len(filtered),
            "next_offset": end if end < len(filtered) else None}


def aggregate_usage(
    records: list[dict], *, scope: str, period: str, now: datetime,
    source: str = "all", member: str | None = None, members: list[dict] | None = None,
) -> dict:
    start, sources, selected, current = select_usage(
        records, scope=scope, period=period, now=now, source=source, member=member,
    )
    previous_start = start - (now - start)

    def cost(row: dict) -> float:
        return row["cost_cny"] or 0

    previous = sum(cost(row) for row, at in selected if previous_start <= at < start)
    bucket = "day" if period in {"today", "7d", "30d"} else "week"

    def bucket_start(at):
        day = at.replace(hour=0, minute=0, second=0, microsecond=0)
        return day if bucket == "day" else day - timedelta(days=day.weekday())

    trend = {}
    cursor = bucket_start(start)
    while cursor <= now:
        trend[cursor.date().isoformat()] = 0.0
        cursor += timedelta(days=1 if bucket == "day" else 7)
    kinds: dict[str, int] = defaultdict(int)
    rankings = []
    for row, at in current:
        trend[bucket_start(at).date().isoformat()] += cost(row)
        kinds[usage_kind(row["kind"])] += 1
    for by in (["model", "project"] if scope == "mine" else ["member", "model"]):
        grouped = {}
        for row, _ in current:
            key = row[by]
            item = grouped.setdefault(key, {
                "key": key, "label": row["model"] if by == "model" else row["label"],
                "cost_cny": 0, "count": 0, "unpriced": 0,
            })
            item["cost_cny"] += cost(row)
            item["count"] += 1
            item["unpriced"] += _unpriced(row)
        rankings.append({"by": by, "rows": sorted(
            grouped.values(), key=lambda item: (-item["cost_cny"], item["key"]))[:5]})
    return {
        "scope": scope, "range": period, "bucket": bucket,
        "totals": {
            "cost_cny": sum(cost(row) for row, _ in current),
            "unpriced": sum(_unpriced(row) for row, _ in current),
            "previous_cost_cny": previous if period != "all" else None,
            "count": len(current), "by_kind": dict(kinds),
            "failed": sum(row["failed"] for row, _ in current),
            "active_members": len({row["member"] for row, _ in current}) if scope == "team" else None,
            "member_count": len(members or []) if scope == "team" else None,
        },
        "trend": [{"start": day, "cost_cny": cost} for day, cost in trend.items()],
        "rankings": rankings, "sources": sources, "members": members or [],
    }
