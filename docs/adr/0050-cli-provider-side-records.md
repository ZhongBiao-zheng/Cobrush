---
status: accepted
---

# CLI 供应商记录与子进程

HTTP 平台继续遵循 [ADR-0049](0049-platform-expansion-storage-and-routing.md)。依赖本机程序的供应商可以使用独立的 Provider 枚举。每个新值必须登记在 `keys.SIDE_RECORDS`，由供应商和版本共同确定旁路文件名。

写入时按表拆分记录，保存供应商及其在完整列表中的位置。读取时按位置合并有效记录，跳过重复的供应商版本或别名。移除供应商时同时删除对应旁路文件。国内即梦沿用 `jimeng-cli-provider.json` 和原有格式。旧版本可以读取主配置；它们只会显示自己认识的旁路文件中的供应商。

CLI 共用 `cli_process.run_json`，以参数列表启动子进程，凭证通过子进程环境传递。调用方提供截止时间、取消条件以及是否保留诊断输出。流式协议可以在读到事件时停止进程树。厂商命令、重试判断与错误翻译由各适配器负责。

## Antigravity 的执行限制

每次文字调用从 stdin 接收一条用户消息，在 `.runtime/agy-runs/` 下新建空目录，调用结束后清理。CLI 使用 `--sandbox`、`--disable-slash-commands`、`agentMode: default` 和 `useG1Credits: false`。输出流出现工具步骤就终止整个进程树，该轮按失败处理。厂商工具读取文件与上报步骤的先后顺序尚未核实。模型只用于单轮纯文字节点。
