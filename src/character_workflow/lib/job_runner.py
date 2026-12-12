"""Job runner — turns approved PENDING jobs into durable image/video assets."""
from __future__ import annotations

import logging
import math
import re
import shutil
import tempfile
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from character_workflow.lib import data_root
from character_workflow.lib import net_env
from character_workflow.lib import provider_health
from character_workflow.lib.asset_versions import asset_output_lock, next_asset_path
from character_workflow.lib.callers import dispatch, dispatch_audio, dispatch_text, dispatch_video
from character_workflow.lib.callers.connect_failure import never_sent
from character_workflow.lib.keys import KeysConfigError
from character_workflow.lib.jobs import (
    job_execution_lock,
    job_lock,
    job_output_dir_for,
    read_job,
    update_job_params,
    update_job_phase,
    update_job_status,
    write_job_under_lock,
)
from character_workflow.lib.schemas import Job, JobErrorCode, JobParams, JobStatus


class JobRunnerError(RuntimeError):
    pass


class JobExecutionBusy(JobRunnerError):
    """Another process already owns this Job's provider execution."""


USD_TO_CNY = 7


def _actual_cost_recorder(job_id: str, params: dict[str, Any]) -> Callable[[float], None]:
    def record(cost_usd: float) -> None:
        if not math.isfinite(cost_usd) or cost_usd < 0:
            return
        cost_cny = round(cost_usd * USD_TO_CNY, 6)
        key = params.get("gateway_idempotency_key")
        if key and cost_cny > 0:
            # 同一把网关幂等键的主机扣费只记一次（第 6 批 6-2a）：「再次生成」接回原任务时，原「已停止」那条
            # 可能已由补发线程回写过；谁先登记谁记，另一条只指明记在哪条。
            from character_workflow.lib import gateway_charges

            holder = gateway_charges.claim(key, job_id)
            if holder != job_id:
                params.pop("actual_cost_cny", None)
                params["gateway_charged_on"] = holder
                update_job_params(job_id, params)
                return
        params["actual_cost_cny"] = cost_cny
        update_job_params(job_id, params)

    return record


class _RouteSwitched(Exception):
    """「自动」任务换到了下一家供应商：不落 FAILED，由外层用新供应商重跑。"""


def _mark_member_healthy(job: Job) -> None:
    from character_workflow.lib import model_routes

    if job.alias:
        model_routes.mark_healthy(job.kind.value, job.alias)


def _switch_route(job_id: str, error: BaseException) -> bool:
    """确定没执行的失败上把「自动」任务换到组内下一家；换了返回 True。

    只看 params.route_id（选「自动」提交时写入）；厂商已经拿到订单号、或视频提交结果未确认的，
    上游可能已经在跑，一律不换。图片尺寸按新供应商重新归一，归一失败的供应商跳过。
    """
    from character_workflow.lib import model_routes

    job = read_job(job_id)
    params = job.params
    if job.provider in {"jimeng_cli", "web_account"} or not params.route_id or not job.alias or params.provider_task_ids:
        return False
    if params.gateway_unconfirmed:
        # 网关上这把幂等键的结局未知（20 小时内）：原单可能还在出图，不换家。
        return False
    evo_state = params.evolink_state or {}
    if (evo_state.get("uncertain") or evo_state.get("task_id")
            or evo_state.get("terminal") in ("completed", "failed")):
        return False
    if any(item.outcome == "unconfirmed" for item in params.video_submission_attempts or []):
        return False
    reason = model_routes.failover_reason(error)
    if reason is None:
        return False
    modality = job.kind.value
    model_routes.cool_down(modality, job.alias, reason, seconds=getattr(error, "retry_after", None))
    tried = [*(params.route_tried or []), job.alias]
    while (candidate := model_routes.next_member(
        modality, params.route_id, tried, route_order=params.route_order,
        params=params.model_dump(exclude_none=True),
    )) is not None:
        key, model = candidate
        if key.provider in {"jimeng_cli", "web_account"}:
            tried.append(key.alias)
            continue
        next_params = params.model_dump(exclude_none=True)
        # 预计费用按新渠道重算（「自动」任务的预计由 runner 补，不是提交方冻结的）。
        next_params.pop("estimated_cost_cny", None)
        if job.provider == "chatgpt":
            next_params.pop("actual_cost_cny", None)
        if evo_state.get("terminal") == "rejected":
            # Only a definite refusal can discard the previous channel's submission state.
            next_params.pop("evolink_state", None)
        if modality == "image":
            from character_workflow.lib.image_size import normalize_image_size_params
            try:
                next_params = normalize_image_size_params(key, model.id, next_params)
            except ValueError:
                tried.append(key.alias)
                continue
        warning = f"{job.alias}{model_routes.FAILOVER_LABELS[reason]}，已改用 {key.alias}"
        next_params.update(
            route_tried=tried,
            warnings=[*(params.warnings or []), warning],
            video_submission_attempts=None,
        )
        with job_lock(job_id):
            current = read_job(job_id)
            write_job_under_lock(current.model_copy(update={
                "alias": key.alias, "provider": key.provider, "model": model.id,
                "params": JobParams(**next_params), "error": None,
            }))
        return True
    return False


GATEWAY_CANCEL_UNDELIVERED = "已停止（网关上的任务可能仍在执行）"
GATEWAY_CANCEL_CONTINUING = "已停止（已提交的任务仍会完成并计费）"


class JobCanceled(JobRunnerError):
    """画师请求停止；runner 在可中断点抛出，终态落 CANCELED 而非 FAILED。"""


def _cancel_checker(
    job: Job,
    external: Callable[[], bool] | None = None,
) -> Callable[[], bool]:
    def should_cancel() -> bool:
        return bool(external and external()) or read_job(job.job_id).cancel_requested_at is not None

    return should_cancel


def _raise_if_canceled(should_cancel: Callable[[], bool]) -> None:
    if should_cancel():
        raise JobCanceled("已按请求停止")


def _settle_canceled(job_id: str, params: dict[str, Any]) -> None:
    gateway = params.get("provider_task_protocol") == "atelier_gateway" or params.get("gateway_idempotency_key")
    if gateway and params.get("gateway_unconfirmed") and not params.get("gateway_cancel_pending"):
        # 停止已送到主机、主机答「已发上游、会跑完并计费」：等主机终态回写扣费（第 6 批 6-2a）。
        params["gateway_settlement"] = "pending"
        update_job_params(job_id, params)
    update_job_status(job_id, status=JobStatus.CANCELED, error=_canceled_error(params))
    if params.get("gateway_cancel_pending") or params.get("gateway_settlement") == "pending":
        # 补发停止 / 等主机结算都由补发线程做：任务落 CANCELED 之后再叫醒，它只找已停止的任务。
        from character_workflow.lib import gateway_cancel_outbox
        gateway_cancel_outbox.wake()


def _canceled_error(params: dict[str, Any]) -> str:
    if params.get("web_sent"):
        from .web_bridge.errors import SENT_CANCELED
        return SENT_CANCELED
    if params.get("jimeng_quote_id"):
        from .jimeng_cli_errors import CANCELED
        return CANCELED
    if params.get("provider_task_protocol") == "atelier_gateway" or params.get("gateway_idempotency_key"):
        # 局域网网关（飙哥定 Q3-1=B）：按停止请求有没有送到、主机怎么答来选文案，不按状态猜。
        if params.get("gateway_cancel_pending"):
            return GATEWAY_CANCEL_UNDELIVERED
        if params.get("gateway_unconfirmed"):
            return GATEWAY_CANCEL_CONTINUING
        return "已停止"
    ids = [str(task_id) for task_id in (params.get("provider_task_ids") or []) if task_id]
    if not ids or params.get("actual_cost_cny") == 0:
        return "已停止"
    return f"已停止；上游任务 {', '.join(ids)} 已提交，可能已扣费"


