# CLAUDE.md / AGENTS.md

> 此文件同时服务于 Claude Code 和 Codex。AGENTS.md 是本文件的软链接，两者内容完全一致。
> 路径差异：Claude Code 使用 `~/.claude/`，Codex 使用 `~/.codex/`。

## Memory

- 排查厂商调用、出图失败、Windows 首启、安装与更新这类已知问题时，先查仓库根 `MEMORY.md`（本工作区跨项目经验）和全局 MEMORY（Claude Code `~/.claude/MEMORY.md`，Codex `~/.codex/MEMORY.md`）。

---

This file provides guidance to Claude Code (claude.ai/code) and Codex when working with code in this repository.

## What this project is

本仓库是 **Cobrush**（原名 Atelier，仓库与内部标识仍用 `game-atelier`）的源码：一个独立的本机 AI 创作画布产品，通过安装包和一键启动器分发。讲定位、写文案、起名时把它当独立产品，不当作某个 Agent 的附属插件。产品内的可选功能包叫「插件」，路线见 `.scratch/catch-up/ROADMAP.md`（本地文件）。用户数据在独立的 `<data_root>/`（默认 `~/game-atelier/`，由 `GAME_ATELIER_DATA_ROOT` 环境变量覆盖）。

`.claude-plugin/` 与 `skills/` 仍在仓库里：`.claude-plugin/plugin.json` 是版本号来源，开发机经 `make dev-link` 加载 Skill。面向用户的插件市场渠道已随源码安装退役（ADR-0053），用户改用应用内「设置 → 本机 Agent 连接」接入 Claude Code。改动这部分时的约束：Plugin 通过 `claude plugin install` 安装后，实装路径形如 `~/.claude/plugins/cache/<市场>/game-atelier/<版本>/`（**不是** `~/.claude/plugins/game-atelier/`——后者不存在）；Skill 内引用自带文件一律走 CC 注入的 `${CLAUDE_PLUGIN_ROOT}`，绝不硬编码 `~/.claude/plugins/<name>/`。详见 `docs/superpowers/specs/2026-05-22-skill-distribution-design.md` 和 `docs/superpowers/plans/2026-05-22-skill-distribution-impl.md`。

运行时由两个进程 + 一组 Skill 组成：

- **viewer-server** (`src/viewer_server/`)：FastAPI，绑死 `127.0.0.1:5174`（被占用自动 +1）。文件读写 + SSE 推送。
- **web** (`web/`)：Vite + React，dev 在 `5173`，build 落在 `web/dist/`，由 viewer-server 直接挂载。
- **Skill**：仅保留 `canvas`、`viewer-server`。项目操作走 Canvas MCP；生成通过共用 Job Runner。

## Dev mode

开发时数据目录与仓库分离：data root 指向 `~/game-atelier`（平台配置文件 `~/Library/Application Support/game-atelier/data-root`），仓库根**不再**是 data root。

```bash
make dev-link              # symlink skills/* → .claude/skills/
make install               # uv sync + pnpm install
```

用 `install.sh` 装过的机器，插件入口 `~/.claude/skills/game-atelier` 已指向本仓库工作区，不需要 `make dev-link`；两者同时存在时，在仓库里工作会让同一 Skill 注册两次。

不需要手动设 `GAME_ATELIER_DATA_ROOT`。pytest 用 autouse `isolated_data_root` fixture 给每个测试一个独立 tmp 目录，不污染 `~/game-atelier`。

若需临时切换到其他 data root（如验证首启向导），可手动：

```bash
export GAME_ATELIER_DATA_ROOT=/tmp/test-data-root
```

## 核心架构原则

**文件系统是唯一 source of truth**（路径均相对 `<data_root>/`）：

