from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from zipfile import ZipFile

import pytest

from character_workflow.lib import library, trash
from tests.local_client import LocalTestClient
from tests.test_asset_history import seed
from viewer_server.server_app import build_app


@pytest.fixture
def client(tmp_path):
    return LocalTestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=tmp_path / "dist"))


def test_folder_tree_copy_move_delete_and_restore(client):
    def folder(name, parent=None):
        return client.post("/api/library/folders", json={"name": name, "parent_id": parent})
    root = folder("包装").json()["id"]
    child = folder("终稿", root).json()["id"]
    assert folder("第三层", child).status_code == 422
    assert client.patch("/api/library/" + root, json={"parent_id": child}).status_code == 422
    item = client.post(f"/api/library/{child}/upload", files={"file": ("稿.md", b"hello")}).json()["id"]
    clone = client.post(f"/api/library/{root}/copy", json={}).json()["id"]
    state = client.get("/api/library").json()
    cloned_child, = [f for f in state["folders"] if f.get("parent_id") == clone]
    cloned_item, = cloned_child["item_ids"]
    assert cloned_item != item
    assert client.patch(f"/api/library/{cloned_item}", json={"title": "另一稿"}).is_success
    assert library.media(item)[0]["title"] == "稿.md"
    fav = client.post(f"/api/library/{item}/favorite", json={}).json()["id"]
    assert fav not in {item, cloned_item}
    assert client.post(f"/api/library/{cloned_item}/move", json={"target": root}).is_success
    archive = client.post("/api/library/download", json=[root])
    with ZipFile(BytesIO(archive.content)) as zip_file:
        assert zip_file.read("包装/终稿/稿.md") == b"hello"
        assert zip_file.read("包装/另一稿.md") == b"hello"
    deleted = client.delete(f"/api/library/{root}").json()["trash_id"]
    assert client.get(f"/api/library/{item}/content").status_code == 404
    assert client.get(f"/api/library/{fav}/content").content == b"hello"
    assert client.post(f"/api/trash/{deleted}/restore").is_success
    assert client.get(f"/api/library/{item}/content").content == b"hello"
    for method, args in [("delete", {}), ("patch", {"json": {"name": "新名"}})]:
        assert getattr(client, method)("/api/library/favorites", **args).status_code == 422


def test_subject_unique_handle_copies_cover_and_item_undo():
    with ThreadPoolExecutor(4) as pool:
        rows = list(pool.map(lambda _: library.subject("阿橙"), range(4)))
    assert sorted(row["handle"] for row in rows) == ["a-cheng", "a-cheng-2", "a-cheng-3", "a-cheng-4"]
    subject = rows[0]["id"]
    first, second = [library.insert(subject, "参考", b"text", "text", ".txt", {})["id"] for _ in range(2)]
    library.update(subject, {"cover_item_id": second, "description": "橙色短发"})
    clone = library.duplicate(subject)
    assert set(clone["item_ids"]).isdisjoint([first, second])
    assert clone["cover_item_id"] == clone["item_ids"][1]
    deleted = library.remove(second)
    assert library._read(subject)["cover_item_id"] == first
    trash.restore(deleted)
    assert library._read(subject)["cover_item_id"] == second
    assert library._read(subject)["item_ids"] == [first, second]
    with pytest.raises(ValueError):
        library.update(subject, {"handle": rows[1]["handle"]})


def test_history_uses_visible_stable_output_and_independent_bytes(client):
    job = seed("job-test-library", count=2)
    ref = dict(job_id=job.job_id, output_index=1)
    url = "/api/library/favorites/history"
    item = client.post(url, json=ref).json()
    assert item["source"] == {"kind": "history", **ref}
    assert client.post("/api/gallery/hidden", json={"path": "studio/job-test-library/1.png", "hidden": True}).is_success
    assert client.post(url, json=ref).status_code == 404
    assert client.request("DELETE", f"/api/history/{job.job_id}", json=[1]).is_success
    assert client.get(f"/api/library/{item['id']}/content").content.startswith(b"\x89PNG")


def test_capacity_and_failed_copy_do_not_publish_orphans():
    owner = library.subject("模特")["id"]
    for n in range(20):
        library.insert(owner, str(n), b"ref", "text", ".md", {})
    before = library.catalog()
    with pytest.raises(ValueError, match="20"):
        library.duplicate(before["subjects"][0]["item_ids"][0], owner)
    assert library.catalog() == before
    assert len(list((library.root() / "items").iterdir())) == 20


