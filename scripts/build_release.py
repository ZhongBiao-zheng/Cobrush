"""Build a relocatable distribution from uv's standalone Python and the committed UI."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import zipfile

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync_builtin_tools  # noqa: E402  标准库实现，同步并校验内置 Web 工具
from viewer_server import python_layer  # noqa: E402  标准库实现，与下载器共用同一份清单格式

# 发布文件名与下载器、外壳共用 src/viewer_server/release_sources.json。
RELEASE = json.loads((REPO / "src/viewer_server/release_sources.json").read_text(encoding="utf-8"))

# 解释器补丁版本写死：uv 的「3.11」会随 uv 版本解析到不同补丁版本，python 层就整层变化（release.yml
# 同时锁定 uv 版本）。升级它等于让所有用户下一次更新重新下载整包。
PYTHON_VERSION = "3.11.18"
# What this runtime offers the desktop shell (docs/contracts/desktop-shell.md); the shell reads it
# from versions/<version>/DESKTOP_CONTRACT. 2: bootstrap.py --desktop-start; the page declares its
# drag regions with app-region, reports its theme through window.atelierShell and leaves room for
# the window controls under data-titlebar="overlay". Raise it when the shell starts relying on
# something new, together with DESKTOP_CONTRACT in desktop/src/runtime.mjs.
DESKTOP_CONTRACT = 2


def build_id(payload: Path) -> str:
    """Content digest of what this build adds on top of the interpreter: app/ and the pinned
    requirements. Two builds of the same version share it only when their code is identical, so
    the desktop shell can tell a reinstalled test package from the one it unpacked before."""
    digest = hashlib.sha256()
    files = [payload / "requirements.txt", *(p for p in (payload / "app").rglob("*") if p.is_file())]
    for name in sorted(file.relative_to(payload).as_posix() for file in files):
        digest.update(name.encode("utf-8") + b"\0")
        digest.update(hashlib.sha256((payload / name).read_bytes()).digest())
    return digest.hexdigest()


def write_launchers(folder: Path, *, windows: bool) -> None:
    """Stable entrypoints delegate version selection to the last confirmed runtime."""
    if windows:
        (folder / "启动.bat").write_text(
            '@echo off\nchcp 65001 >nul\nsetlocal\n'
            'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch.ps1"\n'
            'if errorlevel 1 pause\n', encoding="utf-8", newline="\r\n",
        )
        (folder / "launch.ps1").write_text(
            "param([switch]$Service, [string]$DataRoot)\n"
            "$ErrorActionPreference = 'Stop'\n"
            "$version = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'last-good') -Raw).Trim()\n"
            "if ($version -notmatch '^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$') {\n"
            "  throw 'Invalid last-good version. Please download the bundle again.'\n}\n"
            "$runtime = Join-Path $PSScriptRoot ('versions\\' + $version)\n"
            "$env:PYTHONUTF8 = '1'\n"
            "$env:PYTHONPATH = Join-Path $runtime 'app\\src'\n"
            "Remove-Item Env:VIRTUAL_ENV -ErrorAction SilentlyContinue\n"
            "Remove-Item Env:UV_PROJECT_ENVIRONMENT -ErrorAction SilentlyContinue\n"
            "if ($DataRoot) { $env:GAME_ATELIER_DATA_ROOT = $DataRoot }\n"
            "$arguments = @((Join-Path $runtime 'app\\scripts\\bootstrap.py'), '--select-version')\n"
            "if ($Service) { $arguments += '--service' }\n"
            "& (Join-Path $runtime 'python\\python.exe') @arguments\n"
            "exit $LASTEXITCODE\n", encoding="utf-8-sig",
        )
    else:
        launcher = folder / "启动.command"
        launcher.write_text(
            '#!/bin/sh\nset -eu\n'
            'BUNDLE_DIR="$(CDPATH= cd -- "${0%/*}" && pwd)"\n'
            'IFS= read -r VERSION < "$BUNDLE_DIR/last-good"\n'
            'case "$VERSION" in ""|*[!0-9.]*) echo "Invalid last-good version" >&2; exit 1;; esac\n'
            'RUNTIME="$BUNDLE_DIR/versions/$VERSION"\n'
            '# A downloaded archive marks every extracted file; the interpreter is the one exec checks.\n'
            '# Clearing the whole tree costs about a second, so only do it while the mark is there.\n'
            'if command -v xattr >/dev/null 2>&1 \\\n'
            '    && xattr -p com.apple.quarantine "$RUNTIME/python/bin/python3" >/dev/null 2>&1; then\n'
            '  xattr -dr com.apple.quarantine "$BUNDLE_DIR" 2>/dev/null || true\n'
            'fi\n'
            'unset VIRTUAL_ENV UV_PROJECT_ENVIRONMENT\n'
            'export PYTHONPATH="$RUNTIME/app/src"\n'
            '# Double-click launches; the desktop shell passes bootstrap arguments explicitly.\n'
            'if [ "$#" -eq 0 ]; then set -- --select-version; fi\n'
            'exec "$RUNTIME/python/bin/python3" "$RUNTIME/app/scripts/bootstrap.py" "$@"\n',
            encoding="utf-8",
        )
        launcher.chmod(0o755)


def write_checksum(archive: Path) -> None:
    with archive.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    archive.with_name(archive.name + ".sha256").write_text(
        f"{digest}  {archive.name}\n", encoding="utf-8", newline="\n",
    )


def write_app_layer(folder: Path, version: str, archive: Path) -> None:
    """代码层包：与整包同样的 `GameAtelier/versions/<版本>/` 前缀，去掉 python/ 与 tools/ 两个重层。
    应用内更新在本机已有相同 python-layer.json 与 tools-layer.json 时只下载它。"""
    payload = folder / "versions" / version
    files = sorted(p for p in payload.rglob("*")
                   if p.is_file() and p.relative_to(payload).parts[0] not in ("python", "tools"))
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as target:
            for path in files:
                target.write(path, path.relative_to(folder.parent).as_posix())
    else:
        with tarfile.open(archive, "w:gz") as target:
            for path in files:
                target.add(path, path.relative_to(folder.parent).as_posix(), recursive=False)
    write_checksum(archive)


def install_python(output: Path, requirements: Path) -> Path:
    """解释器与依赖装在与版本号无关的固定目录：pip 生成的命令行脚本 shebang 和 dist-info/RECORD 会写进
    安装路径，路径带版本号时 python 层每版都不同（ADR-0046）。shebang 仍写 <output>，所以发布流水线的
    输出目录要保持不变，换目录等于换一份 python 层。"""
    # uv downloads python-build-standalone; pin the interpreter, never copy a local venv.
    subprocess.run(["uv", "python", "install", PYTHON_VERSION, "--no-bin"], check=True)
    executable = Path(subprocess.check_output(
        ["uv", "python", "find", "--managed-python", PYTHON_VERSION], text=True,
    ).strip()).resolve()
    runtime = executable.parent if os.name == "nt" else executable.parent.parent
    target = output / "python-build" / "python"
    shutil.copytree(runtime, target, symlinks=True)
    python = target / ("python.exe" if os.name == "nt" else "bin/python3")
    env = dict(os.environ)
    if os.name == "nt":
        # 没有现成 wheel、在本机现场编译的扩展（如 oss2 依赖的 crcmod），MSVC 默认把编译时间写进 PE 头，
        # 每编一次字节都不同，python 层随之变化，用户更新就会退回下载整包。/Brepro 去掉时间戳，
        # 同一份源码与编译器编出相同的字节（2026-12-02 在 windows-latest 上两次独立编译实测一致）。
        for name in ("CL", "LINK"):
            env[name] = f"{env.get(name, '')} /Brepro".strip()
    subprocess.run([
        # 仅修改已复制进包的解释器；uv 的受管解释器原件保持不动。
        "uv", "pip", "install", "--python", str(python), "--break-system-packages",
        "--require-hashes",
        "-r", str(requirements),
    ], cwd=REPO, check=True, env=env)
    return target


def current_version() -> str:
    return json.loads((REPO / ".claude-plugin/plugin.json").read_text(encoding="utf-8"))["version"]


def write_code(payload: Path, version: str) -> None:
    """版本目录里 python 以外的部分（代码层，不含 python-layer.json）。快速通道
    （scripts/repack_release.py，ADR-0047）在 Linux 上用同一段代码给三个平台生成。"""
    payload.mkdir(parents=True, exist_ok=False)
    subprocess.run([
        "uv", "export", "--locked", "--no-dev", "--no-emit-project", "--no-header",
        "--output-file", str(payload / "requirements.txt"),
    ], cwd=REPO, check=True, stdout=subprocess.DEVNULL)
    app = payload / "app"
    app.mkdir()
    for name in ("src", "web/dist", "scripts", "skills", ".claude-plugin", "plugins", "tools"):
        excluded = ["__pycache__", "*.pyc"]
        if name == "scripts":
            excluded.append("agent_eval")
        shutil.copytree(REPO / name, app / name, ignore=shutil.ignore_patterns(*excluded))
    for name in ("pyproject.toml", "uv.lock", ".python-version", "LICENSE"):
        shutil.copy2(REPO / name, app / name)
    (payload / "VERSION").write_text(version + "\n", encoding="utf-8")
    (payload / "DESKTOP_CONTRACT").write_text(f"{DESKTOP_CONTRACT}\n", encoding="utf-8")
    (payload / "BUILD_ID").write_text(build_id(payload) + "\n", encoding="utf-8")


def install_tools(payload: Path, *, cache_dir: Path | None = None) -> Path:
    """按 tools/manifest.lock.json 下载校验内置工具（如 PhotoCraft + CJK 字体）并放进 payload/tools。"""
    target = payload / "tools"
    sync_builtin_tools.sync(
        target,
        lock_path=REPO / "tools" / "manifest.lock.json",
        cache_dir=cache_dir or sync_builtin_tools.DEFAULT_CACHE,
        force=True,
    )
    return target


def build(output: Path, platform: str, *, tools_cache: Path | None = None) -> Path:
    version = current_version()
    output = output.resolve()
    folder = output / "GameAtelier"
    payload = folder / "versions" / version
    write_code(payload, version)
    (folder / "updates").mkdir()
    for pointer in ("current", "last-good"):
        (folder / pointer).write_text(version + "\n", encoding="utf-8")
    shutil.move(install_python(output, payload / "requirements.txt"), payload / "python")
    (payload / python_layer.MANIFEST).write_bytes(python_layer.build_manifest(payload))
    install_tools(payload, cache_dir=tools_cache)
    (payload / python_layer.TOOLS_MANIFEST).write_bytes(
        python_layer.build_manifest(payload, layer_name="tools")
    )
    write_launchers(folder, windows=os.name == "nt")
    archive = Path(shutil.make_archive(
        str(output / f"GameAtelier-{version}-{platform}"),
        "zip" if os.name == "nt" else "gztar",
        root_dir=folder.parent, base_dir=folder.name,
    ))
    write_checksum(archive)
    app = output / RELEASE["app_asset"].format(
        version=version, platform=platform, ext=".zip" if os.name == "nt" else ".tar.gz")
    write_app_layer(folder, version, app)
    manifest = (payload / python_layer.MANIFEST).read_bytes()
    tools_manifest = (payload / python_layer.TOOLS_MANIFEST).read_bytes()
    print(f"python layer: {python_layer.digest(manifest)}")
    print(f"tools layer: {python_layer.digest(tools_manifest)}")
    for built in (archive, app):
        print(f"{built.name}: {built.stat().st_size / 1024**2:.1f} MiB")
    return archive


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--platform", choices=("windows-x64", "macos-arm64", "linux-x64"), required=True)
    parser.add_argument("--tools-cache", type=Path, default=None)
    args = parser.parse_args()
    build(args.output, args.platform, tools_cache=args.tools_cache)
