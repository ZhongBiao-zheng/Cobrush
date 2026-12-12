"""keys.json CRUD + AI Key selection protocol.

Secrets never leave this module's read paths — REST API uses `keys_for_api()`
which strips secrets, and turn-start uses `keys_for_turn_start()` (same).
"""
from __future__ import annotations

from ipaddress import ip_address, ip_network
from urllib.parse import urlsplit

import json
import logging
import os
import sys
import tempfile
from datetime import datetime
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, PrivateAttr, ValidationError, field_validator, model_serializer, model_validator

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import _replace_with_retry, atomic_write_json, read_text_with_retry
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.comfyui_schema import WorkflowInput, local_base_url

_LOCAL_NETWORKS = tuple(map(ip_network, (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7",
)))


def is_local_network_url(base_url: str | None) -> bool:
    try:
        parsed = urlsplit(base_url or "")
        host = (parsed.hostname or "").rstrip(".")
        if (parsed.scheme not in {"http", "https"} or not host or parsed.username is not None
                or parsed.port == 0):
            return False
        if host == "localhost" or host.endswith(".local"):
            return all(label and all(c.isalnum() or c == "-" for c in label)
                       for label in host.split("."))
        address = ip_address(host)
    except ValueError:
        return False
    return (address.is_loopback or address.is_link_local
            or any(address in network for network in _LOCAL_NETWORKS))


Provider = Literal[
    "web_account",
    "comfyui",
    "chatgpt",
    "jimeng_cli",
    "pippit_cli",
    "agy_cli",
    "workbuddy",
    "openai",
    "midjourney",
    "nano_banana",
    "seedream",
    "runway",
    "kling",
    "veo",
    "seedance",
    "tokendance",
    "openrouter",
    "evolink",
    "custom",
    # 局域网 Atelier（ADR-0025）：base_url 是网关地址，access_key 是网关密钥。
    "atelier",
]
Kind = Literal["portrait", "promo", "turnaround"]
ModelModality = Literal["text", "image", "video", "audio"]
RouteMode = Literal["order", "cheap", "round_robin"]
ModelInputModality = Literal["text", "image", "video", "audio"]


class ViaMember(BaseModel):
    """网关供应商的模型背后、网关那边路由组的一个成员（快照，不含任何密钥）。"""
    alias: str
    provider: str
    base_url: str | None = None
    model_id: str
    name: str
    protocol: str | None = None
    upstream_protocol: str | None = None
    agent_tools_unverified: bool = False
    billing_group: str | None = None
    # 主机为这个成员选的内置品牌（I1）。只有 brand: 形式，在读网关快照时过滤（atelier_gateway）。
    icon: str | None = None

    @model_serializer(mode="wrap")
    def _omit_empty_icon(self, handler):
        # 没有图标时不写进快照：旧数据与精确比对的断言保持原样。
        data = handler(self)
        if data.get("icon") is None:
            data.pop("icon", None)
        if data.get("upstream_protocol") is None:
            data.pop("upstream_protocol", None)
        if not data.get("agent_tools_unverified"):
            data.pop("agent_tools_unverified", None)
        return data


