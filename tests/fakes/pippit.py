"""Synthetic Pippit binary for subprocess and browser tests."""
import base64
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
cmd = args[0]
if path := os.environ.get("PIPPIT_FAKE_LOG"):
    with open(path, "a", encoding="utf-8") as stream:
        stream.write(json.dumps({"args": args, "has_ak": bool(os.environ.get("XYQ_ACCESS_KEY"))}) + "\n")
mode = os.environ.get("PIPPIT_FAKE_STATE", "succeeded")
if cmd == "status":
    result = {"logged_in": True}
elif cmd == "get-credit-balance":
    result = {"total_remain_amount": "25"}
elif args[:2] == ["model", "list"]:
    result = {"models": [{"name": "测试图片模型"}] if args[-1] == "image" else [{"name": "测试视频模型", "key": "fixture-video"}]}
elif args[:2] == ["model", "describe"]:
    result = {"ratio": {"options": [0, 1], "option_labels": {"0": "自适应", "1": "1:1"}},
              "resolution": {"options": ["2K"]}}
elif cmd.startswith("generate-"):
    result = {"error_message": "invalid argument"} if mode == "bad" else {
        "thread_id": "thread", "run_id": cmd[9:], "web_thread_link": "https://xyq.jianying.com/thread/test"}
elif cmd == "query-result":
    directory = Path(args[args.index("--download-dir") + 1])
    kind = args[args.index("--run-id") + 1]
    file = directory / "opaque"
    if mode == "running-once":
        marker = directory / ".queried"
        mode = "succeeded" if marker.exists() else "running"
        marker.touch()
    if mode in ("partial", "outside", "succeeded"):
        file.write_bytes(base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI9sAAAAASUVORK5CYII=")
                         if kind == "image" else bytes.fromhex("000000106674797069736f6d"))
        result = {"status": "succeeded", kind + "s": [{"output_path": str(directory.parent / "outside" if mode == "outside" else file)}]}
        if mode == "partial":
            result["error_message"] = "download failed"
    else:
        result = {"status": mode}
else:
    raise SystemExit(2)
print(json.dumps(result))
