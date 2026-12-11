from io import BytesIO
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient as AnonymousClient

from tests.local_client import LocalTestClient
from tests.test_canvas_layer_decomposition import PNG, _project_with_decomposition_node
from character_workflow.lib import canvas_layer_exports
from character_workflow.lib.canvas_projects import (
    save_canvas_document, resolve_canvas_media, save_canvas_upload,
)
from character_workflow.lib.schemas import CanvasLayerStackLayer, LayerDecompositionBoundingBox
from viewer_server.server_app import build_app


def _completed_stack():
    project, document, version = _project_with_decomposition_node()
    first, document, _ = save_canvas_upload(
        project.project_id, "first.png", ".png", PNG, "image", document.revision,
    )
    second, document, _ = save_canvas_upload(
        project.project_id, "second.png", ".png", PNG, "image", document.revision,
    )
    stack = document.nodes[1]
    layer = CanvasLayerStackLayer(
        id="hidden-layer", version_id=first.version_id, z_index=1, name="../背景:一",
        description="", visible=False,
        bounding_box=LayerDecompositionBoundingBox(
            absolute=(0, 0, 1, 1), normalized=(0, 0, 1000, 1000),
        ),
    )
    stack = stack.model_copy(update={"data": stack.data.model_copy(update={
        "base_version_id": version.version_id, "base_visible": False,
        "layers": [layer, layer.model_copy(update={
            "id": "second", "z_index": 2, "version_id": second.version_id,
        })],
    })})
    document = save_canvas_document(project.project_id, document.model_copy(update={
        "nodes": [document.nodes[0], stack],
    }), document.revision)
    return project, document, version


def test_download_all_layers_keeps_hidden_and_duplicate_names_and_cleans_temp(monkeypatch):
    project, document, version = _completed_stack()
    created = []
    original = canvas_layer_exports.export_canvas_layers

    def capture(*args):
        result = original(*args)
        created.append(result[0])
        return result

    monkeypatch.setattr(canvas_layer_exports, "export_canvas_layers", capture)
    response = LocalTestClient(build_app(), base_url="http://127.0.0.1").get(
        f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download",
    )
    assert response.status_code == 200
    assert "attachment" in response.headers["content-disposition"]
    assert response.headers["cache-control"] == "no-store"
    original_bytes = resolve_canvas_media(project.project_id, version.version_id)[0].read_bytes()
    with ZipFile(BytesIO(response.content)) as archive:
        assert archive.namelist() == ["001-背景.png", "002--背景-一.png", "003--背景-一.png"]
        assert all(archive.read(name) == original_bytes for name in archive.namelist())
    assert created and not created[0].exists()


@pytest.mark.parametrize("target, expected", [("missing", 404), ("source-image", 404), ("layer-stack", 422)])
def test_download_rejects_missing_wrong_type_and_unfinished_nodes(target, expected):
    project, _, _ = _project_with_decomposition_node()
    response = LocalTestClient(build_app(), base_url="http://127.0.0.1").get(
        f"/api/canvas/projects/{project.project_id}/nodes/{target}/layers/download",
    )
    assert response.status_code == expected


def test_download_rejects_missing_file_and_anonymous_access():
    project, _, version = _completed_stack()
    path, _ = resolve_canvas_media(project.project_id, version.version_id)
    path.unlink()
    url = f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download"
    assert LocalTestClient(build_app(), base_url="http://127.0.0.1").get(url).status_code == 404
    assert AnonymousClient(build_app(), base_url="http://127.0.0.1").get(url).status_code == 401


@pytest.mark.parametrize("range_header, status", [("bytes=999999-", 416), ("bytes=invalid", 400)])
def test_download_cleans_archive_after_invalid_range(monkeypatch, range_header, status):
    project, _, _ = _completed_stack()
    created = []
    original = canvas_layer_exports.export_canvas_layers

    def capture(*args):
        result = original(*args)
        created.append(result[0])
        return result

    monkeypatch.setattr(canvas_layer_exports, "export_canvas_layers", capture)
    response = LocalTestClient(build_app(), base_url="http://127.0.0.1").get(
        f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download",
        headers={"Range": range_header},
    )
    assert response.status_code == status
    assert created and not created[0].exists()


@pytest.mark.asyncio
async def test_download_cleans_archive_after_send_failure(tmp_path):
    from viewer_server.routes import _LayerArchiveResponse

    target = tmp_path / "download.zip"
    target.write_bytes(b"test archive")

    async def fail_send(message):
        raise ConnectionError("download interrupted")

    with pytest.raises(ConnectionError):
        await _LayerArchiveResponse(target)(
            {"type": "http", "method": "GET", "headers": []}, None, fail_send,
        )
    assert not target.exists()


