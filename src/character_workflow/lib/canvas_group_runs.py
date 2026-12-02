"""Durable serial orchestration on top of the ordinary canvas Job queue."""
from contextlib import nullcontext
from copy import deepcopy

import json
import logging
import re
import secrets
import threading
from datetime import datetime, timezone

from character_workflow.lib import canvas_projects as projects
from character_workflow.lib import canvas_run_queue, canvas_runs
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.canvas_group_plan import agent_group_quote, group_plan, quote_id
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.jobs import JobStatus, new_job_id, read_job

STALE = "组的内容变了，请重新确认"
BUSY = "这个组正在执行"
_PENDING = {JobStatus.PENDING, JobStatus.PENDING_CONFIRM}
_WAIT_SECONDS = 1
# Only retain the last durable checkpoint while a coordinator is running. If its
# failure cannot be written, readers still see a stopped run until the next write.
_checkpoints = {}
_unwritten_failures = {}


def _now():
    return datetime.now(timezone.utc).isoformat()


def _folder(project_id):
    return projects.canvas_project_dir(project_id) / "group-runs"


def _path(project_id, run_id):
    if not re.fullmatch(r"grun_[0-9a-f]{24}", run_id):
        raise KeyError(run_id)
    return _folder(project_id) / f"{run_id}.json"


def _stored_runs(project_id):
    return sorted((_load(project_id, path.stem)
                   for path in _folder(project_id).glob("grun_*.json")),
                  key=lambda run: run["created_at"], reverse=True)


def _public_run(run):
    return {key: value for key, value in run.items() if key not in {"agent_draft_digests", "jimeng_quotes"}}


def list_runs(project_id):
    return [_public_run(run) for run in _stored_runs(project_id)]


def active_step_jobs():
    """Include the interval before the next Job exists when draining for a restart or move."""
    jobs = []
    for path in projects.canvas_projects_root().glob("*/group-runs/grun_*.json"):
        try:
            run = _load(path.parent.parent.name, path.stem)
        except FileNotFoundError:
            continue  # Project removed during the snapshot.
        if run["status"] == "running":
            jobs.append(next((s["job_id"] for s in run["steps"] if s["status"] != "done"), None))
    return jobs


def _save(project_id, run):
    run["updated_at"] = _now()
    run["revision"] += 1
    path = _path(project_id, run["run_id"])
    atomic_write_json(path, run)
    _unwritten_failures.pop(path, None)
    if run["status"] == "running":
        _checkpoints[path] = deepcopy(run)
    else:
        _checkpoints.pop(path, None)


def _check_idle(project_id, group_id):
    if any(run["group_id"] == group_id and run["status"] == "running"
           for run in list_runs(project_id)):
        raise RuntimeError(BUSY)


def start(project_id, group_id, order, total_cny, *, confirmed_quote=None, run_id=None, agent_quote=False,
          jimeng_quotes=None, skip_jimeng=False):
    with file_lock(projects.canvas_project_lock_path(project_id)):
        _check_idle(project_id, group_id)
        canvas_runs.recover_canvas_transactions_unlocked(project_id)
        doc = projects._read_canvas_document_unlocked(project_id)
        digests = {}
        if agent_quote:
            plan, token, digests = agent_group_quote(project_id, group_id, doc)
            if confirmed_quote != token:
                raise RuntimeError(canvas_runs.STALE_AGENT_DRAFT)
        else:
            plan = group_plan(project_id, group_id, doc)
        if not agent_quote and confirmed_quote is not None and confirmed_quote != quote_id(project_id, group_id, plan):
            raise RuntimeError(STALE)
        if order != plan["order"] or total_cny != plan["total_cny"]:
            raise RuntimeError(STALE)
        if plan["blocked"]:
            raise ValueError(plan["blocked"][0]["reason"])
        if plan["cycle"] or not order:
            raise ValueError("组里的连线有循环" if plan["cycle"] else "组里有未完成的草稿或没有可生成的节点")
        run = {"run_id": run_id or "grun_" + secrets.token_hex(12), "group_id": group_id,
               "order": order, "estimate_cny": total_cny, "unpriced": plan["unpriced"],
               "created_at": _now(), "revision": 0, "status": "running",
               "steps": [{**row, "status": "pending", "job_id": None, "error": None}
                         for row in plan["steps"]]}
        credit_nodes = {step["node_id"] for step in run["steps"] if step.get("jimeng_cli")}
        reservation = nullcontext()
        if skip_jimeng:
            run["steps"] = [s for s in run["steps"] if s["node_id"] not in credit_nodes]
            run["order"] = [n for n in order if n not in credit_nodes]
        elif credit_nodes:
            if set(jimeng_quotes or {}) != credit_nodes:
                from .jimeng_quotes import QuoteError
                raise QuoteError("missing")
            from .jimeng_quotes import confirm_group
            reservation = confirm_group(project_id, run["run_id"], jimeng_quotes)
            run["jimeng_quotes"] = jimeng_quotes
        if agent_quote:
            run["agent_draft_digests"] = digests
        with reservation:
            _save(project_id, run)
    _launch(project_id, run["run_id"])
    return _public_run(run)


