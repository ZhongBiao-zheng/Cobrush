"""画布 Agent Skill：导入（zip / 文件夹 / 单文件）的路径闸门、读取与 HTTP 管理入口。"""
from __future__ import annotations

import io
import json
import stat
import zipfile

import pytest

from character_workflow.lib import canvas_agent_skills as skills
from character_workflow.lib.agent_skill_catalog import DESCRIPTION_LIMIT, PROMPT_LIMIT, SkillCatalog
from character_workflow.lib.canvas_tool_common import CanvasToolError
from viewer_server.server_app import build_app

from tests.local_client import LocalTestClient

SKILL_MD = """---
name: Three_View
description: >
  三视图出图流程
---
# 三视图
先读 references/pose.md。
""".encode()


@pytest.fixture(autouse=True)
def empty_builtin_root(tmp_path, monkeypatch):
    monkeypatch.setattr(skills, "BUILTIN_ROOT", tmp_path / "empty-builtins")


def _zip(entries: dict[str, bytes], symlink: str | None = None) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
        if symlink:
            info = zipfile.ZipInfo(symlink)
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(info, "/etc/passwd")
    return buffer.getvalue()


def test_zip_with_wrapper_folder_installs_and_reads(isolated_data_root):
    files = skills.files_from_zip(_zip({
        "three-view/SKILL.md": SKILL_MD,
        "three-view/references/pose.md": "正面、侧面、背面".encode(),
        "three-view/scripts/render.py": b"print(1)",
        "__MACOSX/three-view/._SKILL.md": b"junk",
    }))
    info = skills.install_skill(files)
    assert info.name == "three-view"  # 名称取 frontmatter，下划线归一成短横线
    assert info.description == "三视图出图流程"
    assert info.has_scripts is True
    body = skills.read_skill("three-view")
    assert body.startswith('<skill_content name="three-view">\n# 三视图')
    assert "</skill_content>" in body and "- references/pose.md" in body.split("</skill_content>")[1]
    assert "正面、侧面、背面" not in body and "print(1)" not in body
    assert "24 bytes, text/markdown" in body
    assert skills.READ_ONLY_NOTICE in info.diagnostics
    assert any("__MACOSX/" in issue for issue in info.diagnostics)
    assert skills.read_skill_file("three-view", "references/pose.md")["content"] == "正面、侧面、背面"
    assert "three-view 三视图出图流程" in SkillCatalog.capture().directory()[0]

    with pytest.raises(CanvasToolError) as exists:
        skills.install_skill(files)
    assert exists.value.code == "SKILL_EXISTS"
    assert skills.install_skill(files, replace=True).name == "three-view"


@pytest.mark.parametrize("name", ["../evil/SKILL.md", "/abs/SKILL.md", "C:/x/SKILL.md",
                                  "a/../../SKILL.md"])
def test_zip_entries_cannot_escape(isolated_data_root, name):
    with pytest.raises(CanvasToolError):
        skills.files_from_zip(_zip({name: SKILL_MD}))
    assert not (isolated_data_root / "evil").exists()


def test_symlink_and_case_collisions_are_rejected(isolated_data_root):
    with pytest.raises(CanvasToolError):
        skills.files_from_zip(_zip({"SKILL.md": SKILL_MD}, symlink="link"))
    with pytest.raises(CanvasToolError):
        skills.install_skill({"SKILL.md": SKILL_MD, "Readme.md": b"a", "README.md": b"b"})


def test_read_skill_file_stays_inside_the_skill(isolated_data_root):
    skills.install_skill({"SKILL.md": SKILL_MD})
    for path in ["../../.config/keys.json", "/etc/passwd"]:
        with pytest.raises(CanvasToolError):
            skills.read_skill_file("three-view", path)
    with pytest.raises(CanvasToolError):
        skills.read_skill("../three-view")