def test_download_psd_stacks_layers_by_order_with_names_positions_and_visibility(monkeypatch):
    from psd_tools import PSDImage

    project, document, version = _completed_stack()
    stack = document.nodes[1]
    # Move the base above the first layer to prove PSD stacking follows z_index, not list order.
    stack = stack.model_copy(update={"data": stack.data.model_copy(update={
        "base_z_index": 1, "base_visible": True,
        "layers": [
            stack.data.layers[0].model_copy(update={"z_index": 0}),
            stack.data.layers[1].model_copy(update={"z_index": 2, "name": "", "visible": True}),
        ],
    })})
    save_canvas_document(project.project_id, document.model_copy(update={
        "nodes": [document.nodes[0], stack],
    }), document.revision)
    created = []
    original = canvas_layer_exports.export_canvas_layers_psd

    def capture(*args):
        result = original(*args)
        created.append(result[0])
        return result

    monkeypatch.setattr(canvas_layer_exports, "export_canvas_layers_psd", capture)
    response = LocalTestClient(build_app(), base_url="http://127.0.0.1").get(
        f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download?format=psd",
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("image/vnd.adobe.photoshop")
    assert ".psd" in response.headers["content-disposition"]
    assert response.headers["cache-control"] == "no-store"
    psd = PSDImage.open(BytesIO(response.content))
    assert psd.size == (1, 1)
    # psd-tools iterates bottom to top.
    assert [layer.name for layer in psd] == ["../背景:一", "背景", "图层 2"]
    assert [layer._record.name for layer in psd] == ["layer1", "layer2", "layer3"]
    assert [(layer.left, layer.top, layer.size) for layer in psd] == [(0, 0, (1, 1))] * 3
    assert [layer.visible for layer in psd] == [False, True, True]
    assert created and not created[0].exists()


def test_download_rejects_unknown_format():
    project, _, _ = _completed_stack()
    response = LocalTestClient(build_app(), base_url="http://127.0.0.1").get(
        f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download?format=tiff",
    )
    assert response.status_code == 422


def test_download_psd_bakes_layer_transforms_and_lock_and_supports_subset_zip_and_png():
    from PIL import Image
    from psd_tools import PSDImage
    from psd_tools.constants import Tag

    # 20x10 asymmetrical layer so flip & 90° rotation produce verifiable pixel geometry.
    buf = BytesIO()
    img = Image.new("RGBA", (20, 10), (0, 0, 0, 0))
    img.putpixel((0, 0), (255, 0, 0, 255))
    img.save(buf, format="PNG")
    asym_png = buf.getvalue()

    project, document, version = _project_with_decomposition_node()
    base_buf = BytesIO()
    Image.new("RGBA", (100, 100), (20, 30, 40, 255)).save(base_buf, format="PNG")
    base_ver, document, _ = save_canvas_upload(
        project.project_id, "base.png", ".png", base_buf.getvalue(), "image", document.revision,
    )
    fg_ver, document, _ = save_canvas_upload(
        project.project_id, "fg.png", ".png", asym_png, "image", document.revision,
    )
    stack = document.nodes[1]
    fg_layer = CanvasLayerStackLayer(
        id="fg-1", version_id=fg_ver.version_id, z_index=1, name="角色",
        description="", visible=True, locked=True,
        offset_x=15.0, offset_y=-5.0, rotation=90.0, flip_x=True, flip_y=False,
        bounding_box=LayerDecompositionBoundingBox(
            absolute=(20, 30, 40, 40), normalized=(200, 300, 400, 400),
        ),
    )
    stack = stack.model_copy(update={"data": stack.data.model_copy(update={
        "base_version_id": base_ver.version_id,
        "base_visible": True,
        "base_locked": False,
        "layers": [fg_layer],
    })})
    save_canvas_document(project.project_id, document.model_copy(update={
        "nodes": [document.nodes[0], stack],
    }), document.revision)

    client = LocalTestClient(build_app(), base_url="http://127.0.0.1")

    # 1. PSD bakes offset + flip + 90° clockwise rotation + lock flag.
    psd_resp = client.get(f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download?format=psd")
    assert psd_resp.status_code == 200
    psd = PSDImage.open(BytesIO(psd_resp.content))
    assert psd.size == (100, 100)
    assert len(psd) == 2
    fg_psd = psd[1]
    assert fg_psd.name == "角色"
    assert fg_psd.size == (10, 20)
    # Original center (30, 35) + offset (15, -5) = (45, 30) -> 10x20 box placed at (40, 20).
    assert (fg_psd.left, fg_psd.top) == (40, 20)
    assert bool(fg_psd.tagged_blocks.get_data(Tag.PROTECTED_SETTING)) is True

    # 2. Single-layer PNG export applies flip & rotation.
    png_resp = client.get(
        f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download?format=png&keys=layer:fg-1",
    )
    assert png_resp.status_code == 200
    assert png_resp.headers["content-type"].startswith("image/png")
    with Image.open(BytesIO(png_resp.content)) as exported_png:
        assert exported_png.size == (10, 20)

    # 3. Subset ZIP export includes only the requested layer keys.
    zip_resp = client.get(
        f"/api/canvas/projects/{project.project_id}/nodes/layer-stack/layers/download?format=zip&keys=layer:fg-1",
    )
    assert zip_resp.status_code == 200
    with ZipFile(BytesIO(zip_resp.content)) as archive:
        assert archive.namelist() == ["001-角色.png"]
