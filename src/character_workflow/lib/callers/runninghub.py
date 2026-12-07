"""Submit one hosted workflow, then recover and download every matching output."""
from pathlib import Path
import json
import math
import re
import secrets
from urllib.parse import urlsplit

import requests

from character_workflow.lib import keys, outbound_guard
from character_workflow.lib.comfyui_workflows import validate_values, validate_value
from character_workflow.lib.local_paths import data_root_file
from character_workflow.lib.runninghub_workflows import check_response, member
from .image_output import write_image
from .task_submission import SubmissionUnconfirmed, submit_task
from .video_poll import poll_responses


def _upload(key, path, timeout):
    file = data_root_file(str(path))
    with file.open("rb") as stream:
        response = requests.post(key.base_url.rstrip("/") + "/openapi/v2/media/upload/binary",
                                 headers={"Authorization": f"Bearer {key.access_key}"},
                                 files={"file": (file.name, stream)}, timeout=timeout, allow_redirects=False)
    response.raise_for_status()
    payload = response.json()
    check_response(payload)
    filename = (payload.get("data") or {}).get("filename")
    if not isinstance(filename, str) or not filename:
        raise ValueError("RunningHub 上传未返回文件名")
    return filename


def _nodes(key, spec, prompt, params, timeout):
    inputs = spec.workflow_inputs
    values = validate_values(inputs, params.get("workflow_inputs") or {})
    refs = list(params.get("reference_images") or [])
    if len(refs) > sum(item.type == "image" for item in inputs):
        raise ValueError("参考图数量超过工作流声明的输入")
    refs = iter(refs)
    rows = []
    for item in inputs:
        if item.type in {"image", "mask"}:
            path = next(refs, None) if item.type == "image" else params.get("mask_image")
            validate_value(item, path)
            value = _upload(key, path, timeout) if path else None
        elif item.type == "prompt":
            value = validate_value(item, prompt)
        elif item.type == "seed" and values[item.id] is None:
            value = secrets.randbelow(2**32)
        else:
            value = values[item.id]
        if value is not None:
            rows.append({"nodeId": item.node_id, "fieldName": item.field,
                         "fieldValue": value if isinstance(value, str) else json.dumps(value)})
    return rows


def _usage(data, params):
    for source, target in (("consumeMoney", "runninghub_money"), ("consumeCoins", "runninghub_coins")):
        value = data.get(source)
        try:
            amount = float(value)
        except (TypeError, ValueError):
            continue
        if math.isfinite(amount) and amount >= 0:
            params[target] = amount


def _download(results, kind, directory, base):
    from character_workflow.lib.job_runner import image_dimensions_from_bytes

    directory.mkdir(parents=True, exist_ok=True)
    extensions = {"png", "jpg", "jpeg", "webp", "gif"} if kind == "image" else {"mp4", "mov", "webm"}
    paths = []
    for row in results or []:
        if str(row.get("outputType", "")).lower().lstrip(".") not in extensions:
            continue
        blob = outbound_guard.fetch(row["url"], trusted=outbound_guard.origin(urlsplit(base)),
                                    max_bytes=(64 if kind == "image" else 256) << 20)
        stem = f"v{len(paths)+1}"
        if kind == "image" and image_dimensions_from_bytes(blob[:262144]):
            path = write_image(directory, stem, blob)
        elif kind == "video" and (blob[4:8] == b"ftyp" or blob.startswith(bytes.fromhex("1a45dfa3"))):
            ext = ".webm" if blob.startswith(bytes.fromhex("1a45dfa3")) else ".mov" if blob[8:12] == b"qt  " else ".mp4"
            path = directory / (stem + ext)
            path.write_bytes(blob)
        else:
            raise ValueError("RunningHub 产物格式与所选类型不符")
        paths.append(str(path))
    if not paths:
        raise ValueError("RunningHub 未返回所选输出类型的产物")
    return paths


