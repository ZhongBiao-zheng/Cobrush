# Cobrush

一起创作的 AI 画布：模型、画布、素材，团队里随手共享。

[![Release](https://img.shields.io/github/v/release/ZhongBiao-zheng/Cobrush-releases?label=版本)](https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest) [![平台](https://img.shields.io/badge/平台-macOS%20%7C%20Windows%20%7C%20Linux-blue)](https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest)

**简体中文** · [English](README.en.md)

Cobrush 装在你自己的电脑上：在画布里摆素材、连节点，调用多家模型出图、出视频，作品和数据都存在本地。你接好的模型，开启团队网关后，同一局域网的队友不用自己配 Key 也能用；你画到一半的画布，可以共享给队友接着画。模型由你自己配置的服务商提供，Cobrush 不卖模型，也不经手你的作品。

## 快速安装

### 方式一：安装包（推荐）

1. 在 [Releases](https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest)（国内镜像 [CNB](https://cnb.cool/ZhongBiao-zheng/Cobrush-releases/-/releases/latest)）下载对应平台的安装包：`GameAtelier-<版本>-windows-x64.zip`、`-macos-arm64.tar.gz` 或 `-linux-x64.tar.gz`。
2. 完整解压到一个可写目录。
3. 双击根目录的「启动」。

无需安装 Git、uv、Python 或 Node。之后的版本在应用内更新。目录结构与更换目录的注意事项见 [`docs/release-notes.md`](docs/release-notes.md)。

### 源码版已停止更新

源码安装（`git clone` 加一键启动器）不再更新，请改用上面的安装包，数据目录沿用（[ADR-0053](docs/adr/0053-private-source-public-releases-repo.md)）。

### 可选：接入 Claude Code / Codex

让外部 Agent 操作本机画布时再装。通过插件市场安装：

```bash
claude plugin marketplace add ZhongBiao-zheng/Cobrush
claude plugin install game-atelier@atelier
```

或在源码版目录运行安装脚本，自动检测本机已装的代理（Claude Code / Codex），把 Skill 软链过去：

```bash
# macOS / Linux
./install.sh

# Windows（PowerShell）
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会报告每个代理「装好了 / 没检测到跳过」，重启代理后生效。以后更新源码后请再运行一次安装脚本；一键启动器会自动执行这一步。卸载加 `--uninstall`。

也可只在当前会话临时加载（不落地）：

```bash
claude --plugin-dir .
```

> Windows 同事详细步骤见 [`docs/windows-install-checklist.md`](docs/windows-install-checklist.md)。
>
> 团队库目录格式（供其他工具读写）见 [`docs/team-library-format.md`](docs/team-library-format.md)。

---

## 首次启动

启动后浏览器会打开本地页面，按指引完成初始化（已接入 Claude Code 的也可运行 `/game-atelier:viewer-server` 启动）：

1. **数据目录** — 默认 `~/game-atelier/`（可自定义）
2. **Python 环境** — 安装包自带；源码版在数据目录内自动创建 `.venv`，无需手动安装依赖
3. **API Key** — 打开本地 Web UI，在设置页添加图像服务 Key
4. **Agent 授权** — 设置 → 本机 Agent 连接，选择项目与能力；按[本机 MCP 说明](docs/mcp-local-client.md)配置 Codex / Claude

外部 Agent 通过 `canvas_*` MCP 工具操作项目；计费生成前需明确确认。凭据只保存在本地受保护的文件中。

## Agent 命令（接入 Claude Code 后可用）

| 命令 | 用途 |
|---|---|
| `/game-atelier:viewer-server` | 启动本地 Cobrush |
| `/game-atelier:canvas` | 通过已授权工具编辑项目画布 |

## 典型工作循环

1. 打开 Cobrush，在画布入口创建项目。
2. 添加项目规范、参考素材和生成节点。
3. 在画布或创作台确认生成，查看结果并将合适的作品定稿到参考库。
4. 通过内置 Agent 或已授权的外部 Agent 继续编辑。

## 数据目录结构

数据与程序分离，删除或更换安装目录不会删除资产。

```
~/game-atelier/
├── canvases/<project_id>/    # 项目文档、规范、经验与媒体
├── studio/<job_id>/          # 创作台结果
├── creation-assets/         # 创作资产库
├── .runtime/jobs/           # 当前任务
└── .config/keys.json        # 模型服务配置
```

旧工坊的 characters/、projects/ 原文件保留，可手动归档。退役说明见 [ADR-0027](docs/adr/0027-canvas-project-is-the-project.md)。

## 支持的图像服务

只要是 **OpenAI 兼容格式** 的图像服务，配上 Key 就能用——覆盖了市面上的大多数模型：

- **OpenAI 官方**：gpt-image 系列，高质量写实风
- **火山引擎 / 豆包 Seedream**：字节系模型，中文 prompt 友好
- **第三方聚合商**：一个 Key 下挂多个模型族（如 gpt-image、nano-banana 等），按 modelId 自动识别能力（尺寸 / 比例 / 质量）
- **自定义 OpenAI 兼容端点**：填 base URL + Key 即可接入

在 Web UI 设置页配置 Key，对话时可直接说"用某某模型出这张"切换。每个模型族的尺寸、比例、质量控件会按其能力自动适配。

---

## 故障排查

| 现象 | 处理 |
|---|---|
| 源码版提示 `uv` 未安装 | 按启动器输出的命令安装，[安装文档](https://docs.astral.sh/uv/)；安装包不需要 |
| 端口 5174 被占用 | viewer-server 自动使用后续空闲端口，见 `.runtime/server.port` |
| Web UI 没打开 | 重新双击启动器 |
| Agent 提示没有授权 / MCP 工具 | 从本地设置创建项目授权，按 MCP 说明配置客户端；不退回直接出图命令 |
| 另一个页面正在编辑 | 先保留旧页草稿，再显式接管；不同时编辑两份页面 |
| API Key 填错 | 在 Web 设置页更新或删除后重新添加 |
| 旧 server.pid 残留 | 启动时自动探活并清理 |

---

## 本地开发

```bash
# 安装依赖
make install

# 链接本地 Skill 到 Claude Code（重启 CC 生效）
make dev-link

# 启动（双终端）
GAME_ATELIER_DEV_ORIGIN=http://localhost:5173 uv run python src/viewer_server/server.py start # 后端
cd web && pnpm dev                                  # 前端

# 测试
make test

# 发布前检查（干净构建并刷新入库的 web/dist）
make build
uv run python scripts/check_plugin.py
claude plugin validate .
```

开发页使用 `http://localhost:5173`；前端端口变更时同步修改 `GAME_ATELIER_DEV_ORIGIN`，不使用通配来源。
该变量仅用于 Vite 开发代理，正常使用已构建的本地页面不需要设置。

---

## 安全说明

- viewer-server **仅绑定 `127.0.0.1`**，不对外网暴露
- 项目、媒体、下载和 SSE 必须有本机会话；Agent 仅使用 canvas_* 工具及 canvas_read/canvas_edit/canvas_generate 授权，计费操作前须人工确认。
- API Key 存储在本地 `.config/keys.json`，不写入任何日志或对话记录
- 图片读取接口使用 job_id 白名单，只能访问已登记的输出文件
