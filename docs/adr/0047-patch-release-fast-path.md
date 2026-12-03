---
status: accepted
---

# 快速发布：复用上一版 python 层，只在 Linux 上重打程序包

2026-12-02 飙哥嫌补丁版发版要约 40 分钟，同意主控的提速方案（原话「开会话做」）。目标：补丁版（x.y.Z）从打 tag 到发布完成约 5–8 分钟；功能版（x.Y.0）保持完整流程。（2026-12-03 修订，见文末）

## 背景

- 40 分钟的构成（5.150.0、5.150.2 实测）：发版提交自己的 CI 7–16 分钟（Windows pytest 最慢）；release.yml 里三平台构建与打包冒烟 3–4 分钟，Windows 安装包构建与安装冒烟 8 分钟，镜像 CNB 2 分钟，常排队等 macOS 机器。
- 发版是两个提交：「发布 x.y.z」只改 `.claude-plugin/plugin.json` 与 `web/src/lib/changelog.ts`，「重建 web/dist」只改 `web/dist/**`，tag 打在后者上。CI 只跑每次推送的最新提交，代码与发版提交一起推时，代码提交没有自己的 CI 运行。
- 应用内更新只下载程序包（ADR-0046：有相同 python 层时只下代码层，没有时下整包）；安装包只给首次安装，安装包内嵌的是它自己那一版整包的 sha256，首启下载同一版。分层之前的旧客户端只认整包，查 GitHub latest release。
- 5.150.0 三平台代码层逐文件对比：macOS 与 Linux 只有 `python-layer.json` 不同；Windows 有 394 个文本文件不同，去掉 CR 后与 macOS 逐字节相同（Windows runner 检出时 `core.autocrlf` 转成 CRLF），`BUILD_ID` 因此也不同。
- v5.150.1 三平台构建失败：下载逻辑改了请求次数，只在打包冒烟里跑的 `tests/test_release_bundle.py` 断言没跟上（未发布，已跳过）。

## 决定

### 1. 判定：版本号决定意图，改动范围决定能不能走

- tag 版本是 x.y.Z 且 Z>0 才尝试快速通道；功能版一律走完整流程。版本号是发版人声明的「只含修复和小改动」，补丁版长期授权也按版本号划定（CLAUDE.md「分支流程」），两者用同一个判据。（2026-12-03 修订，见文末）
- 改动范围只当否决条件，用白名单：相对上一个已发布版本 P（GitHub latest release，必须是本 tag 的祖先且版本更低），`git diff P..tag` 的每个文件都在白名单里才走快速通道，否则退回完整流程，run 摘要写明是哪些文件：
  - 白名单：`src/**`、`web/**`、`skills/**`、`plugins/**`、`tests/**`、`docs/**`、任意 `*.md`、`.claude-plugin/plugin.json`；
  - 白名单里再排除：`src/viewer_server/bundle_download.py`、`src/viewer_server/python_layer.py`（应用内更新与分层清单，平台差异大，v5.150.1 就出在这里）、`tests/test_release_bundle.py`；
  - 于是 python 层的输入（`uv.lock`、`pyproject.toml`、`.python-version`、`scripts/build_release.py`、`release.yml` 里的 uv 版本）、启动与更新（`scripts/bootstrap.py`）、外壳与安装包（`desktop/**`、`scripts/build_desktop.py`）、平台脚本、`.gitattributes`、workflow 都自动走完整流程。新加的顶层文件默认也走完整流程。
- 另外两条否决：P 缺任何一个平台的整包；重新导出的 `requirements.txt` 与 P 包里的不同。
- 只按改动范围判定（不看版本号）做不到：同样只改 `src/` 的提交，可能是修复也可能是新功能，脚本分不出来；功能版还要借完整流程刷新安装包。（2026-12-03 修订，见文末）
- `workflow_dispatch` 有 `mode` 输入（`auto` / `full` / `fast`），可以强制走某一条；tag 推送没有输入，仓库变量 `RELEASE_MODE=full` 让重跑的 tag 改走完整流程（快速通道因依赖导出与上一版不同而失败时的出口，正常不会出现：依赖、打包脚本、uv 版本的改动已被白名单挡在外面）。
- 「上一版」取 GitHub 标为 latest 的那个（客户端查的也是它），只要求是本提交的祖先，不比版本号大小：版本号段可能换过（0.5.x 过渡）。

### 2. 门禁：发版提交认它前面那个代码提交的 CI