class ModelSpec(BaseModel):
    price_label: str | None = Field(default=None, exclude_if=lambda v: v is None)
    max_n: int | None = Field(default=None, exclude_if=lambda v: v is None)
    min_refs: int | None = Field(default=None, exclude_if=lambda v: v is None)
    max_refs: int | None = Field(default=None, exclude_if=lambda v: v is None)
    name: str
    id: str
    # None = 未标注：消费端按 key 级 modalities 兜底。
    modality: ModelModality | None = None
    # 调用协议 id —— 视频：seedance/kling/klingai/dashscope/openrouter；图片：ark/openai/evolink。
    # 权威值来自上游 /models 的协议标注（models-preview 解析后随模型一起存）；旧数据为
    # None，读时由 _backfill_model_protocols 按启发式回填（见 read_keys_db）。
    protocol: str | None = None
    # 模型可理解的输入模态。反推提示词等多模态文本能力只认明确声明，不按模型名猜。
    input_modalities: list[ModelInputModality] = Field(default_factory=list)
    # 只有局域网 Atelier 供应商有：网关那边的成员快照，能力取交集、估价取第一个（ADR-0025）。
    via: list[ViaMember] | None = None
    reasoning_levels: list[str] | None = Field(default=None, exclude_if=lambda v: v is None)
    workflow_inputs: list[WorkflowInput] | None = None
    retired_interface: bool | None = Field(default=None, exclude_if=lambda value: not value)
    # 只在内存保存旧行，写其他供应商或全局设置时原样带回。
    _stored_retired_row: dict | None = PrivateAttr(default=None)
    # 主机手设的每次调用价格（元 / 次）：只在没有同步价时用于估价与网关扣费（第三批，2026-11-18）。
    per_call_cny: float | None = Field(default=None, ge=0, le=10_000, allow_inf_nan=False)
    per_second_cny: float | None = Field(default=None, ge=0, le=10_000, allow_inf_nan=False)
    # 文本模型的手设单价（元 / 百万 token，输入、输出各一个）：只在没有同步价时用（第 5 批 5-5，2026-11-19）。
    input_cny_per_m: float | None = Field(default=None, ge=0, le=10_000, allow_inf_nan=False)
    output_cny_per_m: float | None = Field(default=None, ge=0, le=10_000, allow_inf_nan=False)

    @property
    def uses_retired_interface(self) -> bool:
        return self.retired_interface or self.protocol == RETIRED_PROTOCOL or any(
            member.protocol == RETIRED_PROTOCOL for member in self.via or ()
        )

    @model_serializer(mode="wrap")
    def _omit_empty_via(self, handler):
        # 普通 KEY 没有 via：不写进 keys.json / API，旧数据与旧断言保持原样。
        data = handler(self)
        if self.retired_interface:
            data.pop("protocol", None)
        for field in ("via", "workflow_inputs", "per_call_cny", "per_second_cny",
                      "input_cny_per_m", "output_cny_per_m"):
            if data.get(field) is None:
                data.pop(field, None)
        return data


RETIRED_PROTOCOL = "declarative"
RETIRED_INTERFACE_ERROR = "自定义接口已移除"


def usable_models(models: list[ModelSpec]) -> list[ModelSpec]:
    return [model for model in models if not model.uses_retired_interface]


class KeySpec(BaseModel):
    web_site: str | None = Field(default=None, exclude_if=lambda v: v is None)
    auth_mode: Literal["key", "account"] | None = Field(default=None, exclude_if=lambda value: value is None)

    @field_validator("auth_mode", mode="before")
    @classmethod
    def _known_auth_mode(cls, value):
        return value if value in ("key", "account") else None

    cli_edition: Literal["cn", "intl"] | None = Field(default=None, exclude_if=lambda value: value is None)

    @field_validator("cli_edition", mode="before")
    @classmethod
    def _known_edition(cls, value):
        return value if value in ("cn", "intl") else None

    alias: str
    provider: Provider
    enabled: bool = True
    base_url: str | None = None
    # 聚合商可按账号分组采用不同价目；未配置时计价器必须保持未知，不能猜 default。
    billing_group: str | None = None
    access_key: str = ""
    auth_source: Literal["codex-cli", "dreamina-cli"] | None = None
    secret_key: str | None = None
    # 火山引擎费用中心只读 IAM 密钥（仅 provider=seedream 可选绑定，用于查账户余额；API 永不回明文）。
    billing_access_key: str | None = Field(default=None, exclude_if=lambda v: v is None)
    billing_secret_key: str | None = Field(default=None, exclude_if=lambda v: v is None)
    capabilities: list[Kind] = Field(default_factory=list)
    models: list[ModelSpec] = Field(default_factory=list)
    homepage_url: str | None = None
    docs_url: str | None = None
    api_key_url: str | None = None
    modalities: list[str] = Field(default_factory=list)
    notes: str = ""
    created_at: str
    # 用户手动选的对话接口（ADR-0044）；None = 自动。取值只在 API 写入边界检查，读盘不校验。
    text_protocol: str | None = None
    # 自定义图标（I1）：`brand:<id>` 或 `file:<sha256>`；None = 按默认规则显示。只在 API 写入边界校验。
    icon: str | None = None
    # 用户改的显示名；None = 显示 alias。alias 是身份键（路由、用量、画布节点都按它引用），改名只改这里。
    # 只在 API 写入边界校验；旧版本读到这个键会忽略。
    display_name: str | None = None

    @property
    def active_models(self) -> list[ModelSpec]:
        return usable_models(self.models)

    @model_validator(mode="after")
    def _subscription_contract(self):
        if self.provider == "jimeng_cli":
            return self
        if self.provider == "comfyui":
            self.base_url = local_base_url(self.base_url)
            if self.access_key or self.secret_key or self.auth_source or self.billing_group:
                raise ValueError("ComfyUI 不接受密钥、订阅或计费分组")
            if any(not m.id.startswith("comfyui-") for m in self.models):
                raise ValueError("ComfyUI 模型必须通过工作流导入")
            self.modalities = ["image"]
        if self.provider != "chatgpt":
            if self.auth_source is not None:
                raise ValueError("只有 ChatGPT 订阅支持 Codex 登录")
            # 密钥非空只在 API 写入边界检查：这里读盘也会执行，旧版允许的空密钥记录不能拖垮整个 keys.json。
            return self
        if self.access_key or self.secret_key or self.base_url or self.billing_group:
            raise ValueError("ChatGPT 订阅读取 Codex 登录，不接受密钥或自定义地址")
        if self.auth_source != "codex-cli":
            raise ValueError("ChatGPT 订阅必须使用 Codex 登录")
        if any(model.id != "gpt-image-2" for model in self.models):
            raise ValueError("ChatGPT 订阅的文字模型须从 Codex 刷新")
        self.models = [ModelSpec(id="gpt-image-2", name="GPT Image", modality="image",
                                 input_modalities=["text", "image"])]
        self.modalities = ["image"]
        return self

    @model_serializer(mode="wrap")
    def _omit_empty_auth_source(self, handler):
        data = handler(self)
        # 没设的可选字段不写进 keys.json / API：旧数据与精确比对的断言保持原样。
        for field in ("auth_source", "text_protocol", "icon", "display_name",
                      "billing_access_key", "billing_secret_key"):
            if data.get(field) is None:
                data.pop(field, None)
        return data

    @field_validator("models", mode="before")
    @classmethod
    def _normalize_models(cls, value: object) -> object:
        if isinstance(value, list):
            return [
                {"name": item, "id": item} if isinstance(item, str) else item
                for item in value
            ]
        return value


