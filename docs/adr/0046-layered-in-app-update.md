---
status: accepted
---

# 应用内更新分层：python 层不变时只下载代码层

2026-12-02 飙哥问「为什么我们更新是完整下载，不能只下载更新的内容吗？」，同意把运行包拆成两层、平时更新只下代码层。他本机慢时约 100 KB/s，130 MB 的整包要 20 多分钟。

## 背景

- 版本目录约 400 MB：`python/`（解释器与依赖）380 MB，`app/` 与顶层文件 20 MB。压缩后整包约 129 MiB，其中代码层 13.4 MiB（macOS 本机构建）。
- 两版之间没加依赖时 python 目录本应相同，实际 544 个文件不同：35 个来自打包（解释器装在含版本号的构建路径下，pip 生成的命令行脚本 shebang 与对应 `RECORD` 带版本号），509 个是运行时写进 `python/lib/**/__pycache__` 的字节码。解释器补丁版本还随 CI 的 uv 版本漂移。排查记录在 `.scratch/layered-update/`（本地）。

## 决定

- **python 层可复现**：解释器与依赖装在与版本号无关的固定目录再移进版本目录；`uv export --no-header`；`build_release.py` 写死 `PYTHON_VERSION`，`release.yml` 与 `desktop-ci.yml` 锁定 uv 版本。同一份依赖、不同版本号、同一构建目录的两次构建 python 目录逐字节一致（本机实测）。命令行脚本的 shebang 仍写构建目录，所以 python 层只在构建目录不变时稳定：发布流水线固定用 `release-build/`，GitHub 换 runner 工作目录会让用户多下一次整包，不会出错。
- **层的身份是文件清单**：每个版本目录带 `python-layer.json`，列出 `python/` 下每个文件的路径、sha256、大小、可执行位与符号链接目标，按路径排序、固定格式写出（`src/viewer_server/python_layer.py`，构建与下载共用）。清单字节的 sha256 就是这一层的键。`__pycache__` 里的字节码不进清单：运行时会写新的，也会重写随包的几个，登记进去会让启动过的版本再也对不上。
- **发布只多一种产物**：每个平台在整包之外多发一个代码层包 `GameAtelier-<版本>-<平台>-app.<扩展名>` 与 `.sha256`（与整包同样的 `GameAtelier/versions/<版本>/` 前缀，不含 `python/`，含 `python-layer.json`）。不单独发 python 层包：python 层变化时下整包与下「代码层 + python 层」大小几乎相同，少一种产物、不用跨版本找历史 python 层。
- **客户端组装**（`bundle_download.py`）：本机有带清单的版本时先下代码层包，解进 staging；在本机版本目录（正在用的排前）里找清单字节相同的一个，按清单逐个文件复制并校验成 `staging/python`。之后与整包相同：启动探测、整体换入 `versions/<版本>`，切换与回滚不变。版本目录始终完整自包含，不共享文件，不用硬链接。
- **退回整包**：本机没有任何带清单的版本（分层更新之前装的）时直接下整包，不先下代码层；这一版没有代码层包（所有来源 404）、python 层变了、本机那份与清单不符时删掉代码层、改下整包。组装出的版本探测失败时先用整包再试一次，整包也起不来才拉黑。
- **旧客户端与外壳不受影响**：整包的命名与 `.sha256` 不变，内容只多一个 `python-layer.json`；外壳首次启动仍下整包。准备好新版的那一次检查在 `state.json` 写 `layer`（`app` / `full`），记录走了哪条路，供排障；之后的检查不再保留。

## 下载量

| 情形 | 之前 | 之后 |
| --- | --- | --- |
| 普通版本更新（依赖不变） | 整包 ≈ 129 MiB | 代码层 ≈ 13.4 MiB |
| 依赖或解释器变化 | ≈ 129 MiB | 13.4 + 129 MiB（先下的代码层用不上） |
| 本版发布后的第一次更新（本机还没有带清单的版本） | ≈ 129 MiB | ≈ 129 MiB |

## 代价

- 每个版本多存三个约 13 MiB 的产物（GitHub 与 CNB 各一份）。
- 换 uv 版本、改 `PYTHON_VERSION` 或依赖都会让所有用户下一次更新重新下载整包；锁定版本就是为了让这件事只在有意升级时发生。
- 组装要读一遍本机约 380 MB 的 python 目录（macOS 本机含启动探测共 3.6 秒）。

## 补充：现场编译的扩展（2026-12-02）

5.151.0 的 Windows python 层和 5.150.2 不同，依赖与解释器版本都没变，Windows 用户退回下载整包。两份清单 10883 个文件里只差 `crcmod`（`oss2` 的依赖，Windows 上没有现成 wheel，每次在 runner 上编译）的 `.pyd` 与 RECORD；两次独立编译的 `.pyd` 只差 PE 头和调试目录里的两处时间戳。前几版碰巧都复用了 uv 缓存里同一份编译产物，这一版缓存键换了一份。

- `build_release.py` 在 Windows 上给编译器和链接器加 `/Brepro`（`CL` / `LINK` 环境变量），去掉时间戳；windows-latest 上两次独立编译逐字节相同。编译器版本变了仍会变，属于少见的有意变化。
- `release.yml` 完整构建的 uv 缓存只跟 `uv.lock` 变（`cache-dependency-glob: uv.lock`）。
- 完整构建后 `scripts/check_python_layer.py` 拿本次清单和上一个正式版同平台的代码层包比：`uv.lock` 与 `PYTHON_VERSION` 都没变而摘要变了，打 warning、写进 run 摘要并列出变化的文件，不挡发布。
- 加上 `/Brepro` 后第一次完整构建的 Windows python 层会再变一次（时间戳归零），Windows 用户那一次更新仍下整包，之后稳定。
