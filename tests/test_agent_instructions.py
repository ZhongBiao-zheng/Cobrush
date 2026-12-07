"""画布与创作台的 Agent 共用同一套行事规则，工作区只补充各自的工具用法。"""

from character_workflow.lib import canvas_agent_runtime as canvas
from character_workflow.lib import studio_agent as studio
from character_workflow.lib.agent_instructions import CORE


def test_both_workspaces_share_core_and_only_add_tool_sections():
    for instructions in (canvas.INSTRUCTIONS, studio.INSTRUCTIONS):
        assert instructions.startswith(CORE)
        extra = instructions.removeprefix(CORE)
        # 产出、多方案、汇报只写在 CORE；工作区段落不能另立一套。
        for heading in ("## 汇报", "## 多方案", "## 每一轮都要有产出"):
            assert heading not in extra
        assert "明确要求生成" not in extra
        assert instructions.count("用中文回复") == 1


def test_core_ends_every_turn_with_output_and_leaves_confirmation_to_permissions():
    assert "早期内容只留引用时，用引用按需读取（get_canvas / read_media / load_skill），不要凭记忆复述" in CORE
    assert "目录有省略时先 list_skills" in CORE
    assert "复用上下文中的 <skill_content> 正文" in CORE
    assert "完整提示词直通" in CORE
    assert "必读 usecase-edit + 目标 model-*" in CORE
    assert "## 每一轮都要有产出" in CORE
    assert "每一轮都以生成结束，不停在文字上" in CORE
    assert "连创作主体都判断不了" in CORE
    assert "多资产/多镜头项目级模糊需求" in CORE
    assert "主体清楚时不问，先建议再生成" in CORE
    assert "不要问「要不要生成」" in CORE
    assert "以 `→ ` 开头" in CORE


def test_only_explicit_requests_trigger_multiple_images():
    assert "没说张数就出 1 张" in CORE
    assert "明确要比较但没给数字时出 3 张" in CORE
    assert "需求适合探索多个方向" not in CORE


def test_report_budget_applies_across_tool_calls():
    assert "所有 assistant 文字合计不超过 150 字" in CORE
    assert "最多 3 条，每条一行、不超过 25 字" in CORE
    assert "（本张）" in CORE


def test_revising_a_result_uses_it_as_reference():
    assert "把那张结果当参考图，按改图写，不从头重画" in CORE
    assert "`output:<job_id>:<序号>`" in studio.INSTRUCTIONS
    assert "把那个结果节点连为新节点的参考" in canvas.INSTRUCTIONS


def test_workspace_tool_instructions_match_registered_tools():
    studio_tools = {tool.name for tool in studio.StudioWorkspace("", None).tools()}
    assert "update_plan" not in studio_tools and "update_plan" not in studio.INSTRUCTIONS
    canvas_tools = {tool.name for tool in canvas.build_tools()}
    assert "update_plan" in canvas_tools
    assert {"ask_user_choice", "list_skills", "load_skill", "read_skill_file"} <= studio_tools & canvas_tools
    assert "选择理由" not in canvas.TOOL_SPECS["search_team"][0]
