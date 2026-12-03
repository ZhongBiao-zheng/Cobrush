"""发布流水线的第一步：这次走完整流程还是快速通道，门禁认哪个提交的 CI（ADR-0047）。

只用标准库，在 release.yml 的 plan job 里运行；结果写进 $GITHUB_OUTPUT，原因写进 $GITHUB_STEP_SUMMARY。
"""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys

REPO = Path(__file__).resolve().parent.parent
PLUGIN = ".claude-plugin/plugin.json"
# 发版提交只改这些：plugin.json 只许 version 变（另查），更新日志，重建的界面。
RELEASE_FILES = (PLUGIN, "web/src/lib/changelog.ts")
RELEASE_PREFIXES = ("web/dist/",)
# 快速通道只复用上一版的 python 层与启动器、换代码层；这些之外的改动（依赖、打包、启动与更新、外壳、
# 平台脚本、workflow、新加的顶层文件）都要三平台真机构建与冒烟。
FAST_PREFIXES = ("src/", "web/", "skills/", "plugins/", "tests/", "docs/")
FAST_FILES = (PLUGIN,)
FAST_EXCLUDED = (
    "src/viewer_server/bundle_download.py",
    "src/viewer_server/python_layer.py",
    "tests/test_release_bundle.py",
)
PLATFORMS = {"windows-x64": ".zip", "macos-arm64": ".tar.gz", "linux-x64": ".tar.gz"}
MAX_INSTALLER_AGE = timedelta(days=14)
VERSION = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)")


def glob_regex(pattern: str) -> re.Pattern:
    """GitHub 路径过滤语法：`**` 跨目录，`*` 与 `?` 不跨 `/`。字符组、`+` 等没实现，ci.yml 用到时直接报错，
    不按字面量误判（误判会让门禁借用更早的 CI）。"""
    if any(char in pattern for char in "[]+"):
        raise ValueError(f"ci.yml 的路径规则用了未支持的语法：{pattern}")
    out = ""
    index = 0
    while index < len(pattern):
        if pattern.startswith("**/", index):
            out += "(?:.*/)?"
            index += 3
        elif pattern.startswith("**", index):
            out += ".*"
            index += 2
        elif pattern[index] == "*":
            out += "[^/]*"
            index += 1
        elif pattern[index] == "?":
            out += "[^/]"
            index += 1
        else:
            out += re.escape(pattern[index])
            index += 1
    return re.compile(out + r"\Z")


def ci_path_patterns(workflow: str) -> list[str]:
    """ci.yml 里 push 触发的 paths 列表（按出现顺序）。只认本仓库 ci.yml 的写法。"""
    block = re.search(r"\n  push:\n(?:    .*\n)*?    paths:\n((?:      - .*\n|\s*#.*\n)+)", workflow)
    if not block:
        raise ValueError("ci.yml 里找不到 push.paths")
    return [re.sub(r"^\s*- ['\"]?(.*?)['\"]?\s*$", r"\1", line)
            for line in block.group(1).splitlines() if line.strip().startswith("- ")]


def ci_runs_for(files: list[str], patterns: list[str]) -> bool:
    """按 GitHub 的规则：一个文件取最后一条匹配它的规则，`!` 开头为排除；有一个文件被包含就会跑。"""
    compiled = [(p.startswith("!"), glob_regex(p.removeprefix("!"))) for p in patterns]
    for name in files:
        included = False
        for negative, regex in compiled:
            if regex.match(name):
                included = not negative
        if included:
            return True
    return False


def git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=REPO, check=True, capture_output=True,
                          text=True, encoding="utf-8").stdout


def changed(base: str, head: str) -> list[str]:
    return [line for line in git("diff", "--name-only", "--no-renames", base, head).splitlines() if line]


def plugin_only_version_changed(base: str, head: str) -> bool:
    def body(commit: str) -> dict:
        data = json.loads(git("show", f"{commit}:{PLUGIN}"))
        data.pop("version", None)
        return data
    return body(base) == body(head)