| 文件 | 谁写 | 谁读 |
|---|---|---|
| `.runtime/jobs/<job_id>.json` | Job Runner / Web 提交 | Canvas / Studio |
| `.runtime/history-index.sqlite3` | `lib/history_index.py` 按 `.runtime/jobs`、`canvases/*/canvas.json`、`gallery-hidden.json` 增量维护的派生 SQLite（WAL + FTS5）索引；可随时删除自动重建，换数据目录时不复制 | `/api/history` 列表、缩略图与多选导出路径查询 |
| `.runtime/collab-submissions/<摘要>.json` | 共享生成提交接口在请求锁内记录受理状态与回执 | 访客自有、借用房主两条渠道在同一次提交重试时找回原任务 |
| `canvases/<project_id>/` | Web / Canvas MCP | 项目画布、规范与经验 |
| `.runtime/trash/<trash_id>/`（`items/` + `manifest.json`） | 各功能删除时经 `lib/trash.py` 移入（锁 `.runtime/locks/trash.lock`）；启动时清理超过 30 天的条目 | 控制台「回收站」（`/api/trash*`）还原 / 彻底删除 |
| `.runtime/usage-archive/` | 删一轮、删项目、删失败任务前由 `lib/jobs.py` / `canvas_packages.py` 另存任务记录 | 用量页（`usage_stats` 合并计算；删除或清空回收站不改变已花的钱） |
| `.runtime/gallery-hidden.json` | Web (`POST /api/gallery/hidden`) | viewer-server（`/api/gallery/recent` 过滤首页作品展示） |
| `.runtime/online-library/`（`catalog.json`、`thumbs/`、`files/`） | 在线资产库同步与代理接口（`/api/online-library/*`，锁 `.runtime/locks/online-library/`） | 资产库侧栏「在线素材」浏览、试听、缓存与收藏入库 |
| `.runtime/server.{pid,port,log}` | viewer-server CLI（log 为后台服务本次运行的 stdout/stderr，含 500 traceback） | viewer-server CLI / 排障 |
| `.runtime/host-lifecycle.jsonl`（+ `.1.jsonl`、`.alive`） | 服务启动（lifespan）/ `server.py stop` / 更新执行器 / 常驻看护（无应答重启）追加启停；1 MiB 轮转留一份 | `gateway_stats` 汇总在线时长、异常结束与无应答重启 |
| `.runtime/gateway/quarantine/` | `gateway_tasks` 把读不出的任务文件原样移入 | 排障；网关设置页显示数量 |
| `.runtime/gateway-charges/<幂等键>.json` | 成员端：`job_runner` 记网关扣费、停止补发线程回写结算（`lib/gateway_charges.py`，先到先登记，48 小时清理） | 同一把网关幂等键的主机扣费只记一次：后到的任务读它，记 `gateway_charged_on` |
| `.config/keys.json` | Skill / Web (`POST /api/keys`；即梦智能超清的 AK/SK 走 `PUT /api/tool-keys/jimeng`，存 `jimeng` 字段) | Skill 通过 `lib/keys.py` 读 |
| `.config/tuzi-mcp-auth.json` | Tuzi 账号 OAuth 2.1（PKCE + DCR）授权回调写入（`private_json` 0600 / 仅当前用户 ACL，`/api/tuzi-account/*` 管理） | `provider_balance` 优先调兔子 MCP `get_account` 展示账户真实余额；退出时吊销并删除 |
| `.config/jimeng-cli-provider.json` | `keys.write_keys_db` 把即梦 CLI 供应商记录拆出单独写（不进 keys.json，旧版枚举不认，ADR-0048） | `keys.read_keys_db` 读 keys.json 后合并回供应商列表；旧版本不读 |
| `.config/jimeng-cli.json` | 即梦 CLI 首次报价或原即梦画布不可用时，服务端持文件锁写入 Cobrush 专用即梦画布 `project_id` | 后续报价在同一块即梦画布上建草稿节点（ADR-0048） |
| `.runtime/jimeng-cli/quotes/<quote_id>.json` | 即梦 CLI 报价、刷新报价、建 Job 时持锁认领（一次报价只能认领一个 Job）；24 小时未认领清理 | 建 Job 前校验参数摘要与时效；caller 按原节点与报价积分上限 `node run`、续查 |
| `.config/accent-themes.json` | Web (`PUT /api/accent-themes`) | Web 外观设置（主题色；localStorage 只缓存首帧镜像） |
| `.config/ui-prefs.json` | Web (`PUT /api/ui-prefs/{key}`) | 公告、更新日志已读等界面记录（不放 localStorage：端口顺延会换 origin） |
| `.config/provider-icons/<sha256>.png` | Web（`POST /api/provider-icons` 上传、`POST /api/provider-icons/fetch` 按网址获取；重新编码后的 128×128 PNG，按内容 sha256 命名；写 keys.json 时清理超过 1 小时未被引用的文件） | viewer-server（`GET /api/provider-icons/{sha}`，只走本地会话）；`KeySpec.icon` 的 `file:` 引用 |
| `.config/canvas-agent.json` | Web (`PUT /api/canvas/agent/settings`) | 画布 Agent（生成估价超过确认金额时 Auto 下也先确认） |
| `.runtime/agent-usage/YYYY-MM.jsonl` | 画布 Agent、创作台 Agent（每次调对话模型追加一行；创作台行带 `workspace=studio`，缺省按画布读） | 面板会话花费、用量页「我的」 |
| `canvases/<project_id>/agent/submissions/<session_id>/<sha256>.json`（+ 同名 `.lock`） | 画布 Agent 执行生成类调用时持锁写回执：执行前记「已开始」，执行后补结果（摘要取项目 × 会话 × call_id，任务 ID 由摘要确定）；删会话时一起进回收站，不进导出包 | 同一调用再次执行（确认后续跑、服务重启恢复）直接返回首次回执、不重复提交；停止或重启收尾时据此找回会话历史里缺失的已提交生成 |
| `.runtime/team-libraries/<library_id>/team-spec-<挂载路径摘要>.md` | 读团队整体规范时库可达就同步；本机改整体规范时同步写 | 系统提示里的团队规范：库离线时沿用快照，卸载后不再引用 |
| `studio-agent/sessions/<session_id>.json` | 创作台 Agent（`/api/studio/agent/sessions`，锁内更新） | 创作台 Agent 模式的记录流与「对话」下拉 |
| `studio-agent/uploads/<session_id>/` | Web 上传附件（服务端 ID 命名，删会话时清理） | 创作台 Agent；生成时复制到 `.runtime/uploads/` 作为 Job 参考图 |
| `canvases/<project_id>/agent/plans/<session_id>.json` | 画布 Agent（`update_plan`，整份替换；删会话时一起删） | 画布 Agent 面板顶部待办（`GET …/agent/sessions/{id}/plan`）；不进项目导出包 |
| `canvases/<project_id>/agent/context-budget/<session_id>.json`、`studio-agent/context-budget/<session_id>.json` | 两端 Agent 在用户轮次边界决定压缩时写（已压缩到第几轮、是否已摘要） | 之后每次请求按同一形状重放历史；删会话时一起进回收站 |
| `.runtime/agent-skill-usage.json`（+ `.lock`） | 两端 Agent 成功加载或用户点选 Skill 后更新最近使用顺序 | 新会话 Skill 目录排序（最近用过优先） |
| `canvases/<project_id>/agent/skill-catalogs/<session_id>.json`、`studio-agent/skill-catalogs/<session_id>.json` | 会话创建时写入有序 Skill 目录快照（含每个包的内容摘要） | 该会话系统提示与 load_skill 枚举（会话内字节稳定）；随会话删除与还原，不进导出包 |
| `agent-skills/<name>/.cobrush-import.json` | 每次导入 Skill 时写入（导入时间、跳过的文件与原因） | 列表与导入结果的 `diagnostics`；旧会话补目录快照时判断导入先后；不作为资源给模型 |
| `canvases/<project_id>/agent/turn-outcomes/<session_id>.json`、`studio-agent/turn-outcomes/<session_id>.json` | 两端 Agent 一轮收尾时按 message_id 写对账结果 `turn_result` 与主体选项 `choices` | 读会话接口合进消息返回（持久化的消息模型不带这两个字段，旧版回退可读）；随会话进回收站，不进导出包 |
| `.runtime/agent-images/` | 画布 Agent（插件工具返回的预览图，服务端生成文件名；24 小时 / 200 张 / 64 MiB 清理） | 画布 Agent vision（调模型前附图） |
| `.runtime/ps-bridge/execute-log.jsonl`（+ `.1.jsonl`） | PS 联动插件（Agent 执行脚本，1 MiB 轮转留一份） | 设置 → 插件 → PS 联动（最近 20 条）；只在本机，网关、用量统计、项目包都不读 |
| `.config/ps-bridge.json` | 设置 → 插件 → PS 联动（「允许 Agent 执行脚本」，默认关） | PS 联动插件（关着时藏起 execute） |
| `.config/tailnet-access.json` | 设置 → 通用 → 远程访问（Tailscale，默认关） | viewer-server 是否在本机 Tailscale 地址上加监听（ADR-0051） |
| `.config/collab-shares.json` | 本机协作设置（持锁原子写） | 局域网协作监听器与发现服务，保存房主标识、共享配置及手动连接地址 |
| `.runtime/collab-cache/`、`.runtime/collab-repairs/<host_id>/<source_project_id>/` | 共享画布代理按摘要缓存已读取的媒体，离线另存登记待补目标 | 访客重连并通过鉴权后按摘要、长度和类型补齐目标画布 |
| `.runtime/collab-staging/<canvas-collab-id>/` | 访客生成服务保存临时画布、输入和成片 | 回传完成后清理，回传失败或重启时把已完成结果和参考保存至「我的画布」 |
| `.config/plugins.json` | Web (`POST /api/plugins/{id}/enable\|disable`) | viewer-server（`lib/plugin_registry.py`，决定加载哪些插件） |
| `.config/venv-hash` | `bootstrap.py --ensure-venv` | `bootstrap.py --check` |

