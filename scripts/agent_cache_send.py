"""把重放器截下的请求体真实发给厂商，读回 cached_tokens，并按价格表记账。

只给测量用：每次运行带一个随机串（加在系统提示开头、并拼进 prompt_cache_key），
保证从冷缓存开始；max_tokens 压到 16，只为拿到 usage。累计花费写进账本文件，
超过上限就停。
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass
from pathlib import Path

import httpx

BUDGET_CNY = 2.0


@dataclass
class Sent:
    prompt_tokens: int
    cached_tokens: int
    output_tokens: int
    cost_cny: float
    at: float
    calls: list | None = None
    text: str = ""
    cache_write_tokens: int = 0


class Ledger:
    def __init__(self, path: Path, budget: float = BUDGET_CNY):
        self.path = path
        self.budget = budget

    def spent(self) -> float:
        if not self.path.exists():
            return 0.0
        return sum(json.loads(line)["cost_cny"] for line in self.path.read_text().splitlines() if line.strip())

    def add(self, label: str, sent: Sent):
        with self.path.open("a") as file:
            file.write(json.dumps({"label": label, **sent.__dict__}, ensure_ascii=False) + "\n")


def mark_cold(body: dict, nonce: str) -> dict:
    messages = list(body["messages"])
    if messages and messages[0].get("role") == "system" and isinstance(messages[0].get("content"), str):
        messages[0] = {**messages[0], "content": f"[{nonce}]\n" + messages[0]["content"]}
    else:
        messages.insert(0, {"role": "system", "content": f"[{nonce}]"})
    body = {**body, "messages": messages, "max_tokens": 16}
    if "prompt_cache_key" in body:
        body["prompt_cache_key"] = f"{body['prompt_cache_key']}-{nonce}"
    return body


class Sender:
    def __init__(self, alias: str, ledger: Ledger, model: str | None = None, base_url: str | None = None,
                 price=None):
        from character_workflow.lib import agent_usage, keys, net_env
        from character_workflow.lib.canvas_agent_models import chat_base_url

        net_env.configure_proxy_bypass()
        key = keys.find_by_alias(alias)
        self.url = (base_url or chat_base_url(key)).rstrip("/") + "/chat/completions"
        self.secret = key.access_key
        self.model = model
        self.ledger = ledger
        self.price = price or (lambda m, i, o, c, w: agent_usage.request_cost(key, m, i, o, c, w) or 0.0)
        self.client = httpx.Client(trust_env=False, timeout=180)

    def send(self, body: dict, label: str) -> Sent:
        if self.ledger.spent() >= self.ledger.budget:
            raise RuntimeError(f"已花 {self.ledger.spent():.3f} 元，达到上限 {self.ledger.budget} 元")
        if self.model:
            body = {**body, "model": self.model}
        body = {**body, "stream": True, "stream_options": {"include_usage": True}}
        usage = {}
        calls: dict[int, dict] = {}
        text = []
        with self.client.stream("POST", self.url, content=json.dumps(body, ensure_ascii=False).encode(),
                                headers={"Authorization": f"Bearer {self.secret}",
                                         "Content-Type": "application/json"}) as response:
            if response.status_code != 200:
                raise RuntimeError(f"{label} HTTP {response.status_code}: {response.read()[:300]!r}")
            for line in response.iter_lines():
                if line.startswith("data:") and line[5:].strip() not in ("", "[DONE]"):
                    chunk = json.loads(line[5:])
                    usage = chunk.get("usage") or usage
                    for choice in chunk.get("choices") or []:
                        delta = choice.get("delta") or {}
                        text.append(delta.get("content") or "")
                        for call in delta.get("tool_calls") or []:
                            slot = calls.setdefault(call.get("index", 0), {"name": "", "arguments": ""})
                            function = call.get("function") or {}
                            slot["name"] += function.get("name") or ""
                            slot["arguments"] += function.get("arguments") or ""
        details = usage.get("prompt_tokens_details") or {}
        prompt = int(usage.get("prompt_tokens") or 0)
        cached = int(details.get("cached_tokens") or 0)
        output = int(usage.get("completion_tokens") or 0)
        write = int(details.get("cache_write_tokens") or 0)
        cost = self.price(body["model"], prompt, output, cached, write)
        sent = Sent(prompt, cached, output, cost, time.time(), [calls[i] for i in sorted(calls)], "".join(text), write)
        self.ledger.add(label, sent)
        return sent
