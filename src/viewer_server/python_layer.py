"""python 层（解释器与依赖）的文件清单，以及按清单从本机旧版本复制出一份新的 python 目录。

发布时每个版本目录带一份 `python-layer.json`：`python/` 下每个文件的相对路径、sha256、大小、可执行位，
以及符号链接的目标，按路径排序后以固定格式写出。清单的 sha256 就是这一层的身份：两个版本的清单字节相同，
python 层就相同，应用内更新只需下载代码层，再从本机已装版本按清单复制 python 目录（逐个校验）。

`__pycache__` 里的字节码不进清单：运行时 Python 会往里写新的、也会重写随包的那几个（源文件 mtime
与 pyc 头部记录不一致时），登记进清单会让启动过一次的版本再也对不上。复制时自然跳过，新版首次运行时重新生成。
构建脚本（scripts/build_release.py）与下载器（bundle_download.py）共用这个模块；只用标准库。
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import posixpath

MANIFEST = "python-layer.json"
TOOLS_MANIFEST = "tools-layer.json"
FORMAT = 1
CHUNK = 1024 * 1024


class LayerMismatch(ValueError):
    """本机这份 python 目录与清单不符（缺文件、内容被改过、链接不对）。"""


def _cache(relative: str) -> bool:
    return "__pycache__" in relative.split("/")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while block := source.read(CHUNK):
            digest.update(block)
    return digest.hexdigest()


def build_manifest(payload: Path, *, layer_name: str = "python") -> bytes:
    """`payload/<layer_name>` 的清单字节。不跟随符号链接，链接本身作为一项记下。"""
    files: list[list] = []
    links: list[list] = []
    for folder, dirnames, filenames in os.walk(payload / layer_name, followlinks=False):
        if layer_name == "python":
            dirnames[:] = [name for name in dirnames if name != "__pycache__" or Path(folder, name).is_symlink()]
        for name in [*dirnames, *filenames]:
            path = Path(folder) / name
            relative = path.relative_to(payload).as_posix()
            if layer_name == "python" and _cache(relative):
                continue
            if path.is_symlink():
                links.append([relative, os.readlink(path).replace("\\", "/")])
            elif name in filenames and path.is_file():
                info = path.stat()
                files.append([relative, _sha256(path), info.st_size, bool(info.st_mode & 0o100)])
    files.sort()
    links.sort()
    body = {"format": FORMAT, "files": files, "links": links}
    return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"


def digest(manifest: bytes) -> str:
    return hashlib.sha256(manifest).hexdigest()


def _relative(value, layer_name: str = "python") -> PurePosixPath:
    if not isinstance(value, str):
        raise LayerMismatch(f"{layer_name} 层清单路径无效。")
    path = PurePosixPath(value)
    if (len(path.parts) < 2 or path.parts[0] != layer_name or path.is_absolute() or ".." in path.parts
            or "\\" in value or ":" in value or "\x00" in value):
        raise LayerMismatch(f"{layer_name} 层清单路径无效。")
    return path


def _parse(manifest: bytes, layer_name: str = "python") -> dict:
    try:
        body = json.loads(manifest)
    except ValueError:
        raise LayerMismatch(f"{layer_name} 层清单读不出。") from None
    if (not isinstance(body, dict) or body.get("format") != FORMAT
            or not isinstance(body.get("files"), list) or not isinstance(body.get("links"), list)):
        raise LayerMismatch(f"{layer_name} 层清单格式不对。")
    return body


def _copy_file(entry, donor: Path, target: Path, layer_name: str = "python") -> None:
    if not (isinstance(entry, list) and len(entry) == 4):
        raise LayerMismatch(f"{layer_name} 层清单格式不对。")
    name, expected, size, executable = entry
    relative = _relative(name, layer_name)
    source = donor / relative
    if (source.is_symlink() or not source.is_file()
            or not source.resolve().is_relative_to((donor / layer_name).resolve())):
        raise LayerMismatch(f"本机 {layer_name} 目录缺少 {name}。")
    destination = target / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    hasher = hashlib.sha256()
    copied = 0
    with source.open("rb") as src, destination.open("xb") as dst:
        while block := src.read(CHUNK):
            hasher.update(block)
            copied += len(block)
            dst.write(block)
    if copied != size or hasher.hexdigest() != expected:
        raise LayerMismatch(f"本机 {layer_name} 目录的 {name} 与清单不符。")
    if os.name != "nt":
        destination.chmod(0o755 if executable else 0o644)
    # 保留修改时间：随包的 .pyc 按源文件 mtime 判断是否过期，改了会让首次启动全部重新编译。
    info = source.stat()
    os.utime(destination, ns=(info.st_atime_ns, info.st_mtime_ns))


def _copy_link(entry, donor: Path, target: Path, layer_name: str = "python") -> None:
    if not (isinstance(entry, list) and len(entry) == 2 and isinstance(entry[1], str)):
        raise LayerMismatch(f"{layer_name} 层清单格式不对。")
    relative = _relative(entry[0], layer_name)
    link = entry[1]
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(str(relative)), link))
    if (not link or link.startswith("/") or "\\" in link or ":" in link
            or not (resolved == layer_name or resolved.startswith(f"{layer_name}/"))):
        raise LayerMismatch(f"{layer_name} 层清单里的链接指向 {layer_name} 目录外。")
    source = donor / relative
    if not source.is_symlink() or os.readlink(source).replace("\\", "/") != link:
        raise LayerMismatch(f"本机 {layer_name} 目录的链接 {entry[0]} 与清单不符。")
    destination = target / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    os.symlink(link, destination)


def copy_layer(
    manifest: bytes,
    donor: Path,
    target: Path,
    cancelled=lambda: False,
    *,
    layer_name: str = "python",
) -> None:
    """按清单把 `donor/<layer_name>` 复制成 `target/<layer_name>`，边复制边校验。任何一项不符就抛 LayerMismatch，
    `cancelled()` 为真时抛 InterruptedError；已复制的部分由调用方删掉。`target/<layer_name>` 不能已存在。"""
    body = _parse(manifest, layer_name)
    (target / layer_name).mkdir(parents=True, exist_ok=False)
    for entry in body["files"]:
        if cancelled():
            raise InterruptedError
        _copy_file(entry, donor, target, layer_name)
    for entry in body["links"]:
        _copy_link(entry, donor, target, layer_name)
