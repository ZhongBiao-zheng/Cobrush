import pytest

from character_workflow.lib import canvas_runs
from character_workflow.lib.canvas_projects import (
    canvas_project_lock_path, create_canvas_project, read_canvas_document,
    replace_canvas_node_media, save_canvas_document,
)
from character_workflow.lib.canvas_runs import _normalized_image_preference_params, _normalized_params, submit_canvas_run
from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.jobs import job_lock, list_jobs
from character_workflow.lib.keys import KeySpec, ModelSpec, add_key
from character_workflow.lib.schemas import CanvasGenerationDraft, JobParams
from tests.test_generation_recipe import _complete_run, _media_node, _save_nodes, png


def _key(provider: str, model: ModelSpec) -> KeySpec:
    return KeySpec(
        alias="canvas-test",
        provider=provider,
        access_key="sk-test",
        models=[model],
        created_at="2026-08-25T00:00:00Z",
    )


def _draft(mode: str, model: str, **params) -> CanvasGenerationDraft:
    return CanvasGenerationDraft(
        mode=mode,
        prompt="test",
        model=model,
        alias="canvas-test",
        params=JobParams(**params),
        updated_at="2026-08-25T00:00:00Z",
    )


@pytest.mark.parametrize("provider,base_url", [
    ("openai", None), ("custom", "https://api.tu-zi.com/v1"),
    ("custom", "https://api.openai-hk.com"),
])
def test_new_canvas_image_preferences_default_to_auto(provider, base_url):
    model = ModelSpec(name="GPT", id="gpt-image-2", modality="image")
    key = _key(provider, model).model_copy(update={"base_url": base_url})
    source = {"n": 2}
    result = _normalized_image_preference_params(key, model, source)
    assert result.model_dump(exclude_none=True) == {
        "size_mode": "auto", "size": "auto", "n": 2,
    }
    assert source == {"n": 2}
    for saved in ({"ratio": "2:3"}, {"size": "1024x1536"}, {"resolution": "2K"}):
        assert _normalized_image_preference_params(key, model, saved).size != "auto"


def test_new_canvas_unsupported_model_keeps_ratio_default():
    model = ModelSpec(name="Nano", id="nano-banana-pro", modality="image")
    result = _normalized_image_preference_params(_key("custom", model), model, {})
    assert result.ratio == "1:1"
    assert result.size != "auto"


def test_canvas_server_locks_midjourney_to_four_candidates():
    model = ModelSpec(name="Midjourney V7", id="midjourney-v7", modality="image")

    normalized, job_params, requested_count = _normalized_params(
        _draft("image", model.id, n=1, mj_profile="e6wl24r"),
        1,
        _key("custom", model),
        model,
    )

    assert requested_count == 4
    assert normalized["n"] == 4
    assert job_params.n == 4
    assert normalized["mj_profile"] == "e6wl24r"


@pytest.mark.parametrize("mode,size,expected", [
    ("auto", "1360x2048", {"size_mode": "auto", "size": "auto", "n": 2}),
    ("custom", "1360x2048", {"size_mode": "custom", "size": "1360x2048", "n": 2}),
])
def test_canvas_freezes_only_active_size_intent(mode, size, expected):
    model = ModelSpec(name="GPT", id="gpt-image-2", modality="image")
    normalized, job_params, count = _normalized_params(
        _draft("image", model.id, size_mode=mode, size=size,
               ratio="2:3", resolution="2K", custom_size="1600x2000"),
        2, _key("openai", model), model,
    )
    assert normalized == expected
    assert job_params.model_dump(exclude_none=True) == expected
    assert count == 2


def test_canvas_preference_recovery_keeps_inactive_draft_values_until_freeze():
    model = ModelSpec(name="GPT", id="gpt-image-2", modality="image")
    key = _key("openai", model)
    source = {"size_mode": "auto", "size": "1360x2048", "ratio": "2:3",
              "resolution": "2K", "custom_size": "1360x2048"}
    preference = _normalized_image_preference_params(key, model, source)
    assert preference.size == "auto"
    assert preference.ratio == "2:3"
    assert preference.custom_size == "1360x2048"
    draft = _draft("image", model.id, **preference.model_dump(exclude_none=True))
    normalized, _, _ = _normalized_params(draft, 1, key, model)
    assert normalized == {"size_mode": "auto", "size": "auto", "n": 1}


def test_canvas_server_strips_unsupported_video_watermark():
    kling = ModelSpec(name="Kling", id="kling-v2", modality="video", protocol="kling")
    seedance = ModelSpec(
        name="Seedance",
        id="seedance-2.0",
        modality="video",
        protocol="seedance",
    )

    kling_normalized, _, _ = _normalized_params(
        _draft("video", kling.id, watermark=True),
        1,
        _key("kling", kling),
        kling,
    )
    seedance_normalized, _, _ = _normalized_params(
        _draft("video", seedance.id, watermark=True),
        1,
        _key("seedance", seedance),
        seedance,
    )

    assert "watermark" not in kling_normalized
    assert seedance_normalized["watermark"] is True