@pytest.mark.parametrize(("source", "issue"), [
    ("# 无元数据", "缺少 frontmatter"),
    ("---\nname: folder-skill\ndescription: [\n---\n# 示例", "不是合法的 YAML"),
    ("---\nname: folder-skill\n# 示例", "缺少结束标记"),
    ("---\n- 123\n---\n# 示例", "应为键值映射"),
    ("---\nname: 7\ndescription: []\n---\n# 示例", "格式不对"),
])
def test_incomplete_frontmatter_imports_with_diagnostics(isolated_data_root, source, issue):
    info = skills.install_skill({"folder-skill/SKILL.md": source.encode(), "extras/a.txt": b"ignored"})
    assert info.name == "folder-skill" and info.description
    assert any(issue in message for message in info.diagnostics)
    assert any("description" in message for message in info.diagnostics)
    assert "跳过 extras/a.txt（位于技能目录之外）" in info.diagnostics
    assert skills.list_skills()[0].as_dict() == info.as_dict()
    body = skills.read_skill(info.name)
    assert "name:" not in body and "extras/a.txt" not in body and skills.IMPORT_REPORT not in body


@pytest.mark.parametrize("requirement", ["此技能需要网络访问", "Run a shell command", "使用外部工具",
                                         "Requires an internet connection"])
def test_body_can_require_tools_without_script_files(isolated_data_root, requirement):
    row = skills.install_skill({"SKILL.md": SKILL_MD + requirement.encode()})
    assert not row.has_scripts and skills.READ_ONLY_NOTICE in row.diagnostics


def test_http_import_folder_list_and_delete(isolated_data_root):
    with LocalTestClient(base_url="http://127.0.0.1",
                         app=build_app(dist_dir=isolated_data_root / "dist")) as client:
        imported = client.post(
            "/api/canvas/agent/skills/import",
            files=[("files", ("SKILL.md", SKILL_MD, "text/markdown")),
                   ("files", ("pose.md", "正面".encode(), "text/markdown"))],
            data={"paths": ["my-skill/SKILL.md", "my-skill/references/pose.md"]},
        )
        assert imported.status_code == 200, imported.json()
        body = imported.json()
        assert body["name"] == "three-view"
        assert body["description"] == "三视图出图流程"
        assert body["has_scripts"] is False
        assert body["builtin"] is False
        assert body["overrides_builtin"] is False
        assert body["bytes"] > 0
        assert body["diagnostics"] == ["frontmatter 的 name 已规范为 three-view"]
        assert [row["name"] for row in client.get("/api/canvas/agent/skills").json()["skills"]] \
            == ["three-view"]
        detail = client.get("/api/canvas/agent/skills/three-view")
        assert detail.status_code == 200
        assert "三视图" in detail.json()["body"]
        saved = client.put("/api/canvas/agent/skills/custom-note", json={
            "description": "个人风格规范",
            "body": "默认保持低饱和度胶片质感。",
        })
        assert saved.status_code == 200
        assert saved.json()["name"] == "custom-note"
        assert client.delete("/api/canvas/agent/skills/custom-note").status_code == 204
        assert client.delete("/api/canvas/agent/skills/three-view").status_code == 204
        assert client.get("/api/canvas/agent/skills").json() == {
            "skills": [], "omitted_count": 0,
            "personal_bytes": 0, "personal_bytes_limit": skills.MAX_PERSONAL_TEXT_BYTES,
        }


