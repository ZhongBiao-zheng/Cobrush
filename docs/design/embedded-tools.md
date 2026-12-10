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
2. **零常驻副顶栏**：专注工具内容区顶部不得再叠一层常驻工具副顶栏（1440×900 视口下工具内容可用净高占比 ≥ 93%）。返回目录、导出接管切换、来源关联、渲染/重载/关闭等上下文操作一律通过 `useRegisterToolChrome`（`web/src/tools/ToolChromeContext.tsx`）注册到左侧 56px 窄轨上下文区。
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
- **运行期实时跟随**：宿主经 `watchTheme()` 监听 `<html class / style>` 变化，向同源 iframe 发送 `{ type: 'cobrush:set-theme', dark, themeJson, cssVars }`。工具运行时实时更新内部主题（深/浅表面阶梯、发丝边框、动态 `--primary` 主色与 `--primary-foreground` 对比文字），无需重载页面。
- **嵌入态净化**：通过 `?embed=cobrush` 隐藏第三方社区外链（网站、Discord、GitHub、外部教程）与自动更新提示；无传入文件时按产品偏好直达工作区，不展示第三方独立营销欢迎页。
- **故障与缺失兜底**：宿主加载态、资源未就绪态、WASM 中止态均使用 `bg-card border-border rounded-xl` 卡片与 `components/ui/button` 控件，不暴露裸英文堆栈给普通用户。

## 三、接入验收清单

1. `TOOL_REGISTRY` 已声明 `layout`、`themeProtocol` 与完整媒体类型。
2. 跑通 `cd web && pnpm lint && pnpm test`（含 `embeddedToolsGuard.test.ts`、`designDrift.test.ts`、`nativeControlsGuard.test.ts`）与 `uv run pytest tests/test_builtin_tools.py`。
3. 浏览器实测覆盖：深/浅双主题与自定义主色实时切换、顶栏模式进出无痕恢复、1440×900 与 1280×720 净高占比、画布/资产库双向互通与导出回传条。