def _friendly_error(err: BaseException) -> str:
    """把底层报错翻成画师能看懂的中文落进 job.error。

    **永远保留原始报错**：视频侧会把 task_id 挂在报错里（产物已计费、要靠它人工找回），
    整条替换会把这类关键标识一起冲掉。所以分支只负责给中文提示，原文由这里统一附加。
    """
    from .web_bridge.errors import WebBridgeError, friendly
    if isinstance(err, WebBridgeError):
        return friendly(err)
    from .jimeng_cli_contract import CliError
    from .workbuddy import WorkBuddyError
    if isinstance(err, (CliError, WorkBuddyError)):
        return str(err)
    if getattr(err, "detail", None) and str(err).startswith("gateway api 429:"):
        return _redact_local_paths(err.detail)
    raw = _redact_local_paths(str(err))
    if str(err).startswith("视频提交结果未确认"):
        return raw
    hint = _error_hint(str(err).lower()) or _fallback_hint(str(err))
    if hint is None:
        return raw
    return f"{hint}（原始报错：{raw}）"


_CJK = re.compile(r"[\u4e00-\u9fff]")


def _fallback_hint(text: str) -> str | None:
    """认不出的英文报错按 HTTP 状态兜一句中文类别；原文仍附在后面。已是中文的报错原样透出。"""
    if _CJK.search(text):
        return None
    status = _http_status(text)
    if status in (401, 403):
        return f"供应商拒绝了这次请求（{status}）：密钥无效或没有权限"
    if status == 404:
        return "供应商找不到这个接口或模型（404）"
    if status == 429:
        return "供应商限流（429）：请求太频繁，请稍后重试"
    if status is not None and status >= 500:
        return f"供应商服务出错（{status}），请稍后重试"
    if status is not None and status >= 400:
        return f"供应商拒绝了这次请求（{status}）：请检查提示词、参考图或参数"
    return "生成失败，供应商返回了无法识别的错误"


def record_terminal_health(job: Job, error: BaseException | None = None) -> None:
    if not job.alias or job.cancel_requested_at or job.status not in {JobStatus.DONE, JobStatus.FAILED}:
        return
    if error is not None and (isinstance(error, JobCanceled) or never_sent(error)):
        return
    # 内容审核拒绝是提示词或素材的问题，接口已移除是本机配置的问题：都不代表供应商故障。
    from character_workflow.lib.keys import RETIRED_INTERFACE_ERROR

    if job.error_code == "content_rejected" or job.error == RETIRED_INTERFACE_ERROR:
        return
    try:
        provider_health.record_if_configured(job.alias, job.status == JobStatus.DONE, "job", job.error)
    except (OSError, KeysConfigError):
        # Health is secondary. A storage failure here cannot change a settled, possibly paid Job.
        logging.getLogger(__name__).warning("无法保存任务 %s 的供应商健康记录", job.job_id, exc_info=True)


def _fail(job_id: str, err: BaseException, status: JobStatus = JobStatus.FAILED) -> Job:
    """写失败：error 与 error_code 一起落盘，两者不会一个新一个旧。"""
    saved = update_job_status(job_id, status=status, error=_friendly_error(err),
                              error_code=_error_code(err))
    record_terminal_health(saved, err)
    return saved


_HTTP_STATUS = re.compile(r"(?:\bapi|\bHTTP|\bhttp)[ _]?(\d{3})\b")
_BALANCE_WORDS = ("quota", "insufficient", "accountoverdue", "account is overdue", "balance",
                  "余额", "额度", "欠费", "payment required")
_RATE_LIMIT = re.compile(r"(?<![a-z0-9])429(?![a-z0-9])|rate[ _-]?limit|too many requests|"
                         r"限流|请求过于频繁", re.IGNORECASE)
_CONTENT_WORDS = ("no_image", "no downloadable image", "content policy", "content_policy",
                  "moderation", "safety", "sensitive", "inappropriate",
                  "policy violation", "policy_violation", "content violation", "safety violation",
                  "usage policy", "violates our", "violated our", "violating our", "violate our",
                  "prohibited_content", "prohibited content",
                  "审核", "违规", "敏感", "banned prompt detected")
_MODEL_WORDS = ("no_endpoints_available", "invalidendpoint.closedendpoint", "无可用端点", "model_not_found", "model not found",
                "this model is not supported on the chat completions endpoint", "这个模型不支持 gif",
                "does not exist", "not support model", "unsupported model", "未开通", "无权访问",
                "no available channel", "没有可用渠道", "no available upstream")
_KEY_WORDS = ("invalid api key", "incorrect api key", "invalid_api_key", "api key",
              "unauthorized", "authentication", "invalid token", "无效的令牌", "令牌", "密钥无效")


def _http_status(text: str) -> int | None:
    match = _HTTP_STATUS.search(text)
    return int(match.group(1)) if match else None


def _exception_chain(err: BaseException) -> list[BaseException]:
    chain: list[BaseException] = []
    current: BaseException | None = err
    while current is not None and current not in chain:
        chain.append(current)
        current = current.__cause__ or current.__context__
    return chain


def _error_code(err: BaseException) -> JobErrorCode:
    """失败分类码（规格 2.3）：先看异常类型与 HTTP 状态，再按 `_error_hint` 同一批报文关键词。

    只用于界面选文案与修复动作，不参与「换家 / 重发」判断（那由 failover 与 task_submission 按类型判）。"""
    import requests

    from character_workflow.lib.callers import NoSuchKeyError
    from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed

    from .jimeng_cli_contract import CliError
    if isinstance(err, CliError) and err.code in {20004, 20005, 5000}:
        return "content_rejected" if err.code == 20004 else "insufficient_balance"
    chain = _exception_chain(err)
    if any(isinstance(item, NoSuchKeyError) for item in chain):
        return "invalid_key"
    if any(isinstance(item, SubmissionUnconfirmed) for item in chain):
        return "submission_unconfirmed"
    if any(getattr(getattr(item, "response", None), "status_code", None) == 429
           or getattr(item, "status_code", None) == 429
           or (isinstance(item, CliError) and item.code == 429)
           or _RATE_LIMIT.search(str(item))
           for item in chain):
        return "rate_limited"
    if isinstance(err, CliError):
        return "unknown"
    low = str(err).lower()
    if any(isinstance(item, requests.exceptions.SSLError) for item in chain):
        return "bad_endpoint"
    if any(isinstance(item, requests.exceptions.ConnectTimeout) for item in chain):
        return "network"
    if any(isinstance(item, requests.exceptions.Timeout) for item in chain):
        return "timeout"
    if any(isinstance(item, requests.exceptions.ConnectionError) for item in chain):
        return "network"

    status = _http_status(str(err))
    if status == 401:
        return "invalid_key"
    if status == 402:
        return "insufficient_balance"
    if status in {408, 504, 524}:
        return "timeout"
    if status == 404:
        return "model_unavailable" if "model" in low or "模型" in low else "bad_endpoint"
    return _error_code_from_words(low, status)


def _error_code_from_words(low: str, status: int | None) -> JobErrorCode:
    if any(word in low for word in _BALANCE_WORDS):
        return "insufficient_balance"
    if any(word in low for word in _CONTENT_WORDS):
        return "content_rejected"
    if any(word in low for word in _MODEL_WORDS):
        return "model_unavailable"
    if status == 403 or any(word in low for word in _KEY_WORDS):
        return "invalid_key"
    if "cors" in low or "cross-origin" in low or "access-control-allow-origin" in low:
        return "bad_endpoint"
    if "certificate" in low or "sslerror" in low or "[ssl:" in low or "ssl handshake" in low:
        return "bad_endpoint"
    if ("timed out" in low or "timeout" in low or "remote end closed" in low
            or "remotedisconnected" in low or "connection broken" in low
            or "incompleteread" in low or "incomplete read" in low or "读取响应体时失败" in low):
        return "timeout"
    if ("proxy" in low or "name resolution" in low or "failed to resolve" in low
            or "getaddrinfo failed" in low or "nodename nor servname" in low
            or "max retries" in low or "failed to establish" in low
            or ("connection" in low and ("refused" in low or "reset" in low or "aborted" in low))
            or "reset by peer" in low or "err_network" in low or "network error" in low
            or status in {502, 503}):
        return "network"
    return "unknown"


