"""小云雀本机 CLI。密钥只通过子进程环境传递。"""
from __future__ import annotations

import os
import shutil
import time
from pathlib import Path

from . import cli_process, keys
from .net_env import configure_proxy_bypass

HOST = "xyq.jianying.com"


def executable():
    if found := shutil.which("pippit-tool-cli.exe" if os.name == "nt" else "pippit-tool-cli"):
        return found
    home = Path.home()
    if os.name == "nt":
        folders = [Path(os.environ.get("APPDATA") or home / "AppData/Roaming") / "npm"]
        names = ["pippit-tool-cli.exe"]
    else:
        folders = [home / ".npm-global/bin", home / ".local/bin", Path("/usr/local/bin"), Path("/opt/homebrew/bin")]
        names = ["pippit-tool-cli"]
    return next((str(folder / name) for folder in folders for name in names
                 if (folder / name).is_file() and os.access(folder / name, os.X_OK)), None)


def member(alias):
    key = keys.find_by_alias(alias)
    if not key or key.provider != "pippit_cli":
        raise ValueError("找不到小云雀 CLI 供应商")
    return key


def _error(message, ak):
    text = str(message or "")
    if ak:
        text = text.replace(ak, "[已隐藏]")
    lower = text.lower()
    if any(word in lower for word in ("unauthorized", "authentication", "not logged", "invalid access key")):
        return "小云雀鉴权失败，请检查 AK 或重新登录"
    if "invalid parameter" in lower or "invalid argument" in lower:
        return "小云雀参数错误：" + text[:300]
    return "小云雀拒绝请求：" + (text[:300] or "命令执行失败")


def run(args, ak, *, timeout=35, cancel=None, query=False, submit=False):
    from .callers.task_submission import SubmissionUnconfirmed
    path = executable()
    if not path:
        raise ValueError("未安装小云雀 CLI")
    configure_proxy_bypass((HOST,))
    try:
        result = cli_process.run_json([path, *args], deadline=time.monotonic() + timeout,
                                      env_extra={"XYQ_ACCESS_KEY": ak} if ak else None,
                                      keep_stderr=False, should_cancel=cancel)
    except (TimeoutError, OSError) as error:
        if submit:
            raise SubmissionUnconfirmed("小云雀提交结果未确认，请先到网页核对") from error
        raise ValueError("小云雀命令未完成，请重试") from error
    payload = result.payload
    if payload and payload.get("error_message") and not query:
        raise ValueError(_error(payload["error_message"], ak))
    if not isinstance(payload, dict) or result.exit_code:
        if submit:
            raise SubmissionUnconfirmed("小云雀提交结果未确认，请先到网页核对")
        raise ValueError("无法读取小云雀 CLI 回执")
    return payload


def status(ak):
    if not executable():
        return {"installed": False, "logged_in": False}
    return {"installed": True, "logged_in": run(["status"], ak).get("logged_in") is True}


def credit_balance(ak):
    return float(run(["get-credit-balance"], ak)["total_remain_amount"])


def list_models(kind, ak):
    result = []
    for row in run(["model", "list", "--type", kind], ak)["models"]:
        name = row["name"]
        identifier = name if kind == "image" else row["key"]
        if not isinstance(identifier, str) or not identifier.strip():
            raise ValueError("无法读取小云雀模型标识")
        result.append(keys.ModelSpec(id=identifier, name=name, modality=kind, protocol="pippit_cli",
                                     input_modalities=["text", "image"] if kind == "image" else ["text", "image", "video", "audio"]))
    return result


def describe(kind, model, ak):
    payload = run(["model", "describe", model, "--type", kind], ak)
    source = payload.get("parameters") or payload
    result = {}
    for field in (("ratio", "resolution", "effort") if kind == "image" else ("ratio", "resolution", "duration")):
        axis = source.get(field) if isinstance(source, dict) else None
        if not isinstance(axis, dict):
            continue
        values, labels = axis.get("options"), axis.get("option_labels") or {}
        if not isinstance(values, list):
            continue
        options = []
        for index, value in enumerate(values):
            if type(value) not in (str, int):
                continue
            label = labels.get(str(value), value) if isinstance(labels, dict) else (
                labels[index] if isinstance(labels, list) and index < len(labels) else value)
            options.append({"value": str(value), "label": str(label)})
        if options:
            result[field] = options
    return result


_EXTENSIONS = {
    "image": {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".svg"},
    "video": {".mp4", ".avi", ".mov", ".wmv", ".flv", ".webm", ".mkv", ".m4v"},
    "audio": {".mp3", ".wav"},
}


def submit(kind, prompt, model, params, ak, n, cancel):
    args = ["generate-" + kind, "--prompt", prompt, "--model", model]
    options = params.get("pippit_options") or {}
    if options.get("model_id", model) != model:
        options = {}
    fields = ("ratio", "resolution", "effort") if kind == "image" else ("ratio", "resolution", "duration")
    for field in fields:
        if field in options and options[field] not in (None, ""):
            args.extend(["--" + field, str(options[field])])
    for media in ("image", "video", "audio"):
        refs = params.get("reference_" + media + "s") or []
        if kind == "image" and media != "image" and refs:
            raise ValueError("小云雀图片生成仅支持图片参考")
        for ref in refs:
            if Path(ref).suffix.lower() not in _EXTENSIONS[media]:
                raise ValueError("小云雀不支持该参考文件格式：" + Path(ref).suffix)
            args.extend(["--" + media, str(ref)])
    if kind == "image":
        args.extend(["--generate-image-count", str(n)])
    elif params.get("frame_mode") in ("first", "firstlast", "last"):
        if params["frame_mode"] == "last" or not 1 <= len(params.get("reference_images") or []) <= 2:
            raise ValueError("请按首帧、尾帧顺序选择一至两张图片")
        args.extend(["--generate-type", "1"])
    if kind == "video" and params.get("seed") is not None and params["seed"] >= 0:
        args.extend(["--seed", str(params["seed"])])
    return run(args, ak, timeout=120, cancel=cancel, submit=True)


def query(thread_id, run_id, directory, ak, cancel):
    return run(["query-result", "--thread-id", thread_id, "--run-id", run_id,
                "--download-dir", str(directory)], ak, timeout=120, cancel=cancel, query=True)
