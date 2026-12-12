
import pytest
import io
from PIL import Image

from character_workflow.lib.canvas_projects import create_canvas_project, replace_canvas_node_media
from tests.canvas_edit_helpers import submit_saved_edit
from character_workflow.lib.schemas import CanvasImageEditOptions
from character_workflow.lib.keys import ModelSpec, read_keys_db, write_keys_db
from tests.test_generation_recipe import NOW, _media_node, _save_nodes, _write_keys, png


def setup_source():
    _write_keys()
    db = read_keys_db()
    key = db.keys[0]
    write_keys_db(db.model_copy(update={"keys": [key.model_copy(update={"models": [
        *key.models, ModelSpec(name="GPT 2.5", id="gpt-image-2.5", modality="image")]})]}))
    pid = create_canvas_project("编辑测试").project_id
    draft = {"mode": "image", "prompt": "", "model": "gpt-image-2.5", "alias": "openai",
             "updated_at": NOW, "params": {}}
    doc = _save_nodes(pid, [_media_node("source", draft)], [])
    version, doc, _ = replace_canvas_node_media(pid, "source", "s.png", ".png",
                                               png((255, 0, 0), (1024, 1024)), "image", doc.revision)
    return pid, version, doc


def test_outpaint_freezes_geometry_and_keeps_source_untouched(isolated_data_root):
    pid, version, doc = setup_source()
    options = CanvasImageEditOptions(mode="outpaint", source_version_id=version.version_id,
                                    width=1536, height=1024, x=256, y=0)
    job, saved = submit_saved_edit(pid, "source", doc.revision, 1, b"", options)
    assert job.params.image_edit["width"] == 1536
    assert job.params.size == "1536x1024"
    assert job.prompt
    assert saved.nodes[0].data.current_version_id == version.version_id
    assert job.canvas_run.result_node_id != "source"
    assert len(saved.connections) == 2
    assert all(edge.role == "material" for edge in saved.connections)
    # Round-trip the persisted document, not just the unvalidated model_copy response.
    from character_workflow.lib.canvas_projects import read_canvas_document
    assert read_canvas_document(pid).revision == saved.revision
    with Image.open(job.params.mask_image) as mask:
        assert mask.size == (1536, 1024)
        assert mask.getpixel((0, 0)) == 0
        assert mask.getpixel((256, 0)) == 255


def test_large_outpaint_persists_full_mask_and_sends_working_images_at_selected_resolution(monkeypatch):
    import base64
    from character_workflow.lib.callers import image_edit
    from character_workflow.lib.canvas_projects import read_canvas_document
    from character_workflow.lib.canvas_runs import run_canvas_job
    from character_workflow.lib.keys import KeySpec, add_key
    from tests.test_gemini_interactions import mock_interaction

    monkeypatch.setattr(image_edit, "OUTPAINT_WORK_MAX_PIXELS", 32 * 18)
    model = "nano-banana-3"
    add_key(KeySpec(alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
                    access_key="test", created_at=NOW, models=[ModelSpec(name=model, id=model, modality="image")]))
    pid = create_canvas_project("大图扩图").project_id
    draft = {"mode": "image", "prompt": "扩图", "model": model, "alias": "Tuzi", "updated_at": NOW,
             "params": {"resolution": "4K"}}
    doc = _save_nodes(pid, [_media_node("source", draft)], [])
    version, doc, _ = replace_canvas_node_media(
        pid, "source", "red.png", ".png", png((255, 0, 0), (26, 36)), "image", doc.revision,
    )
    options = CanvasImageEditOptions(mode="outpaint", width=64, height=36, x=18, y=0)
    new_image = Image.new

    def check_allocation(mode, size, *args, **kwargs):
        assert (mode, size) != ("RGBA", (64, 36)), "提交扩图只需要原尺寸的灰度蒙版"
        return new_image(mode, size, *args, **kwargs)

    with monkeypatch.context() as submission:
        submission.setattr(Image, "new", check_allocation)
        job, _ = submit_saved_edit(pid, "source", doc.revision, 1, b"", options)
    snapshot = job.canvas_run.snapshot
    assert (job.params.resolution, snapshot.normalized_params["resolution"]) == ("4K", "4K")
    mask_version = read_canvas_document(pid).content_versions[snapshot.mask_version_id]
    assert mask_version.origin.expanded_canvas and mask_version.origin.source_version_id == version.version_id
    assert (mask_version.width, mask_version.height) == (64, 36)
    with Image.open(job.params.mask_image) as mask:
        assert mask.mode == "L" and mask.size == (64, 36) and mask.getbbox() == (18, 0, 44, 36)

    generated = base64.b64encode(png((0, 0, 255), (64, 36))).decode()
    post = mock_interaction(monkeypatch, {"candidates": [{"content": {"parts": [
        {"inlineData": {"mimeType": "image/png", "data": generated}},
    ]}}]})
    done = run_canvas_job(job.job_id)
    assert done.status == "done", done.error
    post.assert_called_once()
    body = post.call_args.kwargs["json"]
    assert body["generationConfig"]["imageConfig"] == {"aspectRatio": "16:9", "imageSize": "4K"}
    _, sent_source, sent_guide = body["contents"][0]["parts"]
    for part in (sent_source, sent_guide):
        with Image.open(io.BytesIO(base64.b64decode(part["inlineData"]["data"]))) as sent:
            assert sent.size == (32, 18)
            assert sent.getpixel((15, 0)) == (255, 0, 0, 255)
    with Image.open(done.output_paths[0]) as result:
        assert result.size == (32, 18)
        assert result.getpixel((0, 9)) == (0, 0, 255, 255)
        assert result.getpixel((15, 0)) == (255, 0, 0, 255)
        assert 0 < result.getpixel((9, 9))[0] < 255