def _run(kind, *, prompt, model, alias, output_dir, params=None, on_params_changed=None,
         on_submission=None, on_task_id=None, on_phase=None, should_cancel=None,
         timeout=60, max_polls=900, poll_interval=4, n=1, **kwargs):
    key = member(keys.find_by_alias(alias))
    spec = next((s for s in key.models if s.id == model), None)
    match = re.fullmatch(r"runninghub-(wf|app)-([A-Za-z0-9_-]{1,100})", model)
    if not match or not spec or spec.workflow_inputs is None or spec.modality != kind:
        raise ValueError("请重新导入对应输出类型的 RunningHub 模型")
    workflow = match[1] == "wf"
    protocol = "runninghub-workflow" if workflow else "runninghub-app"
    if spec.protocol != protocol or n != 1:
        raise ValueError("请选择已导入的工作流，每次执行一个任务")
    base = key.base_url.rstrip("/")
    url = base + ("/task/openapi/create" if workflow else "/task/openapi/ai-app/run")
    params = params if params is not None else {}
    ids = params.get("provider_task_ids") or []
    attempts = params.get("video_submission_attempts") or []
    headers = {"Authorization": f"Bearer {key.access_key}"}

    def record(attempt):
        params["video_submission_attempts"] = [attempt]
        if on_submission:
            on_submission(attempt)
        if on_params_changed:
            on_params_changed()

    if ids:
        if params.get("provider_task_protocol") != protocol or any(a.get("url") != url for a in attempts):
            raise ValueError("请恢复原 RunningHub 站点与协议后续查")
        task = ids[0]
    else:
        if attempts:
            raise SubmissionUnconfirmed("原提交缺少任务号，请先核对 RunningHub 记录")
        if should_cancel and should_cancel():
            raise ValueError("生成已停止")
        body = {"apiKey": key.access_key, "workflowId" if workflow else "webappId": match[2],
                "nodeInfoList": _nodes(key, spec, prompt, params, timeout)}
        result = submit_task(url=url, headers=headers, body=body, attempt=1, on_submission=record,
                             rejected=ValueError, unconfirmed=SubmissionUnconfirmed,
                             reject_message=lambda payload, status: f"RunningHub 拒绝请求（HTTP {status}）",
                             allow_redirects=False, noun="工作流", timeout=timeout)
        if "code" not in result.payload:
            raise result.unconfirmed("RunningHub 缺少提交状态，请核对任务记录")
        check_response(result.payload, accepted=("804", "813"))
        data = result.payload.get("data")
        task = data.get("taskId") if isinstance(data, dict) else None
        if type(task) not in {str, int} or not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", str(task)):
            raise result.unconfirmed("RunningHub 已响应但缺少任务号，请核对任务记录")
        task = str(task)
        params.update(provider_task_ids=[task], provider_task_protocol=protocol)
        if on_task_id:
            on_task_id(task)
        if on_params_changed:
            on_params_changed()

    canceled = False

    def stopping():
        nonlocal canceled
        if not should_cancel or not should_cancel():
            return False
        if not canceled:
            canceled = True
            try:
                requests.post(base + "/task/openapi/cancel", headers=headers,
                              json={"apiKey": key.access_key, "taskId": task}, timeout=(3, 5),
                              allow_redirects=False)
            except requests.RequestException:
                pass
        return True

    try:
        if on_phase:
            on_phase("sent")
        for response in poll_responses(url=base + "/openapi/v2/query", headers=headers, method="POST",
                json_body={"taskId": task}, timeout=timeout, max_polls=max_polls, poll_interval=poll_interval,
                task_ref=task, error_cls=ValueError, should_cancel=stopping):
            response.raise_for_status()
            data = response.json()
            if "code" in data:
                check_response(data)
                data = data.get("data") or data
            status = data.get("status")
            if status in {"QUEUED", "RUNNING"}:
                continue
            _usage(data.get("usage") or {}, params)
            if on_params_changed:
                on_params_changed()
            if status != "SUCCESS":
                raise ValueError(f"RunningHub 任务 {task} 失败：{data.get('errorMessage') or status}")
            if on_phase:
                on_phase("downloading")
            return _download(data.get("results"), kind, Path(output_dir), base)
        raise ValueError(f"RunningHub 等待超时，可凭任务号 {task} 重新查询")
    except Exception:
        stopping()
        raise


def render(**kwargs):
    return _run("image", **kwargs)


def render_video(**kwargs):
    return _run("video", **kwargs)
