"""Generation evidence and end-of-turn controls shared by the two workspaces."""
from __future__ import annotations

import hashlib
import json
import re
import threading
from collections import Counter, defaultdict
from dataclasses import dataclass

from character_workflow.lib import canvas_agent_cost as cost
from character_workflow.lib import canvas_agent_tools, canvas_group_runs
from character_workflow.lib.agent_context import REPAIR_PREFIX, is_repair
from character_workflow.lib.canvas_projects import read_canvas_document
from character_workflow.lib.jobs import list_jobs, read_job
from character_workflow.lib.schemas import AgentChoices, AgentTurnResult, redact_canvas_agent_private_text

RETRY_LIMIT = "这个节点本轮已经重出过一次，把问题告诉用户，由用户决定"
CHOICE_RECEIPT = "已把选项发给用户"
CHOICE_BLOCK = "错误：已把选项发给用户，本轮不再提交生成"
# 选项卡只用于主体不清；本轮已经尝试过生成（含失败、待确认）时不用，失败的下一步写在回复里。
CHOICE_AFTER_GENERATION = "错误：本轮已经尝试过生成，不用选项卡。在回复里说明结果和原因，用 → 追问给出下一步"
REUSED = "本轮已提交过，未重复提交"

CHOICE_SCHEMA = {
    "type": "object", "required": ["question", "options"],
    "properties": {
        "question": {"type": "string", "maxLength": 300},
        "options": {"type": "array", "minItems": 2, "maxItems": 4, "items": {
            "type": "object", "required": ["label"],
            "properties": {"label": {"type": "string", "maxLength": 120},
                           "detail": {"type": "string", "maxLength": 400}}}},
        "recommended": {"type": "integer", "minimum": 0, "maximum": 3},
    },
}


def choice_payload(args):
    def text(value, limit):
        if not isinstance(value, str) or not value.strip() or len(value) > limit:
            raise ValueError
        return redact_canvas_agent_private_text(value.strip())

    if not isinstance(args, dict) or args.keys() - CHOICE_SCHEMA["properties"].keys():
        raise ValueError
    question = text(args.get("question"), 300)
    options = args.get("options")
    if not isinstance(options, list) or not 2 <= len(options) <= 4:
        raise ValueError
    rows = []
    for row in options:
        if not isinstance(row, dict) or row.keys() - {"label", "detail"}:
            raise ValueError
        option = {"label": text(row.get("label"), 120)}
        if "detail" in row and row["detail"] != "":
            option["detail"] = text(row["detail"], 400)
        rows.append(option)
    index = args.get("recommended")
    if "recommended" in args and (type(index) is not int or not 0 <= index < len(rows)):
        raise ValueError
    return AgentChoices(question=question, options=rows, recommended=index)


def ask_choice(turn, args):
    if getattr(turn, "generation_tried", False):
        return CHOICE_AFTER_GENERATION
    try:
        choices = choice_payload(args)
    except ValueError:
        return "参数错误：请提供问题、2–4 个带标签的选项及有效的推荐下标"
    if turn.choices is not None and turn.choices != choices:
        return "错误：本轮已经发出选项"
    turn.choices = choices
    return CHOICE_RECEIPT


def object_from(raw):
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


@dataclass
class Attempt:
    target: str
    run_id: str | None
    result_node: str | None
    problem: str
    group: bool = False
    failed: bool = False
    missing_id: bool = False
    label: str = ""
    call_id: str = ""
    quote: float | None = None
    expected_job_id: str | None = None


def generation_calls(items):
    outputs = {i.get("call_id"): i.get("output") for i in items if i.get("type") == "function_call_output"}
    for call in items:
        if call.get("type") != "function_call":
            continue
        name = call.get("name")
        args = object_from(call.get("arguments"))
        if name in cost.GENERATION_TOOLS or (name == "run_group" and args.get("quote_id")):
            yield call["call_id"], name, args, outputs.get(call["call_id"])


def receipt_items(name, args, result):
    if name != "run_generations":
        yield args, result
        return
    inputs = args.get("items")
    returned = result.get("items")
    rows = {row.get("index", index): row for index, row in enumerate(returned if isinstance(returned, list) else ())
            if isinstance(row, dict) and isinstance(row.get("index", index), int)}
    accepted = [i for i, row in rows.items() if row.get("job_id") or row.get("run_id")]
    if len(accepted) == 1 and "submitted_estimate_cny" in result:
        i = accepted[0]
        rows[i] = {"submitted_estimate_cny": result["submitted_estimate_cny"], **rows[i]}
    for index, item in enumerate(inputs if isinstance(inputs, list) and inputs else [{}]):
        yield item if isinstance(item, dict) else {}, rows.get(index, {})


