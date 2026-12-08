# 内嵌登录离线原型

在工作树根目录用已有项目虚拟环境运行。当前工作树没有 `.venv` 时，`PY` 可以指向主工作区的解释器，`PYTHONPATH` 仍指当前工作树。以下命令用 macOS / Linux shell。

```sh
REPO="$PWD"
PY="$REPO/.venv/bin/python"
if [ ! -x "$PY" ]; then PY="/Users/zhengzhongbiao/WorkSpace/game-atelier/.venv/bin/python"; fi
export PYTHONPATH="$REPO/src"
export PROTO_DIR="$(mktemp -d)"
mkdir -p "$PROTO_DIR/home"
cd "$REPO/prototypes/embedded-login"
proto_py() { env HOME="$PROTO_DIR/home" GAME_ATELIER_DATA_ROOT="$PROTO_DIR/data" "$PY" -B "$@"; }
```

| 实验 | 命令 | 读数 |
|---|---|---|
| 假站点、假 CDP 与 FastAPI | `proto_py offline_checks.py` | 五条 Set-Cookie、模拟帧 ACK、弹窗切换、输入、Cookie 参数映射 |
| 演示页输入事件 | `node offline_input.mjs` | 半尺寸画面的点击坐标、模拟 IME 提交次数、粘贴和退格 |
| C，真 Chrome 和假站点 | `proto_py measure.py --seconds 3 --clicks 5 --max-width 480` | 每帧 JPEG 字节数、SSE 接收帧率、帧序号缺口、各次点击延迟和中位数、视口调整、中文写入、弹窗往返、登录及重启 |
| A / B，Electron 和 Chrome | `proto_py measure_electron.py` | A 的响应状态、ret、服务端是否收到登录 Cookie、窗口与 Dock 状态。B 的源属性、刚导入与重启后的属性、缺失 Cookie 与变化字段 |

A / B 运行器读取本工作树 `desktop/node_modules/electron/path.txt` 查找二进制，也接受 `--electron /绝对路径/Electron`。启动时核对 `desktop/package.json` 里的 Electron 固定版本。运行器启动一个随机端口假站点，为每次实验创建临时目录并在退出时清理。macOS 会运行两次隐藏窗口，分别保留系统默认 Dock 策略和调用 `app.dock.hide()`。输出的 `dock_before`、`dock_after` 来自 Electron 的 `isVisible()`。图标是否在进程刚启动时闪现，要在桌面上目测。

B 的导出入口只处理假站点的五种公开夹具 Cookie。每种都独立记录。源端缺失、Chrome 导入失败、重启后消失可以从输出逐项分辨。`partitioned` 缺少分区键时记录错误。实验进程不会打印 Cookie 值。

C 的假站点开启一个持续动画，采样窗口从第一帧包含红色按钮的画面开始。JPEG 字节数按 base64 解码后统计，帧率按接收时间计算。点击延迟从发送 `POST /input` 前起算，到 SSE 读线程收到指定颜色出现在按钮区域的帧为止。它包含 HTTP 和画面转发耗时，客户端 Canvas 完成绘制的时间另需测量。中文自动项检查 CDP 写入后的表单值。

## 手动打开演示页

在一个终端运行以下命令，记下输出的 `origin`。第二个终端执行同样的环境准备，将 `SITE` 设为该地址，然后运行所需的实验。

```sh
proto_py -m fake_site.app
```

```sh
SITE=http://127.0.0.1:实际端口
proto_py demo_app.py --url "$SITE" --profile-dir "$PROTO_DIR/chrome" --quality 75 --max-width 480
```

在浏览器打开演示进程打印的第二个地址。依次点验证码框，用系统输入法选词、粘贴文本，检查重复提交。调整视口后点变色按钮，再打开授权页，点「同意并关闭」检查是否回到登录页。点「登录」，再点「检查登录」。

若要单步观察 A / B，用同一个临时目录和分区名 `local`。令 `ELECTRON` 指向已安装的固定版本 Electron 可执行文件。

```sh
proto_electron() { env HOME="$PROTO_DIR/home" GAME_ATELIER_DATA_ROOT="$PROTO_DIR/data" "$ELECTRON" "$@"; }
proto_electron electron/login-view.mjs --url "$SITE" --name local --fixture-export
proto_electron electron/hidden-claim.mjs --url "$SITE" --name local --match /commerce/v1/benefits/credit_receive
proto_electron electron/hidden-claim.mjs --url "$SITE" --name local --match /commerce/v1/benefits/credit_receive --dock-hide
proto_py electron/sync-to-chrome.py "$PROTO_DIR/fixture-cookies.json"
```

`login-view.mjs` 默认打开窗口等待手动登录。`--fixture-export` 会在假站点按下登录按钮，在专用临时目录创建 `fixture-cookies.json` 后退出。再次导出时使用新建的临时目录。手动实验结束后关掉进程，可删除本次 `mktemp -d` 创建的目录。

## C 的交互边界

- **输入法**用本地 textarea 接收候选词并转发已提交文本。系统候选窗位置、取消选词以及不同输入法的事件顺序需要桌面实测。
- **滑块**只实现移动和完整单击。持续按住、拖动、释放的操作尚未接通。
- **剪贴板**走本地 textarea 的纯文本粘贴。远端选区复制回系统剪贴板、图片和文件粘贴尚未接通。
- **文件选择框**属于浏览器原生交互。当前画面和输入接口不能选择本机文件。
- **新窗口**跟随独立配置中同一浏览器上下文的新页面，关闭后回到仍存活的上一页。假站点覆盖常规 `window.open`，跨站多级授权、系统协议跳转及独立原生对话框需要另验。