def test_builtin_skills_can_be_shadowed_and_restored_on_delete(isolated_data_root, monkeypatch):
    from pathlib import Path
    monkeypatch.setattr(skills, "BUILTIN_ROOT", Path(__file__).parent / "fixtures/agent_skills")
    skills.install_skill({"SKILL.md": SKILL_MD})
    assert [s.builtin for s in skills.list_skills()] == [True, False]
    result = SkillCatalog.capture().execute("load_skill", {"names": ["missing", "model-fixture", "three-view"]})["skills"]
    assert "error" in result[0]
    assert '<skill_content name="model-fixture">' in result[1]["content"]
    assert "references/layout.md" in result[1]["content"]
    assert "description:" not in result[2]["content"]
    assert "正面" in skills.read_skill_file("model-fixture", "references/layout.md")["content"]
    with pytest.raises(CanvasToolError, match="内置"):
        skills.delete_skill("model-fixture")
    # Layer 3 覆盖 Layer 2 内置 Skill：未确认 replace=False 时报 SKILL_EXISTS，确认后覆盖生效，删掉后回退内置。
    with pytest.raises(CanvasToolError) as conflict:
        skills.install_skill({"SKILL.md": SKILL_MD.replace(b"Three_View", b"model-fixture")}, replace=False)
    assert conflict.value.code == "SKILL_EXISTS"
    shadowed = skills.save_personal_skill("model-fixture", "个人定制版", "自定义提示词写法")
    assert shadowed.builtin is False
    assert shadowed.overrides_builtin is True
    assert "自定义提示词写法" in skills.read_skill("model-fixture")
    skills.delete_skill("model-fixture")
    restored = next(s for s in skills.list_skills() if s.name == "model-fixture")
    assert restored.builtin is True
    assert restored.overrides_builtin is False


def test_personal_skill_reserved_names_and_utf8_quota(isolated_data_root, monkeypatch):
    with pytest.raises(CanvasToolError) as reserved:
        skills.save_personal_skill("core", "覆盖核心", "正文")
    assert reserved.value.code == "RESERVED_SKILL_NAME"
    with pytest.raises(CanvasToolError) as long_desc:
        skills.save_personal_skill("good-name", "描述" * 600, "正文")
    assert long_desc.value.code == "INVALID_PARAMETERS"
    monkeypatch.setattr(skills, "MAX_PERSONAL_TEXT_BYTES", 64)
    skills.save_personal_skill("s1", "短描述", "短正文")
    with pytest.raises(CanvasToolError) as quota:
        skills.save_personal_skill("s2", "超长描述", "超过配额的正文内容" * 10)
    assert quota.value.code == "SKILL_QUOTA_EXCEEDED"


@pytest.mark.parametrize("studio", [False, True])
def test_workspace_prompt_includes_core_mode_and_skills(isolated_data_root, monkeypatch, studio):
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_runtime as runtime, studio_agent
    skills.install_skill({"SKILL.md": SKILL_MD})
    monkeypatch.setattr(runtime.team_library_specs, "agent_instructions", lambda _: "")
    workspace = studio_agent.StudioWorkspace("", None) if studio else runtime.CanvasWorkspace("p", "")
    prompt = workspace.instructions(SimpleNamespace(creation_mode="image"))
    assert runtime.CORE in prompt
    assert ("## 创作台" if studio else "## 画布操作") in prompt
    assert "three-view" in prompt
    # 画布 Agent 去掉了创作模式（D14），只有创作台还按模式加提示。
    assert ("图像创作" in prompt) is studio