def release_only(commit: str, ci_patterns: list[str]) -> bool:
    """这个提交只改了发版文件，或者只改了 CI 本来就不跑的文档。"""
    parent = commit + "^"
    files = changed(parent, commit)
    for name in files:
        if name in RELEASE_FILES or name.startswith(RELEASE_PREFIXES):
            continue
        if not ci_runs_for([name], ci_patterns):
            continue
        return False
    return PLUGIN not in files or plugin_only_version_changed(parent, commit)


def code_commit(sha: str, ci_patterns: list[str]) -> str:
    """从 sha 沿第一父提交往回走，跳过只改发版文件或纯文档的提交，返回第一个代码提交。"""
    for commit in git("rev-list", "--first-parent", "--max-count=50", sha).split():
        if len(git("rev-list", "--parents", "-n", "1", commit).split()) < 2:
            return commit
        if not release_only(commit, ci_patterns):
            return commit
    return sha


def fast_blockers(files: list[str]) -> list[str]:
    return [name for name in files
            if name in FAST_EXCLUDED
            or not (name in FAST_FILES or name.startswith(FAST_PREFIXES) or name.endswith(".md"))]


def _shown(names: list[str]) -> str:
    return ", ".join(names[:20]) + (f" …共 {len(names)} 个" if len(names) > 20 else "")


def blocker_reasons(tag: str, blockers: list[str]) -> list[str]:
    """按规则分开写：白名单里专门排除的（更新与分层清单），和白名单之外的。"""
    excluded = [name for name in blockers if name in FAST_EXCLUDED]
    outside = [name for name in blockers if name not in FAST_EXCLUDED]
    reasons = []
    if excluded:
        reasons.append(f"规则「应用内更新与分层清单要三平台真机冒烟」：自 {tag} 起改了 {_shown(excluded)}")
    if outside:
        reasons.append("规则「只改 src/ web/ skills/ plugins/ tests/ docs/、*.md 与 plugin.json 才走快速通道」："
                       f"自 {tag} 起改了 {_shown(outside)}")
    return reasons


def _gh(path: str):
    return json.loads(subprocess.run(["gh", "api", path], check=True, capture_output=True,
                                     text=True, encoding="utf-8").stdout)


def releases(repo: str) -> list[dict]:
    """已发布的 Release，GitHub 标为 latest 的排第一（客户端查的就是它，版本号可能换过号段），其余按发布时间倒序。"""
    latest_tag = _gh(f"repos/{repo}/releases/latest")["tag_name"]
    published = [item for item in _gh(f"repos/{repo}/releases?per_page=100")
                 if not item["draft"] and not item["prerelease"]]
    return sorted(published, key=lambda r: r["tag_name"] != latest_tag)


def asset_names(release: dict) -> set[str]:
    return {asset["name"] for asset in release.get("assets", [])}


def full_archives(version: str) -> list[str]:
    return [f"GameAtelier-{version}-{platform}{ext}" for platform, ext in PLATFORMS.items()]


def latest(published: list[dict]) -> dict | None:
    """published 已按 releases() 排好：第一个就是 GitHub 的 latest。"""
    return published[0] if published else None


def installer_release(published: list[dict]) -> dict | None:
    """最近一个带桌面安装器（dmg 与 setup.exe）的版本：快速通道的 Release 说明指向它。"""
    candidates = (r for r in published
                  if any(n.endswith(".dmg") for n in asset_names(r))
                  and any(n.endswith("-setup.exe") for n in asset_names(r)))
    return max(candidates, key=lambda r: r["published_at"], default=None)


