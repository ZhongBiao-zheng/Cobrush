import os
import socket
import subprocess
import sys
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from character_workflow.lib import collab_config as config
from character_workflow.lib.canvas_projects import create_canvas_project
from character_workflow.lib.collab_discovery import discovery
from character_workflow.lib.team_library import write_profile
from viewer_server import collab_proxy
from viewer_server.collab_app import CollabServer, create_collab_app


def test_manifest_and_document_access_follow_current_share_policy():
    write_profile("房主")
    public = create_canvas_project("共享稿").project_id
    private = create_canvas_project("私有稿").project_id
    config.enable_share(public, config.ShareSettings(passcode="a"))
    with TestClient(create_collab_app(), base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
        manifest = client.get("/collab/v1/manifest")
        assert [row["project_id"] for row in manifest.json()["shares"]] == [public]
        assert private not in manifest.text
        assert client.get("/docs").status_code == 404
        assert client.get("/api/keys").status_code == 404
        assert client.get("/collab/v1/manifest", headers={"Origin": "http://example.org"}).status_code == 403
        url = f"/collab/v1/projects/{public}"
        assert client.get(url + "/document").status_code == 401
        assert client.post(url + "/auth", json={"display_name": "访客", "passcode": "b"}).status_code == 401
        token = client.post(url + "/auth", json={"display_name": "访客", "passcode": "a"}).json()["collab_token"]
        headers = {"authorization": "Bearer " + token}
        assert client.get(url + "/document", headers=headers).json()["document"]["project_id"] == public
        assert client.get(url.replace(public, private) + "/document", headers=headers).status_code == 404
        config.enable_share(public, config.ShareSettings(passcode="b"))
        assert client.get(url + "/document", headers=headers).status_code == 401
        config.disable_share(public)
        assert client.get(url + "/document", headers=headers).status_code == 404


def test_listener_uses_next_available_port_and_releases_it():
    server = CollabServer("127.0.0.1")
    server.apply_saved()
    assert not server.running
    project = create_canvas_project("监听测试").project_id
    config.enable_share(project, config.ShareSettings())
    with socket.socket() as occupied:
        for probe_port in range(5181, 5200):
            try:
                occupied.bind(("127.0.0.1", probe_port))
                occupied.listen(1)
                break
            except OSError:
                continue
        else:
            pytest.fail("没有可用的测试监听端口")
        config._update(lambda saved: setattr(saved, "preferred_port", probe_port) or True)
        try:
            server.apply_saved()
            assert server.port != probe_port
            port = server.port
            response = httpx.get(f"http://127.0.0.1:{port}/collab/v1/manifest", trust_env=False)
            assert response.json()["shares"][0]["project_id"] == project
            config.disable_share(project)
            server.apply_saved()
            assert not server.running
            with pytest.raises(OSError):
                socket.create_connection(("127.0.0.1", port), timeout=1)
        finally:
            server.stop()


def test_two_data_roots_and_proxy_session_isolation(tmp_path):
    # The host and the guest have separate file state, credentials and in-memory sessions.
    host_root = tmp_path / "host-data"
    guest_root = os.environ["GAME_ATELIER_DATA_ROOT"]
    code = """
from character_workflow.lib import collab_config as c
from character_workflow.lib.canvas_projects import create_canvas_project
from character_workflow.lib.team_library import write_profile
from viewer_server.collab_app import CollabServer
write_profile("Lou")
project = create_canvas_project("画布")
c.enable_share(project.project_id, c.ShareSettings(passcode="one"))
s = CollabServer("127.0.0.1")
s.apply_saved()
print(project.project_id, s.port, flush=True)
try:
    input()
finally:
    s.stop()
"""
    env = {**os.environ, "GAME_ATELIER_DATA_ROOT": str(host_root)}
    host = subprocess.Popen([sys.executable, "-c", code], env=env, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        line = host.stdout.readline()
        assert line, host.stderr.read() if host.poll() is not None else "host startup"
        project, port = line.strip().split()
        peer = discovery.probe(f"127.0.0.1:{port}")
        def request(sid):
            return Request({"type": "http", "headers": [], "state": {
                "connection_principal": SimpleNamespace(session_id=sid),
            }})
        visitor = request("visitor")
        with pytest.raises(HTTPException) as denied:
            collab_proxy.authenticate_remote(visitor, peer.key, project, "Kai", "wrong")
        assert denied.value.status_code == 403
        grant = collab_proxy.authenticate_remote(visitor, peer.key, project, "Kai", "one")
        assert set(grant) == {"display_name", "client_id"}
        result = collab_proxy.remote_json(visitor, peer.key, project, "document")
        assert result["owner_display_name"] == "Lou"
        assert str(host_root) not in str(result)
        assert guest_root not in str(result)
        with pytest.raises(HTTPException) as denied:
            collab_proxy.remote_json(request("another-session"), peer.key, project, "document")
        assert denied.value.status_code == 403
    finally:
        host.communicate("\n", timeout=10)
        discovery.stop()
        collab_proxy.clear_tokens()


def test_peer_list_deduplicates_manual_and_broadcast_addresses(monkeypatch):
    from uuid import uuid4
    from character_workflow.lib.collab_discovery import Card, Manifest, Peer
    from viewer_server.collab_routes import peers

    project_id = "canvas-aaaaaaaa"
    listing = Manifest(protocol_version=1, host_id=uuid4(), display_name="共享人", shares=[
        Card(project_id=project_id, name="草稿", node_count=1, updated_at="today",
             mode="edit", requires_passcode=False, allow_borrow_provider=False, online_count=0),
    ])
    auto = Peer("192.168.1.1:5181", listing, 1, 0)
    manual = Peer("127.0.0.1:5181", listing, 1, 0)
    config.set_manual_peer(manual.address, enabled=True)
    monkeypatch.setattr(discovery, "online", lambda: [auto, manual])
    request = Request({"type": "http", "headers": [], "state": {
        "connection_principal": SimpleNamespace(session_id="first"),
    }})
    assert [card["peer_key"] for card in peers(request)["shares"]] == [manual.key]
    monkeypatch.setattr(collab_proxy, "_tokens", {collab_proxy._key(request, auto.key, project_id): ("existing", 1)})
    assert [card["peer_key"] for card in peers(request)["shares"]] == [auto.key]


def test_public_document_redacts_private_strings_in_frozen_fields():
    import hashlib
    from character_workflow.lib.canvas_projects import _document_path, read_canvas_document
    from character_workflow.lib.collab_sanitize import public_document
    from character_workflow.lib.schemas import CanvasFrozenGeneration, CanvasTextVersion, CanvasUserEditOrigin
    from character_workflow.lib.atomic_io import atomic_write_json

    project = create_canvas_project("已共享").project_id
    document = read_canvas_document(project)
    version = CanvasTextVersion(
        version_id="version-safe", kind="text", text="作品", created_at=document.updated_at,
        sha256=hashlib.sha256("作品".encode()).hexdigest(),
        origin=CanvasUserEditOrigin(kind="user_edit"), frozen_generation=CanvasFrozenGeneration(
            mode="text", source_kind="studio", model_id="/Users/fixture/private",
            model_name="C:\\Fixture\\private", provider="平台", provider_label="authorization=fixture-secret",
        ),
    )
    document.content_versions[version.version_id] = version
    atomic_write_json(_document_path(project), document.model_dump(mode="json"))
    result = str(public_document(project))
    assert "/Users/fixture" not in result and "Fixture" not in result and "fixture-secret" not in result


def test_revocation_waits_for_project_commit(monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from character_workflow.lib.canvas_projects import canvas_project_lock_path
    from character_workflow.lib.file_lock import file_lock
    from viewer_server import collab_routes

    project = create_canvas_project("共享").project_id
    config.enable_share(project, config.ShareSettings())
    entered = threading.Event()
    def stop():
        entered.set()
        collab_routes._disable_locked(project)
    with ThreadPoolExecutor(1) as pool:
        with file_lock(canvas_project_lock_path(project)):
            stopped = pool.submit(stop)
            assert entered.wait(1)
            assert config.read_config().shares[project].enabled
            assert not stopped.done()
        stopped.result(timeout=2)
    assert project not in config.read_config().shares


def test_guest_token_never_crosses_a_data_root_switch(isolated_data_root, monkeypatch, tmp_path):
    import shutil
    from viewer_server.collab_access import authenticate, require_guest

    project = create_canvas_project("共享").project_id
    config.enable_share(project, config.ShareSettings())
    token = authenticate(project, "", "Kai")["collab_token"]
    clone = tmp_path / "next-root"
    shutil.copytree(isolated_data_root, clone)
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(clone))
    request = Request({"type": "http", "headers": [(b"authorization", ("Bearer " + token).encode())]})
    with pytest.raises(HTTPException) as revoked:
        require_guest(request, project)
    assert revoked.value.status_code == 401


def test_restart_can_renew_only_same_share_epoch():
    project = create_canvas_project("共享").project_id
    config.enable_share(project, config.ShareSettings(passcode="same"))
    base = f"/collab/v1/projects/{project}"
    with TestClient(create_collab_app(), base_url="http://127.0.0.1", client=("127.0.0.1", 3000)) as client:
        login = {"display_name": "Kim", "passcode": "same", "client_proof": "a" * 64}
        result = client.post(base + "/auth", json=login)
        assert result.status_code == 200
        saved = {**login, "passcode": "", "resume_proof": result.json()["resume_proof"]}
        assert client.post(base + "/auth", json=saved).status_code == 200
        assert client.post(base + "/auth", json={**saved, "client_proof": "b" * 64}).status_code == 403
        assert client.post(base + "/auth", json={**saved, "display_name": "Other"}).status_code == 403
        config.disable_share(project)
        assert client.post(base + "/auth", json=saved).status_code == 404
        config.enable_share(project, config.ShareSettings(passcode="same"))
        assert client.post(base + "/auth", json=saved).status_code == 403
        config.enable_share(project, config.ShareSettings(passcode="new"))
        assert client.post(base + "/auth", json=saved).status_code == 403
        assert client.post(base + "/auth", json={"display_name": "Kim", "passcode": "new"}).status_code == 200


@pytest.fixture(params=["lan", "proxy"])
def editable_media_room(request, isolated_data_root, monkeypatch):
    from character_workflow.lib.collab_discovery import Peer
    from tests.local_client import LocalTestClient
    from viewer_server.collab_app import manifest
    from viewer_server.server_app import build_app

    project = create_canvas_project("媒体操作").project_id
    config.enable_share(project, config.ShareSettings())
    base = f"/collab/v1/projects/{project}"
    with TestClient(create_collab_app(), base_url="http://127.0.0.1", client=("127.0.0.1", 4411)) as host:
        if request.param == "lan":
            grant = host.post(base + "/auth", json={"display_name": "Kai"}).json()
            host.headers["Authorization"] = "Bearer " + grant["collab_token"]
            yield host, base, project, grant["client_id"]
            return

        # Exercise local cookie/lease checks, peer credentials and response streaming without a socket.
        write_profile("Kai")
        peer = Peer("127.0.0.1:5181", manifest(), 1, 0)
        monkeypatch.setattr(discovery, "get", lambda key: peer if key == peer.key else None)

        def forward(req):
            reply = host.request(req.method, str(req.url), headers=req.headers, content=req.read())
            return httpx.Response(reply.status_code, headers=reply.headers, stream=httpx.ByteStream(reply.content))

        from functools import partial
        monkeypatch.setattr(collab_proxy, "httpx", SimpleNamespace(
            Client=partial(httpx.Client, transport=httpx.MockTransport(forward)),
            HTTPError=httpx.HTTPError, Timeout=httpx.Timeout,
        ))
        base = f"/api/collab/remote/{peer.key}/projects/{project}"
        local = LocalTestClient(app=build_app(dist_dir=isolated_data_root / "dist"), base_url="http://127.0.0.1")
        try:
            auth = local.post(base + "/auth", json={})
            assert auth.status_code == 200, auth.text
            yield local, base, project, auth.json()["client_id"]
        finally:
            local.close()
            collab_proxy.clear_tokens()


def _media_png():
    import io
    from PIL import Image
    data = io.BytesIO()
    Image.new("RGB", (64, 64)).save(data, format="PNG")
    return data.getvalue()


def test_guest_media_replace_and_download(editable_media_room):
    from character_workflow.lib.canvas_locks import update_canvas_locks
    from character_workflow.lib.canvas_projects import read_canvas_document
    from tests.test_collab_ops import submit

    client, base, pid, guest = editable_media_room
    png = _media_png()
    files = {"file": ("private-original.png", png, "image/png")}
    original = client.post(base + "/uploads", files=files).json()
    node_id, version_id = original["node_id"], original["version_id"]
    replace = base + f"/nodes/{node_id}/media"
    media = base + f"/versions/{version_id}/media"
    download = client.get(media, params={"download": 1})
    assert download.content == png
    assert download.headers["content-disposition"] == f'attachment; filename="{version_id}.png"'
    assert "content-disposition" not in client.get(media).headers
    assert "content-disposition" not in client.get(media, params={"download": 1, "thumb": 1}).headers

    update_canvas_locks(pid, "lock", [node_id])
    assert client.post(replace, files=files).status_code == 403
    update_canvas_locks(pid, "unlock", [node_id])
    assert client.post(base + "/nodes/missing/media", files=files).status_code == 404
    assert client.post(replace, files={"file": ("clip.mp4", b"video")}).status_code == 422
    assert client.post(replace, files={"file": ("invalid.png", b"bad content")}).status_code == 422
    assert client.post(replace, files=files, data={"x": "1"}).status_code == 422
    submit(pid, "node_update", "annotation", 1, node_id=node_id,
           patch={"data": {"annotation": {"version_id": version_id}}})
    result = client.post(replace, files=files)
    assert result.status_code == 200, result.text
    change = result.json()
    assert set(change) == {"node_id", "version_id", "op_id", "revision", "touched_node_ids"}
    assert change["version_id"] != version_id and change["revision"] == 3
    assert change["touched_node_ids"] == [node_id]
    node = read_canvas_document(pid).nodes[0]
    assert node.data.current_version_id == change["version_id"] and node.data.annotation is None
    submit(pid, "restore", "undo", 3, undo_of=change["op_id"], actor=guest)
    node = read_canvas_document(pid).nodes[0]
    assert node.data.current_version_id == node.data.annotation.version_id == version_id
    config.enable_share(pid, config.ShareSettings(mode="view"))
    assert client.post(replace, files=files).status_code == 403


def test_guest_media_operations_and_undo(editable_media_room, monkeypatch):
    from character_workflow.lib import matting
    from character_workflow.lib.canvas_locks import update_canvas_locks
    from character_workflow.lib.canvas_projects import read_canvas_document
    from tests.test_collab_ops import submit

    client, base, pid, guest = editable_media_room
    url = base + "/media-operations"
    original = client.post(base + "/uploads", files={"file": ("image.png", _media_png())}).json()
    source_id = original["node_id"]
    source = read_canvas_document(pid).nodes[0]
    update_canvas_locks(pid, "lock", [source_id])
    crop = {"kind": "crop", "rect": {"x": 0, "y": 0, "width": .5, "height": 1}}
    split = {"kind": "split", "horizontal_lines": [], "vertical_lines": [.5]}
    command = {"source_node_id": source_id, "source_version_id": original["version_id"], "expected_revision": 1}

    def missing_model(_source):
        raise matting.MattingModelMissing()

    monkeypatch.setattr(matting, "remove_background", missing_model)
    for operation, detail in [
        ({"kind": "remove_background"}, "抠图模型"),
        ({**split, "vertical_lines": [.01]}, "切线"),
        ({**crop, "rect": {**crop["rect"], "width": .001}}, "裁剪"),
    ]:
        failure = client.post(url, json={**command, "operation": operation})
        assert failure.status_code == 422 and detail in failure.json()["detail"]
    invalid = client.post(url, json={**command, "operation": {**split, "vertical_lines": []}})
    assert invalid.status_code == 422 and "切线" in invalid.json()["detail"]
    assert client.post(url, json={**command, "operation": crop, "path": "/host"}).status_code == 422
    assert client.post(url, json={**command, "source_node_id": "missing", "operation": crop}).status_code == 404
    assert client.post(url, json={**command, "expected_revision": 0, "operation": crop}).status_code == 409

    for operation, count in [(crop, 1), (split, 2)]:
        response = client.post(url, json={**command, "operation": operation})
        assert response.status_code == 200, response.text
        change = response.json()
        assert set(change) == {"node_ids", "node_id", "op_id", "revision", "touched_node_ids"}
        ids = change["node_ids"]
        assert len(ids) == count and ids[0] == change["node_id"]
        assert set(change["touched_node_ids"]) == {source_id, *ids}
        doc = read_canvas_document(pid)
        assert doc.nodes[0] == source
        assert {node.id for node in doc.nodes[1:]} == set(ids)
        assert all((node.created_by, node.created_by_client) == ("Kai", guest) for node in doc.nodes[1:])
        restored = submit(pid, "restore", "undo-" + operation["kind"], doc.revision,
                          undo_of=change["op_id"], actor=guest)
        assert read_canvas_document(pid).nodes == [source]
        command["expected_revision"] = restored.revision

    config.enable_share(pid, config.ShareSettings(mode="view"))
    assert client.post(url, json={**command, "operation": crop}).status_code == 403


def test_guest_crop_of_layer_material_keeps_locked_source_and_parent_intact():
    from character_workflow.lib.canvas_locks import update_canvas_locks
    from character_workflow.lib.canvas_projects import read_canvas_document, replace_canvas_node_media
    from tests.test_canvas_layer_materials import _bound_stack
    from tests.test_collab_ops import submit

    project, doc = _bound_stack()
    pid = project.project_id
    version, before, _ = replace_canvas_node_media(
        pid, "material", "image.png", ".png", _media_png(), "image", doc.revision,
    )
    update_canvas_locks(pid, "lock", ["material"])
    config.enable_share(pid, config.ShareSettings())
    base = f"/collab/v1/projects/{pid}"
    with TestClient(create_collab_app(), base_url="http://127.0.0.1", client=("127.0.0.1", 4411)) as client:
        grant = client.post(base + "/auth", json={"display_name": "Kai"}).json()
        result = client.post(base + "/media-operations", headers={"Authorization": "Bearer " + grant["collab_token"]},
                             json={"expected_revision": before.revision, "source_node_id": "material",
                                   "source_version_id": version.version_id, "operation": {
                                       "kind": "crop", "rect": {"x": 0, "y": 0, "width": .5, "height": 1},
                                   }})
        assert result.status_code == 200, result.text
        saved = read_canvas_document(pid)
        new = saved.nodes[-1]
        assert saved.nodes[:-1] == before.nodes
        assert new.id == result.json()["node_id"] and new.created_by_client == grant["client_id"]
        submit(pid, "node_delete", "remove-derived", saved.revision, node_ids=[new.id], actor=grant["client_id"])
        assert read_canvas_document(pid).nodes == before.nodes


@pytest.mark.parametrize("replace", [True, False], ids=["replace", "crop"])
def test_guest_media_rechecks_edit_permission_after_processing(monkeypatch, replace):
    from character_workflow.lib import canvas_media_operations, canvas_projects
    from viewer_server import collab_uploads

    pid = create_canvas_project("撤销编辑权").project_id
    config.enable_share(pid, config.ShareSettings())
    base = f"/collab/v1/projects/{pid}"
    with TestClient(create_collab_app(), base_url="http://127.0.0.1", client=("127.0.0.1", 4411)) as client:
        grant = client.post(base + "/auth", json={"display_name": "Kai"}).json()
        client.headers["Authorization"] = "Bearer " + grant["collab_token"]
        files = {"file": ("source.png", _media_png())}
        original = client.post(base + "/uploads", files=files).json()
        before = canvas_projects.read_canvas_document(pid)
        guest_check = collab_uploads.require_guest
        module, name = ((canvas_projects, "_new_upload_version") if replace
                        else (canvas_media_operations, "_render_outputs"))
        process = getattr(module, name)

        def prepared(*args, **kwargs):
            result = process(*args, **kwargs)
            def revoked(*args, **kwargs):
                guest_check(*args, **kwargs)
                raise HTTPException(403, "权限已收回")
            monkeypatch.setattr(collab_uploads, "require_guest", revoked)
            return result

        monkeypatch.setattr(module, name, prepared)
        if replace:
            response = client.post(base + "/nodes/" + original["node_id"] + "/media", files=files)
        else:
            response = client.post(base + "/media-operations", json={
                "expected_revision": before.revision, "source_node_id": original["node_id"],
                "source_version_id": original["version_id"],
                "operation": {"kind": "crop", "rect": {"x": 0, "y": 0, "width": .5, "height": 1}},
            })
        assert response.status_code == 403
        assert canvas_projects.read_canvas_document(pid) == before
        project_dir = canvas_projects.canvas_project_dir(pid)
        assert len(list((project_dir / "uploads").iterdir())) == 1
        assert not list((project_dir / "derived").glob("*"))