- 补丁版：从 tag 提交沿第一父提交往回走，跳过「只改发版文件或 CI 不跑的纯文档」的提交，停在第一个改了别的东西的提交 C。发版文件是 `plugin.json`（只允许 `version` 字段变）、`web/src/lib/changelog.ts`、`web/dist/**`；纯文档按 `ci.yml` 自己的 `paths` 规则判（运行时读 ci.yml，不另抄一份）。（2026-12-03 修订，见文末）
- 借用 C 的 CI 时，tag 提交本身必须已在 main 上（GitHub compare 为 identical 或 behind），否则拒绝：防止从 main 分出去只改版本号直接推 tag。
- C 在 main 上有 ci.yml 与 ci-windows.yml 运行时，按原规则逐 job 查（没跑完就等）；没有（代码和发版提交一起推的）就退回原规则，等 tag 提交自己的 CI。所以想要快，代码先推、CI 绿了再做发版提交。
- 发版提交本身不再等 CI，但只要门禁认的不是 tag 提交（补丁版，不论走哪条打包路线），它改的东西就在流水线里当场查：一个 Linux job 跑更新日志相关 vitest、clean build 后比对 `web/dist`、`check_plugin.py`，约 2 分钟，与打包并行。（2026-12-03 修订，见文末）
- 功能版不变：等 tag 提交自己的 CI。（2026-12-03 修订，见文末）

### 3. 打包：上一版整包 + 新代码层，在 Linux 上重打

- 三个平台各一个 ubuntu job 并行。每个 job：下载 P 的该平台整包；用当前提交在 Linux 上生成版本目录里 python 以外的部分（`app/`、`requirements.txt`、`VERSION`、`DESKTOP_CONTRACT`、`BUILD_ID`，与 `build_release.py` 共用同一段代码）；`python-layer.json` 沿用 P 的。
- 新整包由 P 的整包逐条复制而来：`versions/<P>/python/**` 改名成 `versions/<新版>/python/**`，复制时逐个文件算 sha256 并与 P 的清单比对，数量、内容、链接目标有一项不符就失败；启动器照搬 P 的；`current`、`last-good` 写新版本号；P 版本目录里 python 以外的文件丢弃，换成新的。zip 与 tar 的条目元数据（权限位、链接）原样保留，格式与完整流程一致（Windows zip，其余 tar.gz）。
- 代码层包、两个 `.sha256` 与完整流程同名同格式。客户端（新旧）看不出两种流程的产物有什么区别。
- 不出安装包。

### 4. 冒烟：Linux 真跑，Windows / macOS 只做结构校验

- linux-x64：对重打的整包照常跑 `tests/test_release_bundle.py`（换位置无系统工具启动、代码层 + 本机 python 组装后启动）。v5.150.1 那次断言漏改，三平台都失败，Linux 这一份就能拦下。
- windows-x64、macos-arm64：不在真机上启动。结构校验见第 3 条（python 文件逐个比对 P 的清单），代码层与 Linux 逐文件相同（换行统一后）。
- 风险：Windows / macOS 上只有打包后才会暴露的问题（路径、权限位、平台相关的启动探测）发布前发现不了。兜底：
  1. 被复用的部分（python 层、启动器）就是 P 里在真机冒烟过的那份字节；新的只有代码层，它在 C 上已经过 macOS 与 Windows 的 pytest。
  2. 发布后补跑：同一个 run 里，发布完成后 windows-latest 与 macos-15 拿同一份产物跑 `tests/test_release_bundle.py`，不挡发布与镜像，失败时 run 变红（通知到发版人），通常在用户大面积更新前发现。用户侧还有一层：组装出的新版启动探测失败会退回整包、整包也起不来就保持旧版（ADR-0046）。
  3. 每个功能版必走完整流程，三平台发布前真机冒烟 + 安装包冒烟。（2026-12-03 修订，见文末）
  4. `workflow_dispatch` 可选 `mode=full`，随时对 main 补跑完整构建（不发布）。
  5. 动到打包、更新、外壳、依赖的补丁版自动退回完整流程（第 1 条）。（2026-12-03 修订，见文末）

### 5. 安装包入口

- 走快速通道的 Release 没有 dmg / setup.exe。发布时在说明最前面加一段：本版未附桌面安装器，首次安装到最近一个带安装器的版本下载，装好后应用内更新会升到本版，附该版本链接（发布时查 Release 列表里最近一个带 `-setup.exe` 的版本）。
- CNB 镜像的说明改为取 GitHub Release 的说明文本（之前读仓库里的 `docs/release-notes.md`），其中指向 GitHub Release 页的链接换成 CNB 的同一页，国内用户不用跳 GitHub。
- 发布后的下载校验（`release-assets`）在快速通道额外查一遍被引用版本的 dmg、setup.exe 在两个来源都还能下载。
- 仓库内引用安装包的地方：`docs/release-notes.md`（随上面的前缀处理）、README 只链 `releases/latest` 并让人下整包（两条路线都提供整包）。外壳首启按自己的版本下载整包，不查 latest，不受影响。仓库以外有没有直接链 `latest/download/Cobrush-*.dmg` 的地方未查明。

### 6. Windows 换行统一成 LF

- `.gitattributes` 加 `* text=auto eol=lf`，`.bat` 保持 `eol=crlf`（cmd.exe 对 LF 的 .bat 有已知问题），`plugins/*/package/** -text` 不变。完整流程三平台的代码层从此只差 `python-layer.json`，`BUILD_ID` 一致。