def _redact_local_paths(message: str) -> str:
    """Keep task ids/upstream diagnostics while removing secrets and workstation locations."""
    message = re.sub(r"(?i)\bsk-[A-Za-z0-9_-]{8,}", "<redacted>", message)
    message = re.sub(
        r"(?i)(?<![\w?&-])((?:(?:\\?['\"])?(?:authorization|api[_-]?key|access[_-]?key|"
        r"secret[_-]?key|x[-_]api[-_]key|x[-_]auth[-_]token|client[-_]secret|private[-_]key|"
        r"access_token|auth_token|password|token)(?:\\?['\"])?\s*[:=]\s*))"
        r"(?:\\?['\"][^'\"]*\\?['\"]|bearer\s+[^\s,;}]+|[^\s,;}]+)",
        r"\1<redacted>",
        message,
    )

    urls: list[str] = []

    def stash_url(match: re.Match[str]) -> str:
        url = re.sub(
            r"(?i)(https?://)[^/@\s]+@",
            r"\1<redacted>@",
            match.group(0),
        )
        url = re.sub(r"([?&][^=&#\s]+)=([^&#\s]*)", r"\1=<redacted>", url)
        urls.append(url)
        return f"__SAFE_HTTP_URL_{len(urls) - 1}__"

    message = re.sub(r"https?://[^\s'\"\)\]\}}]+", stash_url, message, flags=re.IGNORECASE)
    # Only exact public endpoints are safe; arbitrary /v1/... strings may be local paths.
    api_paths: list[str] = []

    def stash_api_path(match: re.Match[str]) -> str:
        api_paths.append(match.group(0))
        return f"__SAFE_API_PATH_{len(api_paths) - 1}__"

    message = re.sub(
        r"(?<![\w/])/(?:v1/videos|(?:async/)?v1/images/(?:generations|edits)|get-async)"
        r"(?=$|[\s'\".,;:)\]}])(?![.,][\w/])",
        stash_api_path, message,
    )
    message = re.sub(
        r"(['\"])(?:/|[A-Za-z]:\\|\\\\)[^'\"\n]+\1",
        "<local-path>",
        message,
    )
    field_end = r"(?=\s+[A-Za-z_][\w-]*\s*[:=]|[,;\n)\]}]|$)"

    def redact_path_field(match: re.Match[str]) -> str:
        value = match.group(2).strip().strip("'\"")
        if re.match(r"(?i)^(?:file://|/|~/|[A-Za-z]:\\|\\\\)", value):
            return f"{match.group(1)}<local-path>"
        return match.group(0)

    message = re.sub(
        rf"(?i)\b((?:path|source|file|filename|cache|mask)\s*[:=]\s*)(.+?){field_end}",
        redact_path_field,
        message,
    )
    message = re.sub(rf"(?i)file://.+?{field_end}", "<local-path>", message)
    message = re.sub(
        rf"(?<!\w)[A-Za-z]:\\.+?{field_end}",
        "<local-path>",
        message,
    )
    message = re.sub(rf"(?<!\\)\\\\.+?{field_end}", "<local-path>", message)

    unix_end = r"(?=\s+[A-Za-z_][\w-]*\s*[:=]|[,;\n)\]}'\"]|$)"

    def redact_unix_path(match: re.Match[str]) -> str:
        return "<local-path>"

    message = re.sub(
        rf"(?<![\w.:/-])/[A-Za-z0-9._~-].+?{unix_end}",
        redact_unix_path,
        message,
    )
    for index, url in enumerate(urls):
        message = message.replace(f"__SAFE_HTTP_URL_{index}__", url)
    for index, path in enumerate(api_paths):
        message = message.replace(f"__SAFE_API_PATH_{index}__", path)
    return message


