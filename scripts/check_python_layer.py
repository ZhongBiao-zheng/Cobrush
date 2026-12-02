"""发布构建后比对 python 层：依赖没变而 python 层变了时报出来（ADR-0046）。

python 层（解释器与依赖）的清单摘要是应用内分层更新的依据：摘要和用户本机已装版本一致，就只下载
约 14 MB 的代码层；不一致就退回下载整包。这种退回不会报错，只表现为「更新又变慢了」。本脚本在发布
流水线完整构建之后，拿本次构建的清单和上一个正式版同平台代码层包里的清单比：

- `uv.lock` 与 `scripts/build_release.py` 里的 PYTHON_VERSION 都没变，摘要却变了：列出变化的文件，
  打 `::warning::` 并写进 run 摘要。已知原因：没有现成 wheel、要在 runner 上现场编译的扩展，编译产物
  不可重复，uv 缓存换了一份就会变（2026-12-02 crcmod 在 Windows 上）。
- 依赖或解释器版本变了：摘要变化是预期内的，只在摘要里记一行。

只报不拦：不挡发布，发完看 run 摘要。
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import zipfile

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "src"))
from viewer_server import python_layer  # noqa: E402  标准库实现，与构建脚本、下载器共用

RELEASE = json.loads((REPO / "src/viewer_server/release_sources.json").read_text(encoding="utf-8"))
PYTHON_VERSION = re.compile(r'^PYTHON_VERSION = "([^"]+)"', re.MULTILINE)


def run(*args: str) -> str:
    return subprocess.run(args, cwd=REPO, check=True, capture_output=True, text=True).stdout.strip()


def summary(text: str) -> None:
    print(text)
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as target:
            target.write(f"- {text}\n")


def previous_release(current: str) -> str | None:
    """最近一个正式版的 tag；最近的就是本版（重跑已发布的 tag）时取再上一个。"""
    tags = run("gh", "release", "list", "--exclude-drafts", "--exclude-pre-releases",
               "--limit", "5", "--json", "tagName", "--jq", ".[].tagName").splitlines()
    return next((tag for tag in tags if tag != "v" + current), None)


def manifest_from(archive: Path) -> bytes:
    suffix = "/" + python_layer.MANIFEST
    if archive.suffix == ".zip":
        with zipfile.ZipFile(archive) as source:
            return source.read(next(name for name in source.namelist() if name.endswith(suffix)))
    with tarfile.open(archive) as source:
        member = next(member for member in source.getmembers() if member.name.endswith(suffix))
        return source.extractfile(member).read()


def changed_files(old: bytes, new: bytes) -> list[str]:
    before = {row[0]: row[1:] for row in json.loads(old)["files"]}
    after = {row[0]: row[1:] for row in json.loads(new)["files"]}
    return sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True, help="build_release.py 的 --output")
    parser.add_argument("--platform", required=True)
    args = parser.parse_args()
    current = json.loads((REPO / ".claude-plugin/plugin.json").read_text(encoding="utf-8"))["version"]
    new = (args.output / "GameAtelier/versions" / current / python_layer.MANIFEST).read_bytes()
    previous = previous_release(current)
    if previous is None:
        summary(f"python 层 {args.platform}：没有上一个正式版可比，跳过")
        return 0
    subprocess.run(["git", "fetch", "--quiet", "--no-tags", "--depth=1", "origin",
                    f"refs/tags/{previous}:refs/tags/{previous}"], cwd=REPO, check=True)
    old_python = PYTHON_VERSION.search(run("git", "show", f"{previous}:scripts/build_release.py"))
    new_python = PYTHON_VERSION.search((REPO / "scripts/build_release.py").read_text(encoding="utf-8"))
    python_same = bool(old_python and new_python and old_python.group(1) == new_python.group(1))
    lock_same = subprocess.run(["git", "diff", "--quiet", previous, "--", "uv.lock"], cwd=REPO).returncode == 0
    asset = RELEASE["app_asset"].format(version=previous.removeprefix("v"), platform=args.platform,
                                        ext=RELEASE["archive_ext"][args.platform])
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run(["gh", "release", "download", previous, "--pattern", asset, "--dir", folder],
                       cwd=REPO, check=True)
        old = manifest_from(Path(folder) / asset)
    before, after = python_layer.digest(old), python_layer.digest(new)
    if before == after:
        summary(f"python 层 {args.platform}：与 {previous} 相同（{after[:12]}），用户只需下载代码层")
        return 0
    if not (lock_same and python_same):
        summary(f"python 层 {args.platform}：与 {previous} 不同，uv.lock 或 PYTHON_VERSION 变了，属预期")
        return 0
    files = changed_files(old, new)
    shown = "、".join(files[:10]) + (f" 等 {len(files)} 个" if len(files) > 10 else "")
    message = (f"python 层 {args.platform}：依赖与解释器版本都没变，python 层却和 {previous} 不同"
               f"（{before[:12]} → {after[:12]}），用户这次更新会下载整包。变化的文件：{shown}")
    print(f"::warning::{message}")
    summary(message)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
