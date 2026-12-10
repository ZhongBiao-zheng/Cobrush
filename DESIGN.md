# DESIGN — 视觉与交互判断规范

> 色值 token 见 `web/src/styles/tokens.css`，机械禁区（hex/rgba/shadow/字号/圆角/暗亮前缀/原生控件/直接导 sonner）已由 `designDrift.test.ts` 与 `nativeControlsGuard.test.ts` 强制执行，本文只保留设计判断与交互手感。

## 画廊墙三原则

1. **中性框架**：石墨暗底 / 浅灰亮底承托作品；主色 `--primary` 只给当前状态与主操作（每屏一个主按钮），类型标签走 `--brand-2/3/4`，数据色固定 `--chart-1..5`，状态色固定 `--status-*`。
2. **深度靠玻璃与阶梯，不靠阴影**：无选项的悬浮 chrome 用 `bg-glass backdrop-blur-glass border border-border`；含可选项的弹窗/下拉面板必须**不透明**（`bg-card` 面板 → `bg-popover` 轨道 → `bg-secondary` 选中/hover，越靠背景越深）。画布视口内不用 `backdrop-filter`（防 WebKit 缩放发虚）。
3. **层级优先靠字重与颜色，不靠扩大字号**：`text-xs`（12px 元数据/标签）、`text-sm`（14px 主 UI）、`text-base font-medium`（16px 区块标题）、`text-display font-display`（36px 仅限 hero / 空状态主文案）。数字（日期、数量、耗时、价格）一律 `Inter` + `tabular-nums`，金额统一经 `formatGenerationCost` 显示为 `1.4¥`；等宽字体只用于 `job_id`、路径、seed、URL、代码。

## 交互与动效判断

- **弹窗退场与脏状态**：Dialog 一律受控 `open`，关闭期间用 `useRetained`（含表单用 `useRetainedSession`）保持内容不闪烁；有未保存修改时给 `DialogContent` 传 `dirty` 防误关。
- **表单校验**：错误说明用 `Collapse` 展开，不硬推布局；首个错误字段标 `aria-invalid` 并调用 `revealInvalidField` 滚动聚焦微抖；`<form>` 保持 `autoComplete="off"`；多行输入与搜索框需处理中文输入法组合态（`isImeKeyEvent` / `useImeGuard`），组合期间不触发提交。
- **动效与反馈**：
  - 空间位移动画统一用 `MOTION_SPRING.snappy`；`pop` 仅用于 ≤24px 正向确认图标（`SwapIcon variant="pop"`）。
  - 按钮加载/状态切换用 `SwapLabel` 防止按钮宽度跳动；后台完成或错误经 `lib/notify.ts` 发 toast（不把上游报错原文直接塞进 toast，用 `errorText` / `presentJobError`）。
  - 减弱动态效果（`prefers-reduced-motion`）去掉位移/缩放/模糊，保留 ≤150ms 淡变。
- **进程文案**：一律「X中…」（如「加载中…」「导出中…」「保存中…」），不拟人、不加「请稍候」（禁用「正在X」已由 `designDrift.test.ts` 守卫）。
- **嵌入式工具**：一级工作区 `/tools` 下的专注操作工具一律走 56px 悬停侧栏（0px 额外副顶栏，副动作进侧栏上下文区，离开恢复原导航模式）并实时跟随 Cobrush 深浅主题与动态主色，细则见 `docs/design/embedded-tools.md`（由 `embeddedToolsGuard.test.ts` 守卫）。