def _error_hint(low: str) -> str | None:
    """按报文特征给中文提示；认不出返回 None（调用方原样透出）。"""
    if low.startswith("text api"):
        from character_workflow.lib.llm_protocols import mismatch_hint

        if (hint := mismatch_hint(low)) is not None:
            return hint
    # 聚合商（Tuzi 等 new-api）在扣费预留阶段撞上自家数据库故障：
    # `transaction token_count_reserve failed: stage=token_idempotency db_code=mysql:1290`。
    # 与我们的参数无关，也没扣到费，稍后重试即可。
    if "token_count_reserve" in low or "db_code=mysql" in low:
        return "中转计费系统暂时不可用（上游数据库故障，请求未执行），请稍后重试。"
    if (
        "cors" in low
        or "cross-origin" in low
        or "access-control-allow-origin" in low
    ):
        return (
            "供应商接口返回了跨域 / 浏览器端点错误。画布生成实际由本地服务端直连，不受浏览器"
            "跨域限制；这通常表示请求地址配成了网页地址。请在设置页改成供应商的服务端 API 地址后重试。"
        )
    if "proxy" in low and ("connect" in low or "proxyerror" in low or "max retries" in low):
        return (
            "连不上本机代理（VPN / Clash 等）。这些国内供应商无需翻墙：请在代理工具里"
            "关闭代理，或把供应商域名加入直连/绕过规则后重试。"
        )
    if (
        "name resolution" in low
        or "failed to resolve" in low
        or "getaddrinfo failed" in low
        or "nodename nor servname" in low
    ):
        return (
            "Cobrush 服务无法解析供应商接口域名：请检查请求地址拼写、DNS 与网络连接后重试。"
        )
    if "certificate_verify_failed" in low or "certificate verify failed" in low:
        return (
            "Cobrush 服务校验供应商接口的 TLS 证书失败：请确认请求地址是官方 HTTPS API 地址，"
            "并检查系统时间或代理是否替换了证书后重试。"
        )
    if "tls" in low or "sslerror" in low or "[ssl:" in low or "ssl handshake" in low:
        return (
            "Cobrush 服务与供应商接口的 TLS / SSL 握手失败：通常是请求地址协议或端口不匹配，"
            "也可能是代理中途改写连接。请核对官方 HTTPS API 地址、端口和代理直连规则后重试。"
        )
    if "err_network" in low or "network error" in low:
        return (
            "Cobrush 服务到供应商接口的网络请求失败：这不是浏览器跨域问题。"
            "请检查供应商请求地址、网络和代理直连规则后重试。"
        )
    # 画布内部不变式被打破（事务、Run 上下文、归属、版本冲突）。canvas_runs 里这些断言是给开发者
    # 定位用的英文原文，翻译掉反而更难查；但它们会经 _friendly_error 原样落进 job.error、
    # 显示在节点卡上——所以必须有一句人话在前面，否则画师看到的就是一行英文断言。
    if (
        "canvas transaction " in low
        or "canvas job is missing run context" in low
        or "canvas content version already exists" in low
        or "does not belong to this canvas project" in low
        or "is not a canvas run" in low
        or "canvas document project_id does not match" in low
    ):
        return (
            "画布内部状态校验未通过：这不是网络或供应商的问题，产物没有挂到画布上。"
            "请重新打开 Cobrush 后重试；如果反复出现，把下面的原始报错一起发出来。"
        )
    # 上传阶段超时：urllib3 用 connect 超时兜请求体上传，参考图偏大 / 上行慢会在传图时 write 超时。
    if "write operation timed out" in low or ("aborted" in low and "write" in low):
        return (
            "上传参考图超时：参考图偏大或上行网络偏慢，未能在时限内传完。"
            "请压小参考图或换更快的网络后重试。"
        )
    # 确定性错误排在网络类之前：它们重试无用，被翻成「稍后重试」会让画师白等。
    if "banned prompt detected" in low:
        return "提示词未通过供应商内容审核，请修改后再试。"
    if "no available upstream" in low:
        return "供应商暂时没有可用的上游渠道，请稍后再试。"
    if "invalidendpoint.closedendpoint" in low:
        return "模型接入点已关闭或暂不可用，请更换模型或供应商。"
    if "this model is not supported on the chat completions endpoint" in low:
        return "当前渠道的这个模型不支持此接口，请更换模型或供应商。"
    # 实测方舟（12-04）：账号未开通模型时回 404 ModelNotOpen，按 HTTP 码兜底会说成「找不到接口」。
    if "modelnotopen" in low or "has not activated the model" in low:
        return "当前账号还没有开通这个模型：请用这把密钥所属的账号到供应商控制台开通后重试。"
    # 实测 Seed Audio 1.5（12-04）：提示词里只写「加一句旁白」不给原文，会回 400 拒收。
    if "speechcontentnotspecifiedbyprompt" in low:
        return "提示词里要写出完整的台词原文：模型不会替你编要说的话。"
    if "no_endpoints_available" in low or "无可用端点" in low:
        return (
            "该模型在供应商网关下没有可用端点：通常是账号未开通这个模型，或它不支持当前"
            "调用协议。请到供应商控制台确认已开通，或在设置页重新拉一次模型列表后换用同族其他模型。"
        )
    # 实测 OpenAI-HK 的 nano-banana-hd：请求不合它意时不报错，跑满 28s 回
    # {"data":[{"revised_prompt":"NO_IMAGE"}]}——有响应、没图，还很可能已计费。
    if "no downloadable image" in low or "response missing data" in low or "no_image" in low:
        return (
            "供应商返回了响应但里面没有图片：常见原因是提示词被内容审核拦下，或该模型对这次"
            "请求只回了文字。请调整提示词后重试，或换模型。"
        )
    if "must be at least" in low and "pixel" in low:
        return "出图尺寸低于该模型的像素下限：请把尺寸调大（或换用同族里下限更低的模型）后重试。"
    # 参考图过大被厂商当场拒收（413 / entity too large / image too large）。与「上传超时」分开：
    # 那条是没传完，这条是传到了但对方不收 —— 处置动作不同（压缩尺寸而不是换网络）。
    if (
        "payload too large" in low
        or "request entity too large" in low
        or "image too large" in low
        or "file too large" in low
        or ("too large" in low and ("image" in low or "payload" in low or "body" in low))
    ):
        return (
            "参考图太大被供应商拒收：请把参考图压缩、或把长边缩小（一般 2000 像素以内足够）后重试。"
        )
    # 尺寸/分辨率不合规（上限、必须为 N 的倍数、比例不支持等）—— 确定性错误，重试无用。
    if ("resolution" in low or "dimension" in low or "image size" in low or "width" in low) and (
        "invalid" in low or "not support" in low or "unsupported" in low or "exceed" in low
    ):
        return (
            "参考图或出图尺寸不被该模型接受（超出上限 / 比例或边长不合规）："
            "请缩小参考图、或换一个尺寸后重试。原始报文里有供应商给的具体限制。"
        )
    # new-api 网关预扣时这把令牌自身的额度上限不够（账户余额可能还够），充值解决不了。
    if "token quota" in low or "pre_consume_token_quota_failed" in low:
        return (
            "这把 API 令牌的额度用完了（账户余额可能还够）：请到供应商后台「令牌管理」"
            "调高该令牌的额度或设为无限额度后重试。"
        )
    if (
        "quota" in low
        or "insufficient" in low
        or "accountoverdue" in low
        or "account is overdue" in low
        or "余额" in low
        or "额度" in low
        or "欠费" in low
    ):
        return "供应商额度 / 余额不足：请到供应商官网充值或检查账户额度后重试。"
    # 响应头已到、读响应体时中断（连接中途断开 / 响应不完整）：请求已被厂商受理。
    # 读体超时与等响应头超时的报文都是 "Read timed out"，分不开，统一走下面的超时文案。
    if ("connection broken" in low or "incompleteread" in low
            or "incomplete read" in low or "读取响应体时失败" in low):
        return (
            "已收到供应商响应，但读取结果时失败：请求可能已经执行，请先在供应商后台核对再重试，"
            "避免重复计费。"
        )
    # 连接已建立但被远端中途掐断：多是该生成过重 / 上游太慢超出厂商网关等待时限（非本机网络问题）。
    if (
        "remote end closed" in low
        or "remotedisconnected" in low
        or "connection reset" in low
        or "reset by peer" in low
        or "connection aborted" in low
    ):
        return (
            "供应商网关中途断开连接：通常是该生成过重 / 上游太慢，超出了供应商网关的等待时限"
            "（与本机网络无关）。请换更小的生成规模，或换模型 / 换供应商（如 seedream）重试。"
        )
    if "timed out" in low or "timeout" in low:
        # 同步出图端点在图出完之前一个字节都不吐，所以读超时几乎必然意味着上游仍在生成、
        # 并且这次调用**已经计费**。别引导画师无脑重试（那是再买一次），先去后台确认。
        return (
            "供应商接口超时未响应：请求可能已经执行，请先在供应商后台核对再重试。"
            "这类超时通常意味着上游仍在出图、且这次调用已经计费；确认没出再重试或换模型，避免重复付费。"
        )
    if "max retries" in low or "failed to establish" in low or (
        "connection" in low and "refused" in low
    ):
        return "网络连不上供应商接口：请检查网络 / 代理设置，确认供应商域名可访问后重试。"
    if "gateway" in low or "网关" in low or "bad response status code" in low:
        return (
            "供应商网关请求失败：请先核对供应商任务记录，再决定是否重试。"
        )
    return None


def _project_root() -> Path:
    return data_root.resolve_data_root()


def _params(job: Job) -> dict[str, Any]:
    return job.params.model_dump()


def _freeze_estimated_cost(job: Job, params: dict[str, Any]) -> None:
    """提交方没冻结预计费用的任务（画布、Agent、自动路由）按实际渠道补一份，用量页才不会算成未计价。"""
    from character_workflow.lib.generation_pricing import estimate_cost_cny, with_manual_price
    from character_workflow.lib.keys import find_by_alias
    from character_workflow.lib.smart_upscale import SMART_UPSCALE_BASE_URL, is_smart_upscale_model

    if job.provider == "jimeng_cli":
        return
    if is_smart_upscale_model(job.model):
        # 智能超清不对应供应商 KEY（密钥是 keys.json 的 jimeng）：按官方入口直接估价。
        if params.get("estimated_cost_cny") is None:
            params["estimated_cost_cny"] = estimate_cost_cny(
                kind="image", provider="custom", base_url=SMART_UPSCALE_BASE_URL, model_id=job.model, n=1)
            update_job_params(job.job_id, params)
        return
    key = find_by_alias(job.alias or "")
    if key is None:
        return
    if any(m.id == job.model and m.protocol in {"runninghub-workflow", "runninghub-app"} for m in key.models):
        params.pop("estimated_cost_cny", None)
        return
    if key.provider in {"chatgpt", "comfyui"} or _is_workflow_job(job):
        # Subscription and local workflows have no per-image charge, including cancellation.
        params["estimated_cost_cny"] = 0.0
        params["actual_cost_cny"] = 0.0
        update_job_params(job.job_id, params)
        return
    if key.provider == "tokendance":
        # 运行中刚加到供应商的模型还不在价格快照里（全量同步只在启动时与每 6 小时）：先补拉，
        # 否则预计费用与 caller 回写的实际费用都是未计价。
        from character_workflow.lib.tokendance_prices import ensure_priced

        ensure_priced(job.model)
    from character_workflow.lib.callers.openai_image import _is_tuzi_gateway

    if _is_tuzi_gateway(key.base_url or ""):
        # 刚加的模型、刚填的计费分组还不在价格快照里：先补拉（失败保留旧快照），否则这张图记成未计价。
        from character_workflow.lib.tuzi_prices import sync_if_stale

        sync_if_stale()
    from urllib.parse import urlsplit as _urlsplit

    _host = (_urlsplit(key.base_url or "").hostname or "").lower()
    if _host == "openai-hk.com" or _host.endswith(".openai-hk.com"):
        from character_workflow.lib.openai_hk_prices import sync_if_stale as hk_sync_if_stale

        hk_sync_if_stale()
    elif _host == "seedance.nz" or _host.endswith(".seedance.nz"):
        from character_workflow.lib.zhenzhen_prices import sync_if_stale as zz_sync_if_stale

        zz_sync_if_stale()
    elif key.provider == "evolink" or _host == "evolink.ai" or _host.endswith(".evolink.ai"):
        from character_workflow.lib.evolink_prices import sync_if_stale as evo_sync_if_stale

        evo_sync_if_stale()
    elif key.provider == "openrouter" or _host == "openrouter.ai" or _host.endswith(".openrouter.ai"):
        from character_workflow.lib.openrouter_prices import sync_if_stale as or_sync_if_stale

        or_sync_if_stale()
    if params.get("estimated_cost_cny") is not None or params.get("actual_cost_cny") is not None:
        return
    model = next((m for m in key.models if m.id == job.model), None)
    estimate = estimate_cost_cny(
        kind=job.kind.value, provider=key.provider, base_url=key.base_url,
        billing_group=key.billing_group, model_id=job.model,
        protocol=model.protocol if model else None, n=params.get("n") or 1,
        size=params.get("size"), size_mode=params.get("size_mode"), quality=params.get("quality"),
        output_format=params.get("output_format"),
        resolution=params.get("resolution"), duration=params.get("duration"),
        ratio=params.get("ratio"), generate_audio=bool(params.get("generate_audio")),
        has_reference_video=bool(params.get("reference_videos")),
        image_edit=bool(params.get("image_edit")),
        reference_image_count=len(params.get("reference_images") or []),
        layer_decomposition=bool(params.get("layer_decomposition")),
        text_length=len(job.prompt.strip()) if job.kind.value == "audio" else None,
    )
    estimate = with_manual_price(estimate, model, kind=job.kind.value,
                                 duration=params.get("duration"), n=params.get("n") or 1)
    if estimate is not None:
        params["estimated_cost_cny"] = estimate
        update_job_params(job.job_id, params)