def test_subject_editor_copies_a_local_item_once_and_checks_revision(client):
    import json

    folder = library.folder("源")
    item = library.insert(folder["id"], "文本", b"reference", "text", ".txt", {})
    form = {"name": "主体", "additions": [{"item_id": item["id"]}], "cover_index": 0}
    response = client.post("/api/library/subject-editor", files={"payload": (None, json.dumps(form))})
    assert response.is_success, response.text
    subject = response.json()
    copy = subject["cover_item_id"]
    assert copy != item["id"] and library.media(copy)[1].read_bytes() == b"reference"
    library.update(subject["id"], {"description": "新版本"})
    response = client.post("/api/library/subject-editor", files={"payload": (None, json.dumps({
        **form, "id": subject["id"], "revision": subject["revision"],
    }))})
    assert response.status_code == 409
    assert library._read(subject["id"])["item_ids"] == [copy]


def test_catalog_preserves_creation_order(monkeypatch):
    keys = iter(["fld_" + char * 32 for char in "cba"])
    monkeypatch.setattr(library, "_new", lambda prefix: next(keys))
    ids = [library.folder(name)["id"] for name in ("甲", "乙", "丙")]
    assert [row["id"] for row in library.catalog()["folders"] if not row.get("system")] == ids


def test_editor_removes_saved_items_together_and_restores_original_order():
    subject = library.subject("青山")["id"]
    ids = [library.insert(subject, name, b"content", "text", ".txt", {})["id"] for name in "甲乙丙"]
    old = library._read(subject)
    saved = library.save_subject(subject, old["revision"], "青山", old["handle"], "", [], 0, [ids[0], ids[2]])
    assert saved["item_ids"] == [ids[1]] and saved["cover_item_id"] == ids[1]
    for key in (ids[0], ids[2]):
        assert not library._path(key).exists()
    entry, = trash.list_trash()
    trash.restore(entry.trash_id)
    restored = library._read(subject)
    assert restored["item_ids"] == ids and restored["cover_item_id"] == ids[0]


def test_history_subject_display_search_and_library_download_share_saved_title(client):
    from character_workflow.lib.jobs import save_job
    from character_workflow.lib.schemas import SubjectSnapshot

    job = seed("job-display", count=2)
    key = "sbj_" + "a" * 32
    job.prompt = "模型用的主体描述。\n阿橙在海边"
    job.params.subject_prompt = f"@[subject:{key}:%E9%98%BF%E6%A9%99]在海边"
    job.params.subjects = [SubjectSnapshot(id=key, name="阿橙", revision=1, item_ids=[])]
    save_job(job)
    rows = client.get("/api/history", params={"q": "@阿橙"}).json()["items"]
    assert [row["title"] for row in rows] == ["@阿橙在海边 · 1", "@阿橙在海边 · 2"]
    assert [row["prompt"] for row in rows] == ["@阿橙在海边"] * 2
    assert client.get("/api/history", params={"q": "模型用的主体描述"}).json()["items"] == []
    result = client.post("/api/library/favorites/history", json={"job_id": job.job_id, "output_index": 1}).json()
    assert result["title"] == rows[1]["title"] == "@阿橙在海边 · 2"
    with ZipFile(BytesIO(client.post("/api/library/download", json=[result["id"]]).content)) as zipped:
        assert zipped.namelist() == ["@阿橙在海边 · 2.png"]


def _zip_upload(entries, filename="素材包.zip"):
    archive = BytesIO()
    with ZipFile(archive, "w") as zipped:
        for name, body in entries:
            zipped.writestr(name, body)
    return {"file": (filename, archive.getvalue(), "application/zip")}


def test_import_zip_round_trip_restores_folder_and_media(client):
    root = library.folder("分镜")
    child = library.folder("定稿", root["id"])
    library.insert(root["id"], "脚本", b"# v1", "text", ".md", {})
    library.insert(child["id"], "台词.md", "你好".encode(), "text", ".md", {})
    export = client.post("/api/library/download", json=[root["id"]])
    assert export.status_code == 200
    result = client.post("/api/library/import-zip", files={"file": ("library.zip", export.content)}).json()
    assert (result["imported"], result["skipped"]) == (2, 0)
    folder = result["folder"]
    assert folder["name"] == "分镜" and folder["id"] != root["id"] and folder["parent_id"] is None
    catalog = client.get("/api/library").json()
    imported_child, = [f for f in catalog["folders"] if f["parent_id"] == folder["id"]]
    assert imported_child["name"] == "定稿"
    for owner, title, body in [(folder, "脚本.md", b"# v1"), (imported_child, "台词.md", "你好".encode())]:
        item, = [catalog["items"][key] for key in owner["item_ids"]]
        assert item["title"] == title and item["source"] == {"kind": "import_zip"}
        assert client.get(f"/api/library/{item['id']}/content").content == body