**Web 不能改 job 状态字段**：`WebEditableJobPatch` 白名单只允许 `prompt / model / params / seed`；`status / output_paths / submitted_at / character_id / job_id / error` 是 Skill 独占。

**Job JSON 禁止凭记忆手写**：`.runtime/jobs/*.json` 会被 `/api/jobs` 全量 Pydantic 校验；任意一条 schema 错误都会让前端角色页的 job 列表整体 500，表现为“角色里面没内容”。需要补写 / 回填 job 时，优先用 `src/character_workflow/lib/jobs.py` 的 `Job` / `JobParams` / `save_job()` 生成；若不得不手工改 JSON，改完必须跑：

```bash
PYTHONPATH=src uv run python - <<'PY'
from character_workflow.lib.jobs import list_jobs
print(len(list_jobs()))
PY
```

业务 API 现在要求本地会话 cookie，`curl` 匿名访问返回 401；用上面的 `list_jobs()` 全量校验即可，Web 端刷新页面看 job 列表是否正常。

特别注意：`params.warnings` 是数组，不是字符串；`status` / `kind` / `namespace` 等字段必须使用 schema 允许的枚举值。不要让一条人工补档记录拖垮整个前端。

**Schema 双端同步**：`src/character_workflow/lib/schemas.py`（Pydantic）↔ `web/src/schema/jobs.ts`（TS）。改一边必须同步另一边。`docs/api-contract.md` 是契约源。

