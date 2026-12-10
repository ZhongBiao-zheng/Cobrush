# 嵌入式工具 UI 接入规范

> 所有接入一级工作区「工具」（`/tools`）的内置或嵌入式工具必须遵循本规范，并受 `web/src/test/embeddedToolsGuard.test.ts`、`web/src/test/designDrift.test.ts` 与 `web/src/test/nativeControlsGuard.test.ts` 自动化守卫约束。

## 一、注册与布局契约（`web/src/tools/registry.ts`）

每个工具在 `TOOL_REGISTRY` 中必须显式声明 `layout` 与 `themeProtocol`：

| 字段 | 可选值 | 语义 |
| --- | --- | --- |
| `layout` | `'focused'` / `'standard'` | `'focused'`：画布编辑、精修、剪辑、节点工作台等专注操作工具；`'standard'`：表单、批量处理等常规页面 |
| `themeProtocol` | `'native'` / `'plugin-theme'` / `'cobrush-bridge'` | 工具消费 Cobrush 主题 token 的方式 |

### 专注全屏侧边壳（`layout: 'focused'`）

1. **自动侧边模式与无痕恢复**：进入 `/tools/:toolId` 时，`AppShell` 自动切入 56px 悬停侧栏并隐藏 80px 全局顶栏；**禁止写入** `localStorage`（`atelier:nav-mode`）或服务端 `ui-prefs`。离开工具路由后自动恢复用户原导航模式（顶栏或侧边）。Electron overlay 模式下保留 40px 系统标题拖动条。
2. **单顶栏合一（零重复叠层）**：专注工具内容区不得在工具自身菜单栏之上再叠一层常驻 44px 副顶栏（1440×900 视口下工具净高占比 ≥ 93%）。若工具具备顶级菜单栏（如 PhotoCraft），须通过 `?embed=cobrush&host_menu=1` 隐藏工具内部菜单栏，由 Cobrush 用原生 React 40px 统一顶栏（`h-10 bg-panel border-b border-border` + `components/ui/dropdown-menu`）一对一接管一级菜单、撤销/重做与业务回传动作，并在菜单收起或触发命令后立即通过 `cobrush:focus-canvas` 将焦点交回 `<canvas>`。左侧 56px 窄轨通过 `useRegisterToolChrome` 保留工具身份与辅助入口。
3. **瞬态回传条**：仅在捕获导出文件等瞬态场景时，在内容区顶部展示可收起的操作条（使用 `bg-card border-b border-border` 与 `components/ui/` 控件）。
4. **保活与焦点隔离**：需要 WebGPU / WebGL2 或长会话状态的工具声明 `keepAlive: true`，切离 `/tools/:toolId` 时保留非零盒尺寸并用 `visibility: hidden` + `inert` 隐藏，同时主动 `blur()` 释放 iframe 焦点。

## 二、三类运行时的视觉与主题接入规范

### 1. 原生 React 工具（`runtime: 'native'`, `themeProtocol: 'native'`）

- 直接复用 `web/src/components/ui/` 组件与 `web/src/styles/tokens.css` 语义 token。
- 严格通过 `designDrift.test.ts` 与 `nativeControlsGuard.test.ts`（零硬编码 `#hex`/`rgb()`/`rgba()`、零 `dark:`/`light:` 分支类、零 `shadow-*`、零原生表单控件）。

### 2. 嵌入 HTML iframe 工具（`runtime: 'embedded-web'`, `themeProtocol: 'plugin-theme'`）

- 复用 `plugins/sdk/protocol.ts` 定义的 `PluginTheme` 与 `PluginFontSlice` 契约，通过 `web/src/plugin-host/sandbox.ts` 的 `readTheme()` 与 `watchTheme()` 实时同步全部设计 token 与本地字体分片。
- 禁止引用 Google Fonts 等外部字体 CDN，禁止在 iframe 内硬编码浅/深色背景与按钮主色；加载态与异常兜底页全部消费语义 CSS 变量。

### 3. 第三方 Canvas / WASM 工具（`runtime: 'embedded-web'`, `themeProtocol: 'cobrush-bridge'`）

