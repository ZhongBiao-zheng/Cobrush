"""一键启动的源码更新已退役（ADR-0053）：只输出迁移提示，退出码 0 让启动器照常启动当前版本。

Mac / Linux（scripts/studio.sh）与 Windows（Windows一键启动.bat）共用。阶段二删除本文件。
"""

from __future__ import annotations

import sys

NOTICE = """[提示] Cobrush 源码安装已停止更新，请改用安装包：
  国内：https://cnb.cool/ZhongBiao-zheng/Cobrush-releases/-/releases/latest
  GitHub：https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/latest
安装包沿用现在的数据目录。现在继续启动当前版本。"""


def main() -> int:
    print(NOTICE)
    return 0


if __name__ == "__main__":
    sys.exit(main())