**出图前必须确认**：Web 显式提交或用户授权 Agent 后才创建并运行计费任务。工坊生成请求和旧 Skill 已退役，不能恢复；见 ADR-0027。

**Job 落盘并发安全**：`jobs.py` 所有「读→改→写」走 `job_lock`（per-job sidecar 文件锁，Skill / viewer-server 双进程互斥）+ `atomic_io`（唯一 tmp + `os.replace`，Windows 上对 access denied 重试）。模块外直接改 job 文件必须显式持锁。

## 厂商调用层（出图 / 出视频）

所有外部模型调用收在 `src/character_workflow/lib/callers/`，由 `dispatch`（图片）/ `dispatch_video`（视频，经 `video_registry` 按 protocol 路由）分派；`job_runner.run_job` 是唯一入口，把 `PENDING` job 跑成 DONE/FAILED 资产。三个非显性约束：

- **国产厂商必须直连**：`net_env.configure_proxy_bypass()` 在出图进程入口（job_runner / server）把 openai-hk / volces / tokendance 等 host 加进 `NO_PROXY`。漏了 → 本机坏代理（Clash/VPN）把请求拖死或 ProxyError，表现为「图卡住 + 零计费」。
- **聚合商瞬时 5xx 重试**：`openai_image._post_json` / `_post_multipart` 对 502/503/504（new-api 网关上游超时）走 `range(3)` 退避重试；4xx/429/500 当场致命。底层网络/厂商错误经 `job_runner._friendly_error` 翻成中文落 `job.error`。
- **改后端 lib 必须重启 server**：viewer-server 长驻会缓存旧模块。报「X object has no attribute Y」但 pytest 全绿时，第一反应是重启 server，别翻代码。

## 常用命令

