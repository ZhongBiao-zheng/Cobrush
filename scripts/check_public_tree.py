"""公开发布仓库 Cobrush-releases 的推送守卫（ADR-0053）。

向公开仓库推送或在其上建 Release 之前运行：目标提交的根目录只允许白名单条目，出现源码目录或任何
其他条目即退出码 1。只依赖标准库与 git，CI 上直接 `python3 scripts/check_public_tree.py`。
"""

from __future__ import annotations

import argparse
import subprocess
import sys

ALLOWED = frozenset({"README.md", "LICENSE", "announcements.json", ".gitattributes"})


def root_entries(repo: str, ref: str) -> list[str]:
    result = subprocess.run(
        ["git", "-C", repo, "ls-tree", "-z", "--name-only", ref],
        capture_output=True, text=True, encoding="utf-8", check=True,
    )
    return [name for name in result.stdout.split("\0") if name]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="公开仓库的检出或 bare 仓库路径")
    parser.add_argument("--ref", default="HEAD", help="要推送或打 tag 的提交")
    args = parser.parse_args()
    entries = root_entries(args.repo, args.ref)
    extra = sorted(set(entries) - ALLOWED)
    if extra:
        print(f"公开仓库 {args.ref} 含白名单外的条目，拒绝推送：{', '.join(extra)}", file=sys.stderr)
        return 1
    print(f"公开仓库 {args.ref} 根目录：{', '.join(entries) or '（空）'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