class OssConfig(BaseModel):
    """对象存储配置（参考视频中转用）。与生成类 Key 分开存：不参与模型选择。"""
    provider: Literal["aliyun"] = "aliyun"
    access_key_id: str
    access_key_secret: str
    bucket: str
    endpoint: str  # 如 oss-cn-beijing.aliyuncs.com


class JimengCredentials(BaseModel):
    """即梦 AI（火山视觉）的 AK/SK：只给画布「智能超清」用，不是供应商，不参与模型选择。"""
    access_key_id: str
    secret_access_key: str


class KeysDB(BaseModel):
    version: int = 1
    default_alias: str | None = None
    keys: list[KeySpec] = Field(default_factory=list)
    oss: OssConfig | None = None
    jimeng: JimengCredentials | None = None
    # 模型路由组内的供应商顺序覆盖：{模态: {路由 id: [alias, ...]}}，只存调整过的组。
    model_order: dict[str, dict[str, list[str]]] = Field(default_factory=dict)
    route_mode: dict[str, dict[str, RouteMode]] = Field(default_factory=dict)

    @model_serializer(mode="wrap")
    def _omit_unset_jimeng(self, handler):
        # 没填即梦密钥时不写这个键：旧 keys.json 原样往返，不多出一行 null。
        data = handler(self)
        if data.get("jimeng") is None:
            data.pop("jimeng", None)
        return data


class DuplicateAliasError(Exception):
    ...


class DuplicateWorkBuddyError(ValueError):
    pass


class DuplicateJimengCliError(ValueError):
    pass


class MissingAccessKeyError(ValueError):
    pass


class InvalidVideoPriceError(ValueError):
    pass


class NoSuchAliasError(Exception):
    ...


RECOVERED_MARKER = "keys-recovered.json"


def _recovered_marker() -> Path:
    return data_root.config_dir() / RECOVERED_MARKER


class KeysConfigError(ValueError):
    """读取供应商配置失败；提示不得包含 Pydantic 错误中的密钥。"""


class _UnreadableKeysJSON(KeysConfigError):
    """只有损坏的 JSON 文本才由首启流程备份。"""