def test_catalog_priority_description_boundaries_and_complete_pages(isolated_data_root):
    def document(name, description):
        return f"---\nname: {name}\ndescription: {description}\n---\n正文".encode()

    descriptions = {}
    for index in range(50):
        name = f"skill-{index:02}"
        description = ("前" * 240 + "。" + "长" * (5800 if index == 0 else 130))
        descriptions[name] = description
        if index < 24:
            folder = skills.BUILTIN_ROOT / name
            folder.mkdir(parents=True)
            (folder / skills.SKILL_FILE).write_bytes(document(name, description))
        else:
            skills.install_skill({skills.SKILL_FILE: document(name, description)})

    initial = SkillCatalog.capture()
    initial.execute("load_skill", {"names": ["skill-04", "skill-48"]})
    skills.selected_skill_prompt("skill-49", [])
    catalog = SkillCatalog.capture()
    names = list(catalog.descriptions)
    assert names[:4] == ["skill-49", "skill-48", "skill-24", "skill-25"]
    assert names[26:29] == ["skill-04", "skill-00", "skill-01"]

    prompt, omitted = catalog.directory()
    lines = [line for line in prompt.splitlines() if line.startswith("skill-")]
    assert 0 < omitted == 50 - len(lines) and len(prompt) <= PROMPT_LIMIT
    assert prompt.endswith(f"另有 {omitted} 个技能未列出，可用 list_skills 查看")
    assert [line.split(" ", 1)[0] for line in lines] == names[:len(lines)]
    assert all(line.split(" ", 1)[1] == "前" * 240 + "。…" for line in lines)
    assert all(len(line.split(" ", 1)[1]) <= DESCRIPTION_LIMIT for line in lines)

    rebuilt = {}
    args = {}
    while True:
        page = catalog.execute("list_skills", args)
        assert len(json.dumps(page, ensure_ascii=False)) < 20_000
        for row in page["skills"]:
            name = row["name"]
            rebuilt[name] = rebuilt.get(name, "") + row["description"]
        if page["next_cursor"] is None:
            break
        args = {"cursor": page["next_cursor"]}
    assert list(rebuilt) == names and rebuilt == descriptions


@pytest.mark.parametrize("studio", [False, True])
async def test_session_snapshot_and_user_selection(isolated_data_root, studio):
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_runtime as runtime, canvas_agent_sessions as sessions
    from character_workflow.lib import studio_agent
    from character_workflow.lib.canvas_projects import create_canvas_project

    skills.install_skill({"SKILL.md": SKILL_MD})
    if studio:
        def create():
            return studio_agent.sessions.create({}).session_id

        def workspace(sid):
            return studio_agent.StudioWorkspace(sid, None)
    else:
        pid = create_canvas_project("技能").project_id

        def create():
            return sessions.create_canvas_agent_session(pid, "测试").session_id

        def workspace(sid):
            return runtime.CanvasWorkspace(pid, sid)

    sid = create()
    # 创建后、第一次调用模型前导入，也只能在下一会话由模型调用。
    skills.install_skill({"SKILL.md": SKILL_MD.replace(b"Three_View", b"later"), "example.txt": b"late"})
    ws = workspace(sid)

    def prefix(ws):
        instructions = ws.instructions(ws.read())
        definitions = [(t.name, t.description, t.params_json_schema) for t in ws.tools()]
        return json.dumps([instructions, definitions], ensure_ascii=False).encode()

    first = prefix(ws)
    defs = {t.name: t for t in ws.tools()}
    assert defs["load_skill"].params_json_schema["properties"]["names"]["items"]["enum"] == ["three-view"]
    assert defs["read_skill_file"].params_json_schema["properties"]["name"]["enum"] == ["three-view"]
    ctx = SimpleNamespace(context=runtime.TurnContext(ws.project_id, "auto", session_id=sid), tool_call_id="read")
    async def call(name, args):
        return await defs[name].on_invoke_tool(ctx, json.dumps(args))

    assert json.loads(await call("list_skills", {}))["skills"][0]["name"] == "three-view"
    assert "不在本会话" in await call("load_skill", {"names": ["later"]})
    assert "不在本会话" in await call("read_skill_file", {"name": "later", "path": "example.txt"})
    assert "skill_content" in await call("load_skill", {"names": ["three-view"]})
    ws.mutate(lambda *_: {"model_alias": "fixture", "model": "fixture"})
    if studio:
        from viewer_server import studio_agent_routes as routes
        selected, started = routes.begin(sid, routes.Message(client_message_id="click", text="应用", skill="later"))
        assert started
    else:
        selected = runtime.begin_user_turn(pid, sid, "应用", [], "later")
    assert '<skill_content name="later">' in selected.history[-1]["content"][-1]["text"]
    assert "已在本会话加载" in skills.selected_skill_prompt("later", selected.history)
    skills.install_skill({"SKILL.md": SKILL_MD.replace("三视图出图流程".encode(), b"changed")}, replace=True)
    assert prefix(workspace(sid)) == first
    new = workspace(create())
    assert list(new.catalog.descriptions) == ["later", "three-view"]
    assert "changed" in new.instructions(new.read())
    assert new.catalog.execute("read_skill_file", {"name": "later", "path": "example.txt"})["content"] == "late"


