# Windows 同事安装清单

面向：拿到 Cobrush 的 Windows 同事。源码安装与插件市场安装已停止更新（ADR-0053），只用安装包。

> 你的作品、设置和 API Key 存放在独立的数据目录（默认 `%USERPROFILE%\game-atelier`），和程序分离。更新或重装都不会覆盖它。

## 安装

1. 在 [Releases](https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest)（国内镜像 [CNB](https://cnb.cool/ZhongBiao-zheng/Cobrush-releases/-/releases/latest)）下载最近一个带安装器的版本：`Cobrush-<版本>-windows-x64-setup.exe`。
2. 双击安装器，点「立即安装」，装完点「开始使用」。首次打开会联网下载运行环境。
3. 按首启向导选数据目录，到控制台的供应商页加一把 API Key。

浏览器提示文件不常下载时在下载列表里选择保留；出现「Windows 已保护你的电脑」点「更多信息」→「仍要运行」。之后的版本在应用内更新。

- [ ] 开始菜单能打开 Cobrush
- [ ] 供应商页加好了 API Key

## 接入 Claude Code / Codex（可选）

在应用里打开「设置 → 本机 Agent 连接」：Claude Code 点「复制命令」在终端运行，Codex 可一键写入配置。

以前用插件市场装过 `game-atelier` 插件，或用 `install.ps1` 链接过 Skill 的，先移除旧入口再按上面接入：

```powershell
claude plugin uninstall game-atelier@atelier
claude plugin marketplace remove atelier
Remove-Item "$env:USERPROFILE\.claude\skills\game-atelier"
```

最后一行只删除旧的链接，不删除数据目录。

## 常见问题

| 现象 | 处理 |
|---|---|
| 端口 5174 被占 | 自动顺延到下一个空闲端口，见数据目录 `.runtime\server.port` |
| API Key 填错 | 控制台的供应商页删掉重加 |
| 更新后数据没了？ | 不会。数据在 `%USERPROFILE%\game-atelier`，和程序分离；如担心可先备份该目录 |

**Key 各人自己配**，别传 keys.json：里面是明文密钥，一份多人用出了问题定位不到人、轮换也得所有人一起换。首启向导就是干这个的。
