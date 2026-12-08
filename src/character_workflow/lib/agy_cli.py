"""Run a single text-only Antigravity invocation, terminating on any tool event."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
from pathlib import Path

from . import cli_process, data_root, keys

DEFAULT_MODEL = "agy-default"
EFFORTS = ("low", "medium", "high", "xhigh", "max")


def executable():
    if path := shutil.which("agy.exe" if os.name == "nt" else "agy"):
        return path
    local = Path.home() / ".local/bin/agy"
    return str(local) if os.name != "nt" and local.is_file() and os.access(local, os.X_OK) else None


def model_spec(identifier, name=None):
    return keys.ModelSpec(id=identifier, name=name or identifier, modality="text", protocol="agy_cli",
                          input_modalities=["text"])


def generate(*, prompt, model, alias, n=1, params=None, on_text_usage=None, should_cancel=None, **_):
    key = keys.find_by_alias(alias)
    if not key or not key.enabled or key.provider != "agy_cli" or not any(
            m.id == model and m.protocol == "agy_cli" for m in key.active_models):
        raise ValueError("所选 Antigravity 文字模型不可用")
    params = params or {}
    if any(params.get("reference_" + kind) for kind in ("images", "audios", "videos")):
        raise ValueError("Antigravity 只支持文字输入")
    effort = params.get("agy_effort") or params.get("reasoning_effort")
    if effort and effort != "auto" and effort not in EFFORTS:
        raise ValueError("Antigravity 推理强度无效")
    path = executable()
    if not path:
        raise ValueError("未安装 Antigravity CLI")
    argv = [path, "--input-format", "stream-json", "--output-format", "stream-json",
            "--settings", '{"agentMode":"default","useG1Credits":false}', "--sandbox",
            "--disable-slash-commands", "--print-timeout", "5m"]
    if model != DEFAULT_MODEL:
        argv.extend(["--model", model])
    if effort in EFFORTS:
        argv.extend(["--effort", effort])
    folder = data_root.runtime_dir() / "agy-runs"
    folder.mkdir(exist_ok=True, parents=True)
    stdin = json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n"
    texts = []
    for _index in range(max(1, n)):
        result = None
        tool_requested = False

        def observe(event):
            nonlocal result, tool_requested
            tag = event.get("event") or event.get("type")
            detail = event.get("step") if isinstance(event.get("step"), dict) else event
            if tag == "step_update" and detail.get("step_type") == "tool":
                tool_requested = True
                return False
            if tag == "result":
                result = event
            return True

        with tempfile.TemporaryDirectory(dir=folder) as cwd:
            outcome = cli_process.run_json(argv, deadline=time.monotonic() + 315, should_cancel=should_cancel,
                                           cwd=Path(cwd), stdin_text=stdin, on_line=observe)
        if tool_requested:
            raise ValueError("Antigravity 试图调用工具，已中止")
        if "authentication required" in outcome.stderr_tail.lower():
            raise ValueError("请先在终端运行一次 agy 并登录")
        if result is None:
            raise ValueError("Antigravity 没有返回结果")
        response = result.get("response")
        if result.get("status") != "SUCCESS" or not isinstance(response, str) or not response.strip():
            raise ValueError(str(result.get("error") or "Antigravity 没有返回文字"))
        if on_text_usage and isinstance(result.get("usage"), dict):
            on_text_usage(key, result["usage"])
        texts.append(response)
    return texts
