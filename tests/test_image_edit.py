"""Image editing contracts: no provider calls or paid generation."""
import pytest
from PIL import Image

from character_workflow.lib.callers import image_edit


def test_composite_preserves_rgba_outside_mask(tmp_path):
    source = Image.new("RGBA", (32, 24), (40, 60, 80, 0))
    source.putpixel((0, 0), (10, 20, 30, 180))
    source.save(tmp_path / "source.png")
    mask = Image.new("L", source.size, 255)
    mask.paste(0, (8, 8, 16, 16))
    mask.save(tmp_path / "mask.png")
    Image.new("RGB", source.size, "red").save(tmp_path / "result.png")
    image_edit.composite_result(tmp_path / "source.png", tmp_path / "mask.png",
                                tmp_path / "result.png", {})
    with Image.open(tmp_path / "result.png") as result:
        assert result.getpixel((0, 0)) == source.getpixel((0, 0))
        assert result.getpixel((20, 20)) == (40, 60, 80, 0)
        assert result.getpixel((10, 10)) == (255, 0, 0, 255)


def test_expansion_preserves_source_transparency_and_position(tmp_path):
    source = Image.new("RGBA", (32, 24), (1, 2, 3, 0))
    source.save(tmp_path / "source.png")
    options = {"mode": "outpaint", "width": 64, "height": 32, "x": 20, "y": 4}
    base, mask = image_edit.expanded_source(tmp_path / "source.png", options)
    assert base.size == (64, 32)
    assert mask.getpixel((20, 4)) == 255
    assert mask.getpixel((0, 0)) == 0
    mask.save(tmp_path / "mask.png")
    Image.new("RGB", base.size, "red").save(tmp_path / "result.png")
    image_edit.composite_result(tmp_path / "source.png", tmp_path / "mask.png",
                                tmp_path / "result.png", options)
    with Image.open(tmp_path / "result.png") as result:
        assert result.getpixel((36, 16)) == (1, 2, 3, 0)
        assert result.getpixel((0, 0)) == (255, 0, 0, 255)


def test_outpaint_geometry_scales_frame_source_and_position_together(monkeypatch):
    geometry = image_edit.outpaint_geometry({"width": 8306, "height": 4672, "x": 2401, "y": 0}, (3504, 4672))
    assert geometry.work_size == (5461, 3072)
    assert geometry.work_source_size == (2304, 3072)
    assert geometry.work_position == (1579, 0)
    assert geometry.source_box == (2401, 0, 5905, 4672)

    monkeypatch.setattr(image_edit, "OUTPAINT_WORK_MAX_PIXELS", 12)
    flush_right = image_edit.outpaint_geometry({"width": 6, "height": 8, "x": 3, "y": 0}, (3, 8))
    assert (flush_right.work_size, flush_right.work_source_size, flush_right.work_position) == (
        (3, 4), (2, 4), (1, 0),
    )


@pytest.mark.parametrize("width,height", [(8001, 8000), (16385, 32)])
def test_outpaint_rejects_frames_over_pixel_or_edge_limit(width, height):
    with pytest.raises(ValueError, match="6400 万像素"):
        image_edit.outpaint_geometry({"width": width, "height": height, "x": 0, "y": 0}, (32, 32))


