"""画布 Agent 的 Skill：Agent Skills 标准文件夹（SKILL.md + 参考文件），存在 <data_root>/agent-skills/。

- 导入：zip、文件夹（浏览器传来的相对路径 + 文件）、或单个 SKILL.md；名称取 frontmatter 的 name。
- Agent 只读：列表进 system prompt（名称 + 描述），正文与附带文件经 load_skill / read_skill_file 读。
- 不执行任何脚本：导入时检测到 scripts/ 或脚本文件记录诊断，脚本仅作资源。
- 解包的路径闸门：拒绝绝对路径、盘符、..、符号链接条目；同名比较一律 casefold（APFS 大小写不敏感）。
"""
from __future__ import annotations

import codecs
import hashlib
import io
import json
import logging
import mimetypes
import os
import re
import shutil
import stat
import threading
import uuid
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path, PurePosixPath

import yaml

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.canvas_tool_common import CanvasToolError

BUILTIN_ROOT = Path(__file__).resolve().parents[1] / "agent_skills"
SKILL_FILE = "SKILL.md"
NAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
# Layer 1 Always-on 保留名：不可被个人 Skill 占用。
RESERVED_SKILL_NAMES = frozenset({
    "core", "system", "cobrush", "cobrush-core", "always-on", "default", "builtin",
})
MAX_DESCRIPTION_CHARS = 1024
MAX_PERSONAL_TEXT_BYTES = 128 * 1024
MAX_TOTAL_BYTES = 20 * 1024 * 1024
MAX_FILES = 500
MAX_SCANNED_ENTRIES = 4096
MAX_SKIP_DIAGNOSTICS = 100
MAX_RECENT_NAMES = 200
TYPESCRIPT_SUFFIXES = {".ts", ".mts"}
REPLACED = "技能已更换，需要时请用户重新点选"
MAX_READ_CHARS = 60_000
SCRIPT_SUFFIXES = frozenset({".py", ".sh", ".js", ".ts", ".rb", ".ps1", ".bat", ".cmd", ".exe",
                             ".bash", ".zsh", ".mjs", ".cjs", ".psm1", ".pl", ".vbs"})
IGNORED_NAMES = frozenset({".ds_store", "thumbs.db"})
_FRONTMATTER = re.compile(r"\A---[^\S\n]*\n(.*?)^---[^\S\n]*(?:\n|$)", re.DOTALL | re.MULTILINE)
IMPORT_REPORT = ".cobrush-import.json"
IMAGE_FORMATS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP", ".gif": "GIF"}
TEXT_MIME = {".md": "text/markdown", ".markdown": "text/markdown",
             ".yaml": "application/yaml", ".yml": "application/yaml"}
READ_ONLY_NOTICE = "Cobrush 只读技能说明，不执行脚本"
REQUIRES_TOOL = re.compile(
    r"^`{3}(?:bash|sh|shell|powershell|python|javascript|cmd)\b|"
    r"\b(?:run|execute|use|requires?|invoke|install|call)\b[^.。\n]{0,60}"
    r"\b(?:shell|bash|scripts?|python|node|curl|network|internet|tools?|mcp|api|cli)\b|"
    r"(?:使用|运行|执行|安装|调用|需要|依赖|访问|连接|联网)[^。\n]{0,32}"
    r"(?:脚本|命令|工具|网络|接口|shell|bash|python|curl|api|mcp|cli)|"
    r"(?:需(?:要)?|必须|请先)(?:安装|运行|调用)|"
    r"(?:requires?|depends on|needs?)\s+(?:the\s+)?(?:`[^\n`]+`|ffmpeg|imagemagick|git|node\.js)|"
    r"(?:需要|必须)联网|\b(?:curl|wget|pip install|npm install)\s+",
    re.IGNORECASE | re.MULTILINE,
)
TOO_LARGE = "Skill 太大（上限 20MB / 500 个文件）"