def _save_params(job: Job, params: dict[str, Any]) -> Job:
    return update_job_params(job.job_id, params)


def _normalize_reference_images(job: Job) -> Job:
    params = _params(job)
    refs = list(params.get("reference_images") or [])
    if job.source_image and job.source_image not in refs:
        refs.append(job.source_image)
    params["reference_images"] = refs
    if params.get("requested_size") is None and params.get("size"):
        params["requested_size"] = params["size"]
    return _save_params(job, params)


def _png_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) < 24 or not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return None
    return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")


def _jpeg_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) < 4 or not data.startswith(b"\xff\xd8"):
        return None
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB):
            height = int.from_bytes(data[i + 5:i + 7], "big")
            width = int.from_bytes(data[i + 7:i + 9], "big")
            return width, height
        size = int.from_bytes(data[i + 2:i + 4], "big")
        if size < 2:
            return None
        i += 2 + size
    return None


def _gif_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) < 10 or not data.startswith((b"GIF87a", b"GIF89a")):
        return None
    return int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")


def _webp_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) < 30 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return None
    kind = data[12:16]
    if kind == b"VP8X" and len(data) >= 30:
        width = int.from_bytes(data[24:27], "little") + 1
        height = int.from_bytes(data[27:30], "little") + 1
        return width, height
    if kind == b"VP8 " and len(data) >= 30:
        width = int.from_bytes(data[26:28], "little") & 0x3FFF
        height = int.from_bytes(data[28:30], "little") & 0x3FFF
        return width, height
    return None


def image_dimensions_from_bytes(data: bytes) -> tuple[int, int] | None:
    """裸字节 → (宽, 高)，认不出返回 None。只读文件头，不引 Pillow。

    上传接口用它把「这张图多少像素」写进报错里（画师看到体积超限时，往往真正的原因是
    这张图有一万多像素宽）—— 那里只有内存里的 bytes，没有落盘路径。
    """
    for parser in (_png_dimensions, _jpeg_dimensions, _webp_dimensions, _gif_dimensions):
        dims = parser(data[:262144])
        if dims and dims[0] > 0 and dims[1] > 0:
            return dims
    return None


def image_dimensions(path: Path) -> tuple[int, int] | None:
    if not path.exists() or path.stat().st_size <= 0:
        return None
    return image_dimensions_from_bytes(path.read_bytes()[:262144])


def is_valid_image(path: Path) -> bool:
    return image_dimensions(path) is not None


def is_valid_video(path: Path) -> bool:
    if not path.exists() or path.stat().st_size <= 0:
        return False
    with path.open("rb") as fh:
        head = fh.read(16)
    # mp4/mov: "ftyp" box 在偏移 4；webm/mkv: EBML magic 在字节 0
    if len(head) >= 8 and head[4:8] == b"ftyp":
        return True
    if head[:4] == b"\x1aE\xdf\xa3":
        return True
    return False


def is_valid_audio(path: Path) -> bool:
    if not path.exists() or path.stat().st_size <= 0:
        return False
    with path.open("rb") as handle:
        head = handle.read(16)
    suffix = path.suffix.lower()
    if suffix == ".mp3":
        return head.startswith(b"ID3") or (len(head) >= 2 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0)
    if suffix == ".wav":
        return head.startswith(b"RIFF") and head[8:12] == b"WAVE"
    if suffix == ".flac":
        return head.startswith(b"fLaC")
    if suffix == ".opus":
        return head.startswith(b"OggS")
    if suffix == ".aac":
        return len(head) >= 2 and head[0] == 0xFF and head[1] & 0xF0 == 0xF0
    if suffix == ".pcm":
        return True
    return False


def audio_artifacts(outputs, roles: list[str] | None, count: int) -> list[Path]:
    paths = [Path(source) for source in outputs]
    if roles is None:
        return [path for path in paths if is_valid_audio(path)][:count]
    if len(paths) != len(roles) or not roles or roles[0] != "audio":
        raise ValueError("音频产物与角色数量不一致")
    expected = ["audio"] * roles.count("audio") + [
        role for role in ("video", "subtitle", "subtitle_source") if role in roles]
    if roles != expected or roles.count("audio") > 6:
        raise ValueError("音频产物角色无效")
    for path, role in zip(paths, roles):
        if role == "audio" and is_valid_audio(path):
            continue
        if role == "video" and path.suffix.lower() in {".mp4", ".mov"} and is_valid_video(path):
            continue
        if role in {"subtitle", "subtitle_source"} and path.suffix.lower() == ".srt":
            path.read_bytes().decode("utf-8")
            continue
        raise ValueError("音频任务返回无效产物")
    return paths


def _write_sidecar(path: Path, job: Job, params: dict[str, Any]) -> None:
    created_at = datetime.now(timezone.utc).isoformat()
    lines = [
        f"# {path.stem}",
        "",
        f"- job_id: {job.job_id}",
        f"- created_at: {created_at}",
        f"- source_image: {job.source_image or ''}",
        f"- requested_size: {params.get('requested_size') or params.get('size') or ''}",
        f"- actual_size: {params.get('actual_size') or ''}",
        f"- model: {job.model}",
    ]
    path.with_suffix(".md").write_text("\n".join(lines) + "\n", encoding="utf-8")


# 画布任务连不上局域网 Atelier 时在线程里等多久（创作台另有等待网关的后台接回，用 caller 默认值）。
CANVAS_GATEWAY_POLL_GIVE_UP_SECONDS = 30 * 60


def _gateway_kwargs(job: Job) -> dict[str, Any]:
    if job.provider == "atelier" and job.namespace == "canvas":
        kwargs: dict[str, Any] = {"gateway_poll_give_up": CANVAS_GATEWAY_POLL_GIVE_UP_SECONDS}
        if not job.params.route_id:
            # 明确选了网关：主机没收下提交（正在更新 / 连不上）时在线程里等，同一把键重发。
            # 选「自动」的不传，照旧换组内下一家。
            kwargs["gateway_submit_wait"] = CANVAS_GATEWAY_POLL_GIVE_UP_SECONDS
        return kwargs
    return {}


def _park_gateway_wait(job: Job, error: BaseException, park: bool) -> Job | None:
    """创作台后台等待者跑的任务：网关结果没拿到（提交未确认、查询放弃、下载失败、连不上原任务）
    且这把幂等键还在 20 小时内时，留在 PENDING「等待网关」，等网关恢复后凭同一把键接回原任务。

    主机确定没收下的提交（`GatewayNotAccepted`：正在更新 / 连不上）只在明确选了网关时等待；
    选「自动」的交给 `_switch_route` 换组内下一家。"""
    from character_workflow.lib.callers.atelier_gateway import GatewayNotAccepted, GatewayUnconfirmed
    from character_workflow.lib.jobs import gateway_key_expired

    if not park or not isinstance(error, (GatewayUnconfirmed, GatewayNotAccepted)):
        return None
    current = read_job(job.job_id)
    if isinstance(error, GatewayNotAccepted):
        if current.params.route_id:
            return None
        # 下一轮用同一把键重发（caller 见到已有键就沿用）；按「这把键的结局还不知道」挂着，
        # 与提交未确认同一套等待、重启续查与 20 小时期限。
        with job_lock(job.job_id):
            latest = read_job(job.job_id)
            current = write_job_under_lock(latest.model_copy(update={
                "params": latest.params.model_copy(update={"gateway_unconfirmed": True})}))
    if gateway_key_expired(current.params.gateway_idempotency_key):
        return None
    _fail(job.job_id, error, JobStatus.PENDING)
    return update_job_phase(job.job_id, "waiting_gateway")