def canvas_submission_key(project_id, session_id, turn, call_id):
    identity = json.dumps([project_id, session_id, turn, call_id], separators=(",", ":"))
    return hashlib.sha256(identity.encode()).hexdigest()


def _recover_canvas_row(project_id, key, name, index):
    # A local exception after committing the job can leave an error-only tool result.
    if name == "run_group":
        try:
            run = canvas_group_runs._load(project_id, "grun_" + key[:24])
        except (KeyError, OSError, ValueError):
            return {}
        return {"group_run_id": run["run_id"], "order": run["order"]}
    jid = "canvas-agent-" + key + (f"-{index}" if name == "run_generations" else "")
    try:
        job = read_job(jid)
    except (OSError, ValueError):
        return {}
    if job.canvas_project_id != project_id or not job.canvas_run:
        return {}
    run = job.canvas_run
    return {"run_id": run.run_id, "surface_node_id": run.snapshot.surface_node_id,
            "result_node_id": run.result_node_id}


def evidence_rows(name, args, result, project_id, key):
    for index, (item, row) in enumerate(receipt_items(name, args, result)):
        if row.get("status") == "rejected" or row.get("reused"):
            continue
        if key and not (row.get("run_id") or row.get("group_run_id")):
            recovered = _recover_canvas_row(project_id, key, name, index)
            if recovered:
                row = {**row, **recovered, "missing_receipt_id": True}
        yield index, item, row


def submission_target(project_id, name, item):
    if name == "run_group":
        return item.get("group_id")
    if project_id:
        return item.get("surface_node_id")
    from character_workflow.lib.studio_agent import generation_signature
    signature = generation_signature("run_generation", json.dumps(item, sort_keys=True))
    return hashlib.sha256(signature.encode()).hexdigest()


class RepairReceipts:
    """The durable correction identifies paid items. Replay the corresponding original receipts."""
    def __init__(self, items=(), project_id=None):
        self.project_id = project_id
        self.receipts = {}
        self.lock = threading.RLock()
        marker = next((i for i, item in enumerate(items) if is_repair(item)), None)
        self.active = marker is not None
        if marker is None:
            return
        facts = object_from(items[marker]["content"][len(REPAIR_PREFIX):])
        paid_ids = set()
        for row in [*facts["已成功"], *facts["运行中"]]:
            rid = row.get("id")
            if rid:
                paid_ids.add(rid)
                field = "group_run_id" if row["group"] else "run_id" if project_id else "job_id"
                original = {field: rid}
            else:
                original = {k: row[k] for k in ("group_run_id", "run_id", "result_node_id") if k in row}
            self.receipts[bool(row.get("group")), row["target"]] = original
        for _, name, args, output in generation_calls(items[:marker]):
            self.record(name, args, object_from(output), paid_ids)
        for _, name, args, output in generation_calls(items[marker + 1:]):
            self.record(name, args, object_from(output))

    def record(self, name, args, result, paid_ids=None):
        for item, row in receipt_items(name, args, result):
            rid = row.get("job_id") or row.get("run_id") or row.get("group_run_id")
            if not rid or row.get("reused") or (paid_ids is not None and rid not in paid_ids):
                continue
            key = submission_target(self.project_id, name, item)
            self.receipts[name == "run_group", key] = row
            if name == "run_group" and paid_ids is None:
                for node in row.get("order", ()):
                    self.receipts[False, node] = {"group_run_id": rid}

    def duplicates(self, name, args):
        if not self.active:
            return {}
        with self.lock:
            return {i: row for i, (item, _) in enumerate(receipt_items(name, args, {}))
                    if (row := self.receipts.get((name == "run_group", submission_target(self.project_id, name, item))))}

    def quote_rows(self, name, args, rows):
        reused = self.duplicates(name, args)
        return [{**row, "estimate_cny": 0, "title": f"{row['title']}（本轮已提交）"}
                if i in reused else row for i, row in enumerate(rows)]

    def protected_nodes(self):
        with self.lock:
            return {key: row for (group, key), row in self.receipts.items() if not group}

    def submit(self, name, args, rejected, execute):
        if not self.active:
            return execute(rejected)
        with self.lock:
            reused = {i: {**row, "note": REUSED, "reused": True}
                      for i, row in self.duplicates(name, args).items() if i not in rejected}
            if reused and name != "run_generations":
                return json.dumps(reused[0], ensure_ascii=False), []
            if name == "run_generations" and reused:
                if len(reused) == len(args["items"]):
                    result, created = {"items": [{} for _ in args["items"]]}, []
                else:
                    text, created = execute(rejected | reused.keys())
                    result = object_from(text)
                    if "items" not in result:
                        result = {"items": [{"index": i, "status": "rejected"} if i in rejected else
                                            {"index": i, "status": "failed", "error": text}
                                            for i in range(len(args["items"]))]}
                for i, row in reused.items():
                    result["items"][i] = {**row, "index": i, "status": "submitted"}
                for state in ("submitted", "failed", "rejected"):
                    result[state] = sum(row.get("status") == state for row in result["items"])
                text = json.dumps(result, ensure_ascii=False)
            else:
                text, created = execute(rejected)
            self.record(name, args, object_from(text))
            return text, created


