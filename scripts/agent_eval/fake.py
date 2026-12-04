"""Deterministic loopback provider. Decisions use chat messages, never the grading rubric."""

import base64
import io
import json
import os
import re
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import Image, ImageDraw


def illustration(w, h, red=False):
    image = Image.new("RGB", (w, h), "#eadfc6")
    draw = ImageDraw.Draw(image)
    draw.ellipse((w * 0.65, h * 0.08, w * 0.65 + h * 0.27, h * 0.35), fill="#cc764c")
    for x, y in [(0, 0.48), (0.35, 0.30), (0.8, 0.42)]:
        draw.polygon([(w * (x - 0.45), h), (w * x, h * y), (w * (x + 0.4), h)], fill="#627d79")
    draw.polygon(
        [(0, h * 0.83), (w * 0.48, h * 0.60), (w, h * 0.8), (w, h), (0, h)], fill="#324e50"
    )
    color = "#be5543" if red else "#c99e64"
    for x in (0.25, 0.5, 0.75):
        draw.ellipse((w * x - h * 0.04, h * 0.37, w * x + h * 0.04, h * 0.45), fill="#272e30")
        draw.polygon(
            [(w * x, h * 0.44), (w * x - h * 0.11, h * 0.76), (w * x + h * 0.07, h * 0.76)],
            fill=color,
        )
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


def reply(messages, tools):
    last_user = max(i for i, msg in enumerate(messages) if msg["role"] == "user"
                    and "上面工具结果里的图片：" not in str(msg["content"]))
    content = messages[last_user]["content"]
    text = (
        content
        if isinstance(content, str)
        else " ".join(part.get("text", "") for part in content if isinstance(part, dict))
    )
    calls = [c for m in messages[last_user + 1 :] for c in m.get("tool_calls", [])]
    used = [c["function"]["name"] for c in calls]
    canvas = any(tool.get("function", {}).get("name") == "get_canvas" for tool in tools)
    prompt = text.split("图1 upload:")[0].strip()
    args = {
        "kind": "image",
        "alias": "eval",
        "model": "gpt-image-1",
        "prompt": prompt,
        "count": 1,
        "params": {"ratio": "16:9"},
    }
    if prompt.strip() == "帮我做个图":
        if any(t.get("function", {}).get("name") == "ask_user_choice" for t in tools):
            return "ask_user_choice", {"question": "想画什么？", "options": [
                {"label": "角色立绘"}, {"label": "场景概念图"}, {"label": "活动海报"}]}
        return None, "你想要角色立绘、场景概念图，还是活动海报？"
    skill = (
        "usecase-turnaround"
        if "三视图" in prompt
        else "usecase-character"
        if "女剑客" in prompt
        else None
    )
    instructions = " ".join(
        str(m.get("content", "")) for m in messages if m["role"] in ("system", "developer")
    )
    if skill and skill in instructions and "load_skill" not in used:
        schema = next(
            (
                t["function"]["parameters"]
                for t in tools
                if t.get("function", {}).get("name") == "load_skill"
            ),
            {},
        )
        if "names" in schema.get("properties", {}):
            return "load_skill", {"names": [skill]}
        if "name" in schema.get("properties", {}):
            return "load_skill", {"name": skill}
    if match := re.search(r"(\d+)\s*张\s*(\d+)x(\d+)", prompt):
        args.update(count=int(match[1]), params={"size": f"{match[2]}x{match[3]}"})
    if "竖版" in prompt:
        args["params"] = {"ratio": "9:16"}
    if "拔剑" in prompt and "秒" in prompt:
        args.update(kind="video", model="kling-v2", params={"duration": 5})
    refs = re.findall(r"upload:[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?", text)
    if refs:
        args["references"] = [{"media_ref": ref} for ref in refs]
    composition = "这版构图" in prompt or "三版不同构图" in prompt
    if "披风" in text or composition:
        for m in reversed(messages[:last_user]):
            match = re.search(r"studio-[a-f0-9]{32}", str(m.get("content")))
            if m["role"] == "tool" and match:
                args["references"] = [{"media_ref": "output:" + match[0] + ":0"}]
                break
    if canvas and "get_canvas" not in used:
        return "get_canvas", {}
    if canvas and "apply_changes" not in used:
        arguments = {
            "changes": [
                {
                    "op": "add_surface",
                    "kind": "image",
                    "node_id": "eval-art",
                    "title": "创作结果",
                    "position": {"x": 420, "y": 0},
                },
                {
                    "op": "set_draft",
                    "mode": "image",
                    "node_id": "eval-art",
                    "alias": "eval",
                    "model": "gpt-image-1",
                    "prompt": prompt,
                    "params": {"ratio": "16:9"},
                },
            ]
        }
        canvas_calls = {c["id"] for c in calls if c["function"]["name"] == "get_canvas"}
        for message in messages[last_user + 1 :]:
            if message.get("role") == "tool" and message.get("tool_call_id") in canvas_calls:
                try:
                    document = json.loads(message["content"])
                except (ValueError, TypeError):
                    continue
                for node in document.get("nodes", []):
                    if node.get("type") == "image":
                        arguments["changes"].append(
                            {
                                "op": "connect",
                                "source_node_id": node["id"],
                                "target_node_id": "eval-art",
                            }
                        )
                break
        return "apply_changes", arguments
    if "run_generations" not in used:
        item = {"surface_node_id": "eval-art", "count": 1} if canvas else args
        if composition and not canvas:
            directions = ["放大橘猫，靠近镜头", "窗台左侧留白", "从窗外看向猫的背影"]
            items = [dict(item, prompt=direction) for direction in
                     (directions if "三版" in prompt else directions[:1])]
            schema = next(t["function"]["parameters"] for t in tools if t["function"]["name"] == "run_generations")
            options = {"wait": True} if "wait" in schema["properties"] else {}
            return "run_generations", {"items": items, **options}
        return "run_generations", {"items": [item]}
    if composition:
        if not any("上面工具结果里的图片：" in str(m.get("content")) for m in messages[last_user + 1:]):
            ids = [jid for m in messages[last_user + 1:] if m["role"] == "tool"
                   for jid in re.findall(r'"job_id":\s*"(studio-[a-f0-9]{32})"', str(m["content"]))]
            if ids and "wait_for_runs" not in used:
                return "wait_for_runs", {"job_ids": ids}
        return None, "→ 按②再出一版" if "三版" not in prompt else "→ 调整窗外光线"
    return None, "已完成本轮创作。"


