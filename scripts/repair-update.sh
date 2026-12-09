#!/usr/bin/env bash
# 源码安装已退役（ADR-0053）：只输出迁移提示。阶段二删除本文件。
cat <<'MSG'
Cobrush 源码安装已停止更新，请改用安装包：
  国内：https://cnb.cool/ZhongBiao-zheng/Cobrush-releases/-/releases/latest
  GitHub：https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest
安装包沿用现在的数据目录。
MSG
exit 1