class NodeSubmissions:
    """Serialize sibling paid calls, counting each accepted receipt once across approval/repair."""
    def __init__(self, items=(), project_id=None, session_id=None, turn=0):
        self.project_id = project_id
        self.session_id = session_id
        self.turn = turn
        self.lock = threading.Lock()
        self.counts = Counter()
        self.seen = set()
        self.groups = {}
        self.repair = RepairReceipts(items, project_id)
        for call_id, name, args, output in generation_calls(items):
            self.record(call_id, name, args, output)

    def record(self, call_id, name, args, output):
        if not output or (call_id is not None and call_id in self.seen):
            return
        result = object_from(output)
        key = canvas_submission_key(self.project_id, self.session_id, self.turn, call_id) if self.session_id else None
        nodes = []
        for _, item, row in evidence_rows(name, args, result, self.project_id, key):
            if row.get("group_run_id"):
                self.groups[row["group_run_id"]] = row.get("order", [])
                self.seen.add(call_id)
            elif row.get("run_id"):
                nodes.append(row.get("surface_node_id") or item.get("surface_node_id"))
        accepted = {n for n in nodes if isinstance(n, str)}
        if accepted:
            self.counts.update(accepted)
            self.seen.add(call_id)

    def blocked(self):
        reserved = Counter()
        for rid, order in list(self.groups.items()):
            try:
                group = canvas_group_runs._load(self.project_id, rid)
            except (KeyError, OSError, ValueError):
                reserved.update(order)
                continue
            if group["status"] == "running":
                reserved.update(order)
                continue
            for step in group["steps"]:
                if not step.get("job_id"):
                    continue
                try:
                    job = read_job(step["job_id"])
                except (OSError, ValueError):
                    continue
                if (job.canvas_project_id == self.project_id and job.canvas_run
                        and job.canvas_run.snapshot.surface_node_id == step["node_id"]):
                    self.counts[step["node_id"]] += 1
            del self.groups[rid]
        return {node for node, count in (self.counts + reserved).items() if count >= 2}

    def blocked_before_approval(self):
        with self.lock:
            return self.blocked()


def _attempts(workspace, items, turn):
    for call_id, name, args, output in generation_calls(items):
        if output in ("用户拒绝了这个操作。", CHOICE_BLOCK):
            continue
        result = object_from(output)
        key = (canvas_submission_key(workspace.project_id, workspace.session_id, turn, call_id)
               if workspace.project_id and turn is not None else None)
        for index, item, row in evidence_rows(name, args, result, workspace.project_id, key):
            expected_id = None
            group = name == "run_group"
            if group:
                target, rid = args.get("group_id"), row.get("group_run_id")
            elif workspace.project_id:
                target, rid = item.get("surface_node_id"), row.get("run_id")
            else:
                # A Studio item has no node. Normalize defaults and ignore wait and batch position.
                target = submission_target(None, name, item)
                rid = row.get("job_id")
                if not rid:
                    from character_workflow.lib.studio_agent import Submission, submission_job_id
                    try:
                        validated = Submission.model_validate(item)
                        params = validated.parameters(workspace.session_id)
                        expected_id = submission_job_id(workspace, call_id, index, validated, params)
                    except (KeyError, ValueError, OSError):
                        pass
            problem = row.get("error") or (output if not result else None)
            failed = row.get("status") == "failed" or bool(row.get("error")) or str(output).startswith(("错误", "参数错误"))
            label = target if workspace.project_id else f"{call_id} 第 {index + 1} 项"
            yield Attempt(
                target=str(target or f"{call_id}/{index}"), run_id=rid if isinstance(rid, str) else None,
                result_node=row.get("result_node_id"), problem=str(problem or ""), group=group,
                failed=failed, missing_id=bool(row.get("missing_receipt_id")), label=str(label or call_id),
                call_id=call_id, quote=None if row.get("unpriced") else row.get("submitted_estimate_cny"),
                expected_job_id=expected_id,
            )


