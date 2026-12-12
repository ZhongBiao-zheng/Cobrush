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

## 新增供应商必检清单（余额查询 + 计价接入）

> 本节对应 `tests/test_architecture_guards.py::test_executable_provider_presets_audited_for_balance_and_pricing` CI 硬门禁：每次在 `web/src/pages/settings/providerPresets.ts` 新增可执行供应商（`executable !== false`）时，必须同步完成以下两项核查，并在 `src/character_workflow/lib/provider_balance.py::PROVIDER_BILLING_AUDIT` 登记结论。

1. **余额查询接入**：
   - 先核查官方文档与免费接口，凡上游提供只读余额 / 积分查询 API（API Key、OAuth 或独立计费密钥）的，须在 `src/character_workflow/lib/provider_balance.py` 接入探针、避免向未识别站点泄露密钥，并在 `tests/test_provider_balance.py` 补充本地假上游单测。
   - 若上游确实未对推理 Key 开放余额接口，须在 `PROVIDER_BILLING_AUDIT` 明确标注 `upstream_unsupported` 及核查原因。
2. **模型计价接入（消灭「未计价」）**：
   - 优先接入上游公开价目 API 做本机快照同步（后台定时同步 + 保存供应商时补拉 + 任务冻结前 `sync_if_stale`，同时在 `server_app.py`、`routes.py`、`job_runner.py`、`tests/conftest.py`、`tests/test_unlocked_reads.py`、`tests/test_loop_watch.py` 注册）。
   - 官方直连且上游无公开价目 JSON 时，把已核实的官方单价写入 `src/character_workflow/data/generation_prices.json` 并按域名严格隔离（绝不把官方直连价套用到第三方中转站，绝不虚构未核实单价）。
   - 若某模型按输出 token 浮动计费或暂缺上游精确价目明细、但存在可靠参考基准（如官方公开单价或上游 `model_price`），可启用带 `≈` 标记的参考估算价（`is_price_approximate` / `VideoRate.approximate`），支持用户手动填写单价立即覆盖，并在 caller 终态由上游 `usage.cost` 回写实付，或在上游上线精确价目后自动切换为精确同步价并去掉 `≈`。
