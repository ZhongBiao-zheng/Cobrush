"""dreamina-canvas schema v2. Section references refer to the CLI integration contract."""
from __future__ import annotations

from urllib.parse import urlsplit

UPDATE = "即梦 CLI 需要更新，到 设置 → 供应商 → 即梦 CLI 查看安装方法重新安装"
NO_QUOTE = "无法获取即梦报价，请稍后重试"


class CliError(ValueError):
    def __init__(self, message: str, code: int | None = None):
        super().__init__(message)
        self.code = code


def obj(value) -> dict:
    return value if isinstance(value, dict) else {}


def data(payload) -> dict:
    return obj(obj(payload).get("data"))


def string(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise CliError(UPDATE)
    return value


def amount(value) -> int:
    if type(value) is not int or value < 0:
        raise CliError(UPDATE)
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
    # UNVERIFIED: 真机 schema 核对 (§1): data.version.
    return string(data(payload).get("version"))


def account(payload):
    # UNVERIFIED: 真机 schema 核对 (§2, §10): membership, credits, creditsExpiring, space.
    info = data(payload)
    return {"membership": string(info.get("membership")), "credits": amount(info.get("credits")),
            "credits_expiring": info.get("creditsExpiring")}, info.get("space")


def login_status(payload):
    return string(data(payload).get("status"))


def challenge(payload):
    # §2. Only the public URL and userCode may cross the local API boundary.
    auth = obj(data(payload).get("challenge"))
    url = string(auth.get("verificationUriComplete") or auth.get("verificationUri"))
    if urlsplit(url).scheme != "https":
        raise CliError(UPDATE)
    return string(auth.get("deviceCode")), url, auth.get("userCode")


def models(payload, modality):
    # UNVERIFIED: 真机 schema 核对 (§4, §10): data.models[].id/name.
    rows = data(payload).get("models")
    if not isinstance(rows, list):
        raise CliError(UPDATE)
    result = []
    for row in rows:
        identifier, name = string(obj(row).get("id")), string(obj(row).get("name"))
        if identifier == "seedance_2.5_draft" or "样片" in name:
            continue
        result.append(dict(id=identifier, name=name, modality=modality,
                           input_modalities=["text", "image"]))
    return result


def project_id(payload):
    return string(obj(data(payload).get("project")).get("projectId"))


def resource_id(payload):
    # UNVERIFIED: 真机 schema 核对 (§5): resource upload data.resourceId.
    return string(data(payload).get("resourceId"))


def node_id(payload):
    return string(obj(data(payload).get("node")).get("nodeId"))


def credits(payload):
    # UNVERIFIED: 真机 schema 核对 (§6): data.totalCredits.
    info = data(payload)
    if info.get("reason") == "occupancy_unknown" or confirmation(payload).get("reason") == "occupancy_unknown":
        raise CliError(NO_QUOTE)
    try:
        return amount(info.get("totalCredits"))
    except CliError:
        raise CliError(NO_QUOTE) from None


def confirmation(payload):
    return obj(obj(payload).get("creditConfirmation"))


def new_ceiling(payload):
    try:
        return amount(confirmation(payload).get("minimumCreditCeiling"))
    except CliError:
        return None


def submission_id(payload):
    # UNVERIFIED: 真机 schema 核对 (§7, §10): data.submission.submitId; batch run uses items[].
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
    # UNVERIFIED: 真机 schema 核对 (§7, §10): resources[].resourceId, serviceCode.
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
    # UNVERIFIED: 真机 schema 核对 (§7, §10): data.bytes/sha256.
    info = data(payload)
    return (amount(info["bytes"]) if info.get("bytes") is not None else None,
            string(info["sha256"]) if info.get("sha256") is not None else None)
