# CLAUDE.md / AGENTS.md

> 本文件同时服务于 Claude Code 和 Codex（`AGENTS.md` 是软链接）。自动化守卫已覆盖的部分不再复述，详见 `tests/test_architecture_guards.py`、`web/src/test/designDrift.test.ts`、`web/src/test/nativeControlsGuard.test.ts`、`web/src/test/embeddedToolsGuard.test.ts`。

## 项目与运行

- **产品**：Cobrush（原名 Atelier，仓内标识 `game-atelier`），独立本机 AI 创作画布；用户数据位于 `<data_root>/`（默认 `~/game-atelier`，`GAME_ATELIER_DATA_ROOT` 覆盖），pytest 自动隔离不碰用户目录。
- **常用命令**：
  - `make test`（全量 pytest + vitest）；单测 `uv run pytest -v tests/<file>.py` / `cd web && pnpm vitest run <file>`
  - `uv run ruff check src scripts tests plugins` / `cd web && pnpm lint`
  - `make build`（构建 `web/dist` 与插件包）；`make verify`（完整交付检查）
- **顺序运行**：`make build` 与全量 pytest / vitest 必须顺序执行，不可并发。
- **重启服务**：仅在验证本机已运行的实时服务时，修改后端 `src/` 后需重启 `viewer-server`（纯 pytest / 无头测试不需要）。

## 不可自动化的硬约束

- **持久化数据兼容**：写边界严格校验；读已有磁盘数据（任务、配置、画布）时忽略未知键并剥离退役字段，不因旧字段报错。
- **并发落盘**：修改 `.runtime/jobs/*.json` 走 `jobs.py`（`job_lock` + `atomic_io`），禁止跨模块无锁直写。
- **计费与发布门禁**：付费出图/出视频、推功能版 tag、删除用户数据前须用户明确确认；新增第三方依赖前先说明理由并保持锁文件同步。日常提交直接推 `main` 且不修改版本号；发版提交集中改 `.claude-plugin/plugin.json` 与 `web/src/lib/changelog.ts`。
- **分级验证**：小改动跑相关测试 + lint（改 `web/src` 再跑 `make build`）；改 schema / 持久化 / 公共 lib 跑全量 pytest + vitest + lint + build。

## 按任务读取的精简领域文档

- 领域术语、产品语义边界与界面用语：`CONTEXT.md`
- 视觉美学、交互手感与动效规则：`DESIGN.md`
- UI 组件选用表：`docs/design/components.md`
- 嵌入式工具 UI 接入规范：`docs/design/embedded-tools.md`
- 新增模型与生成参数全链路清单：`docs/agents/model-onboarding.md`
- 工程与测试规范：`docs/standards.md`