def read_keys_for_onboarding() -> KeysDB:
    """显示首次配置或备份损坏文件前，持供应商写锁复核一次。"""
    from uuid import uuid4

    try:
        db = read_keys_db()
        if db.keys:
            return db
    except _UnreadableKeysJSON:
        pass
    with keys_lock():
        try:
            return read_keys_db()
        except _UnreadableKeysJSON:
            pass
        path = data_root.keys_file()
        now = datetime.now()
        backup = path.with_name(f"{path.name}.corrupt-{now:%Y%m%d-%H%M%S}-{uuid4().hex}")
        # 先记下备份名：进程突然退出时，原文件仍在，或已有提示能找到移走的原文件。
        marker = path.with_name(RECOVERED_MARKER)
        atomic_write_json(marker, {"backup": backup.name, "at": now.isoformat(timespec="seconds")},
                          durable=True)
        try:
            _replace_with_retry(path, backup)
        except OSError:
            marker.unlink(missing_ok=True)
            raise
        return KeysDB()


def keys_recovery_notice() -> dict | None:
    """最近一次自动备份损坏配置的记录；界面据此提示重新添加供应商。"""
    try:
        value = json.loads(read_text_with_retry(_recovered_marker()))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def read_keys_db() -> KeysDB:
    path = data_root.keys_file()
    try:
        raw = json.loads(read_text_with_retry(path))
    except FileNotFoundError:
        return KeysDB()
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise _UnreadableKeysJSON("供应商配置内容损坏，请重新打开 Cobrush 以备份原文件。") from None
    invalid_structure = "供应商配置格式无法识别，原文件已保留。请检查数据目录中的 .config/keys.json。"
    if not isinstance(raw, dict) or "keys" not in raw:
        raise KeysConfigError(invalid_structure)
    _migrate_legacy_providers(raw)
    if isinstance(raw["keys"], list):
        raw["keys"] = [row for row in raw["keys"] if not isinstance(row, dict) or row.get("provider") != "web_account"]
    try:
        db = KeysDB.model_validate(raw)
    except ValidationError:
        raise KeysConfigError(invalid_structure) from None
    if db.version != 1:
        raise KeysConfigError(invalid_structure)
    for key, stored in zip(db.keys, raw["keys"]):
        for model, row in zip(key.models, stored.get("models", [])):
            if model.uses_retired_interface:
                model._stored_retired_row = row
                model.retired_interface = True
                model.protocol = None
                model.via = None
    _merge_side_records(db)
    _backfill_model_protocols(db)
    for key in db.keys:
        if key.provider == "chatgpt":
            from .chatgpt_models import merge_snapshot
            merge_snapshot(key)
    return db


# ADR-0050: providers unknown to older releases must stay out of keys.json.
SIDE_RECORDS = {
    ("web_account", "*"): "web-account-{site}.json",
    ("workbuddy", "key"): "workbuddy-key-provider.json",
    ("workbuddy", "account"): "workbuddy-account-provider.json",
    ("agy_cli", None): "agy-cli-provider.json",
    ("pippit_cli", None): "pippit-cli-provider.json",
    ("jimeng_cli", None): "jimeng-cli-provider.json",
    ("jimeng_cli", "intl"): "dreamina-intl-cli-provider.json",
}


def _side_records():
    from .web_bridge.sites import list_sites
    records = SIDE_RECORDS.copy()
    template = records.pop(("web_account", "*"))
    for site in list_sites(True):
        records[("web_account", site.site)] = template.format(site=site.site)
    return records


_WEB_RECORD_FIELDS = {"provider", "web_site", "alias", "display_name", "enabled", "created_at", "models", "modalities"}


def _side_row(spec):
    if spec.provider == "web_account":
        return spec.model_dump(include=_WEB_RECORD_FIELDS)
    return spec.model_dump()


def _side_key(spec: KeySpec):
    if spec.provider == "web_account":
        return spec.provider, spec.web_site
    if spec.provider == "workbuddy":
        return spec.provider, spec.auth_mode or "key"
    return spec.provider, "intl" if spec.provider == "jimeng_cli" and spec.cli_edition == "intl" else None


def jimeng_cli_provider_file() -> Path:
    return data_root.config_dir() / SIDE_RECORDS[("jimeng_cli", None)]


