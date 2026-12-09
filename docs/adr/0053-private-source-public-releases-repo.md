---
status: accepted
---

# 源码仓库私有，安装包经公开的 Cobrush-releases 分发

2026-12-09 飙哥决定把源码仓库 `ZhongBiao-zheng/Cobrush`（GitHub）与 CNB 镜像 `cnb.cool/ZhongBiao-zheng/Cobrush` 转为私有，只公开发布产物。工具继续免费，短期不推广，不需要源码仓库的曝光。

## 决定

- GitHub 与 CNB 各建一个公开仓库 `ZhongBiao-zheng/Cobrush-releases`（2026-12-09 飙哥同意新建）。它的默认分支只放 `README.md`、`LICENSE`、`announcements.json`（模型公告），Release 只放安装包、程序包、校验文件与发布说明。
- 客户端的更新检查、安装包下载、公告拉取、更新说明链接与「关于」里的项目链接都改指 `Cobrush-releases`。下载地址仍由 `src/viewer_server/release_sources.json` 一处定义，桌面外壳读同一份。
- Claude Code 插件渠道随源码安装一起退役（2026-12-09 飙哥定，原话「都按推荐」）。插件的 MCP 由 `${CLAUDE_PLUGIN_ROOT}/scripts/bootstrap.py` 启动，`claude plugin install` 实际装的是整份源码，只放 `.claude-plugin/` 与 `skills/` 的公开仓库装得上但跑不起来，所以 `Cobrush-releases` 不放插件。Claude Code 用户改用应用内「设置 → 本机 Agent 连接」复制的 `claude mcp add` 命令；设置页去掉「装了插件即视为已接入」的判断。旧插件用户先 `claude plugin uninstall game-atelier@atelier`、`claude plugin marketplace remove atelier` 再按此接入。`.claude-plugin/plugin.json` 仍是版本号来源，开发机仍用 `make dev-link`。
- 源码安装路线退役。`install.sh`、`install.ps1`、`scripts/self_update.py`、`scripts/repair-update.sh`、`Windows一键修复.bat` 在阶段一保留文件，只输出迁移提示与安装包下载地址；阶段二删除。

## 两阶段迁移

阶段一（过渡版，仓库仍公开）：

1. 发一个改了更新地址的补丁版（过渡版）。旧客户端只认识旧仓库，所以过渡期内每个版本**双发**：同时发布到旧 `Cobrush` 和新 `Cobrush-releases`，旧 CNB 源码镜像（main 与 tag）照常同步。旧安装包从旧仓库查到并下载过渡版，源码安装经旧 CNB tag 快进到过渡版；升到过渡版后都改读新仓库。
2. `announcements.json` 由 `sync-public-repo.yml` 在 main 变更时同步到 `Cobrush-releases` 默认分支，只发公告仍不需要发版。旧客户端在过渡期内继续读旧仓库 main 上的同一文件。
3. 过渡版发布、用旧版本实机走通「检测旧源 → 升级 → 读到新源和新公告」后，开始 7 天倒计时并在群里通知。

阶段二（7 天后）：飙哥本人把两个源码仓库转私有；去掉双发与旧 CNB 源码同步；CI 改为推送只跑 Linux，Windows 与 macOS（转私有后才接 self-hosted runner）移到发版流程，发布门禁随之修改。**阶段二将取代 ADR-0047 中「代码提交在 main 上的三平台 CI 全绿」这一门禁**；快速通道的基线包改从 `Cobrush-releases` 下载。

## 发布安全守卫

- 不从源码仓库向任何公开仓库 `git push`：源码仓库的 tag 与提交会带出全部历史。`Cobrush-releases` 的提交只在它自己的检出里生成（`sync-public-repo.yml`），tag 由 `gh release create --target <它 main 的提交>` 在它自己的提交上创建；CNB 的 `Cobrush-releases` 从 GitHub 的 `Cobrush-releases` 镜像。
- 每次向公开仓库推送或在其上建 Release 之前，`scripts/check_public_tree.py` 断言目标提交的根目录只含白名单条目（`README.md`、`LICENSE`、`announcements.json`、`.gitattributes`），出现 `src/`、`web/`、`tests/`、`scripts/` 等其他条目即失败。
- 跨仓库写 `Cobrush-releases` 用 fine-grained token（secret `RELEASES_REPO_TOKEN`，只授权 `Cobrush-releases` 的 Contents 读写），只注入需要它的步骤；其余步骤用默认 `GITHUB_TOKEN`。token 由飙哥本人创建并 `gh secret set`。CNB 仍用 `CNB_TOKEN`，其权限需覆盖 `Cobrush-releases` 的 repo-code 与 repo-release 读写。

## 不采用

- 混淆或编译安装包：不做。
- 追回已有 clone 与 fork：做不到，接受。历史提交里的内容仍在别人手里。