@dataclass(frozen=True)
class SkillInfo:
    name: str
    description: str
    has_scripts: bool
    builtin: bool
    version: str
    imported_at: float
    diagnostics: list[str] = field(default_factory=list)
    overrides_builtin: bool = False
    text_bytes: int = 0
    picker_hidden: bool = False

    def as_dict(self) -> dict:
        return {"name": self.name, "description": self.description, "has_scripts": self.has_scripts,
                "builtin": self.builtin, "overrides_builtin": self.overrides_builtin,
                "picker_hidden": self.picker_hidden,
                "bytes": self.text_bytes, "diagnostics": self.diagnostics}


def skills_dir() -> Path:
    return data_root.resolve_data_root() / "agent-skills"


def parse_skill_md(text: str) -> tuple[dict, str, list[str]]:
    text = text.lstrip("\ufeff").replace("\r\n", "\n")
    match = _FRONTMATTER.match(text)
    issues = []
    if match is None:
        if not text.startswith("---\n"):
            return {}, text, ["缺少 frontmatter"]
        # 缺少闭合标记时仅取开头连续的 YAML 字段，正文从第一个普通行开始。
        fields = re.match(r"---\n((?:(?:[\w-]+:|[ \t]+)[^\n]*(?:\n|$))*)", text)
        head, body = fields[1], text[fields.end():]
        issues.append("frontmatter 缺少结束标记 ---")
    else:
        head, body = match[1], text[match.end():]
    try:
        meta = yaml.safe_load(head)
    except (yaml.YAMLError, RecursionError, ValueError):
        issues.append("frontmatter 不是合法的 YAML")
        meta = {}
        # 一个字段损坏时保留仍可独立解析的单行字段。
        for line in head.splitlines():
            if not line.startswith(("name:", "description:", "compatibility:")):
                continue
            try:
                field = yaml.safe_load(line)
            except (yaml.YAMLError, RecursionError, ValueError):
                continue
            if isinstance(field, dict):
                meta.update(field)
    if not isinstance(meta, dict):
        return {}, body, [*issues, "frontmatter 应为键值映射"]
    for key in ("name", "description", "compatibility"):
        value = meta.get(key)
        if isinstance(value, str) and re.search(r"[\ud800-\udfff]", value):
            try:
                meta[key] = value.encode("utf-16-le", "surrogatepass").decode("utf-16-le")
            except UnicodeDecodeError:
                issues.append(f"frontmatter 的 {key} 含孤立代理码点，已忽略该字段")
                del meta[key]
    return meta, body, issues


def _metadata(text: str, fallback_name: str):
    meta, body, issues = parse_skill_md(text)
    raw = meta.get("name")
    name = raw.strip().lower().replace("_", "-").replace(" ", "-") if isinstance(raw, str) else ""
    if not NAME_PATTERN.fullmatch(name):
        name = fallback_name
        issues.append(f"frontmatter 的 name 缺失或格式不对，采用 {name}")
    elif name != raw:
        issues.append(f"frontmatter 的 name 已规范为 {name}")
    desc = meta.get("description")
    if not isinstance(desc, str) or not desc.strip():
        issues.append("frontmatter 的 description 缺失或格式不对，采用正文首行")
        desc = next((line.lstrip("# ").strip() for line in body.splitlines() if line.strip()), name)
    return name, desc.strip(), body, issues, meta


def clean_relative(raw: str) -> str:
    """相对 posix 路径；Windows 打的 zip 可能用反斜杠，先统一再判。"""
    if not isinstance(raw, str) or "\x00" in raw:
        raise CanvasToolError("INVALID_PARAMETERS", "无效的技能文件路径", 422)
    path = raw.replace("\\", "/")
    if path.startswith("/") or re.match(r"^[A-Za-z]:", path):
        raise CanvasToolError("INVALID_PARAMETERS", f"不允许的路径 {raw}", 422)
    parts = [part for part in path.split("/") if part not in ("", ".")]
    if not parts or ".." in parts:
        raise CanvasToolError("INVALID_PARAMETERS", f"不允许的路径 {raw}", 422)
    return "/".join(parts)


def _has_scripts(paths: list[str]) -> bool:
    return any(
        any(part.casefold() == "scripts" for part in PurePosixPath(path).parts[:-1])
        or PurePosixPath(path).suffix.casefold() in SCRIPT_SUFFIXES
        for path in paths
    )


