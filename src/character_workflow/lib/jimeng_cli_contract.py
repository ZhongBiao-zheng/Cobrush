"""dreamina-canvas schema v2. Section references refer to the CLI integration contract."""
from __future__ import annotations

import logging
import sys
from urllib.parse import urlsplit

# 只在 CLI 回执自己带 clientUpgrade 时用；字段对不上不代表要更新（用户可能刚装好最新版）。
UPDATE = "即梦 CLI 需要更新，到 设置 → 供应商 重新安装"
UNREADABLE = "读不懂即梦 CLI 返回的数据"
NO_QUOTE = "无法获取即梦报价，请稍后重试"


class CliError(ValueError):
    def __init__(self, message: str, code: int | None = None):
        super().__init__(message)
        self.code = code


def obj(value) -> dict:
    return value if isinstance(value, dict) else {}


def data(payload) -> dict:
    return obj(obj(payload).get("data"))


def unreadable(detail: str = "") -> CliError:
    """回执结构对不上：写服务日志（只记哪一处、什么类型，不记值），界面如实说读不懂。"""
    where = sys._getframe(2).f_code.co_name
    logging.getLogger(__name__).warning("即梦 CLI 回执无法识别：%s %s", where, detail)
    return CliError(UNREADABLE)


def string(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise unreadable(f"需要非空字符串，实际 {type(value).__name__}")
    return value


def amount(value) -> int:
    if type(value) is not int or value < 0:
        raise unreadable(f"需要非负整数，实际 {type(value).__name__}")
    return value


def error_code(payload):
    return obj(obj(payload).get("error")).get("code")


def request_id(payload):
    return obj(obj(payload).get("meta")).get("requestId")


def needs_upgrade(payload):
    return any("clientUpgrade" in part for part in (
        obj(payload), obj(obj(payload).get("error")), obj(obj(payload).get("meta")),
    ))


def version(payload):
    # schema "version"（CLI 1.5.1 实测）：data.version。
    return string(data(payload).get("version"))


def credit_number(value) -> int:
    """积分在 auth account 里是字符串（如 "2860"），按非负整数解析。"""
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str):
        try:
            number = float(value.strip())
        except ValueError:
            number = -1
        if number >= 0:
            return int(number)
    raise unreadable(f"积分需要数字，实际 {type(value).__name__}")


def account(payload):
    # schema "auth account"（CLI 1.5.1 实测）：availableCredits（字符串）或 credits.available；
    # 会员看 vipLevel / isVip；没有「当前空间」字段。字段值的具体写法待登录后真实输出核对。
    info = data(payload)
    credits = obj(info.get("credits"))
    available = info.get("availableCredits", credits.get("available"))
    details = credits.get("details")
    expiring = next((obj(row).get("expiresAt") for row in details if obj(row).get("expiresAt")),
                    None) if isinstance(details, list) else None
    level = info.get("vipLevel")
    membership = (level if isinstance(level, str) and level.strip()
                  else "会员" if info.get("isVip") is True else "非会员" if info.get("isVip") is False else "")
    vip = info.get("isVip")
    return {"membership": membership, "credits": credit_number(available), "credits_expiring": expiring,
            "is_vip": vip if isinstance(vip, bool) else None}, None


def login_status(payload):
    return string(data(payload).get("status"))


def challenge(payload):
    # §2. Only the public URL and userCode may cross the local API boundary.
    auth = obj(data(payload).get("challenge"))
    url = string(auth.get("verificationUriComplete") or auth.get("verificationUri"))
    if urlsplit(url).scheme != "https":
        raise unreadable("challenge: 授权链接不是 https")
    return string(auth.get("deviceCode")), url, auth.get("userCode")


def models(payload, modality):
    # schema "model ls"（CLI 1.5.1 实测）：data.items[].model（canonical ID）/ displayName（可缺省）。
    rows = data(payload).get("items")
    if not isinstance(rows, list):
        raise unreadable("models: data.items 不是数组")
    result = []
    for row in rows:
        identifier = string(obj(row).get("model"))
        label = obj(row).get("displayName")
        name = label if isinstance(label, str) and label.strip() else identifier
        if identifier == "seedance_2.5_draft" or "样片" in name:
            continue
        result.append(dict(id=identifier, name=name, modality=modality,
                           input_modalities=["text", "image"]))
    return result


def project_id(payload):
    return string(obj(data(payload).get("project")).get("projectId"))


def resource_id(payload):
    # schema "resource upload"（CLI 1.5.1 实测）：data.resourceId。
    return string(data(payload).get("resourceId"))


def node_id(payload):
    return string(obj(data(payload).get("node")).get("nodeId"))


def credits(payload):
    # schema "node quote"（CLI 1.5.1 实测）：data.totalMaxCredits；逐项 items[].error 有值说明该项报不出价。
    info = data(payload)
    if info.get("reason") == "occupancy_unknown" or confirmation(payload).get("reason") == "occupancy_unknown":
        raise CliError(NO_QUOTE)
    items = info.get("items")
    if isinstance(items, list) and any(obj(row).get("error") for row in items):
        raise CliError(NO_QUOTE)
    try:
        return amount(info.get("totalMaxCredits"))
    except CliError:
        raise CliError(NO_QUOTE) from None


def confirmation(payload):
    return obj(obj(payload).get("creditConfirmation"))


def new_ceiling(payload):
    try:
        return amount(confirmation(payload).get("minimumCreditCeiling"))
    except CliError:
        return None


def credit_token(payload):
    # schema "node confirm"（CLI 1.5.1 实测）：data.creditConfirmationToken。只在内存里用，不写日志和 Job。
    return string(data(payload).get("creditConfirmationToken"))


def submission_id(payload):
    # schema "node run"（CLI 1.5.1 实测）：data.items[].submitId；create --run 的回执在 data.submission。
    info = data(payload)
    if "submission" in info:
        return obj(info["submission"]).get("submitId")
    rows = info.get("items")
    if isinstance(rows, list) and len(rows) == 1:
        return obj(rows[0]).get("submitId")
    return None


def operation(payload):
    # §7. A successful wait command alone gives no evidence of a successful generation.
    info = data(payload)
    return string(info.get("state")), obj(info.get("submission")).get("resubmittable") is True


def outputs(payload):
    # schema "operation wait"（CLI 1.5.1 实测）：data.state、data.resources[].resourceId / state / serviceCode。
    rows = data(payload).get("resources")
    if not isinstance(rows, list):
        raise CliError("即梦未返回资源列表，可在即梦「Cobrush」画布查看")
    return [string(obj(row).get("resourceId")) for row in rows if obj(row).get("state") == "succeeded"]


def operation_error(payload):
    info = data(payload)
    rows = info.get("resources") or []
    return next((obj(row).get("serviceCode") for row in rows if obj(row).get("serviceCode")),
                info.get("serviceCode"))


def download_receipt(payload):
    # schema "resource download"（CLI 1.5.1 实测）：data.size / sha256（必有）。缺项仍跳过比对，靠媒体校验。
    info = data(payload)
    return (amount(info["size"]) if info.get("size") is not None else None,
            string(info["sha256"]) if info.get("sha256") is not None else None)
