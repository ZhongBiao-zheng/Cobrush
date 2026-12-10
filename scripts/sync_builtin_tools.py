"""Download, verify, and stage built-in web tools declared in tools/manifest.lock.json.

Uses only the Python standard library so CI and scripts/build_release.py can invoke it
with `uv run --no-project` and zero extra dependencies.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import sys
import urllib.error
import urllib.request
import zipfile

REPO = Path(__file__).resolve().parent.parent
DEFAULT_LOCK = REPO / "tools" / "manifest.lock.json"
DEFAULT_TARGET = REPO / ".cache" / "builtin-tools"
DEFAULT_CACHE = REPO / ".cache" / "builtin-tools-downloads"
SYNC_MARKER = ".synced.json"
CHUNK = 1024 * 1024


class ToolSyncError(RuntimeError):
    """Raised when a locked tool asset cannot be fetched, verified, or safely unpacked."""


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while block := source.read(CHUNK):
            digest.update(block)
    return digest.hexdigest()


def _download_verified(
    urls: list[str],
    expected_sha256: str | None,
    dest: Path,
    *,
    timeout: int = 120,
) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file():
        if expected_sha256 is None or _sha256_file(dest) == expected_sha256:
            return dest
        dest.unlink(missing_ok=True)

    errors: list[str] = []
    part = dest.with_name(dest.name + ".part")
    for url in urls:
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Cobrush-ToolSync/1"})
            with urllib.request.urlopen(request, timeout=timeout) as response, part.open("wb") as out:
                digest = hashlib.sha256()
                while block := response.read(CHUNK):
                    digest.update(block)
                    out.write(block)
            actual = digest.hexdigest()
            if expected_sha256 is not None and actual != expected_sha256:
                part.unlink(missing_ok=True)
                raise ToolSyncError(
                    f"{dest.name} SHA-256 校验失败：期望 {expected_sha256}，实际 {actual}（来源 {url}）"
                )
            part.replace(dest)
            return dest
        except (OSError, urllib.error.URLError, ToolSyncError) as error:
            part.unlink(missing_ok=True)
            errors.append(f"{url}: {error}")
    raise ToolSyncError(f"无法下载内置工具资源 {dest.name}：" + "；".join(errors))


def _safe_extract_zip(archive_path: Path, dest: Path, *, strip_prefix: str = "") -> None:
    prefix = strip_prefix.strip("/")
    dest_resolved = dest.resolve()
    with zipfile.ZipFile(archive_path) as archive:
        for info in archive.infolist():
            raw = info.filename.replace("\\", "/")
            if not raw or raw.startswith("/") or ":" in raw:
                raise ToolSyncError(f"压缩包包含非法路径：{info.filename}")
            parts = PurePosixPath(raw).parts
            if ".." in parts:
                raise ToolSyncError(f"压缩包包含越界路径：{info.filename}")
            if prefix:
                if parts[0] != prefix:
                    continue
                parts = parts[1:]
                if not parts:
                    continue
            target = (dest / Path(*parts)).resolve()
            if not target.is_relative_to(dest_resolved):
                raise ToolSyncError(f"压缩包解压目标越界：{info.filename}")
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(info, "r") as src, target.open("wb") as out:
                    shutil.copyfileobj(src, out, CHUNK)


def _is_synced(target: Path, lock_sha256: str, lock: dict) -> bool:
    marker_path = target / SYNC_MARKER
    if not marker_path.is_file():
        return False
    try:
        marker = json.loads(marker_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if marker.get("lock_sha256") != lock_sha256:
        return False
    for tool_id, spec in lock.get("tools", {}).items():
        tool_dir = target / tool_id
        if not (tool_dir / "index.html").is_file():
            return False
        if spec.get("archive", {}).get("mirror_snippets_to_app") and (tool_dir / "snippets").is_dir():
            if not (tool_dir / "app" / "snippets").is_dir():
                return False
        for font in spec.get("fonts", []):
            if not (tool_dir / "fonts" / "bundled" / font["filename"]).is_file():
                return False
    return True


def sync(
    target: Path = DEFAULT_TARGET,
    *,
    lock_path: Path = DEFAULT_LOCK,
    cache_dir: Path = DEFAULT_CACHE,
    force: bool = False,
) -> Path:
    """Ensure `target` matches `lock_path` with verified SHA-256 assets."""
    lock_bytes = lock_path.read_bytes()
    lock_sha256 = hashlib.sha256(lock_bytes).hexdigest()
    lock = json.loads(lock_bytes.decode("utf-8"))
    if lock.get("format") != 1 or not isinstance(lock.get("tools"), dict):
        raise ToolSyncError(f"工具锁文件格式不受支持：{lock_path}")

    target = target.resolve()
    if not force and _is_synced(target, lock_sha256, lock):
        return target

    cache_dir = cache_dir.resolve()
    staging = target.parent / f".{target.name}.staging"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True, exist_ok=True)

    marker_tools: dict[str, dict[str, str]] = {}
    try:
        for tool_id, spec in lock["tools"].items():
            archive_spec = spec["archive"]
            archive_path = _download_verified(
                list(archive_spec["urls"]),
                archive_spec["sha256"],
                cache_dir / tool_id / archive_spec["filename"],
            )
            tool_dir = staging / tool_id
            tool_dir.mkdir(parents=True, exist_ok=True)
            _safe_extract_zip(
                archive_path,
                tool_dir,
                strip_prefix=str(archive_spec.get("strip_prefix") or ""),
            )
            if archive_spec.get("mirror_snippets_to_app"):
                root_snippets = tool_dir / "snippets"
                app_snippets = tool_dir / "app" / "snippets"
                if root_snippets.is_dir() and not app_snippets.exists():
                    app_snippets.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copytree(root_snippets, app_snippets)

            bundled_fonts_meta: list[dict[str, str]] = []
            fonts_dir = tool_dir / "fonts" / "bundled"
            for font in spec.get("fonts", []):
                fonts_dir.mkdir(parents=True, exist_ok=True)
                font_cached = _download_verified(
                    list(font["urls"]),
                    font["sha256"],
                    cache_dir / tool_id / "fonts" / font["filename"],
                )
                shutil.copy2(font_cached, fonts_dir / font["filename"])
                if font.get("license_filename") and font.get("license_urls"):
                    lic_cached = _download_verified(
                        list(font["license_urls"]),
                        font.get("license_sha256"),
                        cache_dir / tool_id / "fonts" / font["license_filename"],
                    )
                    shutil.copy2(lic_cached, fonts_dir / font["license_filename"])
                bundled_fonts_meta.append({
                    "family": str(font["family"]),
                    "style": str(font.get("style") or "Regular"),
                    "scripts": str(font.get("scripts") or "Hans,Latn"),
                    "filename": str(font["filename"]),
                })
            if bundled_fonts_meta:
                (fonts_dir / "manifest.json").write_text(
                    json.dumps(bundled_fonts_meta, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
            marker_tools[tool_id] = {"version": str(spec["version"])}

        (staging / SYNC_MARKER).write_text(
            json.dumps(
                {"format": 1, "lock_sha256": lock_sha256, "tools": marker_tools},
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        backup = target.parent / f".{target.name}.old"
        shutil.rmtree(backup, ignore_errors=True)
        if target.exists():
            target.rename(backup)
        try:
            staging.rename(target)
        except BaseException:
            if backup.exists() and not target.exists():
                backup.rename(target)
            raise
        shutil.rmtree(backup, ignore_errors=True)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return target


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lock", type=Path, default=DEFAULT_LOCK)
    parser.add_argument("--target", type=Path, default=DEFAULT_TARGET)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args(argv)
    try:
        out = sync(args.target, lock_path=args.lock, cache_dir=args.cache_dir, force=args.force)
    except ToolSyncError as error:
        print(f"同步内置工具失败：{error}", file=sys.stderr)
        return 1
    print(f"内置工具已就绪：{out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