def decide(*, sha: str, version: str, mode: str, event: str, published: list[dict],
           now: datetime) -> dict:
    """返回 mode、previous、ci_sha、installer_tag、installer_assets、reasons。"""
    if not VERSION.fullmatch(version.removeprefix("v")):
        raise ValueError(f"不是正式三段版本：{version}")
    ci_patterns = ci_path_patterns((REPO / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
    result = {"mode": "full", "previous": "", "ci_sha": code_commit(sha, ci_patterns),
              "installer_tag": "", "installer_assets": "", "reasons": []}
    reasons = result["reasons"]
    if mode == "full":
        reasons.append("规则「dispatch 指定 mode=full」")
        return result
    previous = latest(published)
    if previous is None:
        reasons.append("规则「要有上一版可复用」：没有已发布的版本")
    else:
        tag = previous["tag_name"]
        result["previous"] = tag
        # 祖先关系就说明上一版更旧；不比版本号大小（号段可能换过，例如 5.150 → 0.5）。
        if tag == "v" + version and event != "workflow_dispatch":
            reasons.append(f"规则「上一版不能是本版」：{tag} 已发布")
        elif subprocess.run(["git", "merge-base", "--is-ancestor", tag, sha], cwd=REPO).returncode:
            reasons.append(f"规则「上一版必须是本提交的祖先」：{tag} 不是")
        else:
            missing = [n for n in full_archives(tag.removeprefix("v")) if n not in asset_names(previous)]
            if missing:
                reasons.append(f"规则「上一版三平台整包齐全」：{tag} 缺 {', '.join(missing)}")
            if mode != "fast":
                reasons += blocker_reasons(tag, fast_blockers(changed(tag, sha)))
    installer = installer_release(published)
    if installer is None:
        reasons.append("规则「首次安装要能指向带安装包的版本」：找不到带 dmg 与 setup.exe 的版本")
    else:
        result["installer_tag"] = installer["tag_name"]
        result["installer_assets"] = " ".join(sorted(
            n for n in asset_names(installer) if n.endswith((".dmg", "-setup.exe"))))
        if mode != "fast":
            published_at = datetime.fromisoformat(installer["published_at"])
            age = now - published_at
            if age > MAX_INSTALLER_AGE:
                elapsed = f"已 {age.days} 天" if age.days > MAX_INSTALLER_AGE.days else f"已超过 {age.days} 天"
                reasons.append(f"规则「安装包不超过 {MAX_INSTALLER_AGE.days} 天」："
                               f"{installer['tag_name']} 发布于 {published_at.date()}，{elapsed}")
    if not reasons:
        result["mode"] = "fast"
    return result


def summary(version: str, result: dict) -> str:
    fast = result["mode"] == "fast"
    lines = [f"## {version}：{'快速通道' if fast else '完整流程'}"]
    if fast:
        lines.append(f"- 复用 {result['previous']} 的 python 层与启动器；首次安装指向 {result['installer_tag']}")
    lines.append(f"- 门禁查 {result['ci_sha'][:12]} 的 CI")
    lines += [f"- 不走快速通道：{reason}" for reason in result["reasons"]]
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--sha", required=True)
    parser.add_argument("--event", required=True)
    parser.add_argument("--ref-name", default="")
    parser.add_argument("--mode", default="auto")
    parser.add_argument("--repo", required=True)
    args = parser.parse_args()
    mode = args.mode or "auto"
    if mode not in ("auto", "full", "fast"):
        parser.error(f"mode 只能是 auto / full / fast：{mode}")
    version = json.loads((REPO / PLUGIN).read_text(encoding="utf-8"))["version"]
    if args.event == "push" and args.ref_name != "v" + version:
        print(f"::error::tag {args.ref_name} 与 plugin.json 版本 {version} 不一致")
        return 1
    result = decide(sha=args.sha, version=version, mode=mode, event=args.event,
                    published=releases(args.repo), now=datetime.now(timezone.utc))
    text = summary(version, result)
    print(text)
    if mode == "fast" and result["mode"] != "fast":
        print("::error::指定了快速通道但条件不满足：" + "；".join(result["reasons"]))
        return 1
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(text)
    if path := os.environ.get("GITHUB_OUTPUT"):
        with open(path, "a", encoding="utf-8") as stream:
            for key in ("mode", "previous", "ci_sha", "installer_tag", "installer_assets"):
                stream.write(f"{key}={result[key]}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