## 耗时

2026-12-02 分支上 `workflow_dispatch mode=fast` 实测（run 46819287683，复用 v5.150.2）：plan 14 秒；三个重打包 job 并行，Windows 28 秒、macOS 66 秒、Linux 含打包冒烟 2 分 40 秒；从 run 开始到三平台产物齐约 3 分钟。重打出的整包与完整流程构建的 5.150.2 大小一致，Linux 打包冒烟 49 项通过；发布后补跑的 Windows、macOS 真机冒烟各约 3 分钟，通过。发布、镜像、下载校验沿用完整流程的实测（约 3 分钟），合计约 6 分钟。


| 环节 | 完整流程 | 快速通道 |
| --- | --- | --- |
| 发版提交的 CI | 7–16 分钟 | 不等（C 已跑过） |
| 判定 + 门禁 | 几秒 | 约 15 秒（实测） |
| 构建与冒烟 | 3–4 分钟（排队另计） | 约 3 分钟，只用 ubuntu（实测） |
| 安装包 | 8 分钟 | 无 |
| 发布 + 镜像 + 下载校验 | 约 3 分钟 | 约 3 分钟 |

## 独立方案对比

Gemini 按同样的事实独立出了一份方案（`.scratch/patch-fast-release/`，本地），主体一致（Linux 单机重打包、复用祖先提交 CI、不出安装包）。采纳：改动范围用白名单而非黑名单；Windows / macOS 发布后补跑真机冒烟；CNB 说明链 CNB 域名；补丁版校验被引用的安装包仍可下载。未采纳：构建与发布并成一个 job 省产物中转（约 1 分钟，换来写权限落在跑构建的 job 上）；README 直链安装包（每个功能版都要改 README）；在 `make release` 里写 `[full-release]` 提交标记（`workflow_dispatch mode=full` 已够用）。

## 审查

Codex 只读审查（`.scratch/patch-fast-release/codex-review.md`，本地）的结论逐条复现后处理：

- tar 长路径存在 PAX 头的 `path` 里，只改 `TarInfo.name` 会被它盖回旧版本目录（5.150.0 macOS 整包里 3845 个文件是这样）：复制时去掉 `path` / `linkpath`，加了长路径回归测试，去掉修复时测试失败。
- 补丁版退回完整流程时门禁仍认代码提交，发版提交没人查：`release-checks` 改为只要门禁没认 tag 提交就跑，`publish` 要求它成功。
- `publish-desktop` 的隐式 `success()` 会因为 fast-build 被跳过而跳过，功能版安装包不上传：改为显式 `always()` 加结果判断。
- Windows 上写的 `.sha256` 是 CRLF，Ubuntu 22.04 的 `sha256sum -c` 校验失败：下载后去掉 `\r` 再校验；`write_checksum` 改为固定写 LF。
- tag 提交不在 main 上也能借祖先的 CI：加 compare 检查。
- 「上一版」按版本号取最大会在 0.5.x 换号段后选错：改用 GitHub latest，祖先关系代替版本比较；安装包版本按发布时间找，查 100 条。
- 路径规则用到字符组、`+` 时本地匹配会误判：遇到直接报错。
- 未改：直接手动运行 `sync-cnb.yml` 会推 CNB，这个入口在本次之前就有，用于补同步，不在本方案范围。

## 代价

- 走快速通道的 Release 页没有安装包，首次安装要多点一次跳到上一版。
- 快速通道的 Windows / macOS 程序包在发布后补跑真机冒烟。
- 门禁逻辑变复杂：判定写在 `scripts/release_plan.py`，有单元测试，run 摘要写明走了哪条路和原因。

## 2026-12-03 修订：功能版同样适用

功能版与补丁版共用快速通道。版本号仍表达发版意图，用于更新日志和发布授权。同样只改 `src/` 的提交可以是修复，也可以是新功能，脚本无法区分。打包只需要判断能否复用 python 层和启动器，现有文件白名单已把依赖、启动、更新和桌面外壳的改动导向完整流程。

两档版本在两条打包路线上都优先认发版前的代码提交 CI。门禁选中代码提交时，`release-checks` 在流水线中检查发版文件。代码提交没有单独的 CI 时，门禁仍等 tag 提交自己的 CI。

自动判定时，以 plan 运行时的 UTC 时间，对照最近一个同时带 dmg 和 setup.exe 的 Release 的 `published_at`。恰好 14 天仍可走快速通道，超过 14 天后的首次发版走完整流程，刷新安装包，并在发布前做三平台真机冒烟。这个上限按发版时点检查，停发期间不会定时构建。手动指定 `mode=fast` 可跳过时限。

功能版走快速通道时，Release 页也可能只有程序包，首次安装需跟随说明中的链接。两次完整流程之间的快速发布最多沿用 14 天的安装包，期间 Windows 与 macOS 的真机打包冒烟在发布后补跑。
