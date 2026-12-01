# 项目规范

由 `LESSONS.md` 晋升：同一条教训在 3 个不同任务里出现后移到这里。改代码前和 `LESSONS.md` 一起读。

## 前端构建和测试顺序运行，不并发

- 规则：`make build`（会清空并重建 `web/dist/`）不和全量 pytest 或全量 vitest 同时跑；需要两者时先构建、再测试。`make verify` 本身是顺序的，手动并行跑才会出事。
- 原因：bootstrap 测试读取仓库 `web/dist`，构建清空目录时测试会误报缺少产物；vitest 同样会假红。
- 证据：2026-09-02 vitest 与 `make build` 并行假红，串行即绿；2026-09-10 pytest 与 `make build` 并发，test_bootstrap 7 个假红；2026-11-02 ComfyUI A 批并行验证 11 个 bootstrap 失败，构建完成后重跑全部通过。

## 新增或修改生成参数，验证从界面保存到真实 caller 的完整链路

- 规则：同一组生成参数（尺寸 `size` / `size_mode` / `ratio`、种子、参考素材、`workflow_inputs` 等）在创作台、画布、内置 Agent、MCP 各入口分别组装。改动或新增参数时，逐个入口核对：草稿保存值、提交时的 JobParams、模拟供应商实际收到的参数和文件。只验单测 caller 不算。
- 原因：创作台重新组装 JobParams，画布另有 `CANVAS_DRAFT_PARAM_FIELDS` 白名单，Agent 和共享快照各有一份组装逻辑；漏一个字段就按默认值（如 AUTO 尺寸）出图。
- 证据：2026-10-25 5.114.3 Agent `set_draft` 只写 size 不写 size_mode；2026-10-27 Agent 建的画布草稿只存 ratio 不存像素 size，16:9 出竖图；2026-11-02 ComfyUI A 批 `workflow_inputs` 两处没传；2026-11-26 共享快照复刻提交丢失视频种子与 MJ 参考。

## 按时间排序的测试用递增时钟，不靠真实时间

- 规则：断言依赖创建时间先后（排序、最新一条、去重窗口）的测试，把模块的 `_now`（或等价时间函数）monkeypatch 成每次调用递增的假时钟。
- 原因：Windows 时钟分辨率粗，连续两次取时可能落在同一刻度，排序断言偶发失败；重跑能过会掩盖问题。
- 证据：2026-10-01 Windows CI 按时间戳排序的断言在同刻度时失败；2026-10-15 PR #126 同类偶发失败靠重跑通过；2026-10-16 PR #128 又修一处。
