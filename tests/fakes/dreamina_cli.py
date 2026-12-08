"""Offline CLI fixture. Only synthetic device codes are used, redacted from the argv log."""
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import time

args = sys.argv[1:]
scenario = json.loads(Path(os.environ["DREAMINA_FAKE_SCRIPT"]).read_text("utf-8"))
log = Path(os.environ["DREAMINA_FAKE_LOG"])
key = next((name for name in scenario if args[:len(name.split())] == name.split()), None)
public = args[:]
if "--device-code" in public:
    public[public.index("--device-code") + 1] = "[redacted]"
# 批量报价等流程会并发起多个 CLI 进程：读历史与追加日志要在同一把跨进程锁里，否则可能读到别的进程
# 写了一半的行（Windows 上进程启动慢、时间窗口重叠更多，CI 偶发「读不懂即梦 CLI 返回的数据」）。
lock = log.with_name(log.name + ".lock")
deadline = time.monotonic() + 30
while True:
    try:
        lock.mkdir()
        break
    # Windows 上另一个进程正在 rmdir 时，mkdir 报 PermissionError（目录待删除），同样要等。
    except (FileExistsError, PermissionError):
        if time.monotonic() > deadline:
            raise
        time.sleep(0.01)
try:
    history = [json.loads(line) for line in log.read_text("utf-8").splitlines()] if log.exists() else []
    with log.open("a", encoding="utf-8") as stream:
        print(json.dumps(public), file=stream)
finally:
    lock.rmdir()
assert key is not None, args[0]
steps = scenario[key]
index = sum(entry[:len(key.split())] == key.split() for entry in history)
step = steps[min(index, len(steps) - 1)]
time.sleep(step.get("sleep", 0))
payload = step.get("payload", {"data": step.get("data", {})})
if step.get("accept_submit"):
    payload = {"data": {"items": [{"nodeId": args[args.index("--node-id") + 1], "state": "accepted", "resources": [],
                                    "submitId": args[args.index("--submit-id") + 1]}]}}
if "file" in step:
    raw = base64.b64decode(step["file"])
    Path(args[args.index("--output") + 1]).write_bytes(raw)
    payload = step.get("payload", {"data": {"resourceId": "out", "path": "p", "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}})
if step.get("challenge"):
    payload = {"data": {"status": "authorization_required", "challenge": {
        "verificationUri": "https://example.test/auth", "userCode": "ABCD",
        "deviceCode": "fake-" + "private-challenge"}}}
if step.get("echo_device"):
    secret = args[args.index("--device-code") + 1]
    print(secret, file=sys.stderr)
    payload["error"]["message"] = secret
    payload["meta"] = {"requestId": secret}
# CLI 1.5.1 真机：失败时 stdout 为空，错误 JSON 写在 stderr。
print(json.dumps(payload), file=sys.stderr if step.get("stderr") else sys.stdout)
sys.exit(step.get("exit", 0))