def run_job(
    job_id: str,
    *,
    defer_terminal: bool = False,
    should_cancel: Callable[[], bool] | None = None,
    park_gateway_wait: bool = False,
) -> Job:
    """Run at most one provider worker for a Job across threads and viewer-server processes.

    park_gateway_wait：只有创作台的后台等待者（它会定时重跑）才传 True——局域网 Atelier 暂时
    连不上时任务留在 PENDING「等待网关」，而不是判失败；其他调用方没有人来接着跑，照旧判失败。
    """
    with job_execution_lock(job_id) as acquired:
        if not acquired:
            raise JobExecutionBusy(f"job {job_id} is already running")
        return _run_job_claimed(
            job_id, defer_terminal=defer_terminal, should_cancel_external=should_cancel,
            park_gateway_wait=park_gateway_wait,
        )


def _run_job_claimed(
    job_id: str,
    *,
    defer_terminal: bool = False,
    should_cancel_external: Callable[[], bool] | None = None,
    park_gateway_wait: bool = False,
) -> Job:
    from character_workflow.lib.collab_borrow import BorrowUnavailable, borrowed_execution

    # 国产厂商 host 绕过系统/坏代理（NO_PROXY），覆盖 skill（run-job）与 Studio（后台任务）两条路。
    net_env.configure_proxy_bypass()
    job = read_job(job_id)
    # CLI 路径：终端确认即批准，PENDING_CONFIRM 在此推进；工坊请求路径的批准记录在 request 上。
    if job.status not in (JobStatus.PENDING_CONFIRM, JobStatus.PENDING):
        raise JobRunnerError(f"job not in a runnable status (current: {job.status.value})")
    if job._retired_interface:
        from character_workflow.lib.keys import RETIRED_INTERFACE_ERROR

        saved = update_job_status(job_id, status=JobStatus.FAILED, error=RETIRED_INTERFACE_ERROR)
        record_terminal_health(saved)
        raise JobRunnerError(RETIRED_INTERFACE_ERROR)
    if job.status == JobStatus.PENDING_CONFIRM:
        job = update_job_status(job.job_id, status=JobStatus.PENDING, error=None)
    # 「自动」任务在确定没执行的失败上换下一家：分支不落 FAILED，抛 _RouteSwitched 回到这里重跑。
    while True:
        # Studio shutdown pauses a registered remote task. Re-evaluate after a route switch.
        studio_can_pause = park_gateway_wait and job.provider in {"atelier", "comfyui"}
        studio_stop = should_cancel_external if studio_can_pause else None
        should_cancel = _cancel_checker(job, None if studio_can_pause else should_cancel_external)

        def on_phase(phase: str) -> None:
            _raise_if_canceled(should_cancel)
            update_job_phase(job.job_id, phase)

        try:
            with borrowed_execution(job):
                saved = _run_once(job, defer_terminal=defer_terminal, should_cancel=should_cancel,
                                  park_gateway_wait=park_gateway_wait, studio_stop=studio_stop,
                                  on_phase=on_phase)
            record_terminal_health(saved)
            return saved
        except BorrowUnavailable as error:
            _fail(job_id, error)
            raise JobRunnerError(str(error)) from error
        except _RouteSwitched:
            job = read_job(job_id)


