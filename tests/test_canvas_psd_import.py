import re
from io import BytesIO
from urllib.parse import unquote

import pytest
from PIL import Image
from psd_tools import PSDImage
from psd_tools.constants import BlendMode, Tag
from psd_tools.psd.tagged_blocks import ProtectedSetting

from character_workflow.lib import canvas_layer_exports, canvas_psd_import
from character_workflow.lib.canvas_projects import (
    IMAGE_UPLOAD_MAX_BYTES, canvas_project_dir, canvas_project_lock_path, create_canvas_project,
    read_canvas_document, save_canvas_document,
)
from character_workflow.lib.file_lock import try_file_lock
from tests.local_client import LocalTestClient
from tests.test_canvas_layer_exports import _completed_stack
from viewer_server.connection_capabilities import is_media_route, local_capability
from viewer_server.server_app import build_app


@pytest.fixture
def client():
    return LocalTestClient(build_app(), base_url="http://127.0.0.1")


def _bytes(psd):
    output = BytesIO()
    psd.save(output)
    return output.getvalue()


def _pixel(psd, name, color, size, left=0, top=0, *, visible=True):
    layer = psd.create_pixel_layer(Image.new("RGBA", size, color), name="pixel", left=left, top=top)
    layer._record.tagged_blocks.set_data(Tag.UNICODE_LAYER_NAME, name)
    layer.visible = visible
    return layer


def _upload(client, project_id, body, **form):
    return client.post(f"/api/canvas/projects/{project_id}/import-psd", data=form,
                       files={"file": ("人物设定.psd", body, "image/vnd.adobe.photoshop")})


def _read_pixels(document, version_id):
    version = document.content_versions[version_id]
    with Image.open(canvas_project_dir(document.project_id) / version.path) as image:
        assert image.format == "PNG" and image.size == (version.width, version.height)
        return image.convert("RGBA")


def test_import_and_download_original_twice(client):
    pid = create_canvas_project("人物").project_id
    psd = PSDImage.new("RGBA", (8, 8))
    _pixel(psd, "底色", "blue", (8, 8), visible=False)
    first = _pixel(psd, "角色", "red", (5, 3), left=-1, top=2)
    second = _pixel(psd, "光效", "green", (4, 4), left=6, top=5, visible=False)
    psd.create_group([first, second], name="group")
    _pixel(psd, "画布外", "white", (1, 1), left=8)
    original = _bytes(psd)
    response = _upload(client, pid, original, x="-24.5", y="18")
    assert response.status_code == 200, response.text
    saved = read_canvas_document(pid)
    node, = saved.nodes
    data = node.data
    assert response.json() == {
        "node": node.model_dump(mode="json"), "document": saved.model_dump(mode="json"),
    }
    assert (node.type, node.title, saved.revision) == ("layer_stack", "人物设定", 1)
    assert node.position.model_dump() == {"x": -24.5, "y": 18}
    assert not data.base_visible
    assert [(layer.name, layer.z_index, layer.visible) for layer in data.layers] == [
        ("角色", 1, True), ("光效", 2, False),
    ]
    assert [layer.bounding_box.model_dump() for layer in data.layers] == [
        {"absolute": (0, 2, 4, 5), "normalized": (0, 250, 500, 625)},
        {"absolute": (6, 5, 8, 8), "normalized": (750, 625, 1000, 1000)},
    ]
    assert _read_pixels(saved, data.base_version_id).getpixel((7, 7)) == (0, 0, 255, 255)
    assert _read_pixels(saved, data.layers[1].version_id).getpixel((1, 2)) == (0, 128, 0, 255)
    assert _read_pixels(saved, data.source_version_id).tobytes() == (
        PSDImage.open(BytesIO(original)).composite().convert("RGBA").tobytes()
    )
    assert re.fullmatch(r"uploads/[0-9a-f]{32}\.psd", data.source_psd_path)
    path = canvas_project_dir(pid) / data.source_psd_path
    for _ in range(2):
        response = client.get(f"/api/canvas/projects/{pid}/nodes/{node.id}/source-psd")
        assert response.status_code == 200
        assert response.content == path.read_bytes() == original
        assert response.headers["content-type"] == "image/vnd.adobe.photoshop"
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["x-content-type-options"] == "nosniff"
        assert "人物设定.psd" in unquote(response.headers["content-disposition"])


@pytest.mark.parametrize("locked", ["background", "foreground"])
def test_original_psd_survives_imported_locks_but_not_an_unlock(client, locked):
    pid = create_canvas_project("原有锁定").project_id
    psd = PSDImage.new("RGBA", (8, 8))
    bg = _pixel(psd, "Background", "blue", (8, 8))
    fg = _pixel(psd, "信封", "red", (4, 4))
    layer = bg if locked == "background" else fg
    layer.tagged_blocks.set_data(Tag.PROTECTED_SETTING, ProtectedSetting(5))
    original = _bytes(psd)
    document, node = canvas_psd_import.import_canvas_psd(pid, original, filename="信封.psd")
    url = f"/api/canvas/projects/{pid}/nodes/{node.id}/source-psd"
    assert client.get(url).content == original
    document.nodes[0].data.base_locked = document.nodes[0].data.layers[0].locked = False
    save_canvas_document(pid, document, document.revision)
    edited = client.get(url)
    assert edited.status_code == 200 and edited.content != original
    assert not any(layer.tagged_blocks.get_data(Tag.PROTECTED_SETTING)
                   for layer in PSDImage.open(BytesIO(edited.content)))


