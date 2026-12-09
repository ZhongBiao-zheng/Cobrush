@echo off
chcp 65001 >nul
rem 源码安装已退役（ADR-0053）：只输出迁移提示。阶段二删除本文件。
echo Cobrush 源码安装已停止更新，请改用安装包：
echo   国内：https://cnb.cool/ZhongBiao-zheng/Cobrush-releases/-/releases/latest
echo   GitHub：https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest
echo 安装包沿用现在的数据目录。
pause
exit /b 1