@lru_cache(maxsize=4096)
def _file_digest(path, identity):
    # 同名覆盖后 inode 或时间戳变化；缓存只保存摘要，不驻留资源内容。
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


def _version_record(directory: Path, saved: dict) -> dict:
    # 正常导入时把内容摘要和文件状态一起登记。之后只查 stat；
    # 旧包或文件被就地编辑时，重新从内容取摘要。
    files = []
    for item in directory.rglob("*"):
        if item.is_symlink() or not item.is_file() or item == directory / IMPORT_REPORT:
            continue
        name = item.relative_to(directory).as_posix()
        info = item.stat()
        files.append((name, (info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)))
    files.sort()  # 包摘要使用相对路径的 Unicode 顺序，在 Windows 和 POSIX 上一致。
    stamp = hashlib.sha256(json.dumps(files, separators=(",", ":")).encode()).hexdigest()
    if saved.get("stamp") == stamp and isinstance(saved.get("digest"), str):
        return {"stamp": stamp, "digest": saved["digest"]}
    digest = hashlib.sha256()
    for name, identity in files:
        name_bytes = name.encode("utf-8")
        digest.update(len(name_bytes).to_bytes(4, "big") + name_bytes)
        digest.update(_file_digest(directory / name, identity))
    return {"stamp": stamp, "digest": digest.hexdigest()}


def _import_report(directory):
    report = directory / IMPORT_REPORT
    if report.is_symlink():
        return {}
    try:
        data = json.loads(report.read_text("utf-8"))
        if isinstance(data, dict):
            return data
        if isinstance(data, list):
            return {"skipped": data}
    except FileNotFoundError:
        return {}
    except (ValueError, OSError):
        pass
    return {"skipped": ["导入报告无法读取"]}


def _info(directory: Path) -> SkillInfo | None:
    skill_md = directory / SKILL_FILE
    if directory.is_symlink() or skill_md.is_symlink() or not skill_md.is_file():
        return None
    try:
        _, description, body, issues, meta = _metadata(skill_md.read_text("utf-8"), directory.name)
    except (OSError, UnicodeError, ValueError):
        return None
    report = _import_report(directory)
    imported_at = directory.stat().st_mtime
    if "imported_at" in report:
        try:
            imported_at = datetime.fromisoformat(report["imported_at"]).timestamp()
        except (ValueError, TypeError, OverflowError):
            issues.append("导入时间无法读取，采用技能目录修改时间")
    skipped = report.get("skipped", [])
    if isinstance(skipped, list):
        issues.extend(issue for issue in skipped if isinstance(issue, str))
    files = [p.relative_to(directory).as_posix() for p in directory.rglob("*") if p.is_file()]
    scripts = _has_scripts(files)
    compatibility = meta.get("compatibility")
    if scripts or REQUIRES_TOOL.search(body) or (isinstance(compatibility, str) and
                                                  REQUIRES_TOOL.search("requires " + compatibility)):
        issues.append(READ_ONLY_NOTICE)
    is_builtin = directory.parent == BUILTIN_ROOT
    overrides_builtin = (not is_builtin) and (BUILTIN_ROOT / directory.name / SKILL_FILE).is_file()
    raw_meta = meta.get("metadata")
    picker_hidden = is_builtin and isinstance(raw_meta, dict) and raw_meta.get("picker") == "hidden"
    text_bytes = len(description.encode("utf-8")) + len(body.encode("utf-8"))
    return SkillInfo(directory.name, description, scripts, is_builtin,
                     _version_record(directory, report)["digest"], imported_at, issues,
                     overrides_builtin=overrides_builtin, text_bytes=text_bytes,
                     picker_hidden=picker_hidden)


def _registry_lock():
    return file_lock(data_root.runtime_dir() / "locks" / "agent-skills.lock")


_SKILLS_CACHE_LOCK = threading.Lock()
_SKILLS_CACHE: dict[Path, tuple[tuple[tuple[str, int, int], ...], list[SkillInfo]]] = {}