def _run_once(
    job: Job,
    *,
    defer_terminal: bool,
    should_cancel: Callable[[], bool],
    on_phase: Callable[[str], None],
    park_gateway_wait: bool = False,
    studio_stop: Callable[[], bool] | None = None,
) -> Job:
    from character_workflow.lib.callers.comfyui import ComfyUIPollingPaused
    from character_workflow.lib.schemas import JobKind
    if job.kind == JobKind.TEXT:
        return _run_text_job(job, should_cancel=should_cancel, on_phase=on_phase)
    if job.kind == JobKind.VIDEO:
        return _run_video_job(job, park_gateway_wait=park_gateway_wait)
    if job.kind == JobKind.AUDIO:
        return _run_audio_job(job, park_gateway_wait=park_gateway_wait)

    job = _normalize_reference_images(job)
    params = _params(job)
    comfyui_resume = job.params.comfyui_resume if job.provider == "comfyui" else None
    if not comfyui_resume:
        _freeze_estimated_cost(job, params)

    try:
        if not job.alias:
            raise JobRunnerError("job requires an alias to route to an image provider")
        if not comfyui_resume:
            _raise_if_canceled(should_cancel)
            if job.provider == "comfyui" and studio_stop:
                _raise_if_canceled(studio_stop)
        # A resumed workflow must deliver user cancellation to its original prompt.
        with tempfile.TemporaryDirectory(prefix=f"{job.job_id}-{job.provider or 'image'}-") as tmp:
            def on_params_changed() -> None:
                # Callers own provider-specific params; the runner only persists their mutation.
                update_job_params(job.job_id, params)

            params.pop("actual_n", None)  # Only the current render can report its output count.
            render = dispatch
            if params.get("image_edit"):
                from character_workflow.lib.keys import find_by_alias
                edit_key = find_by_alias(job.alias)
                if edit_key and edit_key.provider == "chatgpt":
                    raise JobRunnerError("ChatGPT 订阅尚不支持局部编辑或扩图")
                if edit_key and any(m.retired_interface and m.id == job.model for m in edit_key.models):
                    from character_workflow.lib.keys import RETIRED_INTERFACE_ERROR
                    raise JobRunnerError(RETIRED_INTERFACE_ERROR)
                if edit_key and edit_key.provider == "atelier":
                    from character_workflow.lib.callers.atelier_gateway import render_edit as render
                else:
                    from character_workflow.lib.callers.image_edit import render
            workflow_kwargs = {}
            if job.provider == "comfyui":
                from character_workflow.lib.callers import comfyui
                from character_workflow.lib.comfyui_client import ComfyUIUnavailableError
                from character_workflow.lib.comfyui_schema import local_base_url
                from character_workflow.lib.keys import find_by_alias

                def record_prompt(prompt_id, prefix, base_url):
                    params["provider_task_ids"] = [*(params.get("provider_task_ids") or []), prompt_id]
                    params["comfyui_resume"] = {"prefix": prefix, "base_url": base_url}
                    on_params_changed()

                workflow_kwargs["on_prompt_submitted"] = record_prompt
                workflow_kwargs["studio_should_stop"] = studio_stop
                if comfyui_resume:
                    try:
                        key = find_by_alias(job.alias)
                        base_url = local_base_url(key.base_url) if key else None
                    except ValueError as error:
                        # Stored key validation can reject the address before normalization.
                        raise ComfyUIUnavailableError(execution_started=True) from error
                    if (key is None or not key.enabled or key.provider != "comfyui"
                            or not any(m.id == job.model for m in key.models)
                            or comfyui_resume.get("base_url") != base_url
                            or comfyui_resume.get("prefix") != f"atelier/{job.job_id}"
                            or not job.params.provider_task_ids):
                        raise ComfyUIUnavailableError(execution_started=True)
                    render = comfyui.render
                    workflow_kwargs["resume_prompt_ids"] = job.params.provider_task_ids
            from character_workflow.lib.callers.image_registry import PartialImageBatch
            partial_batch = False
            try:
                paths = render(
                    job_id=job.job_id,
                    prompt=_with_reference_numbering(job.prompt, params),
                    model=job.model,
                    alias=job.alias,
                    output_dir=Path(tmp),
                    n=params.get("n") or 1,
                    size=params.get("size"),
                    params=params,
                    # 异步图片协议（MJ / Tuzi）在 submit 与下载时回写真实卡点；同步 caller
                    # 收下即忽略（都吃 **kwargs）。
                    on_phase=on_phase,
                    on_params_changed=on_params_changed,
                    on_cost_usd=_actual_cost_recorder(job.job_id, params),
                    should_cancel=should_cancel,
                    **workflow_kwargs, **_gateway_kwargs(job),
                    **({"gateway_should_stop": studio_stop} if studio_stop and job.provider == "atelier" else {}),
                )
            except PartialImageBatch as exc:
                paths = exc.paths
                partial_batch = True
                params["warnings"] = [*(params.get("warnings") or []), str(exc)]
            resumed_ids = workflow_kwargs.get("resume_prompt_ids")
            partial_workflow = bool(resumed_ids and len(resumed_ids) < (job.params.n or 1))
            if partial_workflow:
                params["warnings"] = [*(params.get("warnings") or []),
                                      f"部分完成：重启前登记了 {len(resumed_ids)}/{job.params.n} 个工作流"]
            selected = [(Path(p), dims) for p in paths if (dims := image_dimensions(Path(p)))]
            if not selected:
                raise JobRunnerError(f"{job.provider or job.alias} returned no valid image artifacts")

            output_dir = job_output_dir_for(job)
            output_paths: list[str] = []
            first_dims: tuple[int, int] | None = None
            keep_all = (
                params.get("actual_n") == len(paths)
                or job.provider == "web_account"
                or params.get("layer_decomposition")
                or _is_workflow_job(job)
                or params.get("provider_task_protocol") == "modelscope-image"
            )
            selected_outputs = selected if keep_all else selected[:max(1, int(params.get("n") or 1))]
            with asset_output_lock(output_dir):
                for src, dims in selected_outputs:
                    # 扩展名跟着 caller 落盘的真实格式走（JPEG 存 .jpg），不统一改成 .png。
                    target = next_asset_path(output_dir, src.suffix or ".png")
                    shutil.move(str(src), target)
                    output_paths.append(str(target))
                    first_dims = first_dims or dims
            if first_dims:
                params["actual_size"] = f"{first_dims[0]}x{first_dims[1]}"
            if params.get("edit_inputs"):
                # 编辑 caller 把发给厂商的图写在临时目录；跟产物放一起，结果节点才能展示过程。
                inputs_dir = output_dir / "edit-inputs"
                inputs_dir.mkdir(parents=True, exist_ok=True)
                kept = []
                for item in params["edit_inputs"]:
                    target = inputs_dir / f"{Path(output_paths[0]).stem}-{Path(item['path']).name}"
                    shutil.move(item["path"], target)
                    kept.append({**item, "path": str(target)})
                params["edit_inputs"] = kept
            job = _save_params(read_job(job.job_id), params)
            for output_path in output_paths:
                _write_sidecar(Path(output_path), job, params)
            persisted_paths = output_paths
            if defer_terminal:
                persisted_paths = list(dict.fromkeys([*job.output_paths, *output_paths]))
            _mark_member_healthy(job)
            terminal = JobStatus.PARTIAL if partial_workflow or partial_batch else JobStatus.DONE
            return update_job_status(
                job.job_id,
                status=JobStatus.PENDING if defer_terminal else terminal,
                output_paths=persisted_paths,
                error=None,
            )
    except ComfyUIPollingPaused:
        return read_job(job.job_id)
    except Exception as e:
        from character_workflow.lib.callers.evolink import EvoLinkPendingError
        from character_workflow.lib.callers.tuzi_async import TuziAsyncPendingError

        # 停止请求压过一切：Tuzi 轮询被打断时抛的也是 PendingError，不能让它把 job 留在 PENDING。
        if isinstance(e, JobCanceled) or should_cancel():
            _settle_canceled(job.job_id, params)
            raise JobCanceled("已按请求停止") from e
        if (parked := _park_gateway_wait(job, e, park_gateway_wait)) is not None:
            return parked
        # Canvas settles to FAILED + explicit "continue query"; Studio owns a polling worker.
        provider_task_pending = (isinstance(e, TuziAsyncPendingError)
                                 or (isinstance(e, EvoLinkPendingError)
                                     and job.namespace != "canvas"))
        if not provider_task_pending and _switch_route(job.job_id, e):
            raise _RouteSwitched() from e
        status = JobStatus.PENDING if defer_terminal or provider_task_pending else JobStatus.FAILED
        saved = _fail(job.job_id, e, status)
        # A paid Tuzi task still exists and has a durable provider id. Treat a temporary loss of
        # polling as a normal resumable outcome; bubbling an exception would make outer background
        # guards overwrite PENDING with FAILED.
        if provider_task_pending:
            if job.namespace == "canvas":
                # Canvas has no recovery waiter. Its owner must settle candidates instead of
                # leaving an unowned PENDING Job or treating the next slot as a fresh submission.
                raise
            return saved
        if isinstance(e, JobRunnerError):
            raise
        raise JobRunnerError(str(e)) from e


_REFERENCE_MENTION = re.compile(r"(?:图片|图)\d+")
_REFERENCE_NUMBERING_MARK = "参考素材编号："


def _is_workflow_job(job: Job) -> bool:
    from character_workflow.lib.keys import find_by_alias

    key = find_by_alias(job.alias or "")
    return bool(key and any(model.id == job.model and model.workflow_inputs is not None
                            for model in key.models))


def _with_reference_numbering(prompt: str, params: dict[str, Any]) -> str:
    """创作台 @引用提交后只剩「图N」字面量；给多模态模型补一句编号说明，把序号钉到输入顺序上。

    与画布 `_render_final_prompt` 同一契约（画布已自带这句，靠标记去重）。只在 prompt 真的
    引用了序号且带参考图时才加：普通图生图 prompt 原样发。不写回 job.prompt——历史与再次编辑
    看到的应该是画师自己写的那句。
    """
    refs = [r for r in (params.get("reference_images") or []) if r]
    if not refs or _REFERENCE_NUMBERING_MARK in prompt or not _REFERENCE_MENTION.search(prompt):
        return prompt
    labels = "、".join(f"图{i}" for i in range(1, len(refs) + 1))
    return f"{_REFERENCE_NUMBERING_MARK}{labels}。请按这些编号理解提示词中的引用。\n\n{prompt}"