def _read_side_record(path: Path):
    if not path.is_file():
        return None
    try:
        raw = json.loads(read_text_with_retry(path))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        logging.getLogger(__name__).warning("旁路供应商记录无法读取，已忽略：%s", path.name)
        return None
    row = raw.get("provider") if isinstance(raw, dict) else None
    if isinstance(row, dict) and row.get("provider") == "web_account":
        row = {field: row[field] for field in _WEB_RECORD_FIELDS if field in row}
    holder = {"keys": [row]}
    _migrate_legacy_providers(holder)
    try:
        spec = KeySpec.model_validate(holder["keys"][0])
    except (IndexError, ValidationError):
        logging.getLogger(__name__).warning("旁路供应商记录无法识别，已忽略：%s", path.name)
        return None
    index = raw.get("index")
    return (index if type(index) is int and index >= 0 else float("inf")), spec


def _merge_side_records(db: KeysDB) -> None:
    present = {_side_key(k) for k in db.keys}
    aliases = {k.alias for k in db.keys}
    records = []
    for key, filename in _side_records().items():
        record = _read_side_record(data_root.config_dir() / filename)
        if record is None:
            continue
        index, spec = record
        if _side_key(spec) != key or key in present or spec.alias in aliases:
            continue
        present.add(key)
        aliases.add(spec.alias)
        records.append((index, spec))
    for index, spec in sorted(records, key=lambda record: record[0]):
        db.keys.insert(min(index, len(db.keys)), spec)


def _migrate_legacy_providers(raw: object) -> None:
    if not isinstance(raw, dict):
        return
    rows = raw.get("keys")
    if not isinstance(rows, list):
        return
    retained = []
    for row in rows:
        if isinstance(row, dict) and row.get("provider") == "jimeng_cli":
            for field in ("access_key", "secret_key", "billing_group", "base_url"):
                row.pop(field, None)
            row.update(auth_source="dreamina-cli", modalities=["image", "video"])
            cached = row.get("models")
            row["models"] = []
            for entry in cached if isinstance(cached, list) else []:
                try:
                    model = ModelSpec.model_validate(entry)
                except ValidationError:
                    continue
                row["models"].append(model.model_dump(exclude_none=True))
            try:
                KeySpec.model_validate(row)
            except ValidationError:
                # An unusable local CLI record must not hide unrelated providers.
                continue
        elif isinstance(row, dict) and row.get("auth_source") == "dreamina-cli":
            row["auth_source"] = "codex-cli" if row.get("provider") == "chatgpt" else None
        if isinstance(row, dict) and row.get("provider") == "zhenzhen":
            row["provider"] = "custom"
        retained.append(row)
    rows[:] = retained


def model_modality(spec: ModelSpec, key: KeySpec) -> ModelModality:
    """模型级标注优先；未标注时按 key 级 modalities 兜底（与前端 modelModality 同义）。"""
    if spec.modality is not None:
        return spec.modality
    modalities = set(key.modalities)
    if modalities == {"video"}:
        return "video"
    if modalities == {"audio"}:
        return "audio"
    if modalities == {"llm"}:
        return "text"
    return "image"


def _is_video_model(spec: "ModelSpec", key: "KeySpec") -> bool:
    """与前端 web/src/api/keys.ts::modelModality 同义：模型级标注优先，
    未标注按 key 级 modalities 兜底（仅声明 video 视为视频）。"""
    if spec.modality:
        return spec.modality == "video"
    return "video" in key.modalities and "image" not in key.modalities


def _backfill_model_protocols(db: KeysDB) -> None:
    """读时内存回填：为可解析的模型补 protocol（不写盘，下次 write 才落）。

    视频走 video_registry.resolve_protocol，图片走 openai_image.resolve_image_protocol；
    两者都 lazy import，避免与 callers 包的加载顺序耦合（沿用 callers 既有习惯）。解析
    不命中保持 None——视频由前端守卫拦截 / 用户显式选，图片则表示走默认 OpenAI 兼容入口。
    """
    from character_workflow.lib.callers.openai_image import resolve_image_protocol
    from character_workflow.lib.callers.video_registry import resolve_protocol

    for key in db.keys:
        for spec in key.models:
            if spec.retired_interface or spec.protocol is not None:
                continue
            if key.provider in {"chatgpt", "comfyui", "jimeng_cli"}:
                continue
            # 文本/音频没有图片协议回填；它们只接受上游明确标注或各 caller 自己的
            # 保守旧模型推断，不能因为共用 ModelSpec 就误走 image resolver。
            key_modalities = set(key.modalities)
            if spec.modality in {"text", "audio"} or (
                spec.modality is None and key_modalities in ({"llm"}, {"audio"})
            ):
                continue
            if _is_video_model(spec, key):
                spec.protocol = resolve_protocol(key.provider, key.base_url, spec.id)
            else:
                spec.protocol = resolve_image_protocol(key.provider, key.base_url, spec.id)