def _skills_fingerprint(roots: tuple[Path, ...]) -> tuple[tuple[str, int, int], ...]:
    items: list[tuple[str, int, int]] = []
    for root in roots:
        if not root.is_dir():
            items.append((str(root), -1, -1))
            continue
        try:
            st = root.stat()
            items.append((str(root), st.st_mtime_ns, st.st_size))
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames.sort()
                filenames.sort()
                for name in filenames:
                    fp = os.path.join(dirpath, name)
                    try:
                        fst = os.lstat(fp)
                        items.append((fp, fst.st_mtime_ns, fst.st_size))
                    except OSError:
                        continue
        except OSError:
            items.append((str(root), -2, -2))
    return tuple(items)


def list_skills() -> list[SkillInfo]:
    user_root = skills_dir()
    roots = (user_root, BUILTIN_ROOT)
    fp = _skills_fingerprint(roots)
    cache_key = user_root.resolve() if user_root.exists() else user_root
    with _SKILLS_CACHE_LOCK:
        cached = _SKILLS_CACHE.get(cache_key)
        if cached is not None and cached[0] == fp:
            return list(cached[1])
    # 创建会话快照时，避免在同名包替换的两次重命名之间枚举目录。
    with _registry_lock():
        rows = _list_installed()
    fp_after = _skills_fingerprint(roots)
    with _SKILLS_CACHE_LOCK:
        if len(_SKILLS_CACHE) > 32:
            _SKILLS_CACHE.clear()
        _SKILLS_CACHE[cache_key] = (fp_after, list(rows))
    return rows


def personal_text_bytes(rows: list[SkillInfo] | None = None, *, exclude_name: str | None = None) -> int:
    items = list_skills() if rows is None else rows
    return sum(item.text_bytes for item in items if not item.builtin and item.name != exclude_name)


def _list_installed() -> list[SkillInfo]:
    # Layer 3（个人目录）同名优先覆盖 Layer 2（内置目录）；结果按内置在前、再按名称稳定排序。
    rows: dict[str, SkillInfo] = {}
    for root in (skills_dir(), BUILTIN_ROOT):
        if root.is_dir():
            for path in sorted(root.iterdir()):
                if NAME_PATTERN.fullmatch(path.name) and path.name not in rows:
                    if info := _info(path):
                        rows[path.name] = info
    return sorted(rows.values(), key=lambda item: (not item.builtin, item.name))


def _skill_path(name: str) -> Path:
    if not isinstance(name, str) or not NAME_PATTERN.fullmatch(name):
        raise CanvasToolError("INVALID_TARGET", f"没有名为 {name} 的 Skill", 404)
    for path in (skills_dir() / name, BUILTIN_ROOT / name):
        entry = path / SKILL_FILE
        if not path.is_symlink() and not entry.is_symlink() and entry.is_file():
            return path
    raise CanvasToolError("INVALID_TARGET", f"没有名为 {name} 的 Skill", 404)


def get_skill_detail(name: str) -> dict:
    """读取单个 Skill 的可编辑内容（用于查看内置或编辑个人副本）。"""
    with _registry_lock():
        path = _skill_path(name)
        info = _info(path)
        if info is None:
            raise CanvasToolError("INVALID_TARGET", f"没有名为 {name} 的 Skill", 404)
        _, body, _ = parse_skill_md((path / SKILL_FILE).read_text(encoding="utf-8"))
        return {**info.as_dict(), "body": body.strip()}


def _render_skill_md(name: str, description: str, body: str) -> str:
    frontmatter = yaml.safe_dump(
        {"name": name, "description": description},
        allow_unicode=True,
        sort_keys=False,
        width=1000,
    ).strip()
    return f"---\n{frontmatter}\n---\n\n{body.strip()}\n"