@pytest.mark.parametrize("extension", ["png", "jpg", "webp", "gif"])
@pytest.mark.parametrize("studio", [False, True])
def test_skill_image_goes_through_workspace_vision_budget(isolated_data_root, extension, studio):
    from PIL import Image
    from character_workflow.lib import canvas_agent_runtime as runtime, canvas_agent_vision as vision, studio_agent

    image = io.BytesIO()
    Image.new("RGB", (900, 600), "red").save(image, format="JPEG" if extension == "jpg" else extension)
    path = f"ref/image.{extension}"
    skills.install_skill({"SKILL.md": SKILL_MD, path: image.getvalue(), "sample.bin": b"a\x00b"})
    args = {"name": "three-view", "path": path}
    if studio:
        workspace = studio_agent.StudioWorkspace("", None)
        result = workspace.execute("read_skill_file", args, runtime.ALL_MODELS, "image", set())
    else:
        workspace = runtime.CanvasWorkspace("canvas", "")
        result, _ = runtime.execute_tool("canvas", "read_skill_file", args, skill_catalog=workspace.catalog)
    assert (result["width"], result["height"]) == (900, 600)
    assert len(result["attach_images"]) == 1
    history = [{"type": "function_call", "name": "read_skill_file", "call_id": "image"},
               {"type": "function_call_output", "call_id": "image", "output": json.dumps(result)}]
    assert "base64" not in json.dumps(history)
    attached = vision.with_attached_images(history, workspace.media)
    assert any(p.get("type") == "input_image" for p in attached[-1]["content"])
    budget = vision.TurnMedia()
    budget.image_limit = 1
    limited = vision.with_attached_images(history, workspace.media, media=budget)
    assert not any(p.get("type") == "input_image" for p in limited[-1]["content"])
    with pytest.raises(CanvasToolError, match="不支持的文件类型"):
        skills.read_skill_file("three-view", "sample.bin")


@pytest.mark.parametrize("replacement", ["body", "resource", "reinstall", "edit"])
def test_frozen_package_version_covers_body_and_resources(replacement, isolated_data_root):
    files = {"SKILL.md": SKILL_MD, "ref.txt": b"old"}
    skills.install_skill(files)
    catalog = SkillCatalog.capture()
    if replacement == "body":
        files["SKILL.md"] += b"new instructions"
    else:
        files["ref.txt"] = b"new"
    if replacement == "reinstall":
        skills.delete_skill("three-view")
    if replacement == "edit":
        (skills.skills_dir() / "three-view" / "ref.txt").write_bytes(b"edited after import")
        files["ref.txt"] = b"edited after import"
    else:
        skills.install_skill(files, replace=True)
    assert catalog.execute("load_skill", {"names": ["three-view"]})["skills"] == [
        {"name": "three-view", "error": skills.REPLACED}]
    with pytest.raises(CanvasToolError, match=skills.REPLACED):
        catalog.execute("read_skill_file", {"name": "three-view", "path": "ref.txt"})
    assert 'skill_content' in skills.selected_skill_prompt("three-view", [])
    current = SkillCatalog.capture()
    assert current.versions != catalog.versions
    assert current.execute("read_skill_file", {"name": "three-view", "path": "ref.txt"})["content"] == files["ref.txt"].decode()


