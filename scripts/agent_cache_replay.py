"""离线重放 Agent 会话，经真实的 _run_config 管线截下每一步发给厂商的请求体。

用法（只读数据目录；建议先 `cp -cR ~/game-atelier <副本>` 再指向副本）：
    GAME_ATELIER_DATA_ROOT=<副本> PYTHONPATH=src uv run python scripts/agent_cache_replay.py [--json out.json]

每个会话按「模型调用边界」切步：模型输出（reasoning / message / function_call）
紧跟在用户消息或工具结果之后的位置就是一次请求。每一步报字节数、估算 token、
与上一步请求体的最长公共前缀，以及第一个分歧点落在哪条消息的哪个字段。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import httpx

MODEL_OUTPUT = {"reasoning", "function_call"}


class Captured(Exception):
    pass


class CaptureTransport(httpx.AsyncBaseTransport):
    def __init__(self):
        self.bodies: list[bytes] = []

    async def handle_async_request(self, request):
        self.bodies.append(await request.aread())
        raise Captured()


def is_model_output(item) -> bool:
    if not isinstance(item, dict):
        return False
    return item.get("type") in MODEL_OUTPUT or (item.get("type") == "message" and item.get("role") == "assistant") \
        or (item.get("role") == "assistant" and "type" not in item)


def step_cuts(history: list) -> list[int]:
    """history[:cut] 是第 n 次请求时的完整输入。"""
    return [i for i, item in enumerate(history)
            if is_model_output(item) and (i == 0 or not is_model_output(history[i - 1]))]


_DATA_URL = re.compile(rb"data:image/[a-z+]+;base64,[A-Za-z0-9+/=]+")


def rendered(body: dict) -> bytes:
    """按模型实际读到的顺序排：system、工具定义、其余消息。请求体 JSON 里 tools 在
    messages 后面，直接比字节会把整段工具定义算成不可命中。"""
    messages = body.get("messages") or []
    head = messages[:1] if messages and messages[0].get("role") == "system" else []
    parts = [*head, {"tools": body.get("tools")}, *messages[len(head):]]
    return json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()


# 文字 / 图片估算 token 到厂商实际计数的换算系数，由 fit() 按真实用量拟合。
WEIGHTS = {"text": 1.0, "image": 1.0}


def token_profile(raw: bytes):
    """[(字节位置, 累计文字估算, 累计图片估算)]：文字按 UTF-8 字节 / 3，图片按面积 / 750。"""
    from character_workflow.lib.agent_context_budget import image_tokens

    marks = []
    pos = 0
    text = image = 0.0
    for match in _DATA_URL.finditer(raw):
        text += (match.start() - pos) / 3
        marks.append((match.start(), text, image))
        image += image_tokens(match.group().decode())
        marks.append((match.end(), text, image))
        pos = match.end()
    text += (len(raw) - pos) / 3
    marks.append((len(raw), text, image))
    return marks


def weighted(text, image) -> float:
    return WEIGHTS["text"] * text + WEIGHTS["image"] * image


def tokens_at(marks, offset: int) -> float:
    prev = (0, 0.0, 0.0)
    for mark in marks:
        pos, text, image = mark
        if offset <= pos:
            if image > prev[2]:
                return weighted(prev[1], prev[2])  # 落在图片中间：整张图不算前缀
            return weighted(prev[1] + (offset - prev[0]) / 3, prev[2])
        prev = mark
    return weighted(prev[1], prev[2])


def fit(pairs):
    """最小二乘拟合 实际 input_tokens ≈ a·文字估算 + b·图片估算。"""
    sxx = sum(t * t for t, i, y in pairs)
    syy = sum(i * i for t, i, y in pairs)
    sxy = sum(t * i for t, i, y in pairs)
    sxr = sum(t * y for t, i, y in pairs)
    syr = sum(i * y for t, i, y in pairs)
    det = sxx * syy - sxy * sxy
    if not pairs or abs(det) < 1e-9:
        return
    WEIGHTS["text"] = (sxr * syy - syr * sxy) / det
    WEIGHTS["image"] = (syr * sxx - sxr * sxy) / det


def common_prefix(a: bytes, b: bytes) -> int:
    lo, hi = 0, min(len(a), len(b))
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if a[:mid] == b[:mid]:
            lo = mid
        else:
            hi = mid - 1
    return lo


def divergence(prev: dict, cur: dict) -> str:
    """把第一个分歧点映射成 messages[i].field 形式的路径。"""
    for key in cur:
        if key == "messages":
            pm, cm = prev.get("messages", []), cur["messages"]
            for i, (p, c) in enumerate(zip(pm, cm)):
                if p != c:
                    return f"messages[{i}]({c.get('role')})." + _first_diff(p, c)
            if len(cm) < len(pm):
                return f"messages 变短（{len(pm)}→{len(cm)}）"
            continue
        if prev.get(key) != cur.get(key):
            return key
    return "（纯追加）"


def _short(value):
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return text[:60].replace("\n", " ")


def _first_diff(p, c, path="") -> str:
    if isinstance(p, dict) and isinstance(c, dict):
        for k in c:
            if p.get(k) != c.get(k):
                return _first_diff(p.get(k), c[k], f"{path}.{k}" if path else k)
        return path or "（键缺失）"
    if isinstance(p, list) and isinstance(c, list):
        for i, (x, y) in enumerate(zip(p, c)):
            if x != y:
                return _first_diff(x, y, f"{path}[{i}]")
        return f"{path}（长度 {len(p)}→{len(c)}）"
    return f"{path}：「{_short(p)}」→「{_short(c)}」"


@dataclass
class Step:
    index: int
    turn: int
    cut: int
    raw: bytes
    body: dict
    marks: list = field(repr=False)
    wire: bytes = field(default=b"", repr=False)

    @property
    def tokens(self) -> float:
        return weighted(*self.marks[-1][1:])


def _caused_by_capture(error) -> bool:
    while error is not None:
        if isinstance(error, Captured):
            return True
        error = error.__cause__ or error.__context__
    return False


async def capture_session(kind: str, sid: str, project_id: str | None = None) -> list[Step]:
    from agents.models.interface import ModelTracing

    from character_workflow.lib import agent_context, canvas_agent_runtime as runtime
    from character_workflow.lib import canvas_agent_vision as vision
    from character_workflow.lib.agent_context_budget import ReplayBudget
    from character_workflow.lib.llm_protocols import transport as transport_mod

    capture = CaptureTransport()
    transport_mod.direct_or_proxied = lambda _url: capture  # 只截请求，不联网
    if kind == "studio":
        from character_workflow.lib import studio_agent
        from character_workflow.lib import studio_agent_sessions as sessions
        session = sessions.read(sid)
        workspace = studio_agent.StudioWorkspace(sid, schedule=None)
    else:
        session = runtime.read_canvas_agent_session(project_id, sid)
        workspace = runtime.CanvasWorkspace(project_id, sid)
    agent = runtime.build_agent(session, workspace=workspace)
    history = [dict(item) for item in session.history]
    turn_attachments = [
        [*("upload:" + aid for aid in getattr(t, "attachment_ids", ())),
         *("asset:" + aid for aid in getattr(t, "asset_ids", ()))]
        for t in getattr(session, "turns", ())
    ]
    state = {"budget": ReplayBudget()}

    def save_budget(value):
        state["budget"] = ReplayBudget(**value)

    steps: list[Step] = []
    config = None
    current_turn = -1
    for n, cut in enumerate(step_cuts(history)):
        items = history[:cut]
        turn = len(agent_context.user_turn_starts(items)) - 1
        if turn != current_turn:  # 每个用户轮次由新的 runner 处理，_run_config 也是新的
            current_turn = turn
            config = runtime._run_config(workspace, vision.TurnMedia(), state["budget"], save_budget,
                                         turn_attachments)
        data = SimpleNamespace(model_data=SimpleNamespace(input=items, instructions=agent.instructions),
                               agent=SimpleNamespace(tools=agent.tools))
        shaped = await config.call_model_input_filter(data)
        stream = agent.model.stream_response(shaped.instructions, shaped.input, agent.model_settings,
                                             agent.tools, None, [], ModelTracing.DISABLED)
        try:
            async for _ in stream:
                pass
        except Exception as error:  # noqa: BLE001 — SDK 会把截获异常包一层
            if not _caused_by_capture(error):
                raise
        raw = capture.bodies[-1]
        capture.bodies.clear()
        body = json.loads(raw)
        canonical = rendered(body)
        steps.append(Step(n, turn, cut, canonical, body, token_profile(canonical), raw))
    return steps


def usage_rows(sid: str) -> list[dict]:
    from character_workflow.lib import data_root

    rows = []
    for path in sorted((data_root.resolve_data_root() / ".runtime/agent-usage").glob("*.jsonl")):
        for line in path.read_text().splitlines():
            if line.strip() and (row := json.loads(line)).get("session_id") == sid:
                rows.append(row)
    return rows


def analyse(steps: list[Step], rows: list[dict], ttl: float):
    """逐步给出实际命中、可命中上限与未命中 token 的四类归因（token 加权）。

    上限：与上一次请求的最长公共前缀（间隔超过 ttl 记 0）。归因顺序：
    超出上一次请求长度的新内容记冷启动；间隔超过 ttl 的前缀记超过有效期；
    上一次请求里被本次改掉的部分记改写前缀；前缀一致却没命中的记厂商未路由。
    """
    out = []
    aligned = len(rows) == len(steps)
    for i, step in enumerate(steps):
        row = rows[i] if aligned else None
        actual_in = row["input_tokens"] if row else round(step.tokens)
        scale = 1.0
        cached = row["cached_tokens"] if row else 0
        prev = steps[i - 1] if i else None
        gap = None
        if row and i:
            gap = (datetime.fromisoformat(row["time"]) - datetime.fromisoformat(rows[i - 1]["time"])).total_seconds()
        lcp = common_prefix(prev.raw, step.raw) if prev else 0
        prefix_tok = min(actual_in, tokens_at(step.marks, lcp) * scale) if prev else 0.0
        prev_tok = prev.tokens * scale if prev else 0.0
        new_tok = max(0.0, actual_in - max(prev_tok, prefix_tok))
        expired = gap is not None and gap > ttl
        missed = actual_in - cached
        cats = {"冷启动": min(new_tok, missed), "超过有效期": prefix_tok if expired else 0.0}
        rewritten = 0.0 if expired or not prev else max(0.0, min(prev_tok, actual_in) - prefix_tok)
        cats["改写前缀"] = min(rewritten, max(0.0, missed - sum(cats.values())))
        cats["厂商未路由"] = max(0.0, missed - sum(cats.values()))
        out.append({
            "step": i + 1, "turn": step.turn + 1, "bytes": len(step.raw), "est_tokens": round(step.tokens),
            "input_tokens": actual_in, "cached_tokens": cached, "gap_s": gap, "lcp_bytes": lcp,
            "prefix_tokens": round(prefix_tok), "ceiling_tokens": 0 if expired else round(prefix_tok),
            "divergence": divergence(prev.body, step.body) if prev else "（首个请求）",
            "attribution": {k: round(v) for k, v in cats.items()},
            "cost_cny": row.get("cost_cny") if row else None,
        })
    return out, aligned


def summarize(rows):
    total = sum(r["input_tokens"] for r in rows)
    cached = sum(r["cached_tokens"] for r in rows)
    ceiling = sum(min(r["ceiling_tokens"], r["input_tokens"]) for r in rows)
    cats = {}
    for r in rows:
        for k, v in r["attribution"].items():
            cats[k] = cats.get(k, 0) + v
    missed = total - cached
    return {"input": total, "cached": cached, "ceiling": ceiling,
            "actual_rate": cached / total if total else 0, "ceiling_rate": ceiling / total if total else 0,
            "gap": (ceiling - cached) / total if total else 0, "missed": missed,
            "attribution": {k: [v, v / missed if missed else 0] for k, v in cats.items()}}


def discover():
    from character_workflow.lib import data_root

    root = data_root.resolve_data_root()
    for path in sorted((root / "studio-agent/sessions").glob("*.json")):
        yield "studio", path.stem, None
    for path in sorted(root.glob("canvases/*/agent/sessions/*.json")):
        yield "canvas", path.stem, path.parents[2].name


def capture_all():
    captured = []
    for kind, sid, pid in discover():
        steps = asyncio.run(capture_session(kind, sid, pid))
        captured.append((kind, sid, steps, usage_rows(sid)))
    fit([(*step.marks[-1][1:], row["input_tokens"])
         for _, _, steps, rows in captured if len(rows) == len(steps) for step, row in zip(steps, rows)])
    return captured


def run(ttl=3600.0, quiet=False, captured=None):
    report = {}
    captured = captured or capture_all()
    if not quiet:
        print(f"换算系数：文字 ×{WEIGHTS['text']:.3f}，图片 ×{WEIGHTS['image']:.3f}")
    for kind, sid, steps, rows in captured:
        detail, aligned = analyse(steps, rows, ttl)
        report[sid] = {"kind": kind, "aligned": aligned, "usage_rows": len(rows), "steps": detail,
                       "summary": summarize(detail) if aligned else None}
        if quiet:
            continue
        print(f"== {kind} {sid}  steps={len(steps)} usage_rows={len(rows)} aligned={aligned}")
        for r in detail:
            gap = "-" if r["gap_s"] is None else round(r["gap_s"])
            print(f"  #{r['step']:>2} t{r['turn']} bytes={r['bytes']:>7} est={r['est_tokens']:>6} "
                  f"in={r['input_tokens']:>6} hit={r['cached_tokens']:>6} ceil={r['ceiling_tokens']:>6} "
                  f"gap={gap} | {r['divergence']}")
        if aligned:
            s = report[sid]["summary"]
            print(f"  实际 {s['actual_rate']:.1%}  上限 {s['ceiling_rate']:.1%}  差 {s['gap']:.1%}  "
                  + "  ".join(f"{k} {v[1]:.0%}" for k, v in s["attribution"].items()))
    return report


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", type=Path)
    parser.add_argument("--ttl", type=float, default=3600.0, help="假定的缓存有效期（秒）")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)
    report = run(args.ttl, args.quiet)
    if args.json:
        args.json.write_text(json.dumps(report, ensure_ascii=False, indent=1, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