- **首屏零闪烁**：后端路由在工具 HTML 中注入同源 `cobrush-bridge.js`（位于 `<head>` 顶部）与 `cobrush-theme.css`（位于 `</head>` 前）。桥接脚本在 WASM 启动前同步读取宿主当前主题，写入 `--cobrush-*` CSS 变量与 `window.__cobrushInitialTheme`，覆盖工具默认深灰背景与英文加载提示。
- **运行期实时跟随与圆角/交互态对齐**：宿主经 `watchTheme()` 监听 `<html class / style>` 变化，向同源 iframe 发送 `{ type: 'cobrush:set-theme', dark, themeJson, cssVars }`。主题 payload 必须显式下发完整 `shape.radius`（`control: 6`, `button: 6`, `panel: 8`, `surface: 12`, `window: 16`, `pill: 'full'`）与高对比画布叠层令牌（`overlay.marquee` / `overlay.halo`），确保菜单项、子弹窗、输入框与列表行全部呈现圆角倒角与中性悬浮态（`state.hover`），禁用高饱和主色铺满菜单行。
- **嵌入态净化与单一主题入口**：通过 `?embed=cobrush` 隐藏第三方社区外链（网站、Discord、GitHub、外部教程）、自动更新提示，以及工具自身的内置主题切换入口（如「窗口 > 外观」「首选项 > 界面 > 外观」），统一由 Cobrush 左侧栏控制深浅色与主色，避免双套主题状态冲突。无传入文件时按产品偏好直达工作区。
- **文档与弹窗驱动的会话生命周期**：禁止用 `pointerdown` / `keydown` 猜测工具脏状态或弹窗状态。工具运行时须向宿主广播真实会话状态 `{ type: 'photocraft:session-state', docCount, hasUnsaved, modalOpen, canUndo, canRedo, undoLabel, redoLabel, activeDocName }` 与菜单树 `{ type: 'photocraft:menu-tree', menusJson }`，并响应 `cobrush:rpc`（`run-command`、`get-menus`、`open-bytes`、`export-snapshot`、`export-psd`）：
  - 空画布中央仅浮放双按钮（`+ 新建文档…` 调起工具原生新建弹窗 + `↗ 打开文件 / 资产…` 合并本地/资产库/剪贴板），严格由 `docCount === 0 && !modalOpen` 驱动显隐，绝不遮挡原生弹窗；
  - 离开空工作台（`docCount === 0`）时保持后台轻量实例实现 0ms 秒切，但目录页不显示「运行中」标记、不自动重定向且不触发未保存拦截；
  - 仅在 `docCount > 0` 时展示「运行中」并保持文档状态；
  - 仅在 `hasUnsaved === true` 时启用连接层防刷新保护（`markUnsavedChanges`）与重载/关闭二次确认；关闭全部文档后自动回落为空闲态。
- **故障与缺失兜底**：宿主加载态、资源未就绪态、WASM 中止态均使用 `bg-card border-border rounded-xl` 卡片与 `components/ui/button` 控件，不暴露裸英文堆栈给普通用户。

## 三、跨端快捷键分层治理规范

所有接入 `/tools` 的交互密集型工具遵循三级快捷键分级策略（保持工具原生键位不篡改，按运行端明确权重与让渡规则）：

| 层级 | 典型键位 | 运行端归属与策略 |
| --- | --- | --- |
| **Tier A（浏览器强保留）** | `⌘N / Ctrl+N`、`⌘W / Ctrl+W`、`⌘T / Ctrl+T`、`⌘⇧N`、`⌘⇧T`、`⌘L`、`⌘Q`、`⌘1–9` | 普通浏览器标签页下由浏览器内核优先捕获，网页无法拦截。保持工具原生键位不变，仅在 Web 端工具侧栏菜单提供「进入全屏模式」与「快捷键冲突说明」引导；Electron 桌面端无浏览器标签/地址栏拦截，工具直接拥有完整键位。 |
| **Tier B（网页可拦截）** | `⌘S`、`⌘O`、`⌘Z / ⌘⇧Z`、`⌘D`、`⌘G`、`⌘J`、`⌘E`、`⌘R`、`⌘+ / ⌘- / ⌘0`、`⌘I / ⌘U / ⌘M`、`Tab`、单键工具 | 工具优先消费。桥接脚本在冒泡阶段对浏览器默认行为（保存网页、收藏夹、查找、下载页、刷新、网页缩放、打印）调用 `preventDefault()`，不阻断事件传播给工具，且不干扰原生 `copy/cut/paste` 剪贴板事件。 |
| **Tier C（Cobrush 桌面壳快捷键）** | `CmdOrCtrl+,`（设置）、`CmdOrCtrl+R / F5`（重载）、`CmdOrCtrl+0`（重置缩放）、`CmdOrCtrl+W`（关闭窗口） | Cobrush Electron 主进程监听 `did-navigate` / `did-navigate-in-page`：进入 `/tools/:toolId` 时动态剥离冲突菜单 accelerator 并在 `before-input-event` 中放行给工具，离开 `/tools/:toolId` 时即时恢复 Cobrush 全局快捷键（`CmdOrCtrl+Q` 与 `F11` 始终保留给宿主）。 |

## 四、接入验收清单

1. `TOOL_REGISTRY` 已声明 `layout`、`themeProtocol` 与完整媒体类型。
2. 跑通 `cd web && pnpm lint && pnpm test`（含 `embeddedToolsGuard.test.ts`、`designDrift.test.ts`、`nativeControlsGuard.test.ts`）、`node --test desktop/test/security.test.mjs` 与 `uv run pytest tests/test_builtin_tools.py`。
3. 浏览器实测覆盖：深/浅双主题与自定义主色实时切换、菜单 hover 与子弹窗圆角倒角、空工作台与新建画布两态生命周期、顶栏模式进出无痕恢复、1440×900 与 1280×720 净高占比、画布/资产库双向互通与导出回传条。
