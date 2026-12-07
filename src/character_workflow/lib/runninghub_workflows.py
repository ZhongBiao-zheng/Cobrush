"""RunningHub member workflows and apps share the local ComfyUI input declaration."""
import json
import re

import requests

from character_workflow.lib import comfyui_workflows as workflows, keys

SITES = {"global": "https://www.runninghub.ai", "cn": "https://www.runninghub.cn"}
LLM_BASE = "https://llm.runninghub.ai/v1"
ERRORS = {
    "416": "余额不足，请在 RunningHub 充值", "812": "余额不足，请在 RunningHub 充值",
    "421": "并发已满，请等待其他任务结束", "801": "请使用 RunningHub 会员 API Key",
    "802": "会员 API Key 无效，请在供应商设置里更新", "803": "节点信息不匹配，请重新导入",
    "810": "请先在 RunningHub 网页上保存并手动运行一次这个工作流",
    "1501": "内容审核未通过，请调整提示词或参考素材",
}


def member(key):
    if (not key or key.provider != "custom" or not key.access_key
            or (key.base_url or "").rstrip("/") not in SITES.values()):
        raise ValueError("请选择 RunningHub 工作流供应商并填写会员 API Key")
    return key


def check_response(body, accepted=()):
    if not isinstance(body, dict):
        raise ValueError("RunningHub 响应格式无效")
    code = str(body.get("code", ""))
    if code not in {"0", "200", *accepted}:
        raise ValueError(ERRORS.get(code, f"RunningHub 请求失败（{code or '缺少状态码'}）"))


def inspect(alias, kind, identifier, sample):
    key = member(keys.find_by_alias(alias))
    if kind == "workflow":
        response = requests.post(key.base_url.rstrip("/") + "/api/openapi/getJsonApiFormat",
                                 json={"apiKey": key.access_key, "workflowId": identifier},
                                 timeout=(5, 30), allow_redirects=False)
        response.raise_for_status()
        body = response.json()
        check_response(body)
        prompt = (body.get("data") or {}).get("prompt")
        if not isinstance(prompt, str):
            raise ValueError("RunningHub 未返回工作流 JSON")
        graph = json.loads(prompt)
        if not isinstance(graph, dict):
            raise ValueError("工作流 JSON 应为对象")
    else:
        graph = app_graph(sample)
    return {**workflows.inspect_candidates(graph, {}, []), "graph": graph}


def app_graph(sample):
    rows = sample.get("nodeInfoList") if isinstance(sample, dict) else sample
    if not isinstance(rows, list) or len(rows) > 100:
        raise ValueError("请粘贴应用详情页的 nodeInfoList 数组")
    if not rows:
        return {"app": {"class_type": "AppInput", "inputs": {}}}
    graph = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("应用输入应包含 nodeId、fieldName 和 fieldValue")
        node, field, value = row.get("nodeId"), row.get("fieldName"), row.get("fieldValue")
        if (type(node) not in {str, int} or not str(node).strip() or not isinstance(field, str)
                or not field.strip() or not isinstance(value, (str, int, float, bool))):
            raise ValueError("无效的应用输入，请检查节点 ID、字段名和值")
        item = graph.setdefault(str(node), {"class_type": "AppInput", "inputs": {}})
        if field in item["inputs"]:
            raise ValueError("应用样例含重复输入")
        item["inputs"][field] = value
        if field == "image":
            item["class_type"] = "LoadImage"
        if field.casefold() == "prompt":
            item["_meta"] = {"title": "in:prompt"}
    return graph


def model_id(kind, identifier):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", identifier):
        raise ValueError("RunningHub ID 格式无效")
    return "runninghub-" + ("wf-" if kind == "workflow" else "app-") + identifier


def save(alias, body):
    workflows.validate_graph(body.graph)
    workflows.validate_input_mappings(body.graph, body.inputs)
    identifier = model_id(body.kind, body.id)
    spec = keys.ModelSpec(id=identifier, name=body.name.strip(), modality=body.modality,
                          protocol="runninghub-" + body.kind, workflow_inputs=body.inputs,
                          input_modalities=["text"] + (["image"] if any(
                              item.type in {"image", "mask"} for item in body.inputs) else []))
    with keys.keys_lock():
        db = keys.read_keys_db()
        key = member(next((k for k in db.keys if k.alias == alias), None))
        key.models = [m for m in key.models if m.id != identifier] + [spec]
        keys.write_keys_db(db)
    return spec