@pytest.mark.parametrize("edit", ["hide", "reorder"])
def test_reopen_includes_visibility_and_order_changes(client, edit):
    pid = create_canvas_project("图层顺序").project_id
    psd = PSDImage.new("RGBA", (8, 8))
    _pixel(psd, "Background", "blue", (8, 8))
    _pixel(psd, "信封", "red", (4, 4))
    original = _bytes(psd)
    document, node = canvas_psd_import.import_canvas_psd(pid, original, filename="信封.psd")
    data = document.nodes[0].data
    if edit == "hide":
        data.layers[0].visible = False
    else:
        data.base_z_index, data.layers[0].z_index = 1, 0
    save_canvas_document(pid, document, document.revision)
    response = client.get(f"/api/canvas/projects/{pid}/nodes/{node.id}/source-psd")
    assert response.status_code == 200
    layers = PSDImage.open(BytesIO(response.content))
    if edit == "hide":
        assert not layers[1].visible
    else:
        assert layers[0].name == "信封"


def test_ai_stack_exports_temporary_psd(client, monkeypatch):
    project, document, _ = _completed_stack()
    assert "source_psd_path" not in document.nodes[1].data.model_dump(mode="json")
    paths = []
    export = canvas_layer_exports.export_canvas_layers_psd

    def capture(*args):
        target, filename = export(*args)
        paths.append(target)
        return target, filename

    monkeypatch.setattr(canvas_layer_exports, "export_canvas_layers_psd", capture)
    response = client.get(f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/source-psd")
    assert response.status_code == 200
    assert len(PSDImage.open(BytesIO(response.content))) == 3
    assert len(paths) == 1 and not paths[0].exists()


@pytest.mark.parametrize("title", [None, "新版"])
def test_replace_only_changes_data_and_optional_title(client, title):
    project, before, _ = _completed_stack()
    old = before.nodes[1]
    psd = PSDImage.new("RGBA", (4, 4))
    leaf = _pixel(psd, "局部", "red", (1, 1), left=2)
    psd.create_group([leaf]).visible = False
    form = {"title": title} if title is not None else {}
    response = _upload(client, project.project_id, _bytes(psd), replace_node_id=old.id, x=90, **form)
    assert response.status_code == 200, response.text
    after = read_canvas_document(project.project_id)
    node = after.nodes[1]
    assert after.revision == before.revision + 1 and after.connections == before.connections
    assert [n.id for n in after.nodes] == [n.id for n in before.nodes]
    assert node.model_dump(exclude={"data", "title"}) == old.model_dump(exclude={"data", "title"})
    assert node.title == (title or old.title)
    assert node.data.alias is node.data.model is node.data.active_run_id is node.data.error is None
    assert node.data.prompt == "" and node.data.resolution == "auto"
    assert node.data.base_visible and _read_pixels(after, node.data.base_version_id).getbbox() is None
    assert not node.data.layers[0].visible


@pytest.mark.parametrize("count", [100, 102])
def test_overflow_keeps_upper_99_and_folds_bottom_by_visibility(count):
    pid = create_canvas_project("复杂分层").project_id
    psd = PSDImage.new("RGBA", (4, 2))
    for i in range(count):
        leaf = _pixel(psd, f"层 {i}", "red" if i < 2 else "blue",
                      (2, 1) if i == 1 else (1, 1), left=i % 4, visible=i != 0)
        if i == 2:
            leaf.blend_mode = BlendMode.MULTIPLY
    original = _bytes(psd)
    doc, node = canvas_psd_import.import_canvas_psd(pid, original, filename="many.psd")
    data = node.data
    assert [layer.name for layer in data.layers] == [f"层 {i}" for i in range(count - 99, count)]
    assert [layer.z_index for layer in data.layers] == list(range(1, 100))
    base = _read_pixels(doc, data.base_version_id)
    assert base.size == psd.size
    if count == 100:
        assert not data.base_visible
        assert base.getbbox() == (0, 0, 1, 1) and base.getpixel((0, 0)) == (255, 0, 0, 255)
    else:
        assert data.base_visible
        assert base.getbbox() == (1, 0, 3, 1)
        assert base.getpixel((1, 0)) == (255, 0, 0, 255)
        assert base.getpixel((2, 0)) == (0, 0, 0, 255)
    assert (canvas_project_dir(pid) / data.source_psd_path).read_bytes() == original


def test_flat_psd_uses_source_as_base():
    pid = create_canvas_project("单图").project_id
    doc, node = canvas_psd_import.import_canvas_psd(
        pid, _bytes(PSDImage.new("RGB", (2, 2))), filename="flat.psd",
    )
    assert node.data.base_version_id == node.data.source_version_id
    assert node.data.base_visible and node.data.layers == [] and len(doc.content_versions) == 1


def test_single_pixel_at_canvas_edge_is_rendered_outside_project_lock(monkeypatch):
    pid = create_canvas_project("细线").project_id
    psd = PSDImage.new("RGBA", (4000, 1))
    pixel = _pixel(psd, "", "white", (1, 1), left=3999)
    body = _bytes(psd)
    calls = []

    def check_lock(cls):
        composite = cls.composite

        def checked(*args, **kwargs):
            with try_file_lock(canvas_project_lock_path(pid)) as acquired:
                assert acquired
                calls.append(cls)
            return composite(*args, **kwargs)

        monkeypatch.setattr(cls, "composite", checked)

    check_lock(PSDImage)
    check_lock(type(pixel))
    _, node = canvas_psd_import.import_canvas_psd(pid, body, filename="single.psd")
    assert calls == [PSDImage, type(pixel)]
    layer, = node.data.layers
    assert layer.name == "图层 1"
    assert layer.bounding_box.absolute == (3999, 0, 4000, 1)
    assert layer.bounding_box.normalized == (999, 0, 1000, 1000)


def test_rejected_imports_leave_project_unchanged(client, monkeypatch):
    project, before, _ = _completed_stack()
    pid = project.project_id
    uploads = canvas_project_dir(pid) / "uploads"
    existing = set(uploads.iterdir())
    valid = _bytes(PSDImage.new("RGB", (2, 2)))
    assert _upload(client, pid, valid, replace_node_id="source-image").status_code == 422
    assert _upload(client, pid, valid, replace_node_id="missing").status_code == 404
    assert _upload(client, "canvas-notfound", valid).status_code == 404
    for invalid in (b"", b"invalid", valid[:12]):
        assert _upload(client, pid, invalid).status_code == 422
    monkeypatch.setattr(canvas_psd_import, "PSD_MAX_DIMENSION", 1)
    assert _upload(client, pid, valid).status_code == 422
    monkeypatch.setattr(canvas_psd_import, "PSD_UPLOAD_MAX_BYTES", len(valid) - 1)
    assert _upload(client, pid, valid).status_code == 413
    with pytest.raises(ValueError, match="超过"):
        canvas_psd_import.import_canvas_psd(pid, valid, filename="large.psd")
    assert existing == set(uploads.iterdir()) and before == read_canvas_document(pid)


def test_import_rolls_back_files_on_partial_write(monkeypatch):
    pid = create_canvas_project("回滚").project_id
    original_write = canvas_psd_import.atomic_write_bytes

    def fail_png(path, body):
        if path.suffix == ".png":
            raise OSError("disk full")
        original_write(path, body)

    monkeypatch.setattr(canvas_psd_import, "atomic_write_bytes", fail_png)
    with pytest.raises(OSError, match="disk full"):
        canvas_psd_import.import_canvas_psd(pid, _bytes(PSDImage.new("RGB", (2, 2))), filename="test.psd")
    assert list((canvas_project_dir(pid) / "uploads").iterdir()) == []
    assert read_canvas_document(pid).revision == 0


def test_missing_original_and_symlink_outside_uploads(client, tmp_path):
    pid = create_canvas_project("原件").project_id
    _, node = canvas_psd_import.import_canvas_psd(pid, _bytes(PSDImage.new("RGB", (2, 2))), filename="x.psd")
    path = canvas_project_dir(pid) / node.data.source_psd_path
    url = f"/api/canvas/projects/{pid}/nodes/{node.id}/source-psd"
    path.unlink()
    assert client.get(url).status_code == 404
    outside = tmp_path / "outside.psd"
    outside.touch()
    path.symlink_to(outside)
    assert client.get(url).status_code == 403


def test_psd_capabilities_and_limits():
    root = "/api/canvas/projects/canvas-12345678"
    assert local_capability("POST", f"{root}/import-psd") == "edit"
    url = f"{root}/nodes/node_id/source-psd"
    assert local_capability("GET", url) == "read" and is_media_route(url)
    assert canvas_psd_import.PSD_UPLOAD_MAX_BYTES == 100 * 1024 * 1024
    assert canvas_psd_import.PSD_MAX_DIMENSION == 16384
    assert IMAGE_UPLOAD_MAX_BYTES == 50 * 1024 * 1024


def test_canvas_upload_accepts_4k_lossless_png(client):
    pid = create_canvas_project("4K 参考图").project_id
    buf = BytesIO()
    Image.new("RGBA", (3840, 2160), "red").save(buf, format="PNG", compress_level=0)
    assert 10 * 1024 * 1024 < buf.tell() <= IMAGE_UPLOAD_MAX_BYTES
    response = client.post(f"/api/canvas/projects/{pid}/uploads", data={"expected_revision": "0"},
                           files={"file": ("4k.png", buf.getvalue(), "image/png")})
    assert response.status_code == 201, response.text
    version = response.json()["version"]
    assert (version["width"], version["height"], version["bytes"]) == (3840, 2160, buf.tell())