def _load(project_id, run_id):
    path = _path(project_id, run_id)
    failure = _unwritten_failures.get(path)
    if failure is not None:
        return deepcopy(failure)
    return json.loads(read_text_with_retry(path))


def resume(project_id, run_id):
    with file_lock(projects.canvas_project_lock_path(project_id)):
        run = _load(project_id, run_id)
        _check_idle(project_id, run["group_id"])
        if run["status"] not in {"failed", "interrupted"}:
            raise RuntimeError("这次执行不能继续")
        for step in run["steps"]:
            if step["status"] == "done":
                continue
            if step["job_id"]:
                try:
                    job = read_job(step["job_id"])
                except FileNotFoundError:
                    job = None
                if job and job.status not in _PENDING | {JobStatus.DONE}:
                    step["job_id"] = None
            step.update(status="pending", error=None)
            break
        run["status"] = "running"
        _save(project_id, run)
    _launch(project_id, run_id)
    return _public_run(run)


def cancel(project_id, run_id):
    with file_lock(projects.canvas_project_lock_path(project_id)):
        run = _load(project_id, run_id)
        if run["status"] not in {"done", "cancelled"}:
            run["status"] = "cancelled"
            _save(project_id, run)
        return _public_run(run)


def recover_group_runs(project_id, resumable):
    """Reattach to reconciled Jobs. An unclaimed next step needs a user's resume."""
    reattach = []
    with file_lock(projects.canvas_project_lock_path(project_id)):
        for run in _stored_runs(project_id):
            if run["status"] != "running":
                continue
            step = next((s for s in run["steps"] if s["status"] != "done"), None)
            job = None
            if step and step["job_id"]:
                try:
                    job = read_job(step["job_id"])
                except FileNotFoundError:
                    pass
            if step is None or (job and (job.job_id in resumable or job.status == JobStatus.DONE)):
                _checkpoints[_path(project_id, run["run_id"])] = deepcopy(run)
                reattach.append(run["run_id"])
                continue
            if job and job.status not in _PENDING:
                step.update(status="failed", error=job.error or "节点生成失败")
            run["status"] = "interrupted"
            _save(project_id, run)
    for run_id in reattach:
        _launch(project_id, run_id)