@pytest.mark.parametrize(("description", "expected", "invalid"), [
    (r'"Face \uD83D\uDE00"', "Face 😀", False),
    (r'"Face \uD83D!"', "正文首行", True),
    (r'"Face \uDE00"', "正文首行", True),
])
def test_metadata_unicode_is_safe_for_install_listing_and_session_snapshots(
    isolated_data_root, description, expected, invalid
):
    from character_workflow.lib import canvas_agent_sessions, studio_agent_sessions
    from character_workflow.lib.canvas_projects import create_canvas_project

    md = f"---\nname: unicode\ndescription: {description}\n---\n# 正文首行\n".encode()
    row = skills.install_skill({"SKILL.md": md})
    # 旧包直接在磁盘上，没有新版导入报告。
    older = skills.skills_dir() / "older"
    older.mkdir()
    (older / "SKILL.md").write_bytes(md.replace(b"unicode", b"older"))
    for info in [row, *skills.list_skills()]:
        assert info.description == expected
        assert any("孤立代理码点" in issue for issue in info.diagnostics) == invalid
        json.dumps(info.as_dict(), ensure_ascii=False).encode()
    pid = create_canvas_project("目录").project_id
    sid = canvas_agent_sessions.create_canvas_agent_session(pid, "目录").session_id
    studio_sid = studio_agent_sessions.create({}).session_id
    for catalog in [canvas_agent_sessions.skill_catalog(pid, sid), studio_agent_sessions.skill_catalog(studio_sid)]:
        assert catalog.descriptions == {"older": expected, "unicode": expected}


@pytest.mark.parametrize("studio", [False, True])
def test_missing_legacy_snapshot_only_includes_packages_older_than_session(isolated_data_root, studio):
    from character_workflow.lib import canvas_agent_sessions as canvas, studio_agent_sessions as sessions
    from character_workflow.lib.canvas_projects import create_canvas_project

    builtin = skills.BUILTIN_ROOT / "builtin"
    builtin.mkdir(parents=True)
    (builtin / "SKILL.md").write_bytes(SKILL_MD)
    skills.install_skill({"SKILL.md": SKILL_MD})
    if studio:
        sid = sessions.create({}).session_id
        path = sessions._catalog_path(sid)
        def lookup():
            return sessions.skill_catalog(sid)
    else:
        pid = create_canvas_project("旧对话").project_id
        sid = canvas.create_canvas_agent_session(pid, "旧对话").session_id
        path = canvas._catalog_path(pid, sid)
        def lookup():
            return canvas.skill_catalog(pid, sid)
    path.unlink()
    skills.install_skill({"SKILL.md": SKILL_MD.replace(b"Three_View", b"later")})
    catalog = lookup()
    assert list(catalog.descriptions) == ["three-view", "builtin"]
    assert "不在本会话" in catalog.execute("load_skill", {"names": ["later"]})["skills"][0]["error"]
    with pytest.raises(CanvasToolError, match="不在本会话"):
        catalog.execute("read_skill_file", {"name": "later", "path": "SKILL.md"})
    assert "skill_content" in skills.selected_skill_prompt("later", [])
    assert lookup().descriptions == catalog.descriptions


def test_archive_separates_scanned_installed_and_reported_entries(isolated_data_root):
    valid = {"SKILL.md": SKILL_MD, **{f"{i}.txt": b"example" for i in range(250)}}
    extras = {f"__MACOSX/._{name}": b"junk" for name in valid}
    info = skills.install_skill(skills.files_from_zip(_zip(valid | extras)))
    assert skills.read_skill_file(info.name, "249.txt")["content"] == "example"
    assert sum(issue.startswith("跳过") for issue in info.diagnostics) == skills.MAX_SKIP_DIAGNOSTICS
    assert f"另有 {len(extras) - skills.MAX_SKIP_DIAGNOSTICS} 个跳过项未逐项列出" in info.diagnostics
    with pytest.raises(CanvasToolError, match="500"):
        skills.files_from_zip(_zip({"SKILL.md": SKILL_MD, **{f"{i}": b"" for i in range(500)}}))
    with pytest.raises(CanvasToolError, match="条目过多"):
        skills.files_from_zip(_zip({"SKILL.md": SKILL_MD,
                                    **{f"__MACOSX/{i}": b"" for i in range(skills.MAX_SCANNED_ENTRIES)}}))


