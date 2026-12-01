"""即梦 AI 智能超清：提交任务 → 轮询结果（火山视觉 OpenAPI，AK/SK 签名）。

只做一件事：把 `params.reference_images[0]` 放大到 4K / 8K。分辨率取 `params.resolution`，
细节程度取 `params.smart_upscale_detail`（0–100）。密钥是 keys.json 的 `jimeng`（Access Key ID +
Secret Access Key），不是供应商 KEY；签名算法见火山「公共参数 - 签名参数」（HMAC-SHA256，Region cn-north-1，Service cv）。

计费只在出图成功时发生（官方计费说明），但提交仍只发一次：发送前把 `jimeng_state.uncertain` 落盘，
拿到 task_id 后改写；同一个 Job 再跑时凭 task_id 续查，绝不重复提交。
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import io
import json
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

import requests

from character_workflow.lib import keys
from character_workflow.lib.smart_upscale import (
    SMART_UPSCALE_BASE_URL,
    SMART_UPSCALE_DEFAULT_DETAIL,
    SMART_UPSCALE_HOST,
    SMART_UPSCALE_MAX_INPUT_BYTES,
    SMART_UPSCALE_MAX_INPUT_EDGE,
    SMART_UPSCALE_MODEL_ID,
    aspect_supported,
    is_smart_upscale_model,
)

from . import task_submission
from .image_output import write_image

SUBMIT_ACTION = "CVSync2AsyncSubmitTask"
RESULT_ACTION = "CVSync2AsyncGetResult"
_API_VERSION = "2022-08-31"
_REGION = "cn-north-1"
_SERVICE = "cv"
_SIGNED_HEADERS = "content-type;host;x-content-sha256;x-date"
_SUCCESS = 10000
_POLL_INTERVAL = 3.0
_MAX_POLLS = 300          # 约 15 分钟
_POLL_ERROR_LIMIT = 5
# 本机同一时间只让一个智能超清任务提交和轮询：即梦免费试用与多数付费账号并发都是 1，
# 排在后面的在本机等，不发请求（被拒的请求算不算进免费额度，文档没写）。
_slot = threading.Lock()
_waiting_lock = threading.Lock()
_waiting: list[object] = []
# 别的设备用同一账号占着并发时仍会被限流：上游没受理、不计费，隔一会儿重提。
_THROTTLE_RETRY_INTERVAL = 5.0
_THROTTLE_MAX_WAIT = 15 * 60
_RESOLUTIONS = {"4K": "4k", "8K": "8k"}

# 业务错误码 → 中文；其余带厂商原文。码表见接口文档「业务错误码」。
_INPUT_REJECTED = {50411, 50518}
_OUTPUT_REJECTED = {50511, 50519}
_THROTTLED = {50429, 50430}
_AUTH_FAILED = {50400}


class JimengError(RuntimeError):
    """明确的拒绝、厂商声明的失败，或本地输入不合规。"""


class JimengThrottled(JimengError):
    """并发或 QPS 超限：上游明确没受理，可以过一会儿重提。"""


class JimengUnconfirmed(JimengError, task_submission.SubmissionUnconfirmed):
    """提交可能已被受理但没拿到任务号：不重发、不换家。"""


def _code_message(code: object, message: object, http_status: int | None = None) -> str:
    if code in _INPUT_REJECTED:
        return "原图未通过即梦审核"
    if code in _OUTPUT_REJECTED:
        return "结果未通过即梦审核"
    if code in _THROTTLED or http_status == 429:
        return "即梦服务繁忙，请稍后重试"
    if code in _AUTH_FAILED or http_status in (401, 403):
        return "即梦密钥无效，或账号没有开通智能超清"
    detail = str(message or "").strip()[:200] or "未知错误"
    suffix = f"（{code}）" if code is not None else ""
    return f"即梦智能超清失败：{detail}{suffix}"


def _payload_error(payload: dict[str, Any], status: int) -> str:
    # 网关层（鉴权、签名）只回 ResponseMetadata.Error；视觉服务层回 code / message。
    meta = payload.get("ResponseMetadata")
    if isinstance(meta, dict) and isinstance(meta.get("Error"), dict):
        error = meta["Error"]
        return _code_message(error.get("CodeN"), error.get("Message") or error.get("Code"), status)
    return _code_message(payload.get("code"), payload.get("message"), status)


def _credentials() -> keys.JimengCredentials:
    creds = keys.read_jimeng_credentials()
    if creds is None:
        raise JimengError("未配置即梦密钥：请填写 Access Key ID 与 Secret Access Key")
    return creds


def signed_request(creds: keys.JimengCredentials, action: str, body: dict[str, Any], *,
                   now: datetime | None = None) -> tuple[str, dict[str, str], bytes]:
    """按火山签名 V4 给一次 POST 签名，返回 (url, headers, body 字节)；body 必须原样发送。"""
    payload = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    x_date = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    date = x_date[:8]
    query = "&".join(f"{quote(name, safe='-_.~')}={quote(value, safe='-_.~')}"
                     for name, value in sorted({"Action": action, "Version": _API_VERSION}.items()))
    payload_hash = hashlib.sha256(payload).hexdigest()
    canonical_headers = (f"content-type:application/json\nhost:{SMART_UPSCALE_HOST}\n"
                         f"x-content-sha256:{payload_hash}\nx-date:{x_date}\n")
    canonical_request = "\n".join(["POST", "/", query, canonical_headers, _SIGNED_HEADERS, payload_hash])
    scope = f"{date}/{_REGION}/{_SERVICE}/request"
    string_to_sign = "\n".join([
        "HMAC-SHA256", x_date, scope, hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])
    signing_key = creds.secret_access_key.encode("utf-8")
    for part in (date, _REGION, _SERVICE, "request"):
        signing_key = hmac.new(signing_key, part.encode("utf-8"), hashlib.sha256).digest()
    signature = hmac.new(signing_key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    headers = {
        "Content-Type": "application/json",
        "Host": SMART_UPSCALE_HOST,
        "X-Date": x_date,
        "X-Content-Sha256": payload_hash,
        "Authorization": (f"HMAC-SHA256 Credential={creds.access_key_id}/{scope}, "
                          f"SignedHeaders={_SIGNED_HEADERS}, Signature={signature}"),
    }
    return f"{SMART_UPSCALE_BASE_URL}/?{query}", headers, payload


def _post(creds: keys.JimengCredentials, action: str, body: dict[str, Any]) -> requests.Response:
    url, headers, payload = signed_request(creds, action, body)
    return requests.post(url, headers=headers, data=payload, timeout=(10, 120), allow_redirects=False)


def prepare_input(path: Path) -> bytes:
    """按接口限制准备原图：合规的 JPEG / PNG 原样发，否则缩到 4096 内再转码，宽高比超限直接报错。"""
    from PIL import Image, ImageOps

    raw = path.read_bytes()
    with Image.open(io.BytesIO(raw)) as opened:
        width, height = opened.size
        if not aspect_supported(width, height):
            raise JimengError("原图宽高比超出 1:3 – 3:1，智能超清不支持")
        upright = opened.getexif().get(0x0112, 1) in (None, 1)
        if (opened.format in ("JPEG", "PNG") and upright
                and max(width, height) <= SMART_UPSCALE_MAX_INPUT_EDGE
                and len(raw) <= SMART_UPSCALE_MAX_INPUT_BYTES):
            return raw
        image = ImageOps.exif_transpose(opened)
        image.thumbnail((SMART_UPSCALE_MAX_INPUT_EDGE, SMART_UPSCALE_MAX_INPUT_EDGE), Image.LANCZOS)
        if image.mode in ("RGBA", "LA", "P"):
            buffer = io.BytesIO()
            image.save(buffer, "PNG", optimize=True)
            if buffer.tell() <= SMART_UPSCALE_MAX_INPUT_BYTES:
                return buffer.getvalue()
        rgb = image.convert("RGB")
        for quality in (95, 90, 85, 80, 70):
            buffer = io.BytesIO()
            rgb.save(buffer, "JPEG", quality=quality)
            if buffer.tell() <= SMART_UPSCALE_MAX_INPUT_BYTES:
                return buffer.getvalue()
    raise JimengError("原图压缩后仍超过 4.7MB，智能超清不支持")


def _detail(params: dict[str, Any]) -> int:
    value = params.get("smart_upscale_detail")
    if value is None:
        return SMART_UPSCALE_DEFAULT_DETAIL
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 100:
        raise JimengError("细节程度必须是 0–100 的整数")
    return value


def _submit(creds: keys.JimengCredentials, params: dict[str, Any], state: dict[str, Any],
            save: Callable[[], None]) -> str:
    resolution = _RESOLUTIONS.get(str(params.get("resolution") or ""))
    if resolution is None:
        raise JimengError("智能超清只支持 4K / 8K")
    sources = params.get("reference_images") or []
    if len(sources) != 1:
        raise JimengError("智能超清需要且只能有一张原图")
    body = {
        "req_key": SMART_UPSCALE_MODEL_ID,
        "binary_data_base64": [base64.b64encode(prepare_input(Path(sources[0]))).decode("ascii")],
        "resolution": resolution,
        "scale": _detail(params),
    }
    # 发送前落盘：进程中途退出也不会让同一个 Job 再提交一次。
    state.update(uncertain=True)
    save()
    try:
        response = _post(creds, SUBMIT_ACTION, body)
    except requests.RequestException as error:
        if task_submission.network_outcome(error) == "not_sent":
            state.clear()
            save()
            raise task_submission.not_sent_error(JimengError)(
                task_submission.NOT_SENT.format(noun="智能超清")) from error
        raise JimengUnconfirmed(task_submission.NETWORK_UNCONFIRMED.format(noun="智能超清")) from error
    status = response.status_code
    if status >= 500:
        raise JimengUnconfirmed(task_submission.STATUS_UNCONFIRMED.format(noun="智能超清", status=status))
    try:
        payload = response.json()
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        if response.ok:
            raise JimengUnconfirmed(task_submission.UNPARSEABLE_UNCONFIRMED.format(noun="智能超清"))
        payload = {}
    data = payload.get("data")
    task_id = str(data.get("task_id") or "") if isinstance(data, dict) else ""
    if response.ok and payload.get("code") == _SUCCESS and task_id:
        state.update(task_id=task_id, uncertain=False)
        save()
        return task_id
    if not response.ok or payload.get("code") not in (None, _SUCCESS):
        # 4xx 或业务错误码：上游明确没受理，同一个 Job 之后可以重新提交。
        state.clear()
        save()
        throttled = payload.get("code") in _THROTTLED or status == 429
        raise (JimengThrottled if throttled else JimengError)(_payload_error(payload, status))
    raise JimengUnconfirmed("智能超清提交结果未确认：未返回任务 ID，请先核对火山引擎账单。")


def _poll(creds: keys.JimengCredentials, task_id: str, state: dict[str, Any], save: Callable[[], None],
          should_cancel: Callable[[], bool] | None) -> bytes:
    body = {
        "req_key": SMART_UPSCALE_MODEL_ID,
        "task_id": task_id,
        # 显式要 base64：结果链接在另一组 CDN 上，省掉一次下载与对应的代理绕行。
        "req_json": json.dumps({"return_url": False}),
    }
    errors = 0
    for _ in range(_MAX_POLLS):
        if should_cancel and should_cancel():
            raise JimengError(f"已停止查询，即梦任务仍可能继续执行（task_id={task_id}）")
        try:
            response = _post(creds, RESULT_ACTION, body)
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError("not an object")
        except (requests.RequestException, ValueError):
            errors += 1
            if errors >= _POLL_ERROR_LIMIT:
                raise JimengError(f"即梦查询连续失败，请稍后重试（task_id={task_id}）") from None
            time.sleep(_POLL_INTERVAL)
            continue
        status = response.status_code
        if status == 429 or status >= 500:
            errors += 1
            if errors >= _POLL_ERROR_LIMIT:
                raise JimengError(f"{_payload_error(payload, status)}（task_id={task_id}）")
            time.sleep(_POLL_INTERVAL)
            continue
        errors = 0
        code = payload.get("code")
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        if code != _SUCCESS:
            message = f"{_payload_error(payload, status)}（task_id={task_id}）"
            state.update(terminal="failed", error=message)
            save()
            raise JimengError(message)
        task_status = data.get("status")
        if task_status in ("in_queue", "generating"):
            time.sleep(_POLL_INTERVAL)
            continue
        if task_status == "done":
            return _result_image(data, task_id)
        message = (f"即梦任务已过期，请重新提交（task_id={task_id}）"
                   if task_status in ("not_found", "expired")
                   else f"即梦返回了未知任务状态（task_id={task_id}）")
        state.update(terminal="failed", error=message)
        save()
        raise JimengError(message)
    raise JimengError(f"即梦任务超过 15 分钟仍未完成，已停止等待（task_id={task_id}）")


def _result_image(data: dict[str, Any], task_id: str) -> bytes:
    encoded = data.get("binary_data_base64") or []
    if encoded and isinstance(encoded[0], str):
        try:
            return base64.b64decode(encoded[0], validate=True)
        except (binascii.Error, ValueError):
            raise JimengError(f"即梦返回的图片无法解码（task_id={task_id}）") from None
    urls = data.get("image_urls") or []
    if urls and isinstance(urls[0], str) and urls[0].startswith("https://"):
        response = requests.get(urls[0], timeout=(10, 120), allow_redirects=False)
        if response.ok and response.content:
            return response.content
    raise JimengError(f"即梦任务已完成但没有返回图片（task_id={task_id}）")


def _wait_for_slot(should_cancel: Callable[[], bool] | None, on_phase: Callable[[str], None] | None) -> None:
    """本机排队：轮到之前不发任何请求，节点显示排队位次；停止即退出队列。"""
    if _slot.acquire(blocking=False):
        return
    ticket = object()
    with _waiting_lock:
        _waiting.append(ticket)
    reported = 0
    try:
        while not _slot.acquire(timeout=0.5):
            if should_cancel and should_cancel():
                raise JimengError("已停止，尚未提交智能超清")
            with _waiting_lock:
                position = _waiting.index(ticket) + 1
            if on_phase and position != reported:
                on_phase(f"queued:{position}")
                reported = position
    finally:
        with _waiting_lock:
            _waiting.remove(ticket)


def _submit_when_free(creds: keys.JimengCredentials, params: dict[str, Any], state: dict[str, Any],
                      save: Callable[[], None], should_cancel: Callable[[], bool] | None) -> str:
    """别处占着并发时被限流：隔几秒重提，直到受理、被停止或等太久。"""
    deadline = time.monotonic() + _THROTTLE_MAX_WAIT
    while True:
        try:
            return _submit(creds, params, state, save)
        except JimengThrottled:
            if time.monotonic() >= deadline:
                raise JimengError("即梦并发已满，排队超过 15 分钟仍未轮到，请稍后重试") from None
        waited = 0.0
        while waited < _THROTTLE_RETRY_INTERVAL:
            if should_cancel and should_cancel():
                raise JimengError("已停止，尚未提交智能超清")
            time.sleep(min(0.5, _THROTTLE_RETRY_INTERVAL))
            waited += 0.5


def render(
    *, prompt: str = "", model: str, alias: str, output_dir: Path | str,
    params: dict[str, Any] | None = None,
    on_phase: Callable[[str], None] | None = None,
    on_params_changed: Callable[[], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    **_kwargs: Any,
) -> list[str]:
    del prompt  # 智能超清不吃提示词
    params = params if params is not None else {}
    if not is_smart_upscale_model(model):
        raise JimengError("即梦 caller 只处理智能超清")
    del alias  # 任务记在固定名字下，密钥来自 keys.json 的 jimeng
    creds = _credentials()
    state = params.get("jimeng_state")
    if not isinstance(state, dict):
        state = {}
        params["jimeng_state"] = state

    def save() -> None:
        if on_params_changed:
            on_params_changed()

    if state.get("terminal") == "failed":
        raise JimengError(state.get("error") or "即梦原任务已失败，不会自动重新提交")
    task_id = str(state.get("task_id") or "")
    if not task_id and state.get("uncertain"):
        raise JimengUnconfirmed("智能超清上次提交结果未确认，未自动重新提交。请先核对火山引擎账单。")
    if not task_id and should_cancel and should_cancel():
        raise JimengError("已停止，尚未提交智能超清")
    _wait_for_slot(should_cancel, on_phase)
    try:
        if not task_id:
            task_id = _submit_when_free(creds, params, state, save, should_cancel)
        if on_phase:
            on_phase("sent")
        content = _poll(creds, task_id, state, save, should_cancel)
    finally:
        _slot.release()
    if on_phase:
        on_phase("downloading")
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    path = write_image(directory, "smart-upscale", content)
    state.update(terminal="completed")
    params.update(n=1, actual_n=1)
    save()
    return [str(path)]