def _submit_step(project_id, run, step):
    canvas_runs.recover_canvas_transactions_unlocked(project_id)
    doc = projects._read_canvas_document_unlocked(project_id)
    plan = group_plan(project_id, run["group_id"], doc)
    row = next((row for row in plan["steps"] if row["node_id"] == step["node_id"]), None)
    fields = ("model", "mode", "alias", "count", "estimate_cny")
    digests = run.get("agent_draft_digests")
    if row is None or any(row[k] != step[k] for k in fields):
        raise ValueError(canvas_runs.STALE_AGENT_DRAFT if digests is not None else STALE)
    finished = {s["node_id"] for s in run["steps"] if s["status"] == "done"}
    surface = next(n for n in doc.nodes if n.id == step["node_id"])
    sources = canvas_runs.canvas_input_sources(doc, surface, surface.data.generation_draft)
    if any(src in run["order"] and src not in finished for _, src, _ in sources):
        raise ValueError(canvas_runs.STALE_AGENT_DRAFT if digests is not None else STALE)
    if digests is not None:
        digest = canvas_runs.generation_draft_digest(doc, surface, step["count"], produced_inputs=run["order"])
        produced = {s["node_id"]: s["version_id"] for s in run["steps"] if s["status"] == "done"}
        nodes = {n.id: n for n in doc.nodes}
        if digest != digests.get(surface.id) or any(
            src in produced and nodes[src].data.current_version_id != produced[src] for _, src, _ in sources
        ):
            raise ValueError(canvas_runs.STALE_AGENT_DRAFT)
    prepared = canvas_runs.prepare_canvas_generation(
        project_id, doc, surface, step["count"], consume_route=True)
    prepared.job_params.jimeng_quote_id = run.get("jimeng_quotes", {}).get(step["node_id"])
    job, _ = canvas_runs.commit_canvas_generation_under_lock(
        project_id, doc, surface, prepared, job_id=step["job_id"], group_run_id=run["run_id"])
    return job


def _advance(project_id, run_id):
    """Hold the same lock as cancel through submission. Return stop, wait or advance."""
    with file_lock(projects.canvas_project_lock_path(project_id)):
        run = _load(project_id, run_id)
        if run["status"] != "running":
            return "stop"
        step = next((s for s in run["steps"] if s["status"] != "done"), None)
        if step is None:
            run["status"] = "done"
            _save(project_id, run)
            return "stop"
        try:
            job = None
            if step["job_id"]:
                try:
                    job = read_job(step["job_id"])
                except FileNotFoundError:
                    pass  # Previous process reserved the ID before committing the job.
            if job is None:
                step["job_id"] = step["job_id"] or new_job_id()
                _save(project_id, run)
                job = _submit_step(project_id, run, step)
                canvas_run_queue.submit(job.job_id)
                return "wait"
            if job.status in _PENDING:
                return "wait"
            if job.status != JobStatus.DONE:
                raise ValueError(job.error or "节点生成失败")
            version = next((c.version_id for c in job.canvas_run.candidates if c.version_id), None)
            if not version:
                return "wait"  # Runner finished; canvas finalization is committing the versions.
            step.update(status="done", version_id=version, result_node_id=job.canvas_run.result_node_id)
        except Exception as error:
            step.update(status="failed", error=str(error))
            run["status"] = "failed"
        _save(project_id, run)
        return "advance" if run["status"] == "running" else "stop"


def _work(project_id, run_id):
    wait = threading.Event()
    try:
        while True:
            action = _advance(project_id, run_id)
            if action == "stop":
                return
            if action == "wait":
                wait.wait(_WAIT_SECONDS)
    except Exception as error:
        _worker_failed(project_id, run_id, error)


def _worker_failed(project_id, run_id, error):
    log = logging.getLogger(__name__)
    log.exception("group runner failed: %s", run_id)
    path = _path(project_id, run_id)
    def mark_failed(checkpoint):
        failed = deepcopy(checkpoint)
        step = next((s for s in failed["steps"] if s["status"] != "done"), None)
        if step:
            step.update(status="failed", error=f"整体执行意外停止：{error}")
        failed["status"] = "failed"
        return failed

    try:
        with file_lock(projects.canvas_project_lock_path(project_id)):
            try:
                run = _load(project_id, run_id)
            except FileNotFoundError:
                _checkpoints.pop(path, None)
                return
            except (OSError, ValueError):
                run = _checkpoints.get(path)
            if run and run["status"] == "running":
                _save(project_id, mark_failed(run))
    except OSError:
        checkpoint = _checkpoints.pop(path, None)
        if checkpoint is not None:
            _unwritten_failures[path] = mark_failed(checkpoint)
        log.exception("could not persist failed group run: %s", run_id)


def _launch(project_id, run_id):
    try:
        threading.Thread(target=_work, args=(project_id, run_id), name=f"canvas-{run_id}",
                         daemon=True).start()
    except RuntimeError as error:
        _worker_failed(project_id, run_id, error)