def save_personal_skill(name: str, description: str, body: str) -> SkillInfo:
    """新建或更新个人 Skill（Layer 3，允许覆盖 Layer 2 内置 Skill，禁止占用 Layer 1 保留名）。"""
    if not isinstance(name, str) or not NAME_PATTERN.fullmatch(name):
        raise CanvasToolError("INVALID_PARAMETERS", "Skill 名称须为小写字母、数字或连字符（1–64 字符）", 422)
    if name in RESERVED_SKILL_NAMES:
        raise CanvasToolError("RESERVED_SKILL_NAME", f"{name} 为系统保留名称，不能使用", 422)
    clean_desc = (description or "").strip() if isinstance(description, str) else ""
    clean_body = (body or "").strip() if isinstance(body, str) else ""
    if not clean_desc:
        raise CanvasToolError("INVALID_PARAMETERS", "Skill 描述不能为空", 422)
    if len(clean_desc) > MAX_DESCRIPTION_CHARS:
        raise CanvasToolError("INVALID_PARAMETERS", f"Skill 描述不能超过 {MAX_DESCRIPTION_CHARS} 个字符", 422)
    if not clean_body:
        raise CanvasToolError("INVALID_PARAMETERS", "Skill 正文不能为空", 422)
    rendered = _render_skill_md(name, clean_desc, clean_body)
    incoming_bytes = len(clean_desc.encode("utf-8")) + len(clean_body.encode("utf-8"))

    root = skills_dir()
    root.mkdir(parents=True, exist_ok=True)
    target = root / name
    with _registry_lock():
        existing_rows = _list_installed()
        used = personal_text_bytes(existing_rows, exclude_name=name)
        if used + incoming_bytes > MAX_PERSONAL_TEXT_BYTES:
            raise CanvasToolError(
                "SKILL_QUOTA_EXCEEDED",
                f"个人 Skill 文本总量超出上限（{MAX_PERSONAL_TEXT_BYTES // 1024} KB）",
                413,
            )
        target.mkdir(parents=True, exist_ok=True)
        skill_md = target / SKILL_FILE
        tmp = target / f".skill-{uuid.uuid4().hex}.tmp"
        try:
            tmp.write_text(rendered, encoding="utf-8")
            tmp.replace(skill_md)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
        report = _import_report(target)
        version = _version_record(target, {})
        atomic_write_json(target / IMPORT_REPORT, {
            **version,
            "imported_at": datetime.now(timezone.utc).isoformat(),
            "skipped": report.get("skipped", []) if isinstance(report.get("skipped"), list) else [],
        })
        info = _info(target)
    if info is None:  # pragma: no cover
        raise CanvasToolError("INVALID_PARAMETERS", "SKILL.md 无法读取", 422)
    return info


def _resource_mime(path: Path) -> str | None:
    # 部分系统的 MIME 表没有 Markdown / YAML；技能参考文档在各平台使用同一类型。
    if path.suffix.lower() in TYPESCRIPT_SUFFIXES:
        return "text/typescript 或 video/mp2t"
    return TEXT_MIME.get(path.suffix.lower()) or mimetypes.guess_type(path.name)[0]


def read_skill(name: str) -> str:
    """SKILL.md 正文（不含 frontmatter）+ 附带文件清单，模型按需继续读。"""
    path = _skill_path(name)
    _, body, _ = parse_skill_md((path / SKILL_FILE).read_text(encoding="utf-8"))
    resources = []
    for item in sorted(path.rglob("*")):
        if item.is_symlink() or not item.is_file() or item in (path / SKILL_FILE, path / IMPORT_REPORT):
            continue
        relative = item.relative_to(path).as_posix()
        mime = _resource_mime(item) or "application/octet-stream"
        resources.append(f"- {relative} ({item.stat().st_size} bytes, {mime})")
    content = f'<skill_content name="{name}">\n{body.strip()[:MAX_READ_CHARS]}\n</skill_content>'
    if resources:
        content += "\n\n附带文件（用 read_skill_file 读取）：\n" + "\n".join(resources)
    return content