@pytest.mark.parametrize("member,expected", [
    ("nano-banana-3", "4K"), ("nano-banana-2", None), ("seedream-5.0-pro", None),
])
def test_gateway_outpaint_resolution_uses_member_capabilities(member, expected):
    from character_workflow.lib.keys import KeySpec, ViaMember, add_key

    via = ViaMember(alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com", model_id=member, name=member)
    model = ModelSpec(name="gateway", id="gateway-image", modality="image", via=[via])
    add_key(KeySpec(alias="gateway", provider="atelier", base_url="http://127.0.0.1:5180",
                    access_key="test", created_at=NOW, models=[model]))
    pid = create_canvas_project("网关扩图").project_id
    draft = {"mode": "image", "prompt": "扩图", "model": model.id, "alias": "gateway", "updated_at": NOW,
             "params": {"size_mode": "ratio", "ratio": "1:1", "resolution": "4K"}}
    doc = _save_nodes(pid, [_media_node("source", draft)], [])
    _, doc, _ = replace_canvas_node_media(pid, "source", "s.png", ".png", png((255, 0, 0)), "image", doc.revision)
    options = CanvasImageEditOptions(mode="outpaint", width=64, height=36, x=10, y=10)
    job, _ = submit_saved_edit(pid, "source", doc.revision, 1, b"", options)
    assert job.params.resolution == expected
    frozen = job.canvas_run.snapshot.normalized_params
    if expected is None:
        assert "resolution" not in frozen
    else:
        assert frozen["resolution"] == expected


def test_native_mj_outpaint_rejects_a_frame_over_the_work_limit():
    from character_workflow.lib.jobs import list_jobs
    from tests.test_canvas_edit_nodes import setup_mj_source

    pid, _, doc = setup_mj_source()
    options = CanvasImageEditOptions(mode="outpaint", width=8192, height=4096, x=1500, y=0)
    with pytest.raises(ValueError, match="1600 万像素"):
        submit_saved_edit(pid, "source", doc.revision, 1, b"", options)
    assert list_jobs() == []


def test_edit_rejects_stale_source_before_submit(isolated_data_root):
    pid, _version, doc = setup_source()
    with pytest.raises(ValueError, match="源图版本"):
        submit_saved_edit(pid, "source", doc.revision, 1, b"",
                             CanvasImageEditOptions(source_version_id="stale"))


def test_regular_inpaint_runs_through_saved_node_and_preserves_source(isolated_data_root, monkeypatch):
    from character_workflow.lib import callers
    from character_workflow.lib.canvas_projects import read_canvas_document
    from character_workflow.lib.canvas_runs import run_canvas_job
    from character_workflow.lib.schemas import JobStatus

    pid, version, doc = setup_source()
    mask = Image.new("L", (1024, 1024), 255)
    mask.paste(0, (300, 300, 700, 700))
    buffer = io.BytesIO()
    mask.save(buffer, format="PNG")
    job, saved = submit_saved_edit(pid, "source", doc.revision, 1, buffer.getvalue())
    assert job.params.image_edit["mode"] == "inpaint"
    assert job.params.size == "1024x1024"
    assert job.params.n == 1
    edit_node = next(n for n in saved.nodes if n.type == "image_edit")
    assert [(e.source_node_id, e.target_node_id) for e in saved.connections] == [
        ("source", edit_node.id), (edit_node.id, job.canvas_run.result_node_id),
    ]
    def generate(**kwargs):
        assert kwargs["params"]["mask_image"]
        output = kwargs["output_dir"] / "mock.png"
        Image.new("RGB", (1024, 1024), "blue").save(output)
        return [str(output)]
    monkeypatch.setattr(callers, "dispatch", generate)
    result = run_canvas_job(job.job_id)
    assert result.status == JobStatus.DONE
    assert read_canvas_document(pid).nodes[0].data.current_version_id == version.version_id
    with Image.open(result.output_paths[0]) as output:
        assert output.getpixel((0, 0)) == (255, 0, 0, 255)
        assert output.getpixel((500, 500)) == (0, 0, 255, 255)
        assert 0 < output.getpixel((300, 500))[2] < 255


def test_complete_outpaint_run_registers_candidates_without_modifying_source(isolated_data_root, monkeypatch):
    from character_workflow.lib import callers
    from character_workflow.lib.canvas_projects import read_canvas_document
    from character_workflow.lib.canvas_runs import run_canvas_job
    from character_workflow.lib.schemas import JobStatus

    pid, version, doc = setup_source()
    options = CanvasImageEditOptions(mode="outpaint", source_version_id=version.version_id,
                                    width=1536, height=1024, x=256, y=0)
    job, _ = submit_saved_edit(pid, "source", doc.revision, 2, b"", options)
    calls = []
    def generate(**kwargs):
        calls.append(kwargs["params"])
        path = kwargs["output_dir"] / "mock-output.png"
        Image.new("RGBA", (1536, 1024), "blue").save(path)
        return [str(path)]
    monkeypatch.setattr(callers, "dispatch", generate)
    result = run_canvas_job(job.job_id)
    assert result.status == JobStatus.DONE
    assert len(calls) == len(result.output_paths) == 2
    assert all(candidate.status == "succeeded" for candidate in result.canvas_run.candidates)
    saved = read_canvas_document(pid)
    assert saved.nodes[0].data.current_version_id == version.version_id
    for path in result.output_paths:
        with Image.open(path) as image:
            assert image.size == (1536, 1024)
            assert image.getpixel((0, 0)) == (0, 0, 255, 255)
            assert image.getpixel((768, 512)) == (255, 0, 0, 255)


def test_nb3_google_edit_commits_all_composited_images(monkeypatch):
    import base64
    from character_workflow.lib.canvas_image_edits import save_image_edit
    from character_workflow.lib.canvas_runs import run_canvas_job, submit_image_edit_run
    from character_workflow.lib.schemas import CanvasImageEditSave, JobStatus
    from tests.test_gemini_interactions import configure, mock_interaction
    from tests.fake_http_vendor import png_bytes

    model = "gemini-nano-banana-3"
    pid, version, doc = setup_source()
    configure("https://generativelanguage.googleapis.com", model)
    mask = Image.new("L", (1024, 1024), 255)
    mask.paste(0, (300, 300, 700, 700))
    stream = io.BytesIO()
    mask.save(stream, format="PNG")
    payload = CanvasImageEditSave(
        source_node_id="source", source_version_id=version.version_id, expected_revision=doc.revision,
        generation_draft={"mode": "image", "prompt": "blue", "model": model, "alias": "google",
                          "updated_at": NOW, "params": {"resolution": "2K", "thinking_level": "medium"}},
    )
    saved, edit_id = save_image_edit(pid, payload, stream.getvalue())
    job, _ = submit_image_edit_run(pid, edit_id, saved.revision, 1)
    assert (job.params.size_mode, job.params.size, job.params.ratio) == ("ratio", "1:1", "1:1")
    outputs = [{"type": "image", "data": base64.b64encode(png_bytes("blue")).decode()}] * 3
    post = mock_interaction(monkeypatch, {"steps": [{"type": "model_output", "content": outputs}]})
    result = run_canvas_job(job.job_id)
    post.assert_called_once()
    body = post.call_args.kwargs["json"]
    source, sent_mask, prompt = body["input"]
    assert source["annotations"] == [{"type": "image_metadata", "reference_type": "base_image"}]
    assert sent_mask["annotations"] == [{"type": "image_metadata", "reference_type": "mask"}]
    assert prompt["type"] == "text" and prompt["text"].endswith("blue")
    assert body["response_modalities"] == ["text", "image"]
    assert body["response_format"]["image_size"] == "2K"
    assert body["generation_config"] == {"thinking_level": "medium"}
    mask_bytes = base64.b64decode(sent_mask["data"])
    with Image.open(io.BytesIO(mask_bytes)) as mask:
        assert mask.mode == "L" and mask.size == (1024, 1024)
        assert mask.getpixel((0, 0)) == 0 and mask.getpixel((500, 500)) == 255
    from pathlib import Path
    assert Path(next(i.path for i in result.params.edit_inputs if i.role == "mask")).read_bytes() == mask_bytes
    assert result.params.video_submission_attempts[0].outcome == "response"
    assert result.status == JobStatus.DONE and len(result.output_paths) == 3
    assert [c.status for c in result.canvas_run.candidates] == ["succeeded"] * 3
    for path in result.output_paths:
        with Image.open(path) as image:
            assert image.getpixel((0, 0)) == (255, 0, 0, 255)
            assert image.getpixel((500, 500)) == (0, 0, 255, 255)
