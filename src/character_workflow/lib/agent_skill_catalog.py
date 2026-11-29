"""会话创建时固定的 Skill 目录，同时供系统提示、工具声明和工具分发使用。"""
from __future__ import annotations

import json
import re
from copy import deepcopy
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path

from character_workflow.lib import canvas_agent_skills as skills
from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.canvas_tool_common import CanvasToolError

PROMPT_LIMIT = 4000
DESCRIPTION_LIMIT = 300
PAGE_CHARS = 12_000
SKILL_TOOLS = {"list_skills", "load_skill", "read_skill_file"}
HEADER = "\n\n只读技能，不执行脚本：\n"


def _short_description(text: str) -> str:
    text = " ".join(text.split())
    if len(text) <= DESCRIPTION_LIMIT:
        return text
    prefix = text[:DESCRIPTION_LIMIT - 1]
    ends = list(re.finditer(r"[。！？]|[.!?](?=\s|$)", prefix))
    return (prefix[:ends[-1].end()] if ends else prefix.rstrip()) + "…"


@dataclass
class SkillCatalog:
    descriptions: dict[str, str]
    versions: dict[str, str]

    @classmethod
    def capture(cls, rows=None, *, before=None):
        recent = {name: index for index, name in enumerate(skills.recent_names())}
        rows = sorted(skills.list_skills() if rows is None else rows,
                      key=lambda row: (row.builtin, recent.get(row.name, len(recent)), row.name))
        if before is not None:
            cutoff = datetime.fromisoformat(before).timestamp()
            rows = [row for row in rows if row.builtin or row.imported_at < cutoff]
        return cls({row.name: row.description for row in rows}, {row.name: row.version for row in rows})

    @classmethod
    def for_session(cls, path: Path, created_at=None):
        """调用方持有会话锁；旧会话首次使用时补快照。"""
        try:
            data = json.loads(read_text_with_retry(path))
        except FileNotFoundError:
            catalog = cls.capture(before=created_at() if created_at else None)
            atomic_write_json(path, asdict(catalog))
            return catalog
        if isinstance(data.get("versions"), dict):
            return cls(**data)
        # 旧快照没有内容凭据，保留原目录和枚举，仅允许用户显式重新点选。
        return cls(data, dict.fromkeys(data, ""))

    def directory(self) -> tuple[str, int]:
        lines = []
        length = len(HEADER)
        for name, description in self.descriptions.items():
            line = f"{name} {_short_description(description)}"
            new_length = length + bool(lines) + len(line)
            if new_length > PROMPT_LIMIT:
                break
            lines.append(line)
            length = new_length
        omitted = len(self.descriptions) - len(lines)
        if omitted:
            while True:
                footer = f"另有 {omitted} 个技能未列出，可用 list_skills 查看"
                if length + 1 + len(footer) <= PROMPT_LIMIT:
                    break
                length -= len(lines.pop()) + 1
                omitted += 1
            lines.append(footer)
        return (HEADER + "\n".join(lines) if lines else ""), omitted

    def schema(self, tool: str, schema: dict) -> dict:
        if tool not in {"load_skill", "read_skill_file"}:
            return schema
        schema = deepcopy(schema)
        props = schema["properties"]
        name_schema = props["names"]["items"] if tool == "load_skill" else props["name"]
        name_schema["enum"] = list(self.descriptions)
        return schema

    def page(self, cursor: str = "0") -> dict:
        rows = list(self.descriptions.items())
        if not isinstance(cursor, str) or not re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,12})?", cursor):
            raise CanvasToolError("INVALID_PARAMETERS", "无效的技能目录游标", 422)
        index, _, position = cursor.partition(".")
        index, offset = int(index), int(position or 0)
        if index > len(rows) or offset and (index == len(rows) or offset >= len(rows[index][1])):
            raise CanvasToolError("INVALID_PARAMETERS", "无效的技能目录游标", 422)
        entries = []
        size = 0
        while index < len(rows) and len(entries) < 25:
            name, description = rows[index]
            # 即使字符全部需要 JSON 转义，单条片段也装得下一页。
            part = description[offset:offset + 1800]
            entry = {"name": name, "description": part}
            entry_size = len(json.dumps(entry, ensure_ascii=False)) + 2
            if size + entry_size > PAGE_CHARS:
                break
            size += entry_size
            entries.append(entry)
            offset += len(part)
            if offset < len(description):
                break
            index += 1
            offset = 0
        next_cursor = f"{index}.{offset}" if offset else str(index)
        return {"skills": entries, "next_cursor": next_cursor if index < len(rows) else None}

    def execute(self, tool: str, args: dict) -> dict:
        if tool == "list_skills":
            return self.page(args.get("cursor", "0"))
        if tool == "load_skill":
            return skills.load_skills(args.get("names"), self.versions)
        return skills.read_versioned_file(args["name"], args["path"], self.versions)
