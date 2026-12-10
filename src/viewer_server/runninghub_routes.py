"""Local-only RunningHub provider management."""
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, SecretStr

from character_workflow.lib import keys
from character_workflow.lib.comfyui_schema import WorkflowInput

router = APIRouter(prefix="/api/runninghub")


class Connection(BaseModel):
    site: Literal["global", "cn"]
    member_key: SecretStr = SecretStr("")
    enterprise_key: SecretStr = SecretStr("")


@router.post("/connections", status_code=201)
def connect(body: Connection):
    member = body.member_key.get_secret_value().strip()
    enterprise = body.enterprise_key.get_secret_value().strip()
    if not (member or enterprise) or (body.site == "cn" and enterprise):
        raise HTTPException(422, "请填写当前站点支持的 API Key")
    from character_workflow.lib import runninghub_workflows as hub

    site = hub.SITES[body.site]
    aliases = []
    with keys.keys_lock():
        db = keys.read_keys_db()
        taken = {k.alias for k in db.keys}
        for token, label, url in ((member, "工作流", site), (enterprise, "模型", hub.LLM_BASE)):
            if not token:
                continue
            prefix = "runninghub-" + body.site + ("-workflows" if label == "工作流" else "-llm")
            alias = prefix
            index = 1
            while alias in taken:
                index += 1
                alias = f"{prefix}-{index}"
            taken.add(alias)
            name = "RunningHub " + ("国内站 " if body.site == "cn" else "") + label
            db.keys.append(keys.KeySpec(
                alias=alias, provider="custom", access_key=token, base_url=url,
                display_name=name + (f" {index}" if index > 1 else ""),
                homepage_url=site, api_key_url=site + "/enterprise-api/consumerApi",
                modalities=["llm"] if label == "模型" else ["image", "video"],
                text_protocol="openai-chat" if label == "模型" else None,
                capabilities=["portrait", "promo", "turnaround"],
                created_at=datetime.now(timezone.utc).isoformat(),
            ))
            aliases.append(alias)
        keys.write_keys_db(db)
    return {"aliases": aliases}


class Inspect(BaseModel):
    kind: Literal["workflow", "app"]
    id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,100}$")
    sample: list | dict | None = None


class Save(Inspect):
    name: str = Field(min_length=1, max_length=160)
    modality: Literal["image", "video"]
    graph: dict
    inputs: list[WorkflowInput] = Field(max_length=100)


@router.post("/{alias}/inspect")
def inspect(alias: str, body: Inspect):
    from requests import RequestException
    from character_workflow.lib import runninghub_workflows as hub

    try:
        return hub.inspect(alias, body.kind, body.id, body.sample)
    except RequestException as error:
        raise HTTPException(502, "无法读取 RunningHub 工作流") from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.post("/{alias}/models")
def save(alias: str, body: Save):
    from character_workflow.lib import runninghub_workflows as hub

    if not body.name.strip():
        raise HTTPException(422, "请填写名称")
    try:
        return hub.save(alias, body)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