@pytest.mark.parametrize("model,provider", [("gpt-image-2.5", "custom"), ("gemini-nano-banana-3", "evolink")])
def test_outpaint_dispatch_uses_nearest_resized_mask_and_preserves_saved_mask(tmp_path, monkeypatch, model, provider):
    from character_workflow.lib import callers, keys

    key = keys.KeySpec(alias="test", provider=provider, access_key="test", created_at="today")
    monkeypatch.setattr(keys, "find_by_alias", lambda _: key)
    monkeypatch.setattr(image_edit, "OUTPAINT_WORK_MAX_PIXELS", 32 * 18)
    source, mask_path, generated = (tmp_path / name for name in ("source.png", "mask.png", "out.png"))
    options = {"mode": "outpaint", "width": 64, "height": 36, "x": 17, "y": 0}
    original = Image.new("RGBA", (28, 36), "red")
    original.paste((40, 20, 50, 120), (10, 4, 24, 36))
    original.save(source)
    keep = Image.new("L", (64, 36))
    keep.paste(255, (17, 0, 45, 36))
    keep.save(mask_path)
    expected_source = original.resize((14, 18), Image.Resampling.LANCZOS)
    expected_mask = keep.resize((32, 18), Image.Resampling.NEAREST)

    def dispatch(**kwargs):
        request = kwargs["params"]
        assert request["mask_image"] != str(mask_path)
        with Image.open(request["reference_images"][0]) as sent, Image.open(request["mask_image"]) as mask:
            assert sent.size == mask.size == (32, 18)
            assert sent.crop((8, 0, 22, 18)).tobytes() == expected_source.tobytes()
            assert mask.tobytes() == expected_mask.tobytes()
        Image.new("RGB", (64, 36), "blue").save(generated)
        return [str(generated)]

    monkeypatch.setattr(callers, "dispatch", dispatch)
    params = {"image_edit": options, "reference_images": [str(source)], "mask_image": str(mask_path)}
    assert image_edit.render(prompt="extend", model=model, alias="test", output_dir=tmp_path, params=params) == [
        str(generated),
    ]
    assert params["mask_image"] == str(mask_path)
    with Image.open(mask_path) as saved, Image.open(generated) as result:
        assert saved.size == (64, 36) and saved.tobytes() == keep.tobytes()
        assert result.size == (32, 18)
        assert result.getpixel((15, 9)) == expected_source.getpixel((7, 9))
    expected_mask.save(tmp_path / "wrong.png")
    with pytest.raises(ValueError, match="蒙版尺寸与编辑画框不一致"):
        image_edit.composite_result(source, tmp_path / "wrong.png", generated, options)


def test_mismatching_result_aspect_is_rejected(tmp_path):
    for name, size in [("source", (32, 24)), ("result", (32, 32)), ("mask", (32, 24))]:
        Image.new("RGBA", size).save(tmp_path / f"{name}.png")
    with pytest.raises(ValueError, match="比例"):
        image_edit.composite_result(tmp_path / "source.png", tmp_path / "mask.png",
                                    tmp_path / "result.png", {})


@pytest.mark.parametrize("options", [
    {"width": 16, "height": 24, "x": 0, "y": 0},
    {"width": 64, "height": 24, "x": -1, "y": 0},
    {"width": 20000, "height": 20000, "x": 0, "y": 0},
])
def test_expansion_rejects_crop_and_excessive_canvas(tmp_path, options):
    source = tmp_path / "source.png"
    Image.new("RGBA", (32, 24)).save(source)
    with pytest.raises(ValueError):
        image_edit.expanded_source(source, options)


def test_capabilities_distinguish_masks_and_guides():
    assert image_edit.edit_transport("custom", "gpt-image-2.5", "openai") == "mask"
    assert image_edit.edit_transport("seedream", "doubao-seedream-5-0-pro", "ark") == "guide"
    assert image_edit.edit_transport("custom", "nano-banana-2", "openai") == "guide"
    assert image_edit.edit_transport("midjourney", "midjourney", None) is None
    assert image_edit.edit_transport("custom", "unknown-image", None) is None
    assert image_edit.edit_transport("custom", "gpt-image-2.5", "seedance") is None
    assert image_edit.edit_transport("custom", "gpt-image-2.5", "openrouter") is None


