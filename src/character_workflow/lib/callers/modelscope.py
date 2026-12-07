"""ModelScope async image and video inference."""
from __future__ import annotations

import math
import re
from pathlib import Path
from urllib.parse import urlsplit

from character_workflow.lib import keys, outbound_guard
from .image_output import write_image
from .image_registry import PartialImageBatch
from .openai_compat import key_api_root
from .openai_image import _image_data_url
from .task_submission import SubmissionUnconfirmed, submit_task
from .video_poll import poll_responses


def lora_value(rows):
    if not rows:
        return None
    if not isinstance(rows, list) or len(rows) > 6:
        raise ValueError("最多可添加 6 个 LoRA")
    values = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"].strip():
            raise ValueError("请填写 LoRA 模型 ID")
        name = row["id"].strip()
        weight = row.get("weight", 1)
        if type(weight) not in (float, int) or not math.isfinite(weight) or not 0.1 <= weight <= 1:
            raise ValueError("LoRA 权重须在 0.1 到 1 之间")
        if name in values:
            raise ValueError("LoRA 模型 ID 不能重复")
        values[name] = weight
    if len(values) == 1:
        return next(iter(values))
    total = sum(values.values())
    weights = {k: round(v / total, 6) for k, v in values.items()}
    last = next(reversed(weights))
    weights[last] = round(1 - sum(v for k, v in weights.items() if k != last), 6)
    return weights


def _common_body(prompt, model, params):
    body = {"model": model, "prompt": prompt}
    for name in ("negative_prompt", "steps", "guidance", "seed"):
        value = params.get(name)
        if value is not None and (name != "seed" or value >= 0):
            body[name] = value
    if not 1 <= body.get("steps", 1) <= 100 or not 1.5 <= body.get("guidance", 1.5) <= 20:
        raise ValueError("采样步数须为 1–100，引导系数须为 1.5–20")
    if len(prompt) >= 2000 or len(body.get("negative_prompt", "")) >= 4000:
        raise ValueError("ModelScope 提示词过长")
    if (sent := lora_value(params.get("loras"))) is not None:
        body["loras"] = params["loras_sent"] = sent
    return body


def image_size(model, size):
    model = model.lower()
    if "z-image-turbo" in model:
        low, high = 512, 2048
    elif "qwen-image" in model:
        low, high = 64, 1664
    elif "flux" in model:
        low, high = 64, 1024
    else:
        low, high = 64, 2048
    match = re.fullmatch(r"(\d+)x(\d+)", size or "1024x1024")
    if not match:
        raise ValueError("ModelScope 图片尺寸需要宽×高像素")
    return "x".join(str(min(high, max(low, int(v)))) for v in match.groups())


def _error(status):
    if status == 401:
        return "Token 无效，或账号未绑定阿里云并实名"
    if status == 429:
        return "免费额度限流，稍后再试"
    return f"ModelScope 请求失败（HTTP {status}）"


def _orders(kind, alias, params, body, n, *, on_params_changed=None, on_submission=None,
            on_task_id=None, on_phase=None, should_cancel=None, timeout=60, max_polls=180, poll_interval=5):
    key = keys.find_by_alias(alias)
    if not key or not key.access_key or not key.base_url:
        raise ValueError("ModelScope 需要推理地址和 Token")
    base = key_api_root(key)
    url = f"{base}/{kind}s/generations"
    headers = {"Authorization": f"Bearer {key.access_key}"}
    protocol = f"modelscope-{kind}"
    ids = list(params.get("provider_task_ids") or [])
    attempts = list(params.get("video_submission_attempts") or [])
    if ids and (params.get("provider_task_protocol") != protocol or any(a.get("url") != url for a in attempts)):
        raise ValueError("请恢复原 ModelScope 协议与地址后续查")

    def record(attempt):
        params["video_submission_attempts"] = [
            a for a in params.get("video_submission_attempts") or [] if a["attempt"] != attempt["attempt"]
        ] + [attempt]
        if on_submission:
            on_submission(attempt)
        if on_params_changed:
            on_params_changed()

    for index in range(n):
        if should_cancel and should_cancel():
            raise ValueError("生成已按请求停止")
        if index < len(ids):
            task = ids[index]
        else:
            if any(a["attempt"] == index + 1 for a in attempts):
                raise SubmissionUnconfirmed("原提交缺少任务号，请先核对 ModelScope 记录")
            result = submit_task(url=url, body=body, headers={**headers, "X-ModelScope-Async-Mode": "true"},
                                 attempt=index+1, on_submission=record, rejected=ValueError,
                                 unconfirmed=SubmissionUnconfirmed, reject_message=lambda _, code: _error(code),
                                 noun="生成", timeout=timeout, allow_redirects=False)
            if result.payload.get("status") == "FAILED":
                raise ValueError(f"ModelScope 拒绝生成：{result.payload.get('errors')}")
            task = result.payload.get("task_id")
            if not isinstance(task, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,512}", task):
                raise result.unconfirmed("ModelScope 已响应，缺少有效任务号")
            ids.append(task)
            params.update(provider_task_protocol=protocol, provider_task_ids=list(ids))
            if on_task_id:
                on_task_id(task)
            if on_params_changed:
                on_params_changed()
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,512}", task):
            raise ValueError("ModelScope 任务号无效")
        if on_phase:
            on_phase("sent")
        for response in poll_responses(url=f"{base}/tasks/{task}", headers={
                **headers, "X-ModelScope-Task-Type": f"{kind}_generation"}, timeout=timeout,
                poll_interval=poll_interval, max_polls=max_polls, task_ref=task, error_cls=ValueError,
                should_cancel=should_cancel, retry_rate_limit=False):
            if not response.ok:
                raise ValueError(_error(response.status_code))
            data = response.json()
            status = data.get("task_status")
            if status in ("PENDING", "RUNNING"):
                continue
            if status != "SUCCEED":
                raise ValueError(f"ModelScope 任务 {task} 失败：{data.get('errors') or status}")
            if on_phase:
                on_phase("downloading")
            yield outbound_guard.origin(urlsplit(base)), data
            break
        else:
            raise ValueError(f"ModelScope 任务 {task} 等待超时")


