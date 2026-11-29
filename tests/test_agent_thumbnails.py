import os

from PIL import Image

from character_workflow.lib import agent_thumbnails as thumbs


def test_same_file_encodes_once_and_versions_dimensions_quality_are_independent(tmp_path, monkeypatch):
    path = tmp_path / "image.png"
    Image.new("RGB", (1200, 700), "red").save(path)
    encode = thumbs._encode
    calls = []
    def counted(*args):
        calls.append(args)
        return encode(*args)
    monkeypatch.setattr(thumbs, "_encode", counted)
    first = thumbs.image_preview(path)
    assert first == thumbs.image_preview(path)
    assert first[1:] == (1200, 700)
    assert first != thumbs.image_preview(path, 1024)
    assert first != thumbs.image_preview(path, quality=50)
    Image.new("RGB", (1200, 700), "blue").save(path)
    stamp = path.stat().st_mtime_ns + 1000000000
    os.utime(path, ns=(stamp, stamp))
    assert first != thumbs.image_preview(path) and len(calls) == 4


def test_byte_budget_keeps_recent_entries_and_bypasses_oversize():
    cache = thumbs.PreviewCache(4)
    calls = []
    def read(key):
        def encode():
            calls.append(key)
            return key, 1, 1
        return cache.get((key,), encode)
    for key in ("aa", "bb", "aa", "cc", "large", "aa", "bb", "large"):
        read(key)
        assert cache.size <= 4
    assert calls == ["aa", "bb", "cc", "large", "bb", "large"]


def test_team_preview_uses_mount_entry_version_before_loading_image(tmp_path, monkeypatch):
    from types import SimpleNamespace

    path = tmp_path / "thumbnail.png"
    Image.new("RGB", (30, 16)).save(path)
    mount = SimpleNamespace(mount_path=str(tmp_path), library_id="library")
    entry = SimpleNamespace(id="entry", updated_at="one")
    from character_workflow.lib import team_library_index
    monkeypatch.setattr(team_library_index, "entry_content_path", lambda *_: path)
    calls = []
    def load(mount, entry, size):
        calls.append((entry.updated_at, size))
        return path.read_bytes()
    first = thumbs.team_image_preview(mount, entry, 512, load)
    assert first == thumbs.team_image_preview(mount, entry, 512, load)
    entry.updated_at = "two"
    thumbs.team_image_preview(mount, entry, 512, load)
    assert calls == [("one", 512), ("two", 512)]


def test_parallel_cold_requests_share_inflight_encode():
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier, Event

    cache = thumbs.PreviewCache(10)
    start = Barrier(5)
    encoding, release = Event(), Event()
    calls = []
    def encode():
        calls.append(1)
        encoding.set()
        assert release.wait(5)
        return "image", 1, 1
    def read():
        start.wait(timeout=5)
        return cache.get(("same",), encode)
    with ThreadPoolExecutor(4) as executor:
        futures = [executor.submit(read) for _ in range(4)]
        start.wait(timeout=5)
        assert encoding.wait(5)
        release.set()
        assert [f.result(timeout=5) for f in futures] == [("image", 1, 1)] * 4
    assert calls == [1]


def test_equal_size_rewrite_with_preserved_mtime_refreshes_local_and_team_caches(tmp_path):
    from tests.test_team_library_index import _mount, scan_and_cache
    from character_workflow.lib import team_library_index as idx

    folder, mount = _mount(tmp_path)
    path = folder / "photo.png"
    def write(color):
        Image.new("RGB", (24, 24), color).save(path, compress_level=0)
    write("red")
    stat = path.stat()
    entry = scan_and_cache(mount).entries[0]
    def previews():
        return (thumbs.image_preview(path)[0], idx.thumbnail_bytes(mount, entry, 256),
                thumbs.team_image_preview(mount, entry, 512, idx.thumbnail_bytes))
    before = previews()
    write("blue")
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    assert stat.st_size == path.stat().st_size and stat.st_ino == path.stat().st_ino
    assert all(old != new for old, new in zip(before, previews()))


def test_numbered_sheet_versions_order_permissions_and_actual_dimensions(tmp_path, monkeypatch):
    import base64
    import io
    from character_workflow.lib import agent_context_budget as budget, canvas_agent_vision as vision
    refs = [f"asset:id-{i:08x}" for i in range(12)]
    assets = [{"number": i, "asset_id": ref[6:], "version": "one"} for i, ref in enumerate(refs, 1)]
    path = tmp_path / "square.png"
    Image.new("RGB", (512, 512), "green").save(path)
    url = thumbs.image_preview(path)[0]
    calls = []
    encode = thumbs._jpeg_url
    def counted(*args):
        calls.append(1)
        return encode(*args)
    monkeypatch.setattr(thumbs, "_jpeg_url", counted)
    sheet = thumbs.contact_sheet(refs, lambda _: url, assets)
    assert thumbs.contact_sheet(refs, lambda _: url, assets) == sheet and len(calls) == 1
    assets[0]["version"] = "two"
    assert thumbs.contact_sheet(refs, lambda _: url, assets) == sheet and len(calls) == 2
    assert thumbs.contact_sheet(refs[::-1], lambda _: url, assets) != sheet
    assert thumbs.contact_sheet(refs, lambda _: None, assets) is None
    with Image.open(io.BytesIO(base64.b64decode(sheet.split(",")[1]))) as image:
        assert image.size == (1024, 864)
    assert budget.image_tokens(sheet) <= 0.30 * len(refs) * budget.image_tokens(url)

    media = vision.TurnMedia()
    parts = media.search_sheet((0, "a"), refs, lambda _: url, assets)
    assert [part["image_url"] for part in parts if part["type"] == "input_image"] == [sheet]
    assert media.search_sheet((0, "a"), refs, lambda _: None, assets) == parts
    assert media.batch((2, "b"), [refs[3]], False, lambda _: None, explicit=True)[-1]["image_url"] == url
