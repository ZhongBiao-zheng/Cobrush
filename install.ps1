<#
  源码安装已退役（ADR-0053）：只输出迁移提示。阶段二删除本文件。
  -Sync 由旧版一键启动器在每次启动时调用，静默退出，提示由 scripts\self_update.py 给出。
#>

param([switch]$Uninstall, [switch]$Sync)

if ($Sync) { exit 0 }
Write-Host "Cobrush 源码安装已停止更新，请改用安装包："
Write-Host "  国内：https://cnb.cool/ZhongBiao-zheng/Cobrush-releases/-/releases/latest"
Write-Host "  GitHub：https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest"
Write-Host "安装包沿用现在的数据目录。"
exit 1