def retention_metrics(rows):
    """Derive retention even for batch-1 reports that stored only byte counts."""
    # The report driver can use another checkout's venv to evaluate this checkout.
    from src.character_workflow.lib.agent_context import fold_boundary

    within, across, rates = [], [], []
    for previous, current in zip(rows, rows[1:]):
        prefix, size = current.get("prefix_bytes"), previous.get("input_bytes")
        if prefix is None or not size:
            continue
        a, b = previous["turn_index"], current["turn_index"]
        current["fold_boundary"] = fold_boundary(a) != fold_boundary(b)
        rate = current["retention_rate"] = prefix / size
        rates.append(rate)
        if a == b:
            within.append(rate)
        elif not current["fold_boundary"]:
            across.append(rate)

    def average(values):
        return sum(values) / len(values) if values else None

    return {"retention_mean": average(rates), "retention_min": min(rates, default=None),
            "retention_within_turn": average(within), "retention_across_turns": average(across)}


class RequestTrace:
    """One case/model pair. Keep only the previous serialized input in memory."""
    def __init__(self):
        self.turn = 0
        self.rows = []
        self.previous = b""

    def record(self, body, usage, delta):
        system, messages = [], []
        for message in body["messages"]:
            target = system if message["role"] in ("system", "developer") else messages
            target.append(message)
        current = b"".join(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                      separators=(",", ":")).encode()
                           for value in (system, body.get("tools", []), messages))
        prefix = len(os.path.commonprefix([self.previous, current]))
        details = usage.get("prompt_tokens_details") or {}
        self.rows.append({
            "request_index": len(self.rows) + 1, "turn_index": self.turn,
            "input_tokens": usage.get("prompt_tokens"), "cached_tokens": details.get("cached_tokens"),
            "cache_write_tokens": details.get("cache_write_tokens"),
            "input_bytes": len(current), "prefix_bytes": prefix if self.rows else None,
            "prefix_rate": prefix / len(current) if self.rows else None,
            "input_tool_calls": [call for msg in messages if msg["role"] == "assistant"
                                 for call in msg.get("tool_calls") or []],
            "output_tool_calls": delta.get("tool_calls", []),
        })
        self.previous = current

    def metrics(self):
        pairs = list(zip(self.rows, self.rows[1:]))
        def mean(values):
            return sum(values) / len(values) if values else None
        rates = [b["prefix_rate"] for _, b in pairs]
        return {
            **retention_metrics(self.rows),
            "prefix_mean": mean(rates), "prefix_min": min(rates, default=None),
            "prefix_within_turn": mean([b["prefix_rate"] for a, b in pairs if a["turn_index"] == b["turn_index"]]),
            "prefix_across_turns": mean([b["prefix_rate"] for a, b in pairs if a["turn_index"] != b["turn_index"]]),
        }

    def fill_steps(self, steps):
        by_id = {(row["turn_index"], call["id"]): call["function"]
                 for row in self.rows for call in row["output_tool_calls"]}
        for step in steps:
            call = by_id.get((step.get("turn_index"), step.get("call_id")))
            if call and step.get("arguments") is None and step["tool"] == call["name"]:
                step["arguments"] = json.loads(call["arguments"])


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_payload(self, payload, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == "/eval-clip.mp4":
            clip = Path(__file__).resolve().parents[2] / "tests/fixtures/video/h264-24f.mp4"
            self.send_payload(clip.read_bytes(), "video/mp4")
        elif self.path.startswith("/kling/v1/videos/"):
            url = f"http://127.0.0.1:{self.server.server_port}/eval-clip.mp4"
            self.send_payload(
                json.dumps(
                    {"data": {"task_status": "succeed", "task_result": {"videos": [{"url": url}]}}}
                ).encode(),
                "application/json",
            )
        else:
            self.send_error(404)

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path.startswith("/kling/v1/videos/"):
            self.send_payload(
                json.dumps({"data": {"task_id": secrets.token_hex(8)}}).encode(), "application/json"
            )
            return
        if self.path.split("?")[0].endswith(("/images/generations", "/images/edits")):
            red = "红色".encode() in data or b"\\u7ea2" in data
            request = (
                json.loads(data) if self.headers.get_content_type() == "application/json" else {}
            )
            size = (
                (1024, 1536)
                if b"1024x1536" in data
                else (360, 640)
                if "竖版".encode() in data
                else (640, 360)
            )
            encoded = base64.b64encode(illustration(*size, red)).decode()
            copies = min(4, max(1, int(request.get("n", 1))))
            self.send_payload(
                json.dumps({"data": [{"b64_json": encoded}] * copies}).encode(), "application/json"
            )
            return
        if self.path.split("?")[0] != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(data)
        tool, value = reply(body["messages"], body.get("tools", []))
        if tool:
            delta = {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call_" + secrets.token_hex(8),
                        "type": "function",
                        "function": {"name": tool, "arguments": json.dumps(value)},
                    }
                ]
            }
            if tool == "run_generations" and "放大橘猫" in str(value):
                delta["content"] = ("① 放大橘猫，靠近镜头（本张）\n② 窗台左侧留白" if len(value["items"]) == 1
                                    else "三版分别采用近景、留白和背影构图。")
        else:
            delta = {"content": value}
        frame = {
            "id": "chat-eval",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": body["model"],
        }
        chunks = [
            {
                "choices": [
                    {"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": None}
                ]
            },
            {
                "choices": [
                    {"index": 0, "delta": {}, "finish_reason": "tool_calls" if tool else "stop"}
                ]
            },
            {
                "choices": [],
                "usage": {"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150},
            },
        ]
        if self.server.trace is not None:
            self.server.trace.record(body, chunks[-1]["usage"], delta)
        stream = "".join("data: " + json.dumps({**frame, **c}) + "\n\n" for c in chunks)
        self.send_payload((stream + "data: [DONE]\n\n").encode(), "text/event-stream")


class FakeProvider(ThreadingHTTPServer):
    def __init__(self, models):
        super().__init__(("127.0.0.1", 0), Handler)
        self.trace = None
        channels = {"eval": []}
        for entry in models:
            alias, model = entry.split("/", 1)
            channels.setdefault(alias, []).append(
                {
                    "id": model,
                    "name": model,
                    "modality": "text",
                    "protocol": "openai-chat",
                    "input_cny_per_m": 2,
                    "output_cny_per_m": 8,
                }
            )
        channels["eval"].append(
            {
                "id": "gpt-image-1",
                "name": "Eval Image",
                "modality": "image",
                "protocol": "openai",
                "per_call_cny": 0.25,
            }
        )
        channels["eval"].append(
            {
                "id": "kling-v2",
                "name": "Eval Video",
                "modality": "video",
                "protocol": "kling",
                "per_second_cny": 0.2,
            }
        )
        self.token = "eval-fixture-" + secrets.token_hex(20)
        self.keys = {
            "keys": [
                {
                    "alias": alias,
                    "provider": "custom",
                    "models": specs,
                    "base_url": f"http://127.0.0.1:{self.server_port}/v1",
                    "access_key": self.token,
                    "created_at": "2026-01-01",
                    "text_protocol": "openai-chat",
                }
                for alias, specs in channels.items()
            ]
        }

    def __enter__(self):
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.shutdown()
        self.thread.join()
        self.server_close()
