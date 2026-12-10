# UI 组件选用表

> 页面只组合 `web/src/components/ui/` 组件（原生控件禁令由 `nativeControlsGuard.test.ts` 强制）。

| 场景 | 组件 | 要点 |
|---|---|---|
| 单行文本 / 数字 / URL | `Input` / `InputGroup` | 自带防自动填充；前后缀用 `InputGroupAddon` |
| 密钥 / 令牌 | `SecretInput` | 遮挡显示 + `revealed` 切换 |
| 多行文本 / 就地改名 | `Textarea` / `EditableText` | Enter/失焦保存，Esc 取消 |
| 下拉 / 多选 / 开关 | `Select` / `Checkbox` / `Switch` | 立即生效的启停用 `Switch`，勾选集合用 `Checkbox` |
| 单选 / 紧凑参数 / 分页 | `RadioGroup` / `Segmented` / `Tabs` | 弹层紧凑选项用 `Segmented`；分段切换用 `ToggleGroup` |
| 数值调节 | `Slider` / `NumberInput` | 并排时给 `NumberInput` 传 `stepper={false}` |
| 按钮 / 图标 / 标签 | `Button` / `ui/icons` / `Label` / `MetaTag` | 图标只用 `size="sm|md|lg|xl"`；参数芯片用 `MetaTag` |
| 悬停提示 | `Hint`（`ui/tooltip.tsx`） | 替代原生 `title` |
| 弹窗 / 不可逆确认 | `Dialog` / `ConfirmDialog` | 受控 `open` + `useRetained`；`ConfirmDialog` 的 `confirmText` 写动作本身 |
| 折叠 / 展开 | `Collapse` / `Disclosure` | 错误条展开用 `Collapse`；替代 `<details>` 用 `Disclosure` |
| 换态 / 通知 / 校验定位 | `SwapIcon` / `SwapLabel` / `notify` / `revealInvalidField` | 按钮换态防跳宽用 `SwapLabel`；报错定位用 `revealInvalidField` |