def test_import_zip_skips_unsupported_flattens_depth_and_renames(client):
    from PIL import Image
    gif = BytesIO()
    Image.new("RGB", (1, 1)).save(gif, "GIF")
    files = _zip_upload([("old/目录/更深/示例.gif", gif.getvalue()), ("old/说明.txt", b"hi"),
                         ("another/bad.bin", b"unknown"), ("another/bad.png", b"not an image"),
                         ("__MACOSX/._meta", b""), (".DS_Store", b""), ("old/._示例.gif", b""),
                         ("old/空/", b"")])
    result = client.post("/api/library/import-zip", files=files, data={"name": "  新库  "}).json()
    assert (result["imported"], result["skipped"]) == (2, 2)
    root = result["folder"]
    assert root["name"] == "新库" and len(root["item_ids"]) == 1
    catalog = client.get("/api/library").json()
    child, = [f for f in catalog["folders"] if f["parent_id"] == root["id"]]
    assert child["name"] == "目录" and len(child["item_ids"]) == 1
    assert catalog["items"][child["item_ids"][0]]["kind"] == "image"
    assert catalog["items"][root["item_ids"][0]]["kind"] == "text"
    assert not any(f["parent_id"] == child["id"] for f in catalog["folders"])


@pytest.mark.parametrize(("filename", "name"), [("短片.ZIP", "短片"), (".zip", "导入的资产库")])
def test_import_zip_multiple_roots_use_archive_name(client, filename, name):
    files = _zip_upload([("a/a.md", b"a"), ("b/b.md", b"b")], filename)
    result = client.post("/api/library/import-zip", files=files).json()
    assert result["folder"]["name"] == name


@pytest.mark.parametrize("path", ["../bad.txt", "ok/../b.txt", "/absolute/x.txt", r"C:\absolute\x",
                                  r"ok\..\bad.txt", "__MACOSX/../", "//host/share/"])
def test_import_zip_rejects_unsafe_entries_before_publish(client, path):
    before = library.catalog()
    files = _zip_upload([("good/ok.md", b"ok"), (path, b"")])
    assert client.post("/api/library/import-zip", files=files).status_code == 422
    assert library.catalog() == before


def test_import_zip_empty_and_invalid_do_not_publish(client):
    before = library.catalog()
    for entries in ([], [("misc.bin", b"data"), ("__MACOSX/info.md", b"")]):
        response = client.post("/api/library/import-zip", files=_zip_upload(entries))
        assert response.status_code == 422 and response.json()["detail"] == "压缩包里没有可导入的素材"
    for body in (b"not a zip", _zip_upload([("a.md", b"payload")])["file"][1].replace(b"payload", b"changed")):
        assert client.post("/api/library/import-zip", files={"file": ("bad.zip", body)}).status_code == 422
    assert library.catalog() == before


def test_import_zip_enforces_size_and_count_limits(client, monkeypatch):
    from viewer_server import library_routes
    before = library.catalog()
    files = _zip_upload([(f"{i}.md", b"ok") for i in range(501)])
    assert client.post("/api/library/import-zip", files=files).status_code == 413
    monkeypatch.setattr(library_routes, "_ZIP_MAX_BYTES", 6)
    files = _zip_upload([("1.md", b"1234"), ("2.txt", b"5678")])
    assert client.post("/api/library/import-zip", files=files).status_code == 413
    monkeypatch.setattr(library_routes, "upload_max_bytes", lambda ext: 3)
    assert client.post("/api/library/import-zip", files=_zip_upload([("a.md", b"1234")])).status_code == 413
    assert library.catalog() == before


def test_import_zip_invalid_text_rolls_back_staged_library_items(client):
    before = library.catalog()
    files = _zip_upload([("pack/sub/first.md", b"ok"), ("pack/sub/second.md", bytes([255]))])
    assert client.post("/api/library/import-zip", files=files).status_code == 422
    assert library.catalog() == before
    assert not list((library.root() / "items").glob("*"))