def test_ambiguous_ts_resource_is_detected_by_contents(isolated_data_root, monkeypatch):
    monkeypatch.setattr(skills.mimetypes, "guess_type", lambda _: ("video/mp2t", None))
    files = {"SKILL.md": SKILL_MD, "sample.ts": "export const 字 = 1;".encode(),
             "sample.mts": b"export const value = 1", "media.ts": (b"G\x40\x00\x10" + b"\xff" * 184) * 3}
    skills.install_skill(files)
    for name in ["sample.ts", "sample.mts"]:
        assert skills.read_skill_file("three-view", name)["content"] == files[name].decode()
    with pytest.raises(CanvasToolError, match="不支持的文件类型"):
        skills.read_skill_file("three-view", "media.ts")


def test_skill_usage_is_bounded_and_delete_clears_history(isolated_data_root):
    path = isolated_data_root / ".runtime" / "agent-skill-usage.json"
    path.write_text(json.dumps([f"skill-{i}" for i in range(210)]))
    skills.install_skill({"SKILL.md": SKILL_MD})
    skills.selected_skill_prompt("three-view", [])
    assert skills.recent_names() == ["three-view", *[f"skill-{i}" for i in range(199)]]
    skills.delete_skill("three-view")
    assert "three-view" not in json.loads(path.read_text())
    skills.install_skill({"SKILL.md": SKILL_MD})
    assert "three-view" not in skills.recent_names()


def test_panel_references_only_existing_canvas_versions(monkeypatch):
    from types import SimpleNamespace
    from character_workflow.lib import canvas_agent_runtime as runtime

    monkeypatch.setattr(runtime, "read_canvas_document", lambda _: SimpleNamespace(content_versions={"real": {}}))
    items = [{"type": "function_call", "name": "read_skill_file", "call_id": "f", "arguments": "{}"},
             {"type": "function_call_output", "call_id": "f",
              "output": json.dumps({"attach_images": ["agent-image:fixture.jpg", "real", "asset:unknown", "missing"]})}]
    [message] = runtime.CanvasWorkspace("project", "sid").messages(items, "turn-1")
    assert [ref.version_id for ref in message.references] == ["real"]


def test_published_digest_can_be_checked_without_opening_resources(isolated_data_root, monkeypatch):
    files = {"SKILL.md": SKILL_MD, "reference.md": b"v1"}
    skills.install_skill(files)
    catalog = SkillCatalog.capture()
    skills.install_skill(dict(files, **{"reference.md": b"v2"}), replace=True)
    def no_hash(*args):
        pytest.fail("已发布的包应从导入记录核对摘要")
    monkeypatch.setattr(skills, "_file_digest", no_hash)
    assert catalog.execute("load_skill", {"names": ["three-view"]})["skills"][0]["error"] == skills.REPLACED
    assert "skill_content" in SkillCatalog.capture().execute("load_skill", {"names": ["three-view"]})["skills"][0]["content"]


def test_legacy_package_directory_time_and_unversioned_snapshot(isolated_data_root, tmp_path):
    import os
    for name, stamp in [("earlier", 10), ("later", 30)]:
        directory = skills.skills_dir() / name
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_bytes(SKILL_MD)
        os.utime(directory, (stamp, stamp))
    filtered = SkillCatalog.capture(before="1970-01-01T00:00:20+00:00")
    assert list(filtered.versions) == ["earlier"]
    path = tmp_path / "legacy.json"
    path.write_text(json.dumps(filtered.descriptions))
    old = SkillCatalog.for_session(path)
    assert old.directory() == filtered.directory()
    assert old.execute("load_skill", {"names": ["earlier"]})["skills"][0]["error"] == skills.REPLACED