def render(*, prompt, model, alias, output_dir, params=None, n=1, size=None,
           on_params_changed=None, on_phase=None, should_cancel=None, timeout=60, max_polls=180,
           poll_interval=5, **kwargs):
    from character_workflow.lib.job_runner import image_dimensions_from_bytes
    params = params if params is not None else {}
    if not 1 <= n <= 4:
        raise ValueError("每次可生成 1–4 张图片")
    body = _common_body(prompt, model, params)
    body["size"] = image_size(model, size or params.get("size"))
    refs = list(params.get("reference_images") or [])
    source = params.get("source_image") or kwargs.get("source_image")
    if source and source not in refs:
        refs.insert(0, source)
    if refs:
        key = keys.find_by_alias(alias)
        spec = next((item for item in key.models if item.id == model), None) if key else None
        if not (spec and "image" in spec.input_modalities) and not any(
            hint in model.lower() for hint in ("edit", "klein", "kontext")
        ):
            raise ValueError("此 ModelScope 模型不支持图片编辑")
        body["image_url"] = [_image_data_url(str(ref)) for ref in refs]
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    paths = []
    try:
        for origin, data in _orders("image", alias, params, body, n, on_params_changed=on_params_changed,
                on_phase=on_phase, should_cancel=should_cancel, timeout=timeout, max_polls=max_polls,
                poll_interval=poll_interval):
            urls = data.get("output_images")
            if not isinstance(urls, list) or not urls:
                raise ValueError("ModelScope 缺少图片结果")
            for url in urls:
                blob = outbound_guard.fetch(url, trusted=origin, max_bytes=64 << 20)
                if not image_dimensions_from_bytes(blob[:262144]):
                    raise ValueError("ModelScope 图片格式无效")
                paths.append(str(write_image(directory, f"v{len(paths)+1}", blob)))
    except Exception as error:
        if paths:
            raise PartialImageBatch(paths, str(error)) from error
        raise
    return paths


def video_durations(model):
    if "minimax" in model.lower():
        return (3, 5, 10)
    if "ltx-2.3" in model.lower():
        return (1, 2, 3, 4, 5, 10)
    return (1, 2, 3, 4, 5)


def validate_video(model, params, image_count, audios, videos):
    if audios or videos or image_count > 1 or params.get("frame_mode") in ("last", "firstlast"):
        raise ValueError("ModelScope 视频只支持一张首帧图")
    if "i2v" in model.lower() and image_count != 1:
        raise ValueError("此 ModelScope 图生视频模型需要一张首帧图")
    if "t2v" in model.lower() and image_count:
        raise ValueError("此 ModelScope 文生视频模型不接受首帧图")
    if params.get("duration") is not None and params["duration"] not in video_durations(model):
        raise ValueError("当前 ModelScope 视频模型不支持所选时长")


def render_video(*, prompt, model, alias, output_dir, params=None, on_submission=None,
                 on_task_id=None, on_phase=None, should_cancel=None, timeout=60, max_polls=180,
                 poll_interval=5, **kwargs):
    params = params if params is not None else {}
    refs = params.get("reference_images") or []
    validate_video(model, params, len(refs), params.get("reference_audios"), params.get("reference_videos"))
    body = _common_body(prompt, model, params)
    if refs:
        body["media"] = [{"type": "image", "url": _image_data_url(str(refs[0]))}]
    if size := params.get("size") or params.get("resolution"):
        if not re.fullmatch(r"[1-9]\d*x[1-9]\d*", size):
            raise ValueError("ModelScope 视频尺寸需要宽×高像素")
        body["size"] = size
    if params.get("duration") is not None:
        body["duration"] = params["duration"]
    for origin, data in _orders("video", alias, params, body, 1, on_submission=on_submission,
            on_task_id=on_task_id, on_phase=on_phase, should_cancel=should_cancel, timeout=timeout,
            max_polls=max_polls, poll_interval=poll_interval):
        urls = data.get("outputs")
        if not isinstance(urls, dict) or not isinstance(urls.get("url"), str):
            raise ValueError("ModelScope 缺少视频结果")
        blob = outbound_guard.fetch(urls["url"], trusted=origin, max_bytes=256 << 20)
        if blob[4:8] != b"ftyp":
            raise ValueError("ModelScope 返回无效 MP4")
        path = Path(output_dir) / "v1.mp4"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(blob)
        return [str(path)]
