# API Key / 厂商配置参考

Google Gemini 官方预置的图片（含 Nano Banana 3 `gemini-nano-banana-3`，支持 1K/2K/4K/8K、透明背景、思考等级与 Hard Mask 局部编辑）与 Omni 视频共用 `/v1beta/interactions`。首尾帧按首图、尾图、提示词顺序发送，时长 3–10 秒。普通参考图最多 6 张，时长 3–15 秒。请求超时后查看尝试记录，自动重发可能重复计费。[Omni 文档](https://aistudio.google.com/docs/omni)

> 配置 key、设计出图/出视频参数、排错时只看这份。汇总自官方文档与实测，2026-06-11 起持续更新（最近一次 2026-09-09）。
> Skill 按任务挑模型、按模型族写提示词 → [model-routing.md](model-routing.md)。

## Ollama

在「设置 → 供应商 → 添加供应商」选择 Ollama，默认地址为 `http://127.0.0.1:11434/v1`。局域网部署可改填服务器地址。验证并添加会读取当地已安装的模型及识图能力；在供应商详情中同步模型可以刷新目录。对话使用 OpenAI Chat Completions，本地调用按零元计入花费。

## WorkBuddy（Key / Token）

在 WorkBuddy 账户的「API 管理」签发密钥，然后在「设置 → 供应商 → 添加供应商 → 订阅」选择 WorkBuddy（Key / Token）。测试连接显示可用模型数。目录随密钥变化，保存连接后可在详情页用「测试连接」刷新。模型支持文本，有明确标记的模型还支持图片输入。相关任务按订阅记账。个人账号授权待接入。

## 配置在哪

- 主配置文件为 `<data_root>/.config/keys.json`（默认 `~/game-atelier/.config/keys.json`），Web 与 Skill 经 `lib/keys.py` 读同一份，`.config/` 始终 gitignore。
- 字段：`alias`（唯一标识）/ `provider`（路由依据）/ `base_url` / `access_key` / `capabilities`（portrait/promo/turnaround）/ `models[]`（`{name, id, modality}`，modality 决定 Studio 图/视频模式可见性）。
- 配置入口：控制台 → 供应商 →「+ 新建供应商」；拉模型列表 `POST /api/keys/models-preview`。
- 手改 JSON 后必验：`PYTHONPATH=src uv run python -c "from character_workflow.lib.keys import read_keys_db; read_keys_db()"`，任何 schema 错都会让 `/api/keys` 500（匿名 `curl` 现在返回 401，不能用来验）。

### models-preview 契约（前后端唯一形状来源）

请求字段为 `{ alias?, provider?, base_url?, access_key?, include_all?, text_protocol? }`。
**安全边界**：传了 `alias` 而不带 `access_key` 时会取出存储的**明文密钥**，所以此时请求体里的
`base_url` 只允许与存储值同 host（换域名要自带密钥）——否则等于让调用方指定「把密钥发到哪」。

响应：`{ models: [{ id, name, modality, category, protocol, input_modalities }], total, excluded }`

| 字段 | 取值 | 含义 |
|---|---|---|
| `category` | `text` / `image` / `video` / `audio` / `unknown` / `excluded` | 分类结果。`excluded` 只在 `include_all: true` 时出现在 `models` 里 |
| `modality` | `text` / `image` / `video` / `audio` / `null` | 四种生成类别给值；`unknown` / `excluded` 为 `null`，由画师在 picker 显式指定（不静默兜底成 image）|
| `protocol` | 见各厂契约 / `null` | 对话=openai-chat·openai-responses·anthropic-messages（ADR-0044）；视频=seedance·kling·klingai·evolink·dashscope·openrouter；图片=ark·openai；语音合成=openai-speech·minimax-t2a（可执行），ark-tts·kling-tts（已识别，本机暂无执行器）|
| `input_modalities` | 数组 | 上游显式声明的 text / image / video / audio 输入，不凭模型名猜能力 |
| `total` / `excluded` | 数字 | 上游去重总数 / 明确不可生成而未返回的条数；「显示全部」可查看被过滤项 |

**默认 `/models` 不一定是全集**：OpenRouter [官方 Models API](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties)
默认 `output_modalities=text`。使用 `?output_modalities=all`，同时省略 offset / limit，
一次取得全量；目录请求失败要报错，不能静默返回缺模态的部分列表。2026-09-09 实测默认
431 条、全量 584 条，纯图片 43、视频 28、speech 18。
根据 [TTS 文档](https://openrouter.ai/docs/guides/overview/multimodal/tts)，输出 `speech`
归为音频并标注 `openai-speech`；普通 `audio` 不等于 TTS，无法确认协议时留作 unknown。
获取目录不代表已适配每个模型的音色与生成参数；上游专属参数仍需各 caller 单独支持。

分类是四级瀑布（`routes.py::_classify_model`）：协议标注判视觉 → 协议**全部**是非视觉动词才判
`excluded` → 读 `architecture.output_modalities`（OpenRouter 的权威字段）→ MJ 族（与运行时
`image_family` 同判据）→ id 关键词（**词边界** 匹配，裸子串会把 `inkling` 判成 kling 视频、`wanx`
判成视频）→ `unknown`。

**MJ 族只留出图入口**：聚合商把 MJ 的任务动作（blend / describe / upscale / variation / video…）和
速度档（fast / relax / turbo）都挂成独立 id。`is_midjourney_entry` 只认族名、版本号与 `imagine`
组成的 id（`mj_imagine`、`mj-v8.2`、`niji-7`）为图片，其余判 `excluded`：速度档由生成参数的
`accountFilter` 决定，动作不能单独生成。2026-11-27 Tuzi 实测 531 → MJ 81 个只剩 `mj_imagine`；
同批补了 grok / kimi / glm / gemma 与 o 系列、MiniMax-M 系列的对话判据，未识别 208 → 63。

**认不出一律 `unknown` 留着，绝不丢**：协议词汇是各厂自造的（实测同一份词元跳动数据里就有
`zai:layout-parsing` / `bocha:web-search` / `unifuncs:web-reader`），词表永远追不完，「认不出就
丢」会让某个网关的模型列表整片消失且用户看不出原因。实测:词元跳动 78 → 排除 61 / 图 2 / 视频 15
（17 个视觉模型逐条核对无误伤）。2026-09-09 OpenRouter 全量 584 → 对话 416 / 图 54 /
视频 28 / 语音 18 / 未识别 4 / 排除 64（转录、向量、重排），「显示全部」仍能查看 584 条。

## 当前已接厂商

| alias | provider | base_url | 已挂模型 | 状态 |
|---|---|---|---|---|
| `seedream` | seedream | `https://ark.cn-beijing.volces.com/api/v3` | doubao-seedream-5-0 / 4-5 | 图生图实测通 |
| `OpenAI-HK` | custom | `https://api.openai-hk.com` | gpt-image-2、nano-banana / -2 / -hd | 实测通；kling caller 已写、模型未挂 key |
| `tokendance` | tokendance | `https://tokendance.space/gateway/v1` | seedream-5.0-lite / -pro（图）、seedance-2.0 系 + happyhorse 系（视频） | 2026-08-13 出图实测通（pro 走 Ark 端点，960² 约 88s）|
| `Tuzi` | custom | `https://api.tu-zi.com` | gpt-image-2、doubao-seedream-4-5、nano-banana-pro / -2 系 | **当前 default_alias** —— Skill 不指定 alias 时默认走这把。图片走通用异步任务：先保存 task ID，再轮询原任务；短暂断网或 viewer-server 重启后可续查，不重发已计费请求 |
| `OpenRouter` | openrouter | `https://openrouter.ai/api/v1` | gpt-image-2、seedream-4.5、gemini-3-pro-image、flux.2-pro（图）+ veo / sora / seedance / kling（视频）| 实测通。见 [openrouter-pricing.md](openrouter-pricing.md)：专用 `/images`（回 b64_json）+ 异步 `/videos` job；models-preview 使用 `output_modalities=all` 获取包含语音的全量目录 |

密钥获取：火山 `console.volcengine.com/ark`、词元跳动 `tokendance.space/keys`、HK `open-hk.com` 控制台。

## 生成模式总览

图像各族统一两种模式：文生图、图生图（带参考图），差异只在参数（见图像三族表）。视频按模型族：

| 模型族 | 文生 | 图生首帧 | 首尾帧 | 全能参考 | 视频编辑/延长 | 音频 |
|---|---|---|---|---|---|---|
| Seedance 2.0 / 2.0-fast / 2.0-mini | ✓ | ✓ | ✓ | ✓ 图1-9 + 视频0-3 + 音频0-3 | ✓（参考素材+提示词表达，无独立端点） | ✓ 音画同生 |
| Seedance 2.5 | ✓ | ✓ | ✓ | ✓ **图1-30 + 视频0-10 + 音频0-10** | ✓ | ✓ 音画同生 |
| Seedance 1.5 pro | ✓ | ✓ | ✓ | — | — | ✓ |
| Seedance 1.0 pro | ✓ | ✓ | ✓ | — | — | — |
| HappyHorse 1.0 | ✓ t2v | ✓ i2v（仅首帧，无尾帧） | — | ✓ r2v 图1-9 | ✓ video-edit 视频1 + 图0-5 | 仅 edit 可保留原声 |
| kling（HK 聚合） | ✓ | ✓ | ✓ | o1 omni | — | 仅 v2-6 |

## 图像契约

### 火山 Ark 直连（provider=seedream）

- `POST {base}/images/generations`，Bearer `ark-…` key，同步返回。
- 发送：`size`（WxH 像素）、`watermark: false`、`output_format: "png"`、n>1 时 `sequential_image_generation: auto`；**不发 quality**（发了可能被拒）。
- 图生图 `image` 字段：URL 或 base64 data-url，单张 str、多张 list，上限 10。
- Seedream 5.5 每次请求只出 1 张：收到 n>1 报 400「supports n=1 only」，也不支持组图。
  所有渠道（火山、Tuzi、词元跳动、OpenRouter）都只发 n=1，多张由补足循环逐张请求
  （`openai_image.single_image_per_request`），提交条数等于张数。

### OpenAI-HK 聚合（provider=custom，base 含 `openai-hk.com`）

- `keys.is_openai_hk()` 强制走同步通道——对 gpt-image 发 `?async=true` 会 404。
- 无参考图 `POST /v1/images/generations`。有参考图**按族分流**：
  - `gpt-image` 族 → `POST /v1/images/edits`（multipart，重复 `image` 文件部件）
  - `nano-banana` 族 → 仍走 `generations`，参考图放 `image` 字段。它是 Gemini 多模态，聚合商对其 `/images/edits` 一律 **403**（openresty 网关层拒未实现路由），别按 gpt-image 那条路设计。
- 单次恒回 1 张，n>1 靠补足循环逐张补发。

### Tuzi 聚合（provider=custom，base host 为 `tu-zi.com` 或其子域）

- 图片生成与编辑统一走通用异步包装：`POST /async/<原 images 路径>` 提交，随后用
  `GET /get-async?id=<task_id>` 查询，终态 `completed` 的 `result` 才按原图片响应解析。
- task ID 必须在第一次查询前写入 Job；轮询网络失败或超时保持 `PENDING`，viewer-server
  启动时与运行期间都会续查原任务。每个 Job 有跨进程执行锁，避免多个恢复线程重复处理。
- 已有 task ID 的恢复流程只消费已登记任务；即使结果张数少于请求数量，也不补发新订单。
  用户明确点击“再次生成”才会创建新 Job，并清除旧 task ID。
- gpt-image：`quality` low/medium/high/auto。`size` 官方约束是「双边 16 倍数、最大边 3840、宽高比 ≤3:1」，但 **HK 只认一张 30 项的固定尺寸表**，表外值会被出成正方形 —— caller 会把任意 WxH **吸附**到表内最近值（先比例最近、再像素最近，见 `openai_image._snap_hk_gpt_image_size`），吸附结果写进 `params.warnings`。所以同一个 `gpt-image-2` 在 HK key 上会被 snap、在 Tuzi key 上原样发送。
- nano-banana：`size` = 比例字符串原样发（`"16:9"`）；`quality` low/medium/high。

### 词元跳动图片（provider=tokendance）

- `GET /gateway/v1/models` 免鉴权，返回 `data[]` 含 `supported_protocols[]`——既是 models-preview 的模态判定依据，**也是图片调用协议的判定依据**。
- **网关按协议挂端点，打错入口报 503 `no_endpoints_available`**（「模型 X 下无可用端点」）。协议标注决定端点：

  | 模型 | supported_protocols | 走哪个端点 |
  |---|---|---|
  | `seedream-5.0-lite` | `ark:` + `openai:image-generations` | `/gateway/v1/images/generations` |
  | `seedream-5.0-pro` | **仅** `ark:image-generations` | `/gateway/ark/v3/images/generations` |

  2026-08-13 实测：全网关 78 个模型里 pro 是唯一「只有 ark 图片协议」的。协议随模型存进 `ModelSpec.protocol`（models-preview 解析），旧 key 由 `keys._backfill_model_protocols` 读时回填；caller 端 `openai_image._effective_image_protocol` 取值，只有 `"ark"` 换 URL。
- **最小像素下限是模型属性，与协议路径无关**（两条路径实测同一下限）：`seedream-5.0-lite` / `doubao-seedream-4-5` 要 3686400，`seedream-5.0-pro` 只要 921600。见 `openai_image._min_pixels_for_seedream`。
- `sequential_image_generation` 只对火山直连与 custom 聚合商下的 seedream 发；**pro 明确拒收它**（400）。
- `watermark` / `output_format` 相反：按**模型族**发，覆盖所有 seedream 路径（含词元跳动）。**省略都不是安全默认** —— Ark 的 `watermark` 默认 true、`output_format` 默认 jpeg。2026-08-14 实证：词元跳动那条路我们从没发过 watermark，产物右下角照样有「AI 生成」；26 张历史产物里 11 张扩展名是 .png 而内容是 JPEG。

### 图像四族参数表

按**模型族**判断，不按 provider——HK 一个 key 下挂多族，同一个模型走直连还是走聚合商能力一样。
族判定：取最后一个 `/` 之后的尾段 → lower() → `_` 归一为 `-` → 子串匹配（覆盖 `openai/gpt-image-2` 这类 slug、`GPT-Image-2` 大小写、`nano_banana_pro` 下划线）。

| 族 | id 子串 | size 语义 | 比例 | 质量 | 分辨率切换 | 参考图上限 | 最小像素 |
|---|---|---|---|---|---|---|---|
| nano-banana | `nano-banana` | 比例字符串 | 1:1 4:3 3:4 16:9 9:16 2:3 3:2 | low/medium/high | 无 | 3（官方建议 ≤2） | — |
| gpt-image | `gpt-image` | 像素 WxH | 八档含 21:9 | 四档含 auto | 无 | 16 | — |
| seedream | `seedream` / `seededit` | 像素 WxH | 八档含 21:9 | 无 | 2K/4K | 10 | pro 921600、其余 3686400 |
| standard | 其余 | 像素 WxH | 八档含 21:9 | 无 | 2K/4K | 4 | — |

**真值源是 `tests/fixtures/capability-matrix.json`** —— Python 与 vitest 各自实现、共同对着它断言。改任一端的判据前先改那张表，两端测试会同时挡住漂移。2026-08-13 之前这四项在前后端各判各的（前端按 provider 判 seedream 尺寸、后端按 provider 判 quality 与参考图上限），后果是大量静默改写：Tuzi 下的 seedream 参考图被砍到 4 张、词元跳动上选的 quality 被后端丢弃。

后端做过的改写（尺寸放大 / HK 档位吸附 / 参考图截断 / 出图张数不足）一律写进 `params.warnings`，由图卡展示——不再静默。

### 已核实媒体价目

单价的唯一维护入口是 [`web/src/lib/generationPrices.ts`](../../web/src/lib/generationPrices.ts)，
各表单位与更新流程见 [价格清单维护](generation-pricing.md)。Tuzi default 香蕉 Pro
已按用户提供的 2026-08-31 公告改为 1K / 2K / 4K 分档；两个 Gemini 名称与工坊展示别名共用单价。
Tuzi default 的 GPT Image 2 自 2026-09-04 起，按最终 `size` 的 11 个精确 1K 尺寸白名单
与总像素数分档：表外 ≤1,048,576 像素为 1K，≤4,194,304 为 2K，再大为 4K，不再按最长边。
界面现有 `quality=low/medium/high/auto` 不参与该分组计价；独立型号 `gpt-image-2-1k`
按固定单价计费，不因 size/quality 改价，厂商会映射为最近比例的 1K 输出。
金额与白名单集中维护在价表，核对来源与尺寸对齐注意事项见 [价格清单维护](generation-pricing.md)。
2026-09-03 公告另列 Tier 5 账号的 1K 优惠；当前 Key 没有账号等级字段，不自动套用该优惠。

OpenAI-HK 按张：GPT Image 2 `¥0.08`、Nano Banana `¥0.20`、Nano Banana HD
`¥0.32`；Nano Banana 2 的 low / medium / high 分别对应基础 / 2K / 4K，单价
`¥0.48 / ¥0.72 / ¥1.00`。

2026-09-09 用户确认：`gpt-image-2.5-sunburst` / `gpt-image-2.5-flare` 均为每张
2400 积分（¥0.24），已按精确型号加入统一价表。费用快照目前接在 Studio 提交链路，画布没有接入
这套估价与费用显示；历史无快照的 Job 不用当前价表回填。

Tuzi 必须在 Key 上显式配置 `billing_group`（Tuzi 预置默认填 `default`，与首启引导「分组选 default」一致）。`default` 分组已核实 GPT Image 2、
Seedream 4.5、Seedream 5.0 Pro、Nano Banana Pro、Nano Banana 2 与 Midjourney；
Midjourney 按任务计费，四张拆分结果只计一次。`绘画` 分组当前只核实 GPT Image 2。
未知分组或未知模型不显示价格。

TokenDance 当前对 Seedream 5.0 Lite / Pro 图片按张计价（`¥0.22 / ¥0.30`），可灵 3.0 / 4.0 系与 HappyHorse 视频按价格快照每秒计价。
Seedance 自动路由尚不能确定实际服务商，保持不计价。

统一计价入口是 `web/src/lib/generationCost.ts`。价格规则必须同时命中真实渠道、模型与参数：
命中后在提交时把总价冻结到 `params.estimated_cost_cny`。OpenRouter 图片成功响应及视频终态
响应的 `usage.cost` 由 job runner 按固定汇率 `$1 = ¥7` 写入 `params.actual_cost_cny`；历史优先
实际费用、其次预计快照。旧记录缺少快照，或模型、档位、聚合渠道没有核实价格时，创作台结果写「未计价」
（2026-11-26 起，之前是留空）。
绝不把官方直连价套到 TokenDance / OpenRouter 等聚合商。

目前纳入的直连图片规则：Ark `doubao-seedream-5-0-260128`
（0.22 元/张）与 `doubao-seedream-4-5-251128`（0.25 元/张）。模型 ID 必须精确命中，
未知后缀或新版本在核价前不展示费用。

## 视频契约 — Seedance（火山 Ark / TokenDance 转发）

契约源 `volcengine.com/docs/82379/1520757`。TokenDance 同构转发，仅换任务 URL。

| 操作 | Ark 直连 | TokenDance 转发 |
|---|---|---|
| 提交 | `POST https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks` | `POST https://tokendance.space/gateway/ark/v3/generations/tasks` |
| 轮询 | 同路径 `GET …/tasks/{id}` | 同路径 `GET …/tasks/{id}` |

- 鉴权 `Authorization: Bearer <key>`。异步：任务 ID 存 7 天、video_url 有效 24h，出片后立即落盘。
- 状态枚举：`queued / running / succeeded / failed / cancelled / expired`；可选 `callback_url` 推送同构体。
- TokenDance 模型 id：`seedance-2.0`、`seedance-2.0-fast`（另有 `:save` 后缀变体，含义全站无说明）。
- 请求体 = `model` + `content[]` + 顶层控制参数。顶层传参强校验（推荐）；旧式 prompt 尾拼 `--rs 720p --rt 16:9 --dur 5 --seed 11 --cf false --wm true` 弱校验。
- 开通 Ark 2.0 系列需账户余额 ≥200 元；2.0 禁真人人脸参考图/视频。

### content[] 元素与 role

| type | 载体 | role | 限制 |
|---|---|---|---|
| `text` | `text` | — | 中文建议 ≤500 字 / 英文 ≤1000 词 |
| `image_url` | `image_url.url`（URL / base64 data-url） | `first_frame`（单图可省）/ `last_frame` / `reference_image` | 首帧、首尾帧、参考三场景互斥；首尾帧比例不一致以首帧为主 |
| `video_url` | `video_url.url`（仅 URL，不支持 base64） | `reference_video` | 仅 2.0 系列 |
| `audio_url` | `audio_url.url`（URL / base64） | `reference_audio` | 仅 2.0 系列；不可单独输入，须配图或视频 |

### 生成参数（顶层字段）

| 参数 | 取值 | 默认 | 备注 |
|---|---|---|---|
| `resolution` | `480p` / `720p` / `1080p` / `4k` | 2.x/1.5pro `720p`；1.0pro `1080p` | **4k 仅 2.0**；2.0-fast / 2.0-mini / 2.5 只到 720p |
| `ratio` | `16:9` `4:3` `1:1` `3:4` `9:16` `21:9` `adaptive` | 2.0/1.5pro `adaptive`；其余文生 `16:9`、图生 `adaptive` | adaptive 全场景仅 2.0/1.5pro |
| `duration` | 整数秒：**2.5 [4,30]**；2.0 系 [4,15]；1.5pro [4,12]；1.0pro [2,12]；`-1`=智能选时长 | 5（2.5 为 -1） | 与 frames 二选一，frames 优先 |
| `frames` | [29,289] 且满足 25+4n | — | 小数秒专用；2.0/1.5pro 不支持 |
| `seed` | [-1, 2^32-1] | -1 随机 | 同 seed 近似、不保证一致 |
| `generate_audio` | bool | **true** | 仅 2.0 系列、1.5pro；单声道；对话放双引号内 |
| `camera_fixed` | bool | false | 2.0 系列与参考图场景不支持 |
| `watermark` | bool | false | |
| `callback_url` | URL | — | succeeded/failed 发送失败重试 3 次 |
| `return_last_frame` | bool | false | 查询时回无水印尾帧 png |
| `service_tier` | `default` / `flex`（离线半价） | default | 2.0 仅在线 |
| `priority` / `tools` | 0-9 / `[{"type":"web_search"}]` | 0 / — | 仅 2.0 系列 |

帧率固定 24fps，无 fps 参数。

### 比例 → 输出像素（官方映射）

| 分辨率 | 比例 | Seedance 1.0 系 | 1.5 pro / 2.0 系 |
|---|---|---|---|
| 480p | 16:9 | 864×480 | 864×496 |
| | 4:3 | 736×544 | 752×560 |
| | 1:1 | 640×640 | 640×640 |
| | 3:4 | 544×736 | 560×752 |
| | 9:16 | 480×864 | 496×864 |
| | 21:9 | 960×416 | 992×432 |
| 720p | 16:9 | 1248×704 | 1280×720 |
| | 4:3 | 1120×832 | 1112×834 |
| | 1:1 | 960×960 | 960×960 |
| | 3:4 | 832×1120 | 834×1112 |
| | 9:16 | 704×1248 | 720×1280 |
| | 21:9 | 1504×640 | 1470×630 |
| 1080p | 16:9 | 1920×1088 | 1920×1080 |
| | 4:3 | 1664×1248 | 1664×1248 |
| | 1:1 | 1440×1440 | 1440×1440 |
| | 3:4 | 1248×1664 | 1248×1664 |
| | 9:16 | 1088×1920 | 1080×1920 |
| | 21:9 | 2176×928 | 2206×946 |

图生视频时所选比例与图片不一致 → 居中裁剪。

### 输入素材限制

| 素材 | 格式 | 尺寸/比例 | 数量 | 大小 |
|---|---|---|---|---|
| 图片 | jpeg/png/webp/bmp/tiff/gif（2.0/1.5pro 加 heic/heif） | 宽高比 (0.4, 2.5)，边长 (300, 6000)px | 首帧 1 / 首尾帧 2 / 参考 1-9 | 单张 <30MB，请求体 ≤64MB |
| 视频（仅 2.0） | mp4/mov，H.264/H.265，音轨 AAC/MP3 | 比例同上，总像素 [409600, 2086876]，fps [24,60] | ≤3 个，单个 2-15s、总 ≤15s | 单个 ≤50MB |
| 音频（仅 2.0） | wav/mp3 | — | ≤3 段，单段 2-15s、总 ≤15s | 单个 ≤15MB |

### 计价（Ark 在线推理，元/百万输出 token）

| 模型 | 单价 | 720p·16:9·5s 估算 |
|---|---|---|
| seedance-2.0 | 输入不含视频 46 / 含视频 28（1080p：51/31） | ≈4.97 元 |
| seedance-2.0-fast | 不含视频 37 / 含视频 22 | ≈4.00 元 |
| seedance-1.5-pro | 有声 16 / 无声 8（离线半价） | 有声 1.73 / 无声 0.86 元 |
| seedance-1.0-pro | 15（离线 7.5） | — |

token 估算 `(输入视频秒+输出秒)×宽×高×24/1024`，准确以 `usage.completion_tokens`；仅成功计费。限流：2.0 个人版 RPM 180 / 并发 3。创作台只在没有参考视频时按输出 token 显示「约 ¥」预估；带参考视频但拿不到素材时长时不显示费用提示，避免低估。TokenDance 按输出 token 计费，单价挂登录后台（匿名 401），因此也不显示费用提示。

## 视频契约 — HappyHorse（阿里百炼 / TokenDance 转发）

契约源 `help.aliyun.com/zh/model-studio/happyhorse-api-reference`。**已接通**：`video_registry` 的 `dashscope` 适配器 → `happyhorse_video.render_video`，四模式全实现，`tokendance` key 下已挂 4 个模型。

| 操作 | 百炼直连 | TokenDance 转发 |
|---|---|---|
| 提交 | `POST https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis` | `POST https://tokendance.space/gateway/alibaba/happyhorse/v1/video-synthesis` |
| 轮询 | `GET https://dashscope.aliyuncs.com/api/v1/tasks/{task_id}` | `GET https://tokendance.space/gateway/alibaba/happyhorse/v1/tasks/{task_id}` |

- Header 必带 `X-DashScope-Async: enable`（缺了直接报错）+ `Authorization: Bearer <key>`。
- 请求体 = `model` + `input{prompt, media[]}` + `parameters{}`。
- 状态：`PENDING / RUNNING / SUCCEEDED / FAILED / CANCELED / UNKNOWN`；task_id 与 video_url 均 24h 过期；查询 RPS 20，建议 15s 间隔轮询。

### 四模式参数矩阵

| 参数 | t2v 文生 | i2v 图生首帧 | r2v 全能参考 | video-edit 编辑 |
|---|---|---|---|---|
| `model` | `happyhorse-1.0-t2v` | `happyhorse-1.0-i2v` | `happyhorse-1.0-r2v` | `happyhorse-1.0-video-edit` |
| `input.prompt` | 必填 | 可选 | 必填，用 `[Image 1]` 按序指代参考图 | 必填，描述编辑意图 |
| `input.media[]`（type） | — | `first_frame` ×1 | `reference_image` ×1-9 | `video` ×1 + `reference_image` ×0-5 |
| `parameters.resolution` | `720P` / `1080P`，默认 `1080P`（大写 P） | 同左，输出比例随首帧自动缩放 | 同左 | 同左 |
| `parameters.ratio` | 九档：16:9 9:16 1:1 4:3 3:4 4:5 5:4 9:21 21:9，默认 16:9 | 无（随首帧） | 同 t2v 九档 | 无（随输入视频） |
| `parameters.duration` | [3,15] 整数秒，默认 5 | 同左 | 同左 | 无；输出随输入，>15s 截前 15s |
| `parameters.watermark` | 默认 **true**，右下角 "Happy Horse" 文案 | 同 | 同 | 同 |
| `parameters.seed` | [0, 2147483647] | 同 | 同 | 同 |
| `parameters.audio_setting` | — | — | — | `auto` / `origin`（保留原声） |

prompt 上限 5000 非中文字符 / 2500 中文字符，超出自动截断。无 negative_prompt / prompt_extend / fps 参数。

### 输入素材限制

| 素材 | 格式 | 尺寸/比例 | 大小 | 备注 |
|---|---|---|---|---|
| 首帧图（i2v） | JPEG/JPG/PNG/WEBP | 宽高 ≥300px，比例 1:2.5~2.5:1 | ≤20MB | URL 或 base64 |
| 参考图（r2v） | 同上 | 短边 ≥400px，推荐 720P 以上 | ≤20MB | URL 或 base64 |
| 参考图（edit） | 同上 | 宽高 ≥300px，比例同上 | ≤20MB | |
| 输入视频（edit） | MP4/MOV，建议 H.264 | 长边 ≤4096px、短边 ≥360px，比例同上，fps >8 | ≤100MB | **仅公网 URL**；时长 3-60s |

### 计价

HappyHorse 1.0 四模型同价：720P 0.9 元/秒、1080P 1.6 元/秒；1.1 为 480P 0.45 元/秒、720P 0.9 元/秒、1080P 1.2 元/秒。除 video-edit 外仅输出计费；video-edit 按输入+输出秒数计费，创作台拿不到输入时长时不显示费用提示。失败不计费。TokenDance 按输出视频秒计费，单价挂登录后台，因此不复用百炼直连价。

### TokenDance 转发坑

TokenDance quickstart 的请求体与阿里官方**不一致**：它写 `input.img_url` / `input.ref_images_url` / `input.video_url` + `parameters.size: "1280*720"`；官方是 `input.media[]`（type/url）+ `parameters.resolution: "720P"`。网关实际接受哪套未实测——接入前先发最小请求验证。

## 视频契约 — kling（OpenAI-HK 聚合）

契约源 `openai-hk.com/docs/lab/kling.html`。挂站点根（非 /v1）。

- `POST /kling/v1/videos/{text2video|image2video|omni-video}`，提交拿 `data.task_id` 轮询。
- `mode` std/pro（v2-master 不发、v2-6 固定 pro）；`sound` 仅 v2-6；`duration` "5"/"10"；`aspect_ratio` 七档（o1 仅 16:9/9:16/1:1）。
- 帧映射：首帧 `image`、尾帧 `image_tail`。

## 视频契约 — 可灵 3.0 / 4.0 新版接口（`klingai`：词元跳动 / 兔子）

契约源：官方 `klingai.com/document-api/api/video/{4-0,4-0-flash,3-0-omni,3-0-turbo}`；词元跳动
`tokendance.space/docs/protocol-kling-{text2video,image2video,omni-video}{,-v2}.md`。caller `klingai_video.py`，
型号能力表 `video_caps.kling_spec`（前端 `videoControlCaps.klingGeneration` 同表）。

| 渠道 | 提交 | 轮询 / 产物 |
|---|---|---|
| 词元跳动 | `POST {gateway}/kling/{v2\|v1}/{text2video\|image2video\|omni-video}`，4.x 走 v2、3.x 走 v1；body `model_name` | `GET 同路径/{data.id}` → `data[0].status` submitted/processing/succeeded/failed，`data[0].outputs[type=video].url` |
| 兔子 | `POST {root}/v1/videos`，body `model` + `contents[]`（文生也放 contents）+ `settings` | `GET /v1/videos/{id}` → `status` queued/in_progress/completed/failed，`video_url`（缺时取 `/content`） |

- 文生 `prompt`；图生 / 全能参考 `contents[]`：`prompt`、`first_frame`、`refer_image`（id `image_N`）、`feature_video`（id `video_N`）、`last_frame`（官方要求排最后）。
- `settings`：`resolution`、`duration`、`aspect_ratio`（图生视频不发，比例随首帧）、`audio`（仅 3.0 / 3.0 Omni，默认 off 须显式发；4.x 恒音画同出无此参数）。
- 图片 url 收 URL 或裸 base64；视频只收 URL（本地走 OSS 中转）。
- 型号：4.0 3–30s、720p/1080p、21:9/16:9/9:16/1:1、全能参考图≤10 视频≤5；4.0 Flash 3–20s、仅 720p、图生只收首帧；3.0 3–15s、720p/1080p/4k、三档比例、无全能参考；3.0 Turbo 无 audio、图生只收首帧；3.0 Omni 只挂 omni-video、参考图≤7 视频≤1。
- 不支持只给尾帧（官方 3.0 明文；4.x 一并拦）。
- 2026-11-10 实测：词元跳动 `kling-4.0-flash` 文生 3s 720p 55s 出片，1280×720 / 3.04s / 带 AAC 音轨。兔子 `kling-4.0` 只在其公开价格表里，本机 key 的 `/v1/models` 未列出，未实测。

## 视频契约 — 可灵（`evolink`：EvoLink）

契约源 `evolink.ai/docs/en/api-manual/video-series/kling/<model>.json`。caller `evolink_video.py`。

- EvoLink 按任务拆 id：`kling-v4[-flash]-{text,image,reference}-to-video`、`kling-v3[-turbo]-{text,image}-to-video`、`kling-o3-{text,image,reference}-to-video`。models-preview 只列 `-text-to-video`，caller 按输入换成同族图生 / 参考 id。
- `POST /v1/videos/generations`：`model`、`prompt`、`duration`、`quality`（=分辨率）、`aspect_ratio`（v3/v4 图生不收）、`sound` on/off（仅 v3 / O3；v4 传了 400）、`image_start` / `image_end`、`image_urls`、`video_urls`。
- `GET /v1/tasks/{id}`：pending/processing/completed/failed，产物 `results[]`，费用 `usage.cost.usd`。
- 图片只收公网 URL：本地图走 EvoLink 自带上传；参考视频不转存第三方，只收公网直链（界面不开视频槽）。
- 2026-11-10 实测 `kling-v4-flash-text-to-video` 3s：HTTP 402 余额不足（预估 $0.28），未出片、未扣费。

## 视频契约 — Vidu（`vidu`：兔子）

契约源：`api.tu-zi.com/docs/api/video-viduq{4-preview,3-pro,3-pro-fast,3-turbo,3,3-drama,3-ad,3-mix}.md`（2026-11-17 核验）。caller `vidu_video.py`，能力表 `video_caps.vidu_spec`（前端 `videoControlCaps.ts` 同表）。

- 入口：统一 `POST {root}/v1/videos`（JSON，`Authorization: Bearer <key>`），`metadata.action` 指定模式（`textGenerate` / `generate` / `firstTailGenerate` / `referenceGenerate`）；查询 `GET /v1/videos/{id}`，成片地址在 `metadata.url`（部分响应在顶层 `video_url`），缺失时兜底 `/v1/videos/{id}/content`。
- 图片走 `images[]`，支持公网 URL 或 `data:image/<mime>;base64,...`（2026-11-27 实测直通）；参考音频（`viduq4-preview` / `viduq3-drama`）走 `sounds[]`（0–3 段 MP3），优先经 OSS 转公网 URL，未配 OSS 时回退 base64。
- 八款型号：
  - `viduq4-preview`：图生 / 图参（1–15 图 + 0–3 音频），3–16s，540p/720p/1080p/2K/4K，无文生与首尾帧。
  - `viduq3-pro`：文生 / 图生 / 首尾帧，1–16s，540p/720p/1080p。
  - `viduq3-pro-fast`：图生 / 首尾帧，1–16s，720p/1080p（无 540p、无画幅参数）。
  - `viduq3-turbo`：文生 / 图生 / 首尾帧（1–16s）+ 图参（3–15s、1–7 图、无 audio 开关），540p/720p/1080p。
  - `viduq3`：仅图参（1–7 图），3–16s，540p/720p/1080p。
  - `viduq3-drama`：仅图参（1–7 图 + 0–3 音频），2–16s，720p/1080p，画幅 16:9/9:16/auto。
  - `viduq3-ad` / `viduq3-mix`：仅图参（1–7 图），3–15s，720p/1080p，无 audio 开关。
- 2026-11-27 实测（Tuzi）：`viduq3-turbo` 文生 1s 540p 41.7s 出片（960×528 24fps H.264+AAC）；`viduq4-preview` 图参 3s 540p（base64 图）90.9s 出片（960×528）；`viduq3-pro` 首尾帧 1s 540p（双 base64 图）190.6s 出片（720×720）。
- 暂未接入：官方 `subjects` 主体库（Tuzi 侧未开放）、`off_peak` 错峰、`is_rec` 提示词改写；计价暂留未计价（Tuzi v2 表达式超出受限解释器子集且未做账单逐位核对）。

## 语音契约 — MiniMax T2A v2（`minimax-t2a`：词元跳动 / 官方）

契约源：官方 `platform.minimaxi.com/docs/api-reference/speech-t2a-http`，转发 `tokendance.space/docs/protocol-minimax-t2a-v2.md`。
caller `callers/minimax_speech.py`，能力表 `data/audio_caps.json`（前后端共用）。

| 项 | 官方 | 词元跳动 |
|---|---|---|
| 端点 | `POST {base}/v1/t2a_v2` | `POST https://tokendance.space/gateway/minimax/v1/t2a_v2` |
| 模型 id | `speech-2.8-turbo` / `speech-2.8-hd` | `minimax-speech-2.8-turbo` / `minimax-speech-2.8-hd` |
| 价格 | — | turbo 0.16 元 / 千计费字符（公开价格接口 `minimax:t2a_v2:characters`） |

- 非流式，一次返回完整音频；`data.audio` 为 hex，`extra_info.usage_characters` 是计费字符数（实付按它算），`base_resp.status_code` 非 0 即失败。
- 显式发出：`stream=false`、`output_format=hex`、`subtitle_enable=false`、`aigc_watermark=false`、`sample_rate=32000`、`bitrate=128000`、`channel=1`。
- 文本上限 < 10000 字；语速 0.5–2；格式只开放 mp3 / wav / flac。音色内置 19 个常用系统音色，另接受自定义音色 ID（复刻音色、未收录系统音色）。
- 重试：只对连不上与 502/503/504 重试三次；读超时与其余状态码当场失败。
- 目录识别：`minimax:t2a_v2 → minimax-t2a`；同厂的 `_ws` 流式、`voice_clone` 不算可执行协议。`ark:tts`、`kling:tts` 认作语音但本机暂无执行器（旧版会被 `tts` 字样误认成 OpenAI `audio/speech`）。

## 语音契约 — 豆包语音（`ark-tts`，官方直连与词元跳动）

契约源：`tokendance.space/docs/protocol-ark-tts.md`，官方 `volcengine.com/docs/6561/1598757`，音色表 `docs.volcengine.com/docs/doubao-voice/tone-list-3`（2.0 音色以 `_uranus_bigtts` 结尾）。
caller `callers/ark_speech.py`。

- `POST https://tokendance.space/gateway/ark/v3/tts/unidirectional`；模型 id（`seed-tts-2.0`）放 `X-Api-Resource-Id` 头，鉴权 Bearer。
- 体：`req_params.text`、`speaker`、`audio_params.{format, sample_rate, speech_rate, loudness_rate}`；`speech_rate` -50..100 按倍速 0.5–2 线性换算。
- SSE：`code=0` 带 base64 片段按序拼接；`code=20000000` 是成功结束；其余 code 失败（如 45000000 音色无权限、40402003 文本超长）。没收到结束帧按失败处理，不落半截音频。
- 只开放 mp3：流式 wav 每段带文件头，拼起来不合法。
- 词元跳动按 0.24 元 / 千字计费（`ark:tts:characters`）。官方直连显示未计价。请求带 `X-Control-Require-Usage-Tokens-Return: text_words`，结束帧回 `usage.text_words` 时按它记实付，否则按预估。转发方是否回这个字段未实测。
- 单次文本上限文档未写，本机按 1000 字限制（保守值）。官方直连在「豆包语音」预置中配置新版控制台 API Key，使用 `/api/v3/tts/unidirectional/sse`。2.0 预选 Vivi，手动添加 1.0 时默认灿灿。两代各自显示已核对的音色。添加时先保存配置，首次合成会计费。

## 音乐 — Suno（Tuzi）未接入

2026-11-15 免费探针：`GET https://api.tu-zi.com/suno/fetch/<不存在的任务号>` → 400 `{"code":"task_not_exist"}`，
`POST /suno/fetch` → 200 `{"code":"success","data":null}`，页面带 `New-Api-Version` 头 —— Tuzi 是 new-api，Suno 走它的转发
（`/suno/submit/music` + `/suno/fetch/{id}`，信封 `{"code","message","data"}`）。仍未确认：`mv`（Suno 版本）可用取值（new-api 文档前后矛盾）、
一次提交回几首、按次还是按首计费。确认只能真提交，而 Tuzi 被拒的请求照样计费，所以本期不接，等一次付费契约探针（约 1.14 元 × 分组倍率）。

## 音乐契约 — 音潮歌曲（`yinchao-song`：词元跳动 / 官方）

契约源：转发 `tokendance.space/docs/protocol-yinchao-song.md`，官方 `platform.yinchaoyongxian.com/docs/guides/prompt-generate`、
`instrumental-generate`。caller `callers/yinchao_music.py`，能力在 `data/audio_caps.json`。

| 项 | 词元跳动 | 官方 |
|---|---|---|
| 提交 | `POST /gateway/yinchao/v1/song/generate`（`task_type=normal`）或 `/song/instrumental` | `POST https://open.yinchaoyongxian.com/api/v1/song/...` |
| 查询 | `GET /gateway/yinchao/v1/task/query?task_id=` | 同路径 |
| 模型 id | `yc-song-4.0` / `yc-song-3.5` | `v4.5` / `v3.5` |
| 价格 | 0.22 元 / 首（公开价格接口 `yinchao:song:songs`） | — |

- 异步：响应 `id` 即任务号，拿到先落盘（`provider_task_protocol=yinchao`）再轮询；带任务号进入只查询，服务重启后续查，不重新提交。
- 每首状态在 `choices[].status`：pending / running / stream / done / fail；done 才有 `audio_url`，同时回 `title`、`lyric`，存进 `params.music_tracks`。
- `n` 最大 2，上游默认 2，本机显式发出（默认 1）；部分成功只收成功的几首、按成功首数记实付。
- 纯音乐走独立端点，3.5 没有纯音乐（按型号关掉）；描述上限按 3.5 的 1000 字、歌词按 3000 字取保守值。
- 提交只发一次：连不上报「连不上」，其余网络失败与 5xx 报「结果未确认」，不自动重发。
- 结果地址经 `outbound_guard.fetch` 下载（公网检查、与供应商同源放行），单首上限 50MB；扩展名按地址取，认不出按 mp3。

## 路由现状

**视频早已不按 provider 路由，改成按协议走注册表**（`callers/__init__.py::dispatch_video` →
`_effective_protocol` → `video_registry.VIDEO_ADAPTERS`）。协议值存在 `ModelSpec.protocol` 里
（models-preview 从上游解析，旧 key 由 `keys._backfill_model_protocols` 读时回填），解析不出
→ `WrongProviderError`，不再有「按 provider 名分流」这回事。

```
图片 dispatch：
  provider openrouter                      → openrouter_image.render（专用 /images，回 b64_json）
  provider openai/seedream/tokendance/custom → openai_image.render
    protocol == "ark"（词元跳动的 seedream 系）→ {gateway}/ark/v3/images/generations
    base 含 openai-hk                        → 强制同步通道（gpt-image 发 ?async=true 会 404）
    HK 上的非 gpt-image / nano-banana 族      → 回落 /chat/completions 抽图

视频 dispatch_video：按 ModelSpec.protocol 查 VIDEO_ADAPTERS，八个协议
  seedance   → volcengine_video   （Ark 直连 / 词元跳动改写任务 URL）
  dashscope  → happyhorse_video   （阿里百炼 / 词元跳动转发）
  kling      → kling_video        （HK 聚合旧版接口，挂站点根）
  klingai    → klingai_video      （可灵 3.0 / 4.0 新版接口：词元跳动 / 兔子）
  evolink    → evolink_video      （EvoLink 可灵，按任务拆 id）
  vidu       → vidu_video         （Vidu Q4 / Q3：兔子统一 /v1/videos）
  openrouter → openrouter_video   （异步 /videos job）
  protocol 为 None → WrongProviderError「无法识别视频模型的接口协议」
```

注意:上游模型列表里能拉到、但 `resolve_protocol` 认不出协议的视频模型（如词元跳动的
`minimax-h3`、可灵特效 / 数字人 / TTS）目前仍可被勾选保存，要到真出图时才报错。

帧语义（前端→caller）：双帧 = firstlast、仅首 = first、仅尾 = last、全空 = 文生视频；多余图片作 `reference_image`。

## 官方能力 vs 当前实装差距

设计配置功能时按这张表补：

| 维度 | 官方 | 当前实装 |
|---|---|---|
| seedance duration | 2.0 支持 4-15 任意整数秒 + `-1` 智能 | **已实装**全档（`videoControlCaps.ts` durationRange：2.0 4-15 / 1.5pro 4-12 / 1.0pro 2-12）；`-1` 智能未实装 |
| seedance ratio | 七档含 3:4、adaptive | **已实装**七档（1.0pro 按代际过滤 adaptive）|
| seedance 参考素材上限 | 2.0 系 图1-9/视频≤3/音频≤3；**2.5 图1-30/视频≤10/音频≤10** | **已按模型截断**（`volcengine_video._reference_limits`，前端 `videoControlCaps` 同值）|
| seedance frames / callback_url / return_last_frame / service_tier / priority / tools | 有 | 未实装 |
| seedance 视频编辑 / 延长（2.0） | 参考素材 + 提示词表达 | 无入口 |
| happyhorse 四模式（t2v/i2v/r2v/video-edit） | 有 | **已接通**四模式；`parameters.audio_setting`（edit 保留原声）未实装；video-edit 的输入视频只收公网直链、**没有 OSS 中转兜底**（seedance 那条有），前端却放行本地上传 → 该模型从 UI 走必失败 |
| kling | — | caller 已写，模型未挂 HK key；UI 从不给 kling 开「全能参考」（能力总览表里那格是官方能力，不是实装）|

改前端控件 → `videoControlCaps.ts` + 对应 caller + `dispatch_video` 路由分支；改图像参考图上限 → `referenceLimits.ts` ↔ `openai_image._max_reference_images` 两端同步；改完验证 `cd web && pnpm lint && pnpm test`、`.venv/bin/python -m pytest`、`make build` + 重启 server。

## 已知坑

- HK 上游 `GET /models` 404，模型只能手填；TokenDance / Ark / Tuzi / OpenRouter 的 `/models` 可拉。
- HK `nano-banana-hd` 对不合它意的请求**不报错**：实测缺 prompt 时跑满 28s 回 `{"data":[{"revised_prompt":"NO_IMAGE"}]}`（有响应、没图，很可能已计费）。`_friendly_error` 已把这类翻成中文。
- Tuzi 对畸形请求**挂起不返回**（缺 prompt / 不存在的模型 id 实测都挂满读超时），而它是当前 default_alias；读超时不再重试后单次失败最长 = 读超时 300s。
- HK `/images/edits` multipart 已实测可用（仅 gpt-image 族；nano-banana 走 generations，其 edits 被 403）。
- kling-video-o1 omni 端点 image 字段命名待验证；caller 目前对 o1 也会发 `mode: std`（官方只给 t2v/i2v 描述了 mode），越界的 duration / ratio 未在 caller 侧 clamp，Skill 直写 job JSON 时会把非法值发到上游。
- TokenDance key 已充值并出图实测通（2026-08-13）；模型单价全部挂登录后台（`/portal/api/models/{slug}` 匿名 401）。
- TokenDance happyhorse 请求体两套字段（网关 quickstart 写 `input.img_url` + `parameters.size`，阿里官方写 `input.media[]` + `parameters.resolution`）——caller 按**官方**实现，网关实际吃哪套仍未验；已知提交阶段不校验参数(先回 200 + task_id，参数错要轮询才看到 FAILED，实测未计费)。
- TokenDance `:save` 后缀变体（seedance-2.0:save 等）含义全站无说明。
- 产物 URL 全员短命：seedance video_url 24h（任务 ID 7 天）、happyhorse task_id/video_url 24h——出片后立即落盘。
- seedance 参考视频仅公网直链：base64 被上游显式拒（`reference_video must be provided as a web url`，2026-06-12 经 TokenDance 网关实测）；本地参考视频由 `oss_upload.py` 中转阿里云 OSS（私有桶 + presigned 24h GET，配置在 keys.json `oss` 字段，同日真实上传冒烟通过）；参考音频 base64 内联可用（同日实测任务进 running），单段 ≤15MB（`_video_payload_url` / `_audio_payload_url`）。

### xAI 官方

在设置中选择 xAI，地址为 `https://api.x.ai/v1`。Grok Imagine Image 2.0 可用文字生成或编辑一张参考图。Video 1.5 和 Lite 支持 480p、720p、1080p，旧版 Video 最高 720p。Video 1.5 支持指定首帧、尾帧或同时指定两帧。上游受理后，Studio 和画布都用原订单号续查。[视频生成文档](https://docs.grok.com/developers/model-capabilities/video/generation)

### MiniMax 官方

预置地址为 `https://api.minimax.cn/v1`。默认为 H3 Image、H3、H3 Lite 和 Speech 2.8 HD。图片一次生成或编辑，多参考图编辑会增强原提示词。视频支持文字、图片帧和参考图，重启可按原订单续查。语音使用 `/v1/t2a_v2`。[官方图片编辑说明](https://platform.minimax.cn/docs/api-reference/image-generation-h3-edits.md) · [逐型号视频规格](https://platform.minimax.cn/docs/api-reference/video-generation-v2-create.md)

### 阿里云百炼（北京、新加坡）

北京使用 `dashscope.aliyuncs.com`，新加坡使用 `dashscope-intl.aliyuncs.com`，两地密钥各自配置。图片支持 Qwen Image 3.0 / 2.0（含 Pro）、万相 2.7 Image（含 Pro）、万相 2.6 T2I 和 Z-Image Turbo。万相 2.6 T2I 和 Z-Image 仅接受文本；Z-Image 每次 1 张。其余本批模型至多 3 张参考图。Qwen 协议上限为 6 张，万相为 4 张。

默认语音 Qwen Audio 3.1 TTS Flash 可选择系统音色。CosyVoice 3.5 Flash / Plus 须填写对应模型已经创建的音色 ID。合成输出 MP3，采样率为 24 kHz。

### Agnes AI

官方地址为 `https://apihub.agnes-ai.com/v1`，使用 Bearer 密钥。对话走 OpenAI Chat。图片支持分辨率 1K、2K、3K、4K 和多图参考。视频 Flash 支持 720P、4 至 12 秒，支持首尾帧或最多 5 张参考图和 3 段音频。首尾帧与参考素材互斥。视频参考素材以 data URI 提交，厂商文档只列 URL，真机兼容性待核。

### ModelScope 中国站与 Global

中国站根地址为 `https://api-inference.modelscope.cn`，Global 为 `https://api-inference.modelscope.ai`，凭证分别配置。中国站使用已绑定阿里云且完成实名认证的账号 Token。两站均提供对话、异步图片和视频。预置 Qwen-Image、Z-Image-Turbo、FLUX.2 Klein 4B 与 Qwen3.5-35B-A3B；其他已开通模型可按类型手填 Model-Id。LoRA 可添加 1 至 6 个，多个按权重比例分配。详见[官方推理指南](https://www.modelscope.cn/docs/model-service/API-Inference/intro.md)。

### ChatGPT 订阅文字模型

在订阅连接卡片点「刷新模型」，读取本机 Codex 的模型缓存。仅列出可见且支持 API 的文字模型。刷新快照保存在数据目录的 `.config/chatgpt-text-models/`，按供应商分别保存；文本节点与两端 Agent 读取同一快照。旧版仍可从 keys.json 读取 GPT Image。文字调用使用 Responses 流，按订阅记账。
