"""补丁版快速通道（ADR-0047）：上一版整包 + 当前代码 → 新版整包与代码层包。

python 层（解释器与依赖）、启动器、`updates/` 原样取自上一版整包，条目元数据（权限位、链接）不变；
python 文件边复制边按上一版的 python-layer.json 校验。版本目录里 python 以外的部分由
build_release.write_code 生成，与完整流程同一段代码。在 Linux 上给三个平台打包。
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_release  # noqa: E402
from build_release import RELEASE, python_layer  # noqa: E402

ROOT = "GameAtelier"


class RepackError(RuntimeError):
    pass


def _previous_version(names: list[str]) -> str:
    versions = set()
    for name in names:
        parts = PurePosixPath(name).parts
        if len(parts) > 2 and parts[:2] == (ROOT, "versions"):
            versions.add(parts[2])
    if len(versions) != 1:
        raise RepackError(f"上一版整包应只含一个版本目录，实际：{sorted(versions)}")
    return versions.pop()


class _Layer:
    """按清单核对复制过来的 python 条目：每个文件的 sha256、大小、可执行位，每个链接的目标，缺一不可。"""

    def __init__(self, manifest: bytes, *, check_mode: bool):
        body = json.loads(manifest)
        self.files = {name: (sha, size, executable) for name, sha, size, executable in body["files"]}
        self.links = dict(body["links"])
        self.check_mode = check_mode
        self.seen: dict[str, tuple[str, int]] = {}

    def file(self, relative: str, sha: str, size: int, mode: int) -> None:
        if "__pycache__" in relative.split("/"):
            return
        expected = self.files.get(relative)
        if expected is None:
            raise RepackError(f"python 层多出清单里没有的文件：{relative}")
        if (sha, size) != expected[:2]:
            raise RepackError(f"python 层文件与清单不符：{relative}")
        if self.check_mode and bool(mode & 0o100) != expected[2]:
            raise RepackError(f"python 层文件可执行位与清单不符：{relative}")
        self.seen[relative] = (sha, size)

    def hardlink(self, relative: str, source: str, mode: int) -> None:
        if source not in self.seen:
            raise RepackError(f"python 层硬链接指向未出现的文件：{relative}")
        self.file(relative, *self.seen[source], mode)

    def link(self, relative: str, target: str) -> None:
        if self.links.get(relative) != target:
            raise RepackError(f"python 层链接与清单不符：{relative} -> {target}")
        self.seen[relative] = (target, 0)

    def finish(self) -> None:
        missing = (set(self.files) | set(self.links)) - set(self.seen)
        if missing:
            raise RepackError(f"python 层缺 {len(missing)} 项，例如 {sorted(missing)[:5]}")


def _split(name: str, old: str) -> tuple[str, str | None]:
    """上一版整包里的条目归类：pointer（重写）、drop（旧代码层）、python（改名复制）、keep（原样）。"""
    parts = PurePosixPath(name).parts
    if not parts or parts[0] != ROOT or ".." in parts:
        raise RepackError(f"上一版整包含意外路径：{name}")
    if len(parts) == 2 and parts[1] in ("current", "last-good"):
        return "pointer", None
    if len(parts) >= 3 and parts[1] == "versions":
        if parts[2] != old:
            raise RepackError(f"上一版整包含其他版本：{name}")
        if len(parts) >= 4 and parts[3] == "python":
            return "python", "/".join(parts[3:])
        return "drop", None
    return "keep", None


def _new_tree(stage: Path) -> list[Path]:
    """新版本目录（不含 python）的目录与文件，父目录在前。"""
    return sorted((stage / ROOT / "versions").rglob("*"))


def _add_tar_tree(target: tarfile.TarFile, stage: Path) -> bool:
    for path in _new_tree(stage):
        target.add(path, path.relative_to(stage).as_posix(), recursive=False)
    return True


def _add_zip_tree(target: zipfile.ZipFile, stage: Path) -> bool:
    for path in _new_tree(stage):
        target.write(path, path.relative_to(stage).as_posix())
    return True


def _repack_tar(previous: Path, archive: Path, stage: Path, version: str, manifest: bytes) -> None:
    prefix = f"{ROOT}/versions/{version}/"
    layer = _Layer(manifest, check_mode=True)
    with tarfile.open(previous, "r:gz") as source, tarfile.open(archive, "w:gz") as target:
        members = source.getmembers()
        old = _previous_version([m.name for m in members])
        added = False
        for member in members:
            kind, relative = _split(member.name, old)
            if kind in ("pointer", "drop"):
                continue
            entry = copy.copy(member)
            # 长路径记在 PAX 头的 path / linkpath 里，写出时会盖掉改过的 name / linkname，删掉让它按新名字重写。
            entry.pax_headers = {k: v for k, v in member.pax_headers.items() if k not in ("path", "linkpath")}
            data = None
            if kind == "python":
                entry.name = prefix + relative
                if entry.islnk():
                    link_kind, link_relative = _split(entry.linkname, old)
                    if link_kind != "python":
                        raise RepackError(f"python 层硬链接指向层外：{member.name}")
                    entry.linkname = prefix + link_relative
                    layer.hardlink(relative, link_relative, entry.mode)
                elif entry.issym():
                    layer.link(relative, entry.linkname)
                elif entry.isfile():
                    data = source.extractfile(member).read()
                    layer.file(relative, hashlib.sha256(data).hexdigest(), len(data), entry.mode)
                elif not entry.isdir():
                    raise RepackError(f"python 层含特殊文件：{member.name}")
            elif entry.isfile():
                data = source.extractfile(member).read()
            elif not (entry.isdir() or entry.issym()):
                raise RepackError(f"上一版整包含特殊文件：{member.name}")
            target.addfile(entry, io.BytesIO(data) if data is not None else None)
            if not added and kind == "keep" and member.name.rstrip("/") == f"{ROOT}/versions":
                added = _add_tar_tree(target, stage)
        layer.finish()
        if not added:
            _add_tar_tree(target, stage)
        for pointer in ("current", "last-good"):
            data = (version + "\n").encode()
            info = tarfile.TarInfo(f"{ROOT}/{pointer}")
            info.size, info.mode, info.mtime = len(data), 0o644, members[0].mtime
            target.addfile(info, io.BytesIO(data))


def _repack_zip(previous: Path, archive: Path, stage: Path, version: str, manifest: bytes) -> None:
    prefix = f"{ROOT}/versions/{version}/"
    # Windows 上 python 的可执行位来自扩展名，zip 的权限位不可靠，只比对内容。
    layer = _Layer(manifest, check_mode=False)
    with zipfile.ZipFile(previous) as source, \
            zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as target:
        infos = source.infolist()
        old = _previous_version([i.filename for i in infos])
        added = False
        for info in infos:
            kind, relative = _split(info.filename, old)
            if kind in ("pointer", "drop"):
                continue
            name = prefix + relative + ("/" if info.is_dir() and not relative.endswith("/") else "") \
                if kind == "python" else info.filename
            entry = zipfile.ZipInfo(name, info.date_time)
            entry.external_attr, entry.create_system = info.external_attr, info.create_system
            if info.is_dir():
                target.writestr(entry, b"")
            else:
                entry.compress_type = zipfile.ZIP_DEFLATED
                data = source.read(info)
                if kind == "python":
                    layer.file(relative, hashlib.sha256(data).hexdigest(), len(data), 0)
                target.writestr(entry, data)
            if not added and kind == "keep" and info.filename.rstrip("/") == f"{ROOT}/versions":
                added = _add_zip_tree(target, stage)
        layer.finish()
        if not added:
            _add_zip_tree(target, stage)
        for pointer in ("current", "last-good"):
            target.writestr(f"{ROOT}/{pointer}", (version + "\n").encode(), zipfile.ZIP_DEFLATED)


def _read_previous(previous: Path) -> tuple[bytes, bytes]:
    """上一版整包里的 python-layer.json 与 requirements.txt。"""
    names = (python_layer.MANIFEST, "requirements.txt")
    if previous.name.endswith(".zip"):
        with zipfile.ZipFile(previous) as source:
            old = _previous_version(source.namelist())
            found = [source.read(f"{ROOT}/versions/{old}/{name}") for name in names]
    else:
        with tarfile.open(previous, "r:gz") as source:
            old = _previous_version(source.getnames())
            found = [source.extractfile(f"{ROOT}/versions/{old}/{name}").read() for name in names]
    return found[0], found[1]


def repack(previous: Path, output: Path, platform: str) -> Path:
    version = build_release.current_version()
    ext = RELEASE["archive_ext"][platform]
    if not previous.name.endswith(ext):
        raise RepackError(f"{platform} 的整包应是 {ext}：{previous.name}")
    output = output.resolve()
    stage = output / "stage"
    payload = stage / ROOT / "versions" / version
    build_release.write_code(payload, version)
    manifest, requirements = _read_previous(previous)
    if (payload / "requirements.txt").read_bytes() != requirements:
        raise RepackError("依赖与上一版不同，python 层不能复用，请走完整流程。")
    (payload / python_layer.MANIFEST).write_bytes(manifest)
    archive = output / RELEASE["asset"].format(version=version, platform=platform, ext=ext)
    (_repack_zip if ext == ".zip" else _repack_tar)(previous, archive, stage, version, manifest)
    build_release.write_checksum(archive)
    app = output / RELEASE["app_asset"].format(version=version, platform=platform, ext=ext)
    build_release.write_app_layer(stage / ROOT, version, app)
    shutil.rmtree(stage)
    print(f"python layer: {python_layer.digest(manifest)}")
    for built in (archive, app):
        print(f"{built.name}: {built.stat().st_size / 1024**2:.1f} MiB")
    return archive


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--previous", type=Path, required=True, help="上一版该平台的整包")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--platform", choices=tuple(RELEASE["archive_ext"]), required=True)
    args = parser.parse_args()
    try:
        repack(args.previous, args.output, args.platform)
    except RepackError as error:
        print(f"::error::{error}")
        sys.exit(1)
