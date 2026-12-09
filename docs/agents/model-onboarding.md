# 模型与生成参数接入判断清单

> 前后端 Schema 同步、AUTO 尺寸白名单、编辑模型正则、图像扩展名白名单与草稿/网关白名单已由 `tests/test_architecture_guards.py` 自动守卫；本文保留自动化检查无法覆盖的语义判断。

## 关键判断规则

1. **能力按模型族判断，绝不按 provider 判断**：聚合商（如 OpenAI-HK、Tuzi）的 `provider` 常为 `custom` 或 `openai`，同一密钥下混挂 GPT Image / Nano Banana / Seedream 多个族。新增能力须在 `callers/openai_image.py` 写 `supports_<能力>(model, ...)` 并在前端 `web/src/lib/imageControlCaps.ts` 保持同一判据（注意前端 `normalizedModelId` 不把 `.` 归一为 `-`，需显式 `.replace(/\./g, '-')`）。
2. **协议级限制优先于模型能力**：OpenRouter 仅透传其 `supported_parameters` 中声明的参数，协议不支持的参数一律不在 OpenRouter 通道暴露或下发。
3. **新增生成参数的完整链路**：
   - `schemas.py::JobParams` + `web/src/schema/jobs.ts`（含写边界合法值校验与旧数据读盘兼容）。
   - `CANVAS_DRAFT_PARAM_FIELDS`（画布草稿白名单）+ `gateway_tasks._IMAGE_PARAMS` / `ALLOWED_PARAMS_BY_KIND`（局域网网关透传白名单）。
   - `callers/*.py` 请求体组装：仅对支持的模型与协议显式发送，不支持的模型/协议不发且不静默出错。
   - **切模型参数清理**：在 `canvas_runs._normalized_image_preference_params`、`web/src/lib/imageSizeMode.ts`（`normalizeImageSizeParams`）及复用/草稿链路中，切换到不支持该参数的模型时必须清除残留字段。
   - Studio 与 Canvas 控件与回显保持一致，切到旧模型/不支持模型时控件消失。
4. **探针与计费**：免费探针只发缺必填参数的请求；真实计费测试前先获用户确认。