```bash
# 一次性安装
make install                                          # uv sync + pnpm install

# 启动（双终端）
GAME_ATELIER_DEV_ORIGIN=http://localhost:5173 uv run python src/viewer_server/server.py start # 终端 A
cd web && pnpm dev                                    # 终端 B — Vite dev

# Skill 软链到 .claude/skills/（重启 CC 生效）
make dev-link                                         # 让本地 /character 等开发命令可用
make dev-unlink

# 测试
make test                                             # pytest + vitest
make verify                                           # 合并大分支：完整 lint/test/clean build/产物一致性（全量 pytest 并行约 3 分钟）
uv run pytest -v tests/test_jobs.py                   # 单个文件
uv run pytest -v -k "test_pending_confirm"            # 按名字过滤
cd web && pnpm test                                   # vitest run

# Lint / TypeCheck
uv run ruff check src scripts tests                   # Python lint（line-length=100）
cd web && pnpm lint                                   # tsc -b --noEmit + eslint（只开 react-hooks 两条规则）

# 构建
make build                                            # vite build → web/dist/（viewer-server 自动挂载）

# Server 控制
uv run python src/viewer_server/server.py stop
uv run python src/viewer_server/server.py open-browser
```

## 验证与完成

- 改代码前读 `LESSONS.md` 和 `docs/standards.md`（LESSONS 里出现 3 次的教训晋升到 standards）。
- `make test`、单个 pytest 文件、`cd web && pnpm test`、`uv run ruff check src scripts tests`、`cd web && pnpm lint` 可以直接跑、修、重跑，不必逐步请示；pytest 由 autouse fixture 隔离 data root，不碰 `~/game-atelier`。
- `make verify` 会重建入库的 `web/dist/`，跑之前先 stage 自己的改动，方便区分产物变化。
- 验证按改动范围分级（2026-12-01 飙哥定：小功能不跑完整 `make verify`，当时全量 pytest 串行约 14 分钟，12-03 起并行约 3 分钟）：

  | 改动 | 跑什么 |
  |---|---|
  | 小改动（单功能、几个文件） | 相关 pytest 文件 + 相关 vitest + `ruff` / `pnpm lint`；改了 `web/src` 再 `make build` 并提交 `web/dist` |
  | 改 schema、持久化字段、公共 lib、跨模块 | 全量 pytest + 全量 vitest，加上一行的 lint 与构建 |
  | 发版（补丁版 x.y.Z、功能版 x.Y.0） | 更新日志相关 vitest + `make build`，不跑本机 `make verify`；代码先推 `main`，等三平台 CI 逐 job 全绿（`gh run view --json jobs`），再做发版提交（门禁认代码提交的 CI，发版提交由流水线当场查，ADR-0047） |
  | 合并大分支 | 完整 `make verify` |

  同一会话连续几个小改动，攒到推送前验一次。小改动漏掉的问题由 `main` 上的三平台 CI 兜底，推送后看 CI 结果。
- 完成标准：按上表验证通过，UI 改动在真实页面验证过，已提交并推送到 `main`；ADR-0029 的首次过渡尚未获准时，提交推送 `dev`。
- 先问再做：计费出图或出视频、推功能版发布 tag、首次过渡合入 `main`、删除用户数据。

## 技术栈（新增依赖先说明理由）

- **Python 3.11+** / FastAPI 0.115 / Pydantic 2.9 / uvicorn / watchdog；`uv` 装包。
- **React 18.3** / TS 5.6 / Vite 5.4 / Vitest 2 / pnpm。
- **Tailwind v4.3 + shadcn**：永远 v4 写法（`@import "tailwindcss"`、`@theme`），禁止 v3 的 `tailwind.config.js` + PostCSS 组合。
- 设计系统：改 web 视觉前读 `DESIGN.md`。它是视觉规范的唯一来源，本文件不复述色值、字体与配方。

## 安全 / 部署约束