def read_skill_file(name: str, relative: str) -> dict:
    root = _skill_path(name).resolve()
    target = (root / clean_relative(relative)).resolve()
    if not target.is_relative_to(root) or target.name.casefold() == IMPORT_REPORT or not target.is_file():
        raise CanvasToolError("INVALID_TARGET", f"Skill {name} 里没有文件 {relative}", 404)
    result = {"name": name, "path": relative}
    if fmt := IMAGE_FORMATS.get(target.suffix.lower()):
        from PIL import Image, UnidentifiedImageError
        from character_workflow.lib import agent_thumbnails, canvas_agent_vision as vision
        try:
            url, width, height = agent_thumbnails.image_preview(target, formats=(fmt,))
        except UnidentifiedImageError:
            raise CanvasToolError("INVALID_PARAMETERS", "不支持的文件类型", 422) from None
        except (agent_thumbnails.PreviewTooLarge, Image.DecompressionBombError):
            raise CanvasToolError("CONTENT_TOO_LARGE", "图片超过安全预览限制", 413) from None
        except (ValueError, OSError, SyntaxError):
            raise CanvasToolError("INVALID_PARAMETERS", "图片无法解码", 422) from None
        ref = vision.store_preview({"mime_type": "image/jpeg", "data_base64": url.partition(",")[2]})
        if not ref:
            raise CanvasToolError("CONTENT_TOO_LARGE", "图片预览过大", 413)
        return {**result, "kind": "image", "width": width, "height": height, vision.ATTACH_KEY: [ref]}
    mime = _resource_mime(target) or ""
    binary_mimes = {"application/pdf", "application/zip", "application/octet-stream", "application/wasm"}
    if mime != "image/svg+xml" and (
        mime.startswith(("image/", "audio/", "video/")) or mime in binary_mimes
    ):
        raise CanvasToolError("INVALID_PARAMETERS", "不支持的文件类型", 422)
    try:
        with target.open("rb") as stream:
            data = stream.read(4 * MAX_READ_CHARS + 1)
        # 读取上限落在多字节字符中间时，保留可完整解码的前缀。
        text = codecs.getincrementaldecoder("utf-8")().decode(data, final=len(data) <= 4 * MAX_READ_CHARS)
    except UnicodeDecodeError:
        raise CanvasToolError("INVALID_PARAMETERS", "不支持的文件类型", 422) from None
    if re.search(r"[\x00-\x08\x0b\x0e-\x1f\x7f]", text):
        raise CanvasToolError("INVALID_PARAMETERS", "不支持的文件类型", 422)
    return {**result, "content": text[:MAX_READ_CHARS]}


def _ignored(path: str) -> bool:
    parts = PurePosixPath(path).parts
    return "__MACOSX" in parts or parts[-1].casefold() in IGNORED_NAMES


def _package_paths(paths):
    """返回导入根、有效条目与有界诊断；扫描配额与实际安装配额分别计算。"""
    if len(paths) > MAX_SCANNED_ENTRIES:
        raise CanvasToolError("CONTENT_TOO_LARGE", "Skill 包条目过多", 413)
    normalized = {raw: clean_relative(raw) for raw in paths}
    if len(set(normalized.values())) != len(paths):
        raise CanvasToolError("INVALID_PARAMETERS", "重复的文件路径", 422)
    candidates = sorted((p for p in normalized.values() if not _ignored(p) and PurePosixPath(p).name == SKILL_FILE),
                        key=lambda p: (len(PurePosixPath(p).parts), p))
    if not candidates:
        raise CanvasToolError("INVALID_PARAMETERS", "没有找到 SKILL.md", 422)
    folder = PurePosixPath(candidates[0]).parent
    prefix = "" if folder == PurePosixPath(".") else f"{folder}/"
    retained, skipped = {}, []
    for raw, path in normalized.items():
        if _ignored(path):
            reason = "系统文件"
        elif not path.startswith(prefix):
            reason = "位于技能目录之外"
        elif path[len(prefix):].split("/")[0].casefold() == IMPORT_REPORT:
            reason = "导入报告保留路径"
        else:
            retained[raw] = path[len(prefix):]
            continue
        if len(skipped) < MAX_SKIP_DIAGNOSTICS:
            skipped.append(f"跳过 {path[:300]}（{reason}）")
    remaining = len(paths) - len(retained) - len(skipped)
    if remaining:
        skipped.append(f"另有 {remaining} 个跳过项未逐项列出")
    if len(retained) > MAX_FILES:
        raise CanvasToolError("CONTENT_TOO_LARGE", TOO_LARGE, 413)
    return folder, retained, skipped


