"""P1-2 首批 3 个官方内置技法技能：发现、加载、模型解耦与同名个人技能覆盖。"""
from __future__ import annotations

from character_workflow.lib import canvas_agent_skills as skills

TECHNIQUE_SKILLS = (
    "consistent-characters",
    "multi-scene-comic",
    "transparent-subject-compositing",
)

FORBIDDEN_MODEL_IDS = (
    "seedream",
    "seedance",
    "gpt-image",
    "nano-banana",
    "midjourney",
    "flux",
    "kling",
)


def _versions() -> dict[str, str]:
    return {item.name: item.version for item in skills.list_skills()}


def test_builtin_technique_skills_are_visible_loadable_and_model_agnostic(isolated_data_root):
    listed = {item.name: item for item in skills.list_skills()}
    for name in TECHNIQUE_SKILLS:
        assert name in listed, f"内置技法技能 {name} 未出现在目录中"
        info = listed[name]
        assert info.builtin is True
        assert info.picker_hidden is False
        assert not info.diagnostics

    loaded = skills.load_skills(list(TECHNIQUE_SKILLS), _versions())
    by_name = {entry["name"]: entry for entry in loaded["skills"]}
    for name in TECHNIQUE_SKILLS:
        content = by_name[name]["content"]
        lowered = content.lower()
        assert len(content) > 200
        for forbidden in FORBIDDEN_MODEL_IDS:
            assert forbidden not in lowered, f"{name} 不应写死具体模型标识 {forbidden}"


def test_builtin_technique_skills_can_be_shadowed_by_personal_skill(isolated_data_root):
    target = "consistent-characters"
    builtin_before = skills.load_skills([target], _versions())["skills"][0]["content"]
    assert "独立生成母版" in builtin_before

    saved = skills.save_personal_skill(
        target,
        "团队自定义角色一致性覆盖规则。",
        "# 自定义覆盖正文\n\n仅用于个人项目覆盖验证。\n",
    )
    assert saved.name == target
    assert saved.overrides_builtin is True

    loaded_override = skills.load_skills([target], _versions())["skills"][0]["content"]
    assert "仅用于个人项目覆盖验证" in loaded_override

    skills.delete_skill(target)
    restored = skills.load_skills([target], _versions())["skills"][0]["content"]
    assert restored == builtin_before