def test_canvas_server_keeps_reasoning_only_for_responses_protocol():
    responses = ModelSpec(
        name="GPT Responses",
        id="gpt-5",
        modality="text",
        protocol="openai-responses",
    )
    chat = responses.model_copy(update={"protocol": "openai-chat"})

    responses_normalized, _, _ = _normalized_params(
        _draft("text", responses.id, n=3, reasoning_effort="xhigh", voice="alloy"),
        3,
        _key("openai", responses),
        responses,
    )
    chat_normalized, _, _ = _normalized_params(
        _draft("text", chat.id, n=2, reasoning_effort="high"),
        2,
        _key("openai", chat),
        chat,
    )

    assert responses_normalized == {"n": 3, "reasoning_effort": "xhigh"}
    assert chat_normalized == {"n": 2}

    auto_normalized, _, _ = _normalized_params(
        _draft("text", responses.id, n=1, reasoning_effort="auto", temperature=0.8),
        1,
        _key("openai", responses),
        responses,
    )
    assert auto_normalized == {"n": 1}


def test_canvas_server_normalizes_openai_speech_controls():
    speech = ModelSpec(
        name="TTS",
        id="gpt-4o-mini-tts",
        modality="audio",
        protocol="openai-speech",
    )

    normalized, job_params, requested_count = _normalized_params(
        _draft(
            "audio",
            speech.id,
            voice="marin",
            response_format="pcm",
            speed=9,
            instructions="  温柔、克制  ",
            reasoning_effort="high",
            ratio="16:9",
        ),
        1,
        _key("openai", speech),
        speech,
    )

    assert requested_count == 1
    assert normalized == {
        "voice": "marin",
        "response_format": "pcm",
        "speed": 4.0,
        "instructions": "温柔、克制",
    }
    assert job_params.model_dump(exclude_none=True) == normalized


def test_canvas_server_rejects_unimplemented_text_and_audio_protocols():
    text = ModelSpec(
        name="Claude Messages",
        id="claude",
        modality="text",
        protocol="anthropic:messages",
    )
    audio = ModelSpec(
        name="Music",
        id="music-generator",
        modality="audio",
        protocol="audio-generation",
    )

    with pytest.raises(ValueError, match="文本模型没有可用"):
        _normalized_params(_draft("text", text.id, n=1), 1, _key("custom", text), text)
    with pytest.raises(ValueError, match="音频模型没有可用"):
        _normalized_params(_draft("audio", audio.id), 1, _key("custom", audio), audio)


def _generation_surface(mode="image", *, size=(320, 176), free_resize=False, auto=False):
    model = ModelSpec(name="test", id="google/gemini-nano-banana-3" if mode == "image" else "video",
                      modality=mode, protocol="openrouter")
    add_key(_key("openrouter", model))
    draft = _draft(mode, model.id, size_mode="ratio", ratio="3:4", size="3:4")
    draft.prompt = "猫"
    if auto:
        draft.model = model.id.rsplit("/", 1)[-1]
        draft.alias = None
    node = _media_node("surface", draft.model_dump(), node_type=mode)
    node["data"]["display"]["free_resize"] = free_resize
    if size is not None:
        node["size"] = {"width": size[0], "height": size[1]}
    project_id = create_canvas_project("提交生成").project_id
    return _save_nodes(project_id, [node], [])


def _edit_surface_draft(doc):
    draft = doc.nodes[0].data.generation_draft
    draft.prompt = "狗"
    draft.params = JobParams(size_mode="ratio", ratio="16:9", size="16:9")
    return save_canvas_document(doc.project_id, doc, doc.revision)


@pytest.mark.parametrize("mode,size,free_resize,expected", [
    ("image", (320, 176), False, (320, 427)),
    ("image", None, False, (320, 427)),
    ("image", (320, 176), True, (320, 176)),
    ("video", (480, 240), False, (480, 640)),
])
def test_in_place_submit_sizes_pending_surface(mode, size, free_resize, expected):
    doc = _generation_surface(mode, size=size, free_resize=free_resize)
    job, submitted = submit_canvas_run(doc.project_id, "surface", doc.revision)
    surface, = submitted.nodes
    assert (surface.size.width, surface.size.height) == expected
    assert surface.data.active_run_id == job.canvas_run.run_id


def test_resubmit_pending_surface_keeps_both_jobs_and_restores_first_draft():
    doc = _generation_surface()
    pid = doc.project_id
    first, doc = submit_canvas_run(pid, "surface", doc.revision)
    doc = _edit_surface_draft(doc)
    second, submitted = submit_canvas_run(pid, "surface", doc.revision)
    original, new = submitted.nodes
    assert original.id == first.canvas_run.result_node_id == "surface"
    assert new.id == second.canvas_run.result_node_id != original.id
    assert (original.data.active_run_id, new.data.active_run_id) == (first.canvas_run.run_id, second.canvas_run.run_id)
    assert (original.data.generation_draft.prompt, original.data.generation_draft.params.ratio) == ("猫", "3:4")
    assert (new.data.generation_draft.prompt, new.data.generation_draft.params.ratio) == ("狗", "16:9")
    assert {job.job_id for job in list_jobs()} == {first.job_id, second.job_id}
    _complete_run(pid, second, png((0, 0, 255)))
    _, done = _complete_run(pid, first, png((255, 0, 0)))
    assert [done.content_versions[n.data.current_version_id].origin.job_id for n in done.nodes] == [
        first.job_id, second.job_id,
    ]