def _job_cost(job):
    amount = job.params.actual_cost_cny
    if amount is None:
        amount = job.params.estimated_cost_cny
    return amount


@dataclass
class GenerationState:
    status: str
    cost_cny: float | None
    result_nodes: tuple[str, ...] = ()
    members: tuple = ()
    unpriced: bool = False


def _states(workspace, attempts):
    states = {}
    ids = {a.run_id for a in attempts if a.run_id}
    if not ids and workspace.project_id:
        return states
    group_ids = {a.run_id for a in attempts if a.group and a.run_id}
    groups = {}
    for rid in group_ids:
        try:
            group = canvas_group_runs._load(workspace.project_id, rid)
        except (KeyError, ValueError, OSError):
            continue
        groups[rid] = group
        states[rid] = GenerationState(group["status"], None, tuple(
            step["result_node_id"] for step in group["steps"] if step.get("result_node_id")))
    member_ids = {step["job_id"] for group in groups.values() for step in group["steps"] if step.get("job_id")}
    members = {}
    missing = {a.expected_job_id: a for a in attempts if a.expected_job_id}
    for job in list_jobs():
        if workspace.project_id:
            if job.canvas_project_id != workspace.project_id or not job.canvas_run:
                continue
            if job.job_id in member_ids:
                members[job.job_id] = job
            rid = job.canvas_run.run_id
            if rid in ids:
                view = canvas_agent_tools._job_view(job, agent=True)
                states[rid] = GenerationState(view["status"], _job_cost(job), (view["result_node_id"],))
        elif job.studio_agent_session_id == workspace.session_id and job.studio_agent_turn_id == workspace.active_turn:
            if job.job_id not in ids:
                if job.job_id in missing:
                    missing[job.job_id].run_id = job.job_id
                    missing[job.job_id].missing_id = True
                else:
                    attempts.append(Attempt("job:" + job.job_id, job.job_id, None, "", missing_id=True))
                ids.add(job.job_id)
            states[job.job_id] = GenerationState(job.status.value, _job_cost(job))
    for rid, group in groups.items():
        amounts = []
        protected = []
        running = group["status"] == "running"
        for step in group["steps"]:
            job = members.get(step.get("job_id"))
            if job is not None:
                amount = _job_cost(job)
                amounts.append(step.get("estimate_cny") if amount is None else amount)
                if job.status in {"done", "running", "pending", "pending_confirm"}:
                    protected.append((step["node_id"], {"run_id": job.canvas_run.run_id,
                                      "result_node_id": job.canvas_run.result_node_id}, job.status == "done"))
            elif running:
                amounts.append(step.get("estimate_cny"))
                protected.append((step["node_id"], {"group_run_id": rid}, False))
        if amounts and all(amount is not None for amount in amounts):
            states[rid].cost_cny = sum(amounts)
        elif not group.get("unpriced"):
            states[rid].cost_cny = group.get("estimate_cny")
        states[rid].members = tuple(protected)
        states[rid].unpriced = bool(group.get("unpriced"))
    return states