def keys_lock():
    """所有配置读改写共用 sidecar 锁；write_keys_db 不重复加锁。"""
    return file_lock(data_root.keys_file().with_suffix(".lock"))


def write_keys_db(db: KeysDB) -> None:
    path = data_root.keys_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    side = {}
    ordinary = []
    records = _side_records()
    for index, spec in enumerate(db.keys):
        key = _side_key(spec)
        if spec.provider == "web_account" and (key not in records or spec.access_key or spec.secret_key or spec.auth_source):
            raise ValueError("网页账号需要已登记的站点，且不能保存凭据")
        if key not in records:
            ordinary.append(spec)
        elif key in side:
            if spec.provider == "web_account":
                raise DuplicateJimengCliError("此站点已添加网页账号")
            if spec.provider == "workbuddy":
                raise DuplicateWorkBuddyError("本机已添加此 WorkBuddy 连接")
            message = "本机已添加即梦 CLI" if spec.provider == "jimeng_cli" else "本机已添加此 CLI"
            raise DuplicateJimengCliError("本机已添加 Dreamina 海外 CLI" if key[1] == "intl" else message)
        else:
            side[key] = {"provider": _side_row(spec), "index": index}
    for key, filename in _side_records().items():
        record_path = path.parent / filename
        if key in side:
            # Reading can normalize legacy fields. Preserve an unrelated CLI account byte-for-byte.
            existing = _read_side_record(record_path)
            record = side[key]
            if existing and existing[0] == record["index"] and _side_row(existing[1]) == record["provider"]:
                continue
            if key[0] == "workbuddy":
                _write_private_json(record_path, record)
            else:
                atomic_write_json(record_path, record)
        else:
            record_path.unlink(missing_ok=True)
    stored = db.model_copy(update={"keys": ordinary})
    payload = stored.model_dump()
    for key, row in zip(stored.keys, payload["keys"]):
        models = []
        for model, serialized in zip(key.models, row["models"]):
            if model._stored_retired_row is not None:
                models.append(model._stored_retired_row)
            elif not model.uses_retired_interface:
                models.append(serialized)
        if key.provider == "chatgpt":
            # Text models are a derived view. Older clients validate the image-only record on read.
            models = [m for m in models if m["id"] == "gpt-image-2"]
            row["modalities"] = ["image"]
        row["models"] = models
    _write_private_json(path, payload)
    try:
        _recovered_marker().unlink(missing_ok=True)
    except OSError:
        logging.getLogger(__name__).warning("供应商配置已保存，旧恢复提示暂时无法清理")
    # 引用集合只在这里变：每次写完顺手清掉没人引用、过了宽限期的图标文件（调用方已持 keys_lock）。
    from character_workflow.lib import provider_icons
    provider_icons.prune(provider_icons.referenced_shas([k.icon for k in db.keys]))