@pytest.mark.parametrize("auto", [False, True])
def test_new_result_restores_current_version_draft_and_model_selection(auto):
    doc = _generation_surface(auto=auto)
    pid = doc.project_id
    surface = doc.nodes[0]
    original_draft = surface.data.generation_draft
    with file_lock(canvas_project_lock_path(pid)):
        prepared = canvas_runs.prepare_canvas_generation(pid, doc, surface)
        first, submitted = canvas_runs.commit_canvas_generation_under_lock(
            pid, doc, surface, prepared, group_run_id="first-group",
        )
    assert submitted.nodes[0].size == surface.size
    assert "group_run" in first.canvas_run.snapshot.normalized_params
    _, done = _complete_run(pid, first, png((255, 0, 0)))
    original_version = done.nodes[0].data.current_version_id
    edited = _edit_surface_draft(done)
    second, submitted = submit_canvas_run(pid, "surface", edited.revision)
    original, new = read_canvas_document(pid).nodes
    assert original.size == edited.nodes[0].size
    assert original.data.current_version_id == original_version
    restored = original.data.generation_draft
    assert (restored.alias, restored.model) == (original_draft.alias, original_draft.model)
    assert (restored.prompt, restored.updated_at) == ("猫", submitted.updated_at)
    assert restored.params.model_dump(exclude_none=True) == {"n": 1, "size_mode": "ratio", "size": "3:4", "ratio": "3:4"}
    assert new.id == second.canvas_run.result_node_id
    assert new.data.generation_draft == edited.nodes[0].data.generation_draft


def test_new_result_keeps_uploaded_surface_draft_and_size():
    doc = _generation_surface()
    pid = doc.project_id
    version, doc, _ = replace_canvas_node_media(
        pid, "surface", "cat.png", ".png", png((255, 0, 0)), "image", doc.revision,
    )
    edited = _edit_surface_draft(doc)
    _, submitted = submit_canvas_run(pid, "surface", edited.revision)
    original, new = submitted.nodes
    assert original.data.current_version_id == version.version_id
    assert original.size == edited.nodes[0].size
    assert original.data.generation_draft == new.data.generation_draft == edited.nodes[0].data.generation_draft


def test_new_result_keeps_edited_draft_if_source_job_was_removed(isolated_data_root):
    doc = _generation_surface()
    pid = doc.project_id
    first, _ = submit_canvas_run(pid, "surface", doc.revision)
    _, done = _complete_run(pid, first, png((255, 0, 0)))
    edited = _edit_surface_draft(done)
    with job_lock(first.job_id):
        (isolated_data_root / ".runtime" / "jobs" / f"{first.job_id}.json").unlink()
    _, submitted = submit_canvas_run(pid, "surface", edited.revision)
    original, new = submitted.nodes
    assert original.data.current_version_id == edited.nodes[0].data.current_version_id
    assert original.data.generation_draft == new.data.generation_draft == edited.nodes[0].data.generation_draft


def test_pending_multi_task_audio_result_gets_a_new_node():
    from tests.test_ark_audio import MODEL, WAV

    key = _key("seedream", ModelSpec(name="Seed Audio", id=MODEL, modality="audio", protocol="ark-audio"))
    add_key(key)
    pid = create_canvas_project("音频重复提交").project_id
    draft = _draft("audio", MODEL)
    doc = _save_nodes(pid, [{"id": "audio", "title": "audio", "type": "audio", "position": {"x": 0, "y": 0},
                             "data": {"generation_draft": draft.model_dump()}}], [])
    first, _ = submit_canvas_run(pid, "audio", doc.revision)
    _, done = _complete_run(pid, first, WAV, suffix=".wav")
    done.nodes[0].data.generation_draft.prompt = "第二次"
    done = save_canvas_document(pid, done, done.revision)
    pending, doc = submit_canvas_run(pid, "audio", done.revision)
    assert pending.canvas_run.result_node_id == "audio"
    doc.nodes[0].data.generation_draft.prompt = "第三次"
    doc = save_canvas_document(pid, doc, doc.revision)
    second, doc = submit_canvas_run(pid, "audio", doc.revision)
    original, new = doc.nodes
    assert original.data.active_run_id == pending.canvas_run.run_id
    assert new.id == second.canvas_run.result_node_id != original.id
    assert (original.data.generation_draft.prompt, new.data.generation_draft.prompt) == (draft.prompt, "第三次")