def files_from_zip(payload: bytes) -> dict[str, bytes]:
    try:
        archive = zipfile.ZipFile(io.BytesIO(payload))
    except zipfile.BadZipFile:
        raise CanvasToolError("INVALID_PARAMETERS", "不是有效的 zip 文件", 422) from None
    with archive:
        entries = archive.infolist()
        if len(entries) > MAX_SCANNED_ENTRIES:
            raise CanvasToolError("CONTENT_TOO_LARGE", "Skill 包条目过多", 413)
        entries = [entry for entry in entries if not entry.is_dir()]
        for entry in entries:
            if stat.S_ISLNK(entry.external_attr >> 16):
                raise CanvasToolError("INVALID_PARAMETERS", f"zip 里有符号链接 {entry.filename}", 422)
        _, retained, _ = _package_paths([entry.filename for entry in entries])
        if sum(entry.file_size for entry in entries if entry.filename in retained) > MAX_TOTAL_BYTES:
            raise CanvasToolError("CONTENT_TOO_LARGE", TOO_LARGE, 413)
        files = {}
        for entry in entries:
            if entry.filename not in retained:
                files[entry.filename] = b""  # 传递路径以生成诊断，跳过项不解压。
                continue
            with archive.open(entry) as handle:
                data = handle.read(entry.file_size + 1)
            if len(data) > entry.file_size:
                raise CanvasToolError("CONTENT_TOO_LARGE", TOO_LARGE, 413)
            files[entry.filename] = data
    return files


def install_skill(files: dict[str, bytes], *, replace: bool = False) -> SkillInfo:
    """Validate and atomically write a skill; files are {relative path: bytes}."""
    folder, retained, skipped = _package_paths(files)
    cleaned = {path: files[raw] for raw, path in retained.items()}
    if sum(map(len, cleaned.values())) > MAX_TOTAL_BYTES:
        raise CanvasToolError("CONTENT_TOO_LARGE", TOO_LARGE, 413)
    if len({path.casefold() for path in cleaned}) != len(cleaned):
        raise CanvasToolError("INVALID_PARAMETERS", "有只差大小写的同名文件", 422)
    try:
        text = cleaned[SKILL_FILE].decode("utf-8")
    except UnicodeDecodeError:
        raise CanvasToolError("INVALID_PARAMETERS", "SKILL.md 不是 UTF-8 文本", 422) from None
    fallback = folder.name.lower().replace("_", "-").replace(" ", "-")
    if not NAME_PATTERN.fullmatch(fallback):
        fallback = "skill-" + hashlib.sha256(cleaned[SKILL_FILE]).hexdigest()[:16]
    name, description, body, *_ = _metadata(text, fallback)

    if name in RESERVED_SKILL_NAMES:
        raise CanvasToolError("RESERVED_SKILL_NAME", f"{name} 为系统保留名称，不能导入", 422)
    if len(description) > MAX_DESCRIPTION_CHARS:
        raise CanvasToolError("INVALID_PARAMETERS", f"Skill 描述不能超过 {MAX_DESCRIPTION_CHARS} 个字符", 422)
    incoming_bytes = len(description.encode("utf-8")) + len(body.encode("utf-8"))
    root = skills_dir()
    root.mkdir(parents=True, exist_ok=True)
    target = root / name
    has_builtin = (BUILTIN_ROOT / name / SKILL_FILE).is_file()
    staging = root / f".import-{uuid.uuid4().hex}"
    try:
        for path, data in cleaned.items():
            destination = staging / path
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
        version = _version_record(staging, {})
        with _registry_lock():
            used = personal_text_bytes(_list_installed(), exclude_name=name)
            if used + incoming_bytes > MAX_PERSONAL_TEXT_BYTES:
                raise CanvasToolError(
                    "SKILL_QUOTA_EXCEEDED",
                    f"个人 Skill 文本总量超出上限（{MAX_PERSONAL_TEXT_BYTES // 1024} KB）",
                    413,
                )
            atomic_write_json(staging / IMPORT_REPORT, {
                **version, "imported_at": datetime.now(timezone.utc).isoformat(), "skipped": skipped,
            })
            previous = None
            if target.exists():
                if not replace:
                    raise CanvasToolError("SKILL_EXISTS", f"已经有名为 {name} 的 Skill", 409)
                previous = root / f".replaced-{uuid.uuid4().hex}"
                target.rename(previous)
            elif has_builtin and not replace:
                raise CanvasToolError("SKILL_EXISTS", f"内置 Skill 已有同名「{name}」，确认后将以个人版本覆盖", 409)
            try:
                staging.rename(target)
            except OSError:
                if previous:
                    previous.rename(target)
                raise
            if previous:
                shutil.rmtree(previous)
            info = _info(target)
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
    if info is None:  # pragma: no cover - 刚校验过 SKILL.md
        raise CanvasToolError("INVALID_PARAMETERS", "SKILL.md 无法读取", 422)
    return info