def _write_private_json(path: Path, payload: dict) -> None:
    # mkstemp 创建时即为 0600，原子替换让不持锁的模型目录读取也只看到完整配置。
    fd, temporary = tempfile.mkstemp(prefix=f"{path.stem}.", suffix=".tmp", dir=path.parent)
    tmp = Path(temporary)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            _restrict_permissions(tmp)
            stream.write(json.dumps(payload, ensure_ascii=False, indent=2))
            stream.flush()
            os.fsync(stream.fileno())
        try:
            _replace_with_retry(tmp, path)
        except PermissionError as error:
            if sys.platform != "win32" or getattr(error, "winerror", None) != 5 or not path.is_file():
                raise
            from character_workflow.lib.win_acl import repair_legacy_keys_acl
            if not repair_legacy_keys_acl(path):
                raise
            _replace_with_retry(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _restrict_permissions(path: Path) -> None:
    if sys.platform == "win32":
        from character_workflow.lib.win_acl import restrict_keys_file_windows
        restrict_keys_file_windows(path)
    else:
        os.chmod(path, 0o600)


def size_channel(key: KeySpec, model: ModelSpec) -> tuple[KeySpec, ModelSpec]:
    """尺寸、能力按实际渠道判断：网关供应商取网关那边第一个成员，其余原样返回。

    网关端会按实际成员再归一一次；这里只决定接入端界面与提交时的参数形状。
    """
    via = model.via[0] if key.provider == "atelier" and model.via else None
    if via is None:
        return key, model
    channel_model = ModelSpec(id=via.model_id, name=via.name, modality=model.modality,
                              protocol=via.protocol, workflow_inputs=model.workflow_inputs)
    channel_key = key.model_copy(update={
        "provider": via.provider, "base_url": via.base_url, "billing_group": via.billing_group,
        "models": [channel_model],
    })
    return channel_key, channel_model


_bound_key: ContextVar[KeySpec | None] = ContextVar("bound_provider_key", default=None)


@contextmanager
def pin_provider_key(key: KeySpec):
    """Use one validated key across dispatch and all adapter lookups for this execution."""
    token = _bound_key.set(key)
    try:
        yield
    finally:
        _bound_key.reset(token)


def find_by_alias(alias: str) -> KeySpec | None:
    bound = _bound_key.get()
    if bound is not None and bound.alias == alias:
        return bound
    for k in read_keys_db().keys:
        if k.alias == alias:
            return k
    return None


def _check_video_prices(spec: KeySpec) -> None:
    if any(model.per_second_cny is not None and model_modality(model, spec) != "video"
           for model in spec.models):
        raise InvalidVideoPriceError("只有视频模型可以设置每秒单价")


def add_key(spec: KeySpec) -> None:
    _check_video_prices(spec)
    with keys_lock():
        db = read_keys_db()
        if any(k.alias == spec.alias for k in db.keys):
            raise DuplicateAliasError(spec.alias)
        db.keys.append(spec)
        write_keys_db(db)


def patch_key(alias: str, patch: dict, *, expected_key: KeySpec | None = None) -> None:
    with keys_lock():
        db = read_keys_db()
        for i, k in enumerate(db.keys):
            if k.alias == alias:
                if expected_key is not None and (k.provider, k.auth_mode, k.access_key, k.created_at) != (
                    expected_key.provider, expected_key.auth_mode, expected_key.access_key, expected_key.created_at
                ):
                    raise NoSuchAliasError(alias)
                values = k.model_dump()
                if k.provider == "chatgpt":
                    values["models"] = [m for m in values["models"] if m["id"] == "gpt-image-2"]
                updated = KeySpec.model_validate({**values, **patch})
                if ("access_key" in patch or (updated.provider == "custom" and "base_url" in patch)):
                    if not updated.access_key.strip() and updated.provider != "pippit_cli" and not (
                        updated.provider == "custom" and is_local_network_url(updated.base_url)
                    ):
                        raise MissingAccessKeyError("供应商密钥不能为空")
                updated.models = updated.active_models
                if "models" in patch or "modalities" in patch:
                    _check_video_prices(updated)
                db.keys[i] = updated
                write_keys_db(db)
                return
        raise NoSuchAliasError(alias)


def delete_key(alias: str) -> None:
    from character_workflow.lib import provider_health

    with keys_lock():
        db = read_keys_db()
        db.keys = [k for k in db.keys if k.alias != alias]
        if db.default_alias == alias:
            db.default_alias = None
        db.model_order = {
            modality: kept
            for modality, routes in db.model_order.items()
            if (kept := {
                route_id: [item for item in aliases if item != alias]
                for route_id, aliases in routes.items()
                if any(item != alias for item in aliases)
            })
        }
        from character_workflow.lib.model_routes import _routes
        identities = db.model_copy(update={"keys": [
            key.model_copy(update={"enabled": True}) for key in db.keys
        ]})
        active = {(route.modality, route.id) for route in _routes(identities)}
        db.route_mode = {modality: modes for modality, routes in db.route_mode.items()
                         if (modes := {identifier: mode for identifier, mode in routes.items()
                                      if (modality, identifier) in active})}
        provider_health.remove(alias)
        write_keys_db(db)
        from .chatgpt_models import snapshot_path
        snapshot_path(alias).unlink(missing_ok=True)


def set_default_alias(alias: str) -> None:
    with keys_lock():
        db = read_keys_db()
        if not any(k.alias == alias for k in db.keys):
            raise NoSuchAliasError(alias)
        db.default_alias = alias
        write_keys_db(db)


def is_openai_hk(base_url: str | None) -> bool:
    """OpenAI-HK 是同步 OpenAI 兼容厂商，出图走 openai_image 的同步 images 端点。"""
    return bool(base_url) and "openai-hk.com" in base_url.lower()


def preferred_alias_for_kind(kind: Kind) -> str | None:
    db = read_keys_db()
    if db.default_alias:
        for k in db.keys:
            if k.enabled and k.alias == db.default_alias and kind in k.capabilities:
                return k.alias
    for k in db.keys:
        if k.enabled and kind in k.capabilities:
            return k.alias
    return None


def keys_for_api(db: KeysDB | None = None) -> list[dict]:
    from character_workflow.lib import generation_pricing
    from character_workflow.lib.callers.openai_text import text_callable
    from character_workflow.lib.llm_protocols import detect

    if db is None:
        db = read_keys_db()
    out = []
    for k in db.keys:
        d = k.model_dump()
        for spec, row in zip(k.models, d["models"]):
            if spec.retired_interface:
                continue
            if model_modality(spec, k) == "text" and not text_callable(k.provider, spec.protocol):
                row["text_unsupported"] = True  # 只在不能调用时出现：前端据此判断，不另抄协议表
            if detect.agent_tools_unverified(k, spec):
                row["agent_unverified"] = True  # 只在不进 Agent 时出现：表单据此提示，判据只在 detect 一处
            if generation_pricing.has_no_synced_price(k, spec):
                row["unpriced"] = True  # 只在未定价时出现：供应商页据此显示「单价」框
            elif generation_pricing.is_price_approximate(k, spec):
                row["price_approximate"] = True  # 参考估算价：前端带 ≈ 展示，明确后可由同步价或手动单价覆盖
        d["access_key"] = ("••••••••" if k.access_key else "") if k.provider == "workbuddy" else _mask(k.access_key)
        d["secret_key"] = None
        d.pop("billing_access_key", None)
        d.pop("billing_secret_key", None)
        if k.billing_access_key and k.billing_secret_key:
            from character_workflow.lib.volcengine_billing import access_key_hint

            d["billing_access_key_hint"] = access_key_hint(k.billing_access_key)
        d["is_default"] = (k.alias == db.default_alias)
        out.append(d)
    return out


def keys_for_turn_start() -> list[dict]:
    db = read_keys_db()
    return [
        {
            "alias": k.alias,
            "provider": k.provider,
            "capabilities": k.capabilities,
            "models": [m.model_dump() for m in k.active_models],
            "notes": k.notes,
            "is_default": k.alias == db.default_alias,
        }
        for k in db.keys if k.enabled
    ]


def _mask(s: str | None) -> str | None:
    if not s:
        return None
    if len(s) <= 6:
        return "***"
    return f"{s[:3]}...{s[-3:]}"


def read_jimeng_credentials() -> JimengCredentials | None:
    creds = read_keys_db().jimeng
    return creds if creds and creds.access_key_id and creds.secret_access_key else None


def set_jimeng_credentials(creds: JimengCredentials | None) -> None:
    """整份替换即梦密钥；None = 移除。供应商列表与其余配置原样保留。"""
    with keys_lock():
        db = read_keys_db()
        db.jimeng = creds
        write_keys_db(db)


def set_key_billing_credentials(
    alias: str, access_key_id: str | None, secret_access_key: str | None,
) -> str | None:
    """为火山引擎供应商设置或清空费用中心只读 IAM 密钥，返回脱敏提示串。"""
    from character_workflow.lib import provider_balance
    from character_workflow.lib.volcengine_billing import access_key_hint

    ak = (access_key_id or "").strip() or None
    sk = (secret_access_key or "").strip() or None
    if bool(ak) != bool(sk):
        raise ValueError("Access Key ID 与 Secret Access Key 需成对填写")
    with keys_lock():
        db = read_keys_db()
        target = next((k for k in db.keys if k.alias == alias), None)
        if target is None:
            raise NoSuchAliasError(f"找不到别名「{alias}」的密钥")
        if target.provider != "seedream":
            raise ValueError("仅火山引擎供应商支持绑定费用中心余额密钥")
        target.billing_access_key = ak
        target.billing_secret_key = sk
        write_keys_db(db)
    with provider_balance._lock:
        provider_balance._cache.clear()
    return access_key_hint(ak) if ak and sk else None