@pytest.mark.parametrize("model,transport", [("gpt-image-2.5", "mask"), ("nano-banana-2", "guide")])
def test_render_uses_real_dispatch_and_never_persists_temp_references(tmp_path, monkeypatch, model, transport):
    from character_workflow.lib import keys
    from character_workflow.lib import callers
    key = keys.KeySpec(alias="test", provider="custom", access_key="fake",
                       base_url="https://api.tu-zi.com", created_at="2026-10-15")
    monkeypatch.setattr(keys, "find_by_alias", lambda _: key)
    source, mask = tmp_path / "source.png", tmp_path / "mask.png"
    Image.new("RGBA", (32, 32), (1, 2, 3, 0)).save(source)
    m = Image.new("L", (32, 32), 255)
    m.paste(0, (8, 8, 16, 16))
    m.save(mask)
    params = {"image_edit": {"mode": "inpaint"}, "reference_images": [str(source)],
              "mask_image": str(mask)}
    def dispatch(**kwargs):
        request = kwargs["params"]
        assert len(request["reference_images"]) == (1 if transport == "mask" else 2)
        assert ("mask_image" in request) == (transport == "mask")
        assert "image_edit" not in request
        if transport == "guide":
            with Image.open(request["reference_images"][1]) as guide:
                assert guide.mode == "L"
                assert guide.getpixel((0, 0)) == 0
                assert guide.getpixel((10, 10)) == 255
            assert "white" in kwargs["prompt"] and "black" in kwargs["prompt"]
        request["provider_task_ids"] = ["accepted"]
        kwargs["on_params_changed"]()
        output = tmp_path / "generated.png"
        Image.new("RGB", (32, 32), "red").save(output)
        return [str(output)]
    monkeypatch.setattr(callers, "dispatch", dispatch)
    paths = image_edit.render(prompt="red", model=model, alias="test", output_dir=tmp_path,
                              params=params)
    assert params["reference_images"] == [str(source)]
    assert params["provider_task_ids"] == ["accepted"]
    with Image.open(paths[0]) as output:
        assert output.getpixel((0, 0)) == (1, 2, 3, 0)
        assert output.getpixel((10, 10)) == (255, 0, 0, 255)


def test_inpaint_feathers_only_inside_selection_and_preserves_every_protected_pixel(tmp_path):
    source = Image.new("RGBA", (128, 128), (10, 20, 30, 80))
    source.save(tmp_path / "source.png")
    mask = Image.new("L", source.size, 255)
    mask.paste(0, (32, 32, 96, 96))
    mask.save(tmp_path / "mask.png")
    Image.new("RGBA", (256, 256), (240, 220, 200, 255)).save(tmp_path / "result.png")
    path = image_edit.composite_result(tmp_path / "source.png", tmp_path / "mask.png",
                                       tmp_path / "result.png", {"mode": "inpaint"})
    with Image.open(path) as result:
        assert result.size == source.size
        assert result.getpixel((64, 64)) == (240, 220, 200, 255)
        assert 10 < result.getpixel((32, 64))[0] < 240
        for y in range(128):
            for x in range(128):
                if mask.getpixel((x, y)) == 255:
                    assert result.getpixel((x, y)) == source.getpixel((x, y))


def test_mj_bypasses_regular_compositing(tmp_path, monkeypatch):
    from character_workflow.lib import keys
    from character_workflow.lib.callers import evolink
    key = keys.KeySpec(alias="Evo", provider="evolink", access_key="fake",
                       base_url="https://api.evolink.ai/v1", created_at="2026-10-16")
    monkeypatch.setattr(keys, "find_by_alias", lambda _: key)
    params = {"image_edit": {"mode": "inpaint"}}
    def render(**kwargs):
        assert kwargs["params"] is params
        return ["native-mj-output"]
    def forbidden(*args, **kwargs):
        raise AssertionError("MJ must not enter regular compositing")
    monkeypatch.setattr(evolink, "render", render)
    monkeypatch.setattr(image_edit, "composite_result", forbidden)
    assert image_edit.render(prompt="edit", model="mj-v8.2", alias="Evo",
                              output_dir=tmp_path, params=params) == ["native-mj-output"]


def test_nb3_transport_depends_on_channel():
    model = "gemini-nano-banana-3"
    assert image_edit.edit_transport("custom", model, "gemini-interactions") == "mask"
    assert image_edit.edit_transport("evolink", model, "evolink") == "mask"
    assert image_edit.edit_transport("evolink", model, None) == "mask"
    assert image_edit.edit_transport("evolink", model, "openai") is None
    assert image_edit.edit_transport("openrouter", "google/" + model, "openrouter") == "guide"


def test_outpaint_work_size_rounding_stays_under_the_work_limit():
    from character_workflow.lib.callers.image_edit import OUTPAINT_WORK_MAX_PIXELS, outpaint_work_size
    width, height = outpaint_work_size(16384, 3906)
    assert width * height <= OUTPAINT_WORK_MAX_PIXELS
    assert (width, height) == (8388, 2000)
    assert outpaint_work_size(8306, 4672) == (5461, 3072)
    assert outpaint_work_size(4000, 3000) == (4000, 3000)
