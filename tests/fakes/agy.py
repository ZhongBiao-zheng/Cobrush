"""Local stand-in for the newline-delimited Antigravity CLI protocol."""
import json
import os
import sys
import time
from pathlib import Path


def emit(event, **fields):
    print(json.dumps({"event": event, **fields}), flush=True)


event = json.loads(sys.stdin.readline())
assert sys.stdin.read() == ""
cwd = Path.cwd()
with open(os.environ["AGY_FIXTURE_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps({"args": sys.argv[1:], "cwd": str(cwd), "empty": not any(cwd.iterdir()),
                          "event": event}) + "\n")
mode = os.environ.get("AGY_FIXTURE_MODE", "success")
emit("init")
if mode == "tool":
    emit("step_update", step_type="tool")
    time.sleep(30)
elif mode == "auth":
    print("authentication required", file=sys.stderr)
elif mode == "error":
    emit("result", status="ERROR", error="Available models: fixture")
elif mode == "success":
    emit("step_update", step_type="agent_response")
    emit("result", status="SUCCESS", response="一只纸鸟", usage={"input_tokens": 7, "output_tokens": 4, "total_tokens": 11})