- viewer-server **必须绑 `127.0.0.1`**，绝不 `0.0.0.0`（共享 WiFi attack surface）。局域网监听例外包括共享画布（ADR-0045，按需独立端口，只挂 `/collab/v1/*`）和局域网网关（ADR-0025）：独立端口、只挂 `/gateway/v1/*`、必须带网关密钥、默认关闭，不接受任何本机路径参数。
- Tailscale 远程访问（ADR-0051）是主服务唯一的非回环监听：默认关闭，只绑本机 Tailscale 地址（`100.64.0.0/10`），对端也须在 tailnet 内；Host / Origin / 会话校验照旧，不对局域网开放。
- `/api/raw` 媒体读取用 job_id 白名单（只读 `output_paths`、`params` 三组参考素材、MJ 三组参考素材与 `source_image` 中登记的路径）。
- 同一时间只支持一个 Web tab（多 tab 行为未定义）。

## UI 硬约束

- 视觉禁区见 `DESIGN.md`「反 AI Slop 清单」，由 `web/src/test/designDrift.test.ts` 守卫强制执行。
- 页面只组合 `web/src/components/ui/` 的组件，不写原生 `<input>` / `<select>` / `<textarea>`；缺组件先在 `ui/` 补，再用。组件清单与用法见 `docs/design/components.md`。

## Agent skills

### 分支流程

- 日常开发直接在 `main` 提交并推送；`main` 是开发主干，用户更新渠道为通过门禁的正式 Release/tag。
- 日常提交不 bump 版本。发版提交统一修改 `.claude-plugin/plugin.json` 和 `web/src/lib/changelog.ts`，验证并推送后运行 `make release`。
- 版本号：只含修复和小改动的发补丁版（5.150.0 → 5.150.1），含新功能的发功能版（5.150.x → 5.151.0）。
- 推 `v*` tag 属于对外发布。功能版必须获得飙哥针对本次发版的明确授权；补丁版由飙哥长期授权（2026-12-02），改动验收通过后 agent 可直接发，发完告知版本号与内容。普通开发、提交和推送不构成功能版的发布授权。
- 发布流水线不重跑测试：确认 tag 提交在 main 上的三平台 CI 全部通过后才构建安装包、发布 GitHub Release、镜像到 CNB。纯文档提交不触发 CI，不能直接打 tag。
- 快速通道（ADR-0047，2026-12-03 起补丁版与功能版都适用）：门禁一律认发版提交前那个代码提交的 CI；自上一版起只改了代码层（`src/`、`web/`、`skills/`、`plugins/`、`tests/`、文档）且最近一个带安装包的版本不超过 14 天时，只在 Linux 上用上一版整包重打三平台程序包，不出安装包，约 6–8 分钟；动到依赖、打包、启动与更新、外壳、workflow，或安装包超过 14 天的，自动走完整流程。run 摘要写明走了哪条路。要走快速通道：代码先推 `main`、等 CI 绿了再做发版提交；代码和发版提交一起推时代码提交没有单独的 CI，门禁照旧等 tag 提交自己的。快速通道发布后由 `post-smoke` 在 Windows、macOS 上补跑打包冒烟，不挡发布；发完看 run 结果，变红要当场排查。
- 首次过渡例外：本次发布机制改造仍在 `dev` 实施，合入 `main` 与第一个 tag 分别等飙哥确认。过渡完成后 `dev` 冻结保留，不删除；其他既有未合并工作不自动吸收。详见 ADR-0029。

### Product features

共享资产、跨 Studio/Canvas 交互或领域对象变更，开发前读取 `docs/agents/product-feature-workflow.md`。
先确认对象与操作语义；过程记录留本地，长期规则随代码提交。交付前按「验证与完成」的分级验证，
UI 改动需真实页面验证；用户明确授权后才合并，保留其他未合并工作。

### Model onboarding

接入新模型 / 新版本 / 新参数 / 新产物格式，开工前读取 `docs/agents/model-onboarding.md`：搜集官方契约与网关上架状态、能力登记代码清单、UI 两端、价格与耗时实测、公告与文档，按验收清单交付。

### Issue tracker

任务使用本地 Markdown，存放在 `.scratch/<feature>/`；日常代码提交到 `main`，用户授权发版时推正式 tag；首次过渡按 ADR-0029 执行。详见 `docs/agents/issue-tracker.md`。

### Triage labels

使用默认的 `needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`。详见 `docs/agents/triage-labels.md`。

### Domain docs

采用单一领域上下文：根目录 `CONTEXT.md` + `docs/adr/`，新增或改名领域术语、改动涉及架构决策时查。详见 `docs/agents/domain.md`。
