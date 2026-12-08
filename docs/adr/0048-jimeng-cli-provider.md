---
status: accepted
---

# 本机即梦 CLI 供应商与逐次积分确认

即梦账号持有模型使用权与积分。Cobrush 在供应商页管理本机 CLI 登录和模型刷新，由 CLI 完成浏览器授权。设备凭据只存于等待线程的内存。模型 ID 取自账号目录，产品按官方展示名匹配能力表。缺少对应能力记录时使用保守默认规格。

每次生成先保存即梦节点，再对该节点执行只读的 `node quote`。直接执行 `--run` 可能在厂商阈值内立即扣费，`--credit-ceiling 0` 也允许零积分任务立即提交，两者都无法保证用户先看到报价。Web 与两个 Agent 共用报价记录。Auto 也等待用户确认。积分独立显示，人民币阈值不适用。

每条报价冻结模型、参数及参考图内容摘要。用户同意后，服务端在文件锁内把报价分配给一个 Job。Runner 先用报价积分作上限执行 `node confirm` 换取批准 token（只签发批准、不提交；CLI 1.5.1 的 `node run` 不接受 `--credit-ceiling`），再落盘提交 ID，最后 `node run --credit-token` 执行原节点；token 只在内存里使用。报价变了在 confirm 这一步就被拒，不会提交。响应丢失时按原 ID 查询。只有即梦明确允许重新提交时，才重新 confirm 后以同一 ID 重发一次。取消等待后即梦端仍可能完成任务并扣积分。

取消报价只删除本地未认领记录。即梦草稿不会扣费，删除远端节点需要单独的三步批准。Cobrush 保留远端草稿，用户可在即梦「Cobrush」画布中管理。MCP、局域网网关与借用渠道在本版没有积分确认界面，拒绝即梦模型提交。

即梦 CLI 供应商记录不写进 `keys.json`，单独存 `.config/jimeng-cli-provider.json`（`{provider: KeySpec, index}`），新版本读 `keys.json` 后合并回列表、写入时再拆出。原因：5.150.2 及更早版本的供应商枚举不认 `jimeng_cli`，写进 `keys.json` 会让整份文件校验失败、所有供应商消失；客户端新版起不来会自动回到上一版，这个风险用户无法预知。2026-12-02 用 v5.150.2 的 `read_keys_db` / `find_by_alias` / `list_jobs` 实测读新写出的数据：其他供应商照常读出，即梦 CLI 不出现，两条即梦 Job 照常列出。此前开发构建写进 `keys.json` 的即梦行，读取时照常合并，下一次写入自动移出。


## 字段核对（2026-12-02，CLI 1.5.1）

回执字段按本机 `dreamina-canvas schema` 核对后定稿，集中在 `lib/jimeng_cli_contract.py`；能力表 `data/jimeng_model_caps.json` 按 `model ls`（无需登录）的真实目录生成，分辨率大小写与比例因模型而异（如 Wan / HappyHorse / 影灵用 `720P`，Seedance 用 `720p`）。模型目录因账号而异，表里查不到的模型用保守默认，参数不合法时在报价阶段被拒，不会扣费。全能参考（m2v）各类型参考上限与必需类型记在 `m2v_refs` / `m2v_requires`（2026-12-08 起支持视频、音频参考，上传时带 `--type`）。没有 t2v 模式的模型记 `t2v: false`，`max_frames` 取 `first_last_frame` 模式的参考上限（HappyHorse、Seedance 1.0 Fast 只收首帧）。
