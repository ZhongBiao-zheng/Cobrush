"""每轮附带的可用生成模型、创作台只搜未归项目的素材、模型不在设置里时报出可用项。"""
from types import SimpleNamespace

import pytest

from character_workflow.lib import canvas_agent_library as library
from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.lib import studio_agent


ROW = {"alias": "Tuzi", "model": "gpt-image-2.6-flare", "kind": "image",
       "capabilities": {"count": {"min": 1, "max": 4}, "ratio": ["1:1", "9:16"],
                        "resolution": None, "quality": ["low", "high"], "complexity": None,
                        "duration": None}}


def _user(text):
    return {"role": "user", "content": [{"type": "input_text", "text": "hi"},
                                        {"type": "input_text", "text": text}]}


def test_models_note_lists_capabilities_and_skips_unchanged():
    note = runtime.models_note({"image": [ROW]}, [])
    assert note.startswith(runtime.MODELS_NOTE_PREFIX)
    assert "alias=Tuzi model=gpt-image-2.6-flare" in note
    assert "ratio 1:1/9:16" in note and "count 1–4" in note
    assert runtime.models_note({"image": [ROW]}, [_user(note)]) is None
    changed = runtime.models_note({"image": [{**ROW, "alias": "OpenAI-HK"}]}, [_user(note)])
    assert changed is not None and "alias=OpenAI-HK" in changed


def test_models_note_says_when_nothing_is_available():
    assert "没有可用模型" in runtime.models_note({"image": []}, [])


def test_studio_library_search_skips_project_assets(monkeypatch):
    assets = [SimpleNamespace(asset_id="a-project", title="项目定稿", category="界面", project_ids=["canvas-x"],
                              updated_at="t"),
              SimpleNamespace(asset_id="a-free", title="通用素材", category="界面", project_ids=[],
                              updated_at="t")]
    monkeypatch.setattr(library, "list_creation_assets", lambda **_: SimpleNamespace(assets=assets))
    monkeypatch.setattr(library, "asset_media_content", lambda _a: SimpleNamespace(mime_type="image/png"))
    monkeypatch.setattr(library, "creation_asset_media_path", lambda _id: "x.png")
    monkeypatch.setattr(library, "image_preview", lambda _p: ("", 10, 10))
    found = library.search_library(None, None, 12, unassigned_only=True)
    assert [row["asset_id"] for row in found["assets"]] == ["a-free"]
    assert len(library.search_library(None, None, 12)["assets"]) == 2


def test_disallowed_model_error_lists_available(monkeypatch):
    monkeypatch.setattr(studio_agent, "studio_models", lambda _scope, _kind: [ROW])
    item = studio_agent.Generation(kind="image", alias="OpenAI-HK", model="gpt-image-2.6-flare", prompt="猫")
    with pytest.raises(ValueError, match="可用：Tuzi / gpt-image-2.6-flare"):
        studio_agent.check_models([item], runtime.ModelScope())


def test_models_note_exposes_transparent_background_and_thinking_level():
    nb3_row = {
        "alias": "Google Gemini", "model": "gemini-nano-banana-3", "kind": "image",
        "capabilities": {
            "count": {"min": 1, "max": 4},
            "ratio": ["1:1", "4:3"],
            "resolution": ["1K", "2K", "4K", "8K"],
            "quality": None,
            "complexity": None,
            "thinking_level": ["minimal", "medium", "high"],
            "transparent_background": True,
            "duration": None,
        },
    }
    note = runtime.models_note({"image": [nb3_row]}, [])
    assert note is not None
    assert "background transparent" in note
    assert "thinking_level minimal/medium/high" in note
