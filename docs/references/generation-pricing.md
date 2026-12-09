# 生成价格清单维护

Google 官方 Interactions 按标准档输出估价，图片按型号、分辨率与张数（Nano Banana 3：1K `$0.0336`、2K `$0.0504`、4K `$0.113`、8K `$0.3402`，Paid Tier only），Omni 1.2 按分辨率与输出秒数。估价使用共享美元汇率，不含输入、思考或工具调用费用。[Google 官方价目表](https://aistudio.google.com/docs/pricing)

- 2026-12-09 实测 OpenRouter `google/gemini-nano-banana-3`（1K、1:1、1 张）：耗时 `10.01s`，实付 `$0.0393525`（约 ¥0.28），产出 `1024×1024` JPEG（`538,155` 字节）。Google 直连与 EvoLink 暂未实图计费验证（本机 Google Key 为 Free Tier，直连接口返回 429）。

## 火山方舟 Seed Audio 1.5（2026-12-04，待计费实测）

来源：[方舟模型价格 · 音频生成模型](https://ark.volcengine.com/region:cn-beijing/docs/model-pricing.md)。`doubao-seed-audio-1-5`（含六位日期后缀）在官方入口按分钟计费：无视频生成 ¥1.00、有视频参考生成 ¥6.00、视频翻配 ¥4.00、音频分轨 ¥0.35。实付按 `单价 × usage.duration_ms / 60000`；分轨返回的是所有音轨合计毫秒数，不再乘音轨数。倍速不影响计费时长。提交前没有总价；不把菜单的每分钟单价当作任务总价，不套用于第三方主机。

静态渠道的单价维护在 [generation_prices.json](../../src/character_workflow/data/generation_prices.json)。
Tuzi、OpenAI-HK 与 TokenDance 使用本机同步快照；Tuzi 和 OpenAI-HK 仅在服务端估价。

## 价格表索引

| 渠道 | 表项 | 单位 |
|---|---|---|
| OpenAI-HK | `.runtime/prices/openai-hk.json` | 图片元 / 次，目前仅核实单张；文本按 token 倍率换算积分 |
| EvoLink Midjourney V8.2 | `EVOLINK_MIDJOURNEY_USD_PER_REQUEST` | 美元 / 请求，最多四张结果仍只计一次 |
| Tuzi | `.runtime/prices/tuzi.json` | 公开表达式或固定请求价，经人民币系数换算 |
| TokenDance（全部模型） | 不入价格表，见下方「TokenDance 实时同步」 | 按其接口：元 / 张、元 / 百万输出 token、元 / 秒 |
| 火山 Ark Seedream | `ARK_SEEDREAM_YUAN_PER_IMAGE` | 元 / 张；`[[像素上限, 单价], ...]` 按输出总像素分档（5.5：≤2.61M 0.13、≤4.63M 0.23；5.0 Pro：0.30 / 0.60；2026-11-13 Ark 价格页），参考图附加费不计入预计 |
| 火山 Ark Seedance | `ARK_SEEDANCE_YUAN_PER_MILLION_TOKENS` | 元 / 百万输出 token |
| 即梦 AI 智能超清 | `JIMENG_SMART_UPSCALE_YUAN_PER_IMAGE` | 元 / 张，0.4；4K / 8K 同价，按调用次数、成功才扣费（2026-12-01 [即梦计费说明](https://docs.volcengine.com/docs/jimeng-ai/jimeng-ai-image-generation-billing-instructions)）；只匹配 `visual.volcengineapi.com` 入口；免费试用每个账号 200 次、并发 1（2026-12-01 飙哥账号所见），试用期内实际不扣费；账单实测待补 |
| 阿里 DashScope HappyHorse | `HAPPYHORSE_1_0_YUAN_PER_SECOND`、`HAPPYHORSE_1_1_YUAN_PER_SECOND` | 元 / 秒 |

## TokenDance 实时同步：2026-10-25 起

TokenDance 的价格不进 `generation_prices.json`。viewer-server 启动时（之后每 6 小时）对 keys 里配置的
TokenDance 模型请求公开接口 `GET https://tokendance.space/portal/api/models/{slug}`（`a:b` 变体按冒号前的 slug 查），
把返回的 `pricing` 存成 `<data_root>/.runtime/prices/tokendance.json`；单个模型拉取失败保留旧价格。
前端经 `GET /api/pricing/tokendance` 读同一份快照，服务端估价（`generation_pricing._tokendance`）与界面估价
（`generationCost.ts`）解析规则相同：

- 图片：`*generated_images` / `*:images` 项按张计价；带 `range` 的按输出千像素分段，不知道输出尺寸且各档不同价时不估。
  输入图片的附加费（如 seedream-5.0-pro 每张参考图 0.02）不计入预计。
- 视频：`skus` 按 `resolution`（`*` 为通配，指定分辨率优先）、`has_video`（有参考视频为 true）与
  `feature`（可灵：`silent` / `sound` 按是否生成音频，`video_reference` 按有参考视频）匹配，带指定值的档优先；
  `*:video_input_seconds`（可灵输入视频计费）与 `motion-control` 项不是生成单价，跳过。带参考视频而模型有输入视频计费项时
  拿不到输入时长，不估。`unit=seconds` 按时长，`unit=millionTokens` 按 `时长 × 宽 × 高 × 24 / 1024` 输出 token，宽高沿用方舟 Seedance 尺寸表。
- 语音：`*:characters` 项（`unit=kCharacters`，同步接口；`_ws` 流式与 `voice_clone` 不算）按「元 / 千字」。预估用朗读文本字数；
  MiniMax 实付按响应 `extra_info.usage_characters`，豆包实付按结束帧 `usage.text_words`（转发方不回时按预估）。2026-11-14 公开价：
  `minimax-speech-2.8-turbo` 0.16、`seed-tts-2.0` 0.24。中文是否按每字 2 个计费字符，待实测账单核对。
- 音乐：`*:song:songs` 项（`unit=songs`）按首。预估按请求首数，实付按成功下载的首数。2026-11-14 公开价：`yc-song-4.0` / `yc-song-3.5` 0.22 元 / 首。
- 接口不标币种；不含视频的 Seedance 档与火山方舟官方价一致，按人民币处理。
- 没有快照的模型返回 null（未计价）。任务的预计在执行前冻结，快照之后变化不影响历史。
- 图层拆分（seedream-5.0-pro，`layer_decomposition`）拆前不知道层数，不做预估；完成时按厂商回传的 `usage` 与每层 `size` 结算写入 `actual_cost_cny`：每层按自身输出千像素选档计一张生成图，另加 `input_images` × 输入图单价（`generation_pricing.layer_decomposition_cost_cny`）。2026-10-25 按此规则回填了此前 7 次成功拆分（合计 ¥24.44）。

## EvoLink Midjourney V8.2：2026-10-15 核实

来源为 EvoLink [Midjourney V8.2 模型页](https://evolink.ai/zh/midjourney-v8-2)。
本次仅接入 `mj-v8.2`：普通生成固定 Fast / Standard，外图局部编辑由
`params.image_edit` 切换到 `mj-v8.2-upload-paint`，固定 Fast。具体美元金额维护于价格表，
对应 5.4 / 8.1 credits；两条路由都按请求计费，一次最多四张，`n` 不参与费用倍乘。

估价仅匹配 EvoLink 官方 API 地址及精确模型，沿用现有 USD × 7 的人民币展示规则，
该换算仅为估算。EvoLink 不使用 Tuzi `billing_group`。其他 EvoLink 型号、HD、Draft
及尚未接入的派生操作不在本次价格承诺内。实际费用和历史快照仍遵循下文规则。

## Tuzi 实时同步：2026-10-25 起

服务启动及每6小时请求 [公开价格接口](https://api.tu-zi.com/api/pricing) 与
[状态接口](https://api.tu-zi.com/api/status)。仅保留已配置的Tuzi分组、模型及caller转换后的实际请求模型，
写入 `.runtime/prices/tuzi.json`。任一接口失败或人民币系数无效时保留旧快照。
快照记下这次覆盖的分组与模型（`configured`）；保存 Tuzi 供应商（加模型、改计费分组）后在后台补拉，
job runner 冻结预计费用前发现快照没覆盖也当场补拉一次，失败后 5 分钟内不再等外网。

按实际请求模型查分组表达式，计算后乘 `usd_exchange_rate`；无表达式时仅接受
`quota_type=0` 且 `model_price>0`，按 `model_price × group_ratio × usd_exchange_rate` 计算。
固定价按方案以一次请求计，不额外乘 n；表达式中的 `output_image_count` 使用请求 n，
`input_image_count` 使用参考图数量。不估计重试、补图与动态拆层的额外费用。
例外：Nano Banana 系列（实际请求 Gemini 3 Pro 等）一次只回 1 张，caller 按张补请求；Tuzi 账单（2026-10-25 只读核对 44 条）显示每次 generations 请求按表达式扣 1 次、`quantity=1`、与张数无关，因此表达式不含 `output_image_count` 时按 n 次请求计。GPT Image 2 一次请求能否回多张未核实，仍按一次请求计。
请求参数沿用caller的质量及型号转换；局部修改与扩图通过 `POST /api/pricing/estimate` 获取费用。
创作台的Tuzi前端估价返回null，由runner执行前冻结，历史费用不重算。

解释器使用分词器和递归下降解析，只执行核实过的函数和运算。上游
[源码](https://github.com/QuantumNous/new-api/blob/9823ebc7ea4ac7102d5d8478d395c7d7eaf6c285/pkg/billingexpr/run.go)
核实了tier、param、has及时间函数；时区由表达式参数指定，周日为0。
Tuzi扩展已由[官方定价计算器源码](https://api.tu-zi.com/assets/index-DMNydVyD.js)
（2026-10-25，tF / nF / sF）核实并接入：

- `imagePixels`：1K / 2K / 4K 分别为 1024² / 2048² / 4096²；尺寸用 X、*、× 分隔，
  两边按 Number 转为正整数后相乘；缺失、AUTO、非法尺寸返回0。
- `imageSizeTier`：同样识别三档名称；尺寸两边按 parseInt 读取，最长边达到
  1024 / 2048 / 3840 分别为1K / 2K / 4K，否则default。
- upper / lower 对缺失值返回空串，对字符串先去首尾空格；非法时区不估价。

现有样本108种尺寸输入与官方纯函数逐项一致；仅在本地对照官方纯函数，未发起生成。
未知变量、未核实参数、缺失快照或不支持协议同样不估价。

2026-10-25 对账结论（公开样本，不发起收费生成）：

- `nano-banana-pro` 实际发出 `gemini-3-pro-image-preview`，样本1K公式为0.142×0.7=0.0994；
  别名公式的0.1197不适用于该请求；现已按实际请求公式估价。
- GPT Image 2样本2K上界为3,686,400像素，旧文档为4,194,304；2048²按样本公式推算由0.12变0.21。
  图片函数核实后采用该公开公式。
- `mj_imagine`为0.5×0.7=0.35；`mj_fast_imagine`为0.215×0.7=0.1505。
  只读 `/api/log/token` 查到56条已有成功扣费：日志型号仍为 `mj_imagine`，
  `billing_detail.mode=mj_per_call`，每请求USD 0.215（展示系数0.7后为¥0.1505）。
  公开文档与任务查询未提供请求模式到计费SKU的确定映射，不能把历史单价当作当前通用价。
  MJ继续未计价，待官方确认默认模式及Fast / Relax / Turbo映射后接入；生成路由不变。
- 共享用例179组、近30天77条任务去重41组，合计220组逐条对账记录在本地任务日志。
  额外差异按用户裁决记录，已知公式采用公开快照，未核实表达式保留未计价。

- 2026-11-05 实测 `gpt-image-2.6-1k`（default 分组）：AUTO/低 一张 ¥0.02，耗时 27–51s；GIF 走 chat/completions 同价。同日 `gpt-image-2.6` / `-flare` / `-sunburst` / `-vip` 仍「价格尚未由管理员配置」。
- 2026-11-13 分组倍率（`/api/log/token` 账单核对）：`group_model_pricing.<分组>.pricing_source` 为
  `group_override` 时表达式结果即最终美元额；为 `global_fallback` 时还要乘 `effective_group` 指向分组的
  `group_ratio`。同步时按（分组, 模型）记入 `expr_multiplier`，估价乘上。证据：default 分组下两者都生效
  「官方优惠」（×7）——`doubao-seedream-5-5-261028` 1600² 表达式 $0.01857、实扣 $0.13（¥0.091，官方价 7 折）；
  `doubao-seedream-5-0-pro-260628` 1600² 表达式 $0.4286、实扣 $3.0（¥2.1，官方价 0.30 的 7 倍），
  旧估价漏乘倍率显示 ¥0.3。

## OpenAI-HK 实时同步：2026-10-25 起

服务启动及每6小时 GET [官网价格接口](https://www.openai-hk.com/ccapi/pricing)，仅保留已配置模型，
原子写入 `.runtime/prices/openai-hk.json`；失败保留旧快照。接口固定使用www域名，不从生成base_url推导。
HK caller保留模型ID，仅传递支持的quality与归一化尺寸，未把Nano Banana 2质量映射为另一个型号。

官网前端按次 `quota_type=1` 展示 `model_price×10000` 积分；[积分说明](https://openai-hk.com/docs/price.html)
为1元=10000积分。2026-10-25用户提供的已有账单支持以下裁决：

- default单张：`gpt-image-2`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst`、`gpt-image-2.6-flare`、
  `gpt-image-2.6-sunburst`、`nano-banana`、`nano-banana-hd` 读取精确型号的 `model_price`，不乘分组倍率7
  （2.6 两款 2026-11-05 登记时 HK 还未配价，同步到价格快照后即生效）。
- GPT Image 2的269条记录均800积分；Flare的41条中40条800、1条2400；Sunburst的176条中
  174条800、1条2400、1条3200；Nano Banana六条2000，HD一条3200。
- 9月9日Flare/Sunburst单张2400积分的历史记录真实存在，之后对应本机单张任务已扣800积分；
  新估价采用当前公开价（样本0.08），不重算历史。Sunburst的3200积分记录缺少数量，原因未查明。
- Nano Banana 2的质量分档、所有多张请求和其他型号/分组暂未核实，返回null；按token的
  `quota_type=0`、缺失快照或价格无效同样返回null。不得据名称推测别名或费率。

局部修改/扩图复用 `POST /api/pricing/estimate`；创作台前端返回null，由runner执行前冻结费用。
本次仅用已有账单与本地估价核对，无真实生成。完整对账留在本地 `.scratch/openai-hk-pricing/`。

## 文本按 token：2026-11-18 起

只用于局域网网关的文本 / Agent 转发与主机本机的结构化文本调用（分镜解析）。按实际服务的成员 KEY 计价，入口 `generation_pricing.estimate_text_cost_cny(..., key=)`。
2026-11-18 每家两次 `max_tokens=16` 的付费小测（共约 0.003 元），用密钥读回逐条账单核对；记录在本地 `.scratch/team-reliability/PAID-TEXT-PRICING.md`。

- **Tuzi**：`quota = (输入 − 缓存命中 + 缓存命中 × cache_ratio + 输出 × completion_ratio) × model_ratio`，取整；500000 quota = 1 美元，再乘 `usd_exchange_rate`。
  倍率取 `group_model_pricing[分组]` 的 `model_ratio` / `model_completion_ratio` / `model_cache_ratio`，补全倍率缺失时用模型行的 `completion_ratio`（账单：gpt-4.1-nano 用了 4）。
  同步时存入快照 `text_ratio`。按 token 计费的模型 `quota_type` 也是 1，判断依据是分组表里有 `model_ratio` 且没有表达式。
  核对过的情形（用户分组倍率都为 1）：`group_override` / `global_fallback` 无生效分组倍率、无模型乘数（claude-sonnet-5-5 1093 quota、gpt-4.1-nano 31 quota，11-18）；`global_fallback` 带生效分组时乘生效分组倍率（deepseek-v4-flash「官方优惠」×7，16 quota，11-30）；`group_multiplier` 带模型乘数时乘模型乘数（deepseek-chat ×5，593 quota，11-30）。账单日志把这个倍率记作 `group_ratio`。生效分组倍率与模型乘数同时出现、非 1 的用户分组倍率、表达式计价的文本模型先未计价。缓存折扣没有实测。
- **TokenDance**：公开接口 `pricing.items` 中 `openai:chat-completions:input_tokens` / `completion_tokens` / `cached_tokens` 的 `millionTokens` 单价（元），按本次 prompt 千 token 数选档（下界含、上界不含）。
  账单两条：53/37 token 记 82 微元（计算 82.5，取整方式未确认）、1149/38 记 413 微元。推理模型的输出 token 不受 `max_tokens` 约束（seed-2.0-lite 限 16 实出 37）。
- **OpenAI-HK**（2026-11-19 起）：`积分 = ⌈(输入 + 输出 × completion_ratio) × model_ratio × 2 × 分组倍率 ÷ 1e6 × 10000⌉`，积分 ÷ 10000 为元（倍率 1 = 每百万 token 2 元）。
  倍率全部取同步快照：模型行的 `model_ratio` / `completion_ratio`、`group_ratio.default`（当前 7）；任一缺失即未计价。只对 default 分组、`quota_type=0` 且 `enable_groups` 含 default 的模型计价，其余未计价。
  密钥读不到账单，核对用的是控制台的三条 gpt-4.1-nano default 账单（倍率 0.05 / 补全 2 / 分组 7）：14/1 token 计算 0.112 记 1 积分、18015/1 计算 126.119 记 127、22/1500 计算 21.154 记 22。三条都说明乘了分组倍率 7、不足整积分向上取整。
  未核实：
  - 缓存命中折扣：价格表只有 `create_cache_ratio`，没有读缓存倍率；现在缓存命中按全价算，可能偏高。核对办法：同一段 1024 token 以上的前缀连发两次，控制台看第二次积分是否低于全价计算值，响应 `usage.prompt_tokens_details.cached_tokens` 记命中数。
  - 只核对过 gpt-4.1-nano 一个模型；其他模型沿用同一公式，未逐个核对。
  - 其他分组（倍率不是 7 的）没有账单，一律未计价。
- **OpenRouter**：用响应 `usage.cost`（美元 × `USD_TO_CNY`）作为上游实付，不查价格表。
- 其他渠道：只认打包价格表 `text_yuan_per_million_tokens` 的精确模型 ID（当前为空）。

## 下次调价

OpenAI-HK上述已核实型号的单价、Tuzi已支持规则内的单价、系数与阈值调整会在下次同步生效，无须发版；新增函数或请求模式
需要先核实并更新解释器。同步失败保留旧快照。以下手工步骤仅适用于静态价格渠道。

1. 核对渠道、分组、模型、档位和单位；同一模型的别名共用单价，不重复填数。
2. 只在 `generation_prices.json` 改对应数字，并在本文更新日期与来源说明。前后端共同读取此文件；两端估价公式由共享用例校验。
3. 更新已有 `generationCost.test.ts` 中对应价格断言。新增计费维度或模型路由时，才需改计算逻辑。
4. 清理并重建前端（`make build`），暂存预期的 `web/dist`，跑 `generationCost.test.ts` 与后端估价用例；发布后刷新页面。

调价仅影响新提交的 `params.estimated_cost_cny`。历史只读取提交时快照；有
`actual_cost_cny` 时优先实际扣费，不因现价更新重算。OpenRouter 使用响应里的实际费用，
不维护推测单价。完整费用语义见 [provider-config.md](provider-config.md#已核实媒体价目)。

### xAI 官方直连

Grok Imagine Image 每张 0.02 美元，Image 2.0 每张 0.04 美元。编辑一张图同时计入输入和输出，Image 2.0 编辑一次估价 0.08 美元。视频按秒计，Video 1.5 为 0.08 美元，1.5 Lite 为 0.02 美元，旧版 Video 为 0.05 美元。界面按共享美元汇率换算成人民币。以上为契约估价，实际账单和耗时由管理会话实测。[官方模型定价](https://docs.grok.com/developers/models)

MiniMax H3 官方图片、视频及 Speech 2.8 当前均显示未计价。官方直连尚无本批核对的价目与账单。TokenDance 的语音快照仅适用于该中转渠道。

### Agnes AI

Agnes 官方直连的 Flash 图片和视频按 Angel User 试用价 0 估算。视频 Flash 的公开标价为每秒 0.025 美元。目录中的标准版按实际收费估算，每秒 720P 为 0.025 美元、1080P 与 1K 为 0.040 美元、2K 为 0.055 美元。试用仅适用于默认账户，Agent Plan 以标价折算积分。价格来源见 [图片](https://wiki.agnes-ai.com/en/docs/agnes-image-25-flash.md) 和 [视频](https://wiki.agnes-ai.com/en/docs/agnes-video-25-flash.md)。

ModelScope 两站显示「免费额度」。额度与并发限制随模型和账号变化，超额可能按次消耗魔粒，人民币估价留空。详见[额度说明](https://www.modelscope.cn/docs/model-service/API-Inference/limits.md)。