def reconcile(workspace, items, *, turn=None, check_claims=True, inventory=None):
    attempts = list(_attempts(workspace, items, turn))
    result = AgentTurnResult()
    if not attempts:
        return result, []

    states = _states(workspace, attempts)
    nodes = set()
    if workspace.project_id:
        try:
            nodes = {n.id for n in read_canvas_document(workspace.project_id).nodes}
        except (ValueError, OSError, KeyError):
            pass  # No receipt's claimed result node can be verified.
    reasons = defaultdict(list)

    def problem(attempt, severity, detail):
        if workspace.project_id:
            reasons[attempt.target].clear()
        reasons[attempt.target].append((attempt.call_id, severity, detail))
        if inventory is not None:
            inventory["失败"].append({"item": attempt.label, "reason": detail})

    def cover(attempt):
        issues = reasons[attempt.target]
        if workspace.project_id:
            issues.clear()
        else:
            for index, (cid, _, _) in enumerate(issues):
                if cid != attempt.call_id:
                    issues.pop(index)
                    break

    counted = set()
    total = 0
    unpriced = False
    for attempt in attempts:
        rid = attempt.run_id
        label = attempt.label or attempt.target
        if not rid:
            detail = redact_canvas_agent_private_text(attempt.problem)[:200] or "没有返回任务 ID"
            problem(attempt, "error" if attempt.failed else "incomplete", f"{label} 未提交：{detail}")
            continue
        if rid in counted:
            continue  # Replaying an old receipt cannot undo a later successful replacement.
        counted.add(rid)
        state = states.get(rid)
        status = state.status if state else None
        amount = state.cost_cny if state and (state.cost_cny is not None or state.unpriced) else attempt.quote
        claimed = set(state.result_nodes) if state else set()
        if workspace.project_id and attempt.result_node:
            claimed.add(attempt.result_node)
        missing = claimed - nodes - {None}
        if status == "done":
            field = "succeeded"
        elif status in {"pending", "pending_confirm", "running"}:
            field = "running"
        elif status in {"failed", "partial", "canceled", "cancelled", "interrupted"}:
            field = "failed"
        else:
            field = None
        result.submitted += 1
        if field:
            setattr(result, field, getattr(result, field) + 1)
        unpriced |= amount is None
        total += amount or 0
        if inventory is not None:
            good = field in {"succeeded", "running"}
            if good:
                inventory["已成功" if field == "succeeded" else "运行中"].append({
                    "item": label, "id": rid, "target": attempt.target, "group": attempt.group})
            for node, receipt, done in state.members if state else ():
                inventory["已成功" if done else "运行中"].append({"item": node, "target": node, **receipt})
        if field in {"succeeded", "running"} and not missing:
            cover(attempt)
        if field == "failed":
            problem(attempt, "error", f"{rid} 生成未成功（{status}）")
        elif missing:
            problem(attempt, "incomplete", f"{rid} 结果节点不存在：" + "、".join(sorted(missing)))
        elif not field or attempt.missing_id:
            detail = "找不到任务状态" if not field else "任务已登记，但调用未返回任务 ID"
            problem(attempt, "incomplete", f"{rid} {detail}")
        elif attempt.failed:
            problem(attempt, "error", f"{rid} 提交回执报告错误：{redact_canvas_agent_private_text(attempt.problem)[:200]}")

    # Explicit references in the model's final message can differ from the submission receipt.
    if check_claims and workspace.project_id and items and items[-1].get("role") == "assistant":
        content = items[-1].get("content", "")
        text = content if isinstance(content, str) else " ".join(p.get("text", "") for p in content if isinstance(p, dict))
        for node in re.findall(r'(?:结果节点(?:\s*ID)?|result_node_id)["\x27\s:=：为是`]*([\w-]+)', text, re.ASCII):
            if node not in nodes:
                reasons["claim:" + node].append(("", "incomplete", f"回复提到的结果节点 {node} 不存在"))
    result.cost_cny = None if unpriced else round(total, 6)
    outstanding = [issue for issues in reasons.values() for issue in issues]
    result.status = ("error" if any(s == "error" for _, s, _ in outstanding) else
                     "incomplete" if outstanding else "verified")
    return result, [detail for _, _, detail in outstanding]


def repair_item(result, reasons, inventory):
    facts = {**inventory, "原因": reasons[:20], "事实": result.model_dump(),
             "要求": "根据执行记录更正回复，已成功和运行中的项不要重新提交。说明哪些没成，不要声称已完成，由用户决定是否重试；下一步用 → 追问给出，不用选项卡。"}
    return {"role": "user", "content": REPAIR_PREFIX + json.dumps(facts, ensure_ascii=False)}


def finish(workspace, items, *, turn, allow_repair):
    marker = next((i for i in range(len(items) - 1, -1, -1) if is_repair(items[i])), None)
    if marker is not None:
        # Approvals may resume in a new process. The program instruction is also the
        # durable one-repair marker. A text correction needs no second reconciliation.
        if not any(generation_calls(items[marker + 1:])):
            facts = json.loads(items[marker]["content"][len(REPAIR_PREFIX):])["事实"]
            return AgentTurnResult.model_validate(facts), None
        # New paid calls made during repair still belong in the final totals.
        result, _ = reconcile(workspace, items, turn=turn, check_claims=False)
        return result, None
    inventory = {"已成功": [], "运行中": [], "失败": []}
    result, reasons = reconcile(workspace, items, turn=turn, inventory=inventory)
    return result, repair_item(result, reasons, inventory) if allow_repair and reasons else None