def _run_text_job(job: Job, *, should_cancel: Callable[[], bool] | None = None,
                  on_phase: Callable[[str], None] | None = None) -> Job:
    from character_workflow.lib.gateway_text_wait import Waiting

    from character_workflow.lib.collab_borrow import is_borrowed, record_text_cost, staged_canvas_name

    params = _params(job)
    usage_options = {}
    if job.provider == "web_account":
        usage_options.update(should_cancel=should_cancel, on_params_changed=lambda: update_job_params(job.job_id, params))
    elif job.provider == "agy_cli":
        def record_agy_usage(_key, usage):
            total = params.setdefault("agy_usage", {}) or {}
            for field in ("input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"):
                value = usage.get(field)
                if type(value) is int and value >= 0:
                    total[field] = total.get(field, 0) + value
            params.update(agy_usage=total, actual_cost_cny=0.0)
            update_job_params(job.job_id, params)
        usage_options.update(on_text_usage=record_agy_usage, should_cancel=should_cancel)
    elif job.provider == "workbuddy":
        from .llm_protocols.usage import from_openai

        def record_workbuddy_usage(_key, usage):
            tokens = from_openai(usage)
            if tokens is not None:
                total = params.get("workbuddy_usage") or {}
                for field, count in (("input_tokens", tokens.input_total), ("output_tokens", tokens.output_total)):
                    total[field] = total.get(field, 0) + count
                params["workbuddy_usage"] = total
            params["actual_cost_cny"] = 0.0
            update_job_params(job.job_id, params)

        usage_options["on_text_usage"] = record_workbuddy_usage
    elif is_borrowed(job) or staged_canvas_name(job):
        usage_options["on_text_usage"] = lambda key, usage: record_text_cost(job, params, key, usage)
    # 画布文本节点能显示「等待网关」：经局域网 Atelier 时主机更新期间等待重发（第 5 批 5-4）。
    gateway_wait = (Waiting(on_phase=on_phase, should_cancel=should_cancel, resume_phase="sent")
                    if job.provider == "atelier" and job.namespace == "canvas" else None)
    try:
        if not job.alias:
            raise JobRunnerError("text job requires an alias to route to a provider")
        outputs = dispatch_text(
            prompt=job.prompt,
            model=job.model,
            alias=job.alias,
            n=max(1, int(params.get("n") or 1)),
            params=params,
            gateway_wait=gateway_wait, **usage_options,
        )
        texts = [text for text in outputs if text and len(text) <= 40_000]
        if not texts:
            raise JobRunnerError(f"{job.provider or job.alias} returned no valid text artifacts")
        output_dir = job_output_dir_for(job)
        output_paths: list[str] = []
        with asset_output_lock(output_dir):
            for text in texts[: max(1, int(params.get("n") or 1))]:
                target = next_asset_path(output_dir, "txt")
                target.write_text(text, encoding="utf-8", newline="")
                output_paths.append(str(target))
        job = _save_params(read_job(job.job_id), params)
        for output_path in output_paths:
            _write_sidecar(Path(output_path), job, params)
        _mark_member_healthy(job)
        return update_job_status(
            job.job_id,
            status=JobStatus.DONE,
            output_paths=output_paths,
            error=None,
        )
    except Exception as error:
        if job.provider == "web_account" and should_cancel and should_cancel():
            _settle_canceled(job.job_id, params)
            raise JobCanceled(_canceled_error(params)) from error
        if _switch_route(job.job_id, error):
            raise _RouteSwitched() from error
        _fail(job.job_id, error)
        if isinstance(error, JobRunnerError):
            raise
        raise JobRunnerError(str(error)) from error


def _run_audio_job(job: Job, *, park_gateway_wait: bool = False) -> Job:
    params = _params(job)
    _freeze_estimated_cost(job, params)
    should_cancel = _cancel_checker(job)
    try:
        if not job.alias:
            raise JobRunnerError("audio job requires an alias to route to a provider")
        with tempfile.TemporaryDirectory(prefix=f"{job.job_id}-{job.provider or 'audio'}-") as tmp:
            def save_progress():
                update_job_params(job.job_id, {key: value for key, value in params.items()
                                               if key not in {"output_roles", "audio_tracks"}})

            outputs = dispatch_audio(
                prompt=job.prompt,
                model=job.model,
                alias=job.alias,
                output_dir=Path(tmp),
                params=params,
                n=int(params.get("n") or 1),
                on_params_changed=save_progress,
                on_phase=lambda phase: update_job_phase(job.job_id, phase),
                on_cost_usd=_actual_cost_recorder(job.job_id, params),
                should_cancel=should_cancel,
                **_gateway_kwargs(job),
            )
            valid = audio_artifacts(outputs, params.get("output_roles"), max(1, int(params.get("n") or 1)))
            if not valid:
                raise JobRunnerError(f"{job.provider or job.alias} returned no valid audio artifacts")
            for path, role in zip(valid, params.get("output_roles") or []):
                if role in {"subtitle", "subtitle_source"} and len(path.read_bytes().decode("utf-8")) > 40_000:
                    params["warnings"] = [*(params.get("warnings") or []), "字幕超过 40000 字，画布文本仅保留前 40000 字"]
                    break
            output_dir = job_output_dir_for(job)
            output_paths: list[str] = []
            with asset_output_lock(output_dir):
                for source in valid:
                    target = next_asset_path(output_dir, source.suffix)
                    shutil.move(str(source), target)
                    output_paths.append(str(target))
        job = _save_params(read_job(job.job_id), params)
        for output_path in output_paths:
            _write_sidecar(Path(output_path), job, params)
        _mark_member_healthy(job)
        return update_job_status(
            job.job_id,
            status=JobStatus.DONE,
            output_paths=output_paths,
            error=None,
        )
    except Exception as error:
        if should_cancel():
            _settle_canceled(job.job_id, params)
            raise JobCanceled("已按请求停止") from error
        if (parked := _park_gateway_wait(job, error, park_gateway_wait)) is not None:
            return parked
        if _switch_route(job.job_id, error):
            raise _RouteSwitched() from error
        _fail(job.job_id, error)
        if isinstance(error, JobRunnerError):
            raise
        raise JobRunnerError(str(error)) from error


def _run_video_job(job: Job, *, park_gateway_wait: bool = False) -> Job:
    """视频分支 —— 复用 PENDING→DONE/FAILED 脚手架的形状，但派发/校验/落盘换成视频版。

    不做图片专属的 image_dimensions / actual_size；输出 .mp4 到 job_output_dir_for(job)。
    """
    job = _normalize_reference_images(job)
    params = _params(job)
    _freeze_estimated_cost(job, params)
    should_cancel = _cancel_checker(job)

    def on_task_id(task_id: str) -> None:
        ids = list(params.get("provider_task_ids") or [])
        if task_id not in ids:
            ids.append(task_id)
        params["provider_task_ids"] = ids
        if job.provider != "jimeng_cli" and not params.get("provider_task_protocol"):
            params["provider_task_protocol"] = "seedance"
        update_job_params(job.job_id, params)

    def on_submission(attempt: dict[str, Any]) -> None:
        attempts = [item for item in (params.get("video_submission_attempts") or [])
                    if item["attempt"] != attempt["attempt"]]
        params["video_submission_attempts"] = [*attempts, attempt]
        update_job_params(job.job_id, params)

    def on_phase(phase: str) -> None:
        _raise_if_canceled(should_cancel)
        update_job_phase(job.job_id, phase)

    try:
        if not job.alias:
            raise JobRunnerError("video job requires an alias to route to a provider")
        _raise_if_canceled(should_cancel)
        with tempfile.TemporaryDirectory(prefix=f"{job.job_id}-{job.provider or 'video'}-") as tmp:
            paths = dispatch_video(
                **({"on_params_changed": lambda: update_job_params(job.job_id, params)} if job.provider == "web_account" else {}),
                **({"job_id": job.job_id} if job.provider in {"jimeng_cli", "pippit_cli"} else {}),
                prompt=job.prompt,
                model=job.model,
                alias=job.alias,
                output_dir=Path(tmp),
                params=params,
                # 进度卡点回写 job 文件（sent/downloading），watcher SSE 推给前端。
                on_phase=on_phase,
                on_task_id=on_task_id,
                on_submission=on_submission,
                on_cost_usd=_actual_cost_recorder(job.job_id, params),
                should_cancel=should_cancel,
                **_gateway_kwargs(job),
            )
            valid = [Path(p) for p in paths if is_valid_video(Path(p))]
            if not valid:
                raise JobRunnerError(f"{job.provider or job.alias} returned no valid video artifacts")

            output_dir = job_output_dir_for(job)
            # 视频无图片那种"出 n 张"概念：Seedance 单次返回一个视频，全部有效产物落盘，不设 n-cap。
            output_paths: list[str] = []
            with asset_output_lock(output_dir):
                for src in valid:
                    extension = src.suffix if job.provider == "web_account" or params.get("provider_task_protocol") in {"runninghub-workflow", "runninghub-app", "pippit_cli"} else "mp4"
                    target = next_asset_path(output_dir, extension)
                    shutil.move(str(src), target)
                    output_paths.append(str(target))
            job = _save_params(read_job(job.job_id), params)
            for output_path in output_paths:
                _write_sidecar(Path(output_path), job, params)
            _mark_member_healthy(job)
            return update_job_status(
                job.job_id,
                status=JobStatus.DONE,
                output_paths=output_paths,
                error=None,
            )
    except Exception as e:
        if should_cancel():
            _settle_canceled(job.job_id, params)
            raise JobCanceled("已按请求停止") from e
        if (parked := _park_gateway_wait(job, e, park_gateway_wait)) is not None:
            return parked
        if _switch_route(job.job_id, e):
            raise _RouteSwitched() from e
        _fail(job.job_id, e)
        if isinstance(e, JobRunnerError):
            raise
        raise JobRunnerError(str(e)) from e