def delete_skill(name: str) -> None:
    with _registry_lock():
        path = _skill_path(name)
        if path.parent == BUILTIN_ROOT:
            raise CanvasToolError("BUILTIN_SKILL", "内置 Skill 不能删除", 403)
        shutil.rmtree(path)
        _update_recent(name, removed=True)


def require_available(name: str, available: dict[str, str]) -> None:
    if not isinstance(name, str) or name not in available:
        raise CanvasToolError("INVALID_TARGET", f"{name} 不在本会话的技能目录中", 404)


def recent_names() -> list[str]:
    try:
        names = json.loads(read_text_with_retry(data_root.runtime_dir() / "agent-skill-usage.json"))
        if isinstance(names, list):
            return [name for name in names if isinstance(name, str) and NAME_PATTERN.fullmatch(name)][:MAX_RECENT_NAMES]
        raise ValueError("invalid name list")
    except FileNotFoundError:
        return []
    except ValueError:
        logging.getLogger(__name__).warning("技能最近使用记录无法解析，按名称排序")
        return []


def _update_recent(name: str, *, removed=False) -> None:
    path = data_root.runtime_dir() / "agent-skill-usage.json"
    with file_lock(path.with_suffix(".lock")):
        recent = recent_names()
        if removed and not path.exists():
            return
        names = [] if removed else [name]
        names.extend(other for other in recent if other != name)
        atomic_write_json(path, names[:MAX_RECENT_NAMES])


def _check_version(name, versions):
    require_available(name, versions)
    try:
        directory = _skill_path(name)
    except CanvasToolError:
        raise CanvasToolError("SKILL_REPLACED", REPLACED, 409) from None
    if versions[name] != _version_record(directory, _import_report(directory))["digest"]:
        raise CanvasToolError("SKILL_REPLACED", REPLACED, 409)


def read_versioned_file(name, path, versions):
    with _registry_lock():
        _check_version(name, versions)
        return read_skill_file(name, path)


def load_skills(names: list[str], versions: dict[str, str]) -> dict:
    if not isinstance(names, list) or not 1 <= len(names) <= 3 or not all(
        isinstance(name, str) for name in names
    ):
        raise CanvasToolError("INVALID_PARAMETERS", "names 需要 1 到 3 个 Skill 名称", 422)
    entries = []
    for name in names:
        try:
            with _registry_lock():
                _check_version(name, versions)
                content = read_skill(name)
                _update_recent(name)
        except (CanvasToolError, UnicodeError, OSError) as error:
            entries.append({"name": name, "error": str(error)})
        else:
            entries.append({"name": name, "content": content})
    return {"skills": entries}


def selected_skill_prompt(name: str, history, *, compacted=0) -> str:
    from character_workflow.lib import agent_context_budget as budget
    with _registry_lock():
        content = read_skill(name)
        _update_recent(name)
    if budget.selected_body_resident(history, name, content, compacted):
        return f"已在本会话加载技能 {name}，按其中规则执行"
    return f"[本轮按 Skill「{name}」的说明来做；其中提到的脚本不能执行]\n{content}"
