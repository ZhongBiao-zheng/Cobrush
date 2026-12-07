from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
from urllib.parse import unquote

import httpx
import pytest
from PIL import Image

from character_workflow.lib import data_root, library, online_library as online
from tests.local_client import LocalTestClient
from viewer_server.server_app import build_app

API = "/api/online-library"
PNG = BytesIO()
Image.new("RGB", (2, 3)).save(PNG, "PNG")
IMAGE = PNG.getvalue()
WAV = b"RIFF" + (40).to_bytes(4, "little") + b"WAVE" + bytes(36)
COSTUMES = {
    "costume-zh.json": "gia", "costume-shisei-zh.json": "shisei",
    "costume-anime-zh.json": "charadb", "costume-gia-anime-zh.json": "gia-anime",
}


@pytest.fixture
def client(tmp_path):
    return LocalTestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=tmp_path / "dist"))


@pytest.fixture
def upstream(monkeypatch):
    pics = {"原图": "photos/full.png", "缩略图": "缩略图/small.webp"}
    portrait = dict(id="face", 标题="人物小像", 分区="女子", 发长="短发", 发型名称="短发",
                    检索="摄影 影棚", 宽=2, 高=3, 字节数=len(IMAGE), **pics)
    manifests = {"portrait-zh.json": [portrait, {**portrait, "id": "long", "发长": "长发", "分区": "男子"}]}
    manifests["pose-zh.json"] = {"items": [
        dict(id=f"{code}-{angle}", 体系="人形", 姿势编号=code, 角度=angle, 分类="站姿",
             姿势名称="举手" if code == "P1" else "站立", **pics)
        for code, angle in [("P1", "仰视"), ("P1", "侧面"), ("P2", "斜侧"), ("P1", "正面"), ("P1", "俯视")]
    ]}
    for filename, source in COSTUMES.items():
        manifests[filename] = [dict(id=source, 服装名称="风衣", 分类="春季穿搭", 标签=["外套"], **{
            **pics, "原图": "https://charadb-2fi.pages.dev/original",
            "预览图": "preview.png", "来源": "图鉴", "来源地址": "https://example.org/look",
        })]
    voices = [("fr", "french"), ("de", "german"), ("en", "english"), ("zh", "chinese"),
              ("ja", "japanese"), ("ko", "korean"), ("fr", "french")]
    manifests["catalog.json"] = {"voices": [
        dict(voice_id=f"{code}_{i:02}", language=name, language_code=code, gender="female" if i % 2 else "male",
             type="english_accent" if i % 2 else "native", duration_seconds=2.4, sample_rate=24000,
             file=f"audio/{code}_{i:02}.wav") for i, (code, name) in enumerate(voices)
    ]}
    calls, overrides = [], {}

    def handle_request(self, request):
        url = str(request.url)
        calls.append(url)
        host, path = request.url.host, unquote(request.url.path)
        key = path.rsplit("/", 1)[-1]
        if url in overrides:
            return overrides[url]()
        if key in manifests:
            if key == "portrait-zh.json" and host == "cdn.jsdelivr.net":
                return httpx.Response(503)
            return httpx.Response(200, json=manifests[key])
        if key.endswith(".wav"):
            return httpx.Response(200, content=WAV)
        if key in {"small.webp", "full.png", "preview.png"}:
            return httpx.Response(200, content=IMAGE)
        if host == "charadb-2fi.pages.dev":
            return httpx.Response(404)
        pytest.fail(f"Unexpected upstream request: {url}")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", handle_request)
    return calls, overrides


@pytest.fixture
def synced(client, upstream):
    response = client.post(API + "/sync")
    assert response.status_code == 200, response.text
    return response.json()


def get_items(client, **params):
    response = client.get(API + "/items", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def test_status_before_sync(client, upstream):
    status = client.get(API + "/status").json()
    assert status["synced"] is False and status["synced_at"] is None
    assert status["counts"] == dict(all=0, character=0, costume=0, pose=0, voice=0)
    assert status["downloaded_bytes"] == status["downloaded_count"] == 0
    assert [s["id"] for s in status["sources"]] == ["ai-pose-gallery-zh", "open-swara"]
    assert all(s["url"] and s["name"] and s["license"] and s["categories"] and s["count"] == 0
               for s in status["sources"])
    assert all(not values for values in status["facets"].values())
    assert upstream[0] == []


def test_sync_catalog_mirrors_and_facets(client, synced, upstream):
    assert synced["synced"] and synced["synced_at"] and synced["warnings"] == []
    assert synced["counts"] == dict(all=18, character=2, costume=4, pose=5, voice=7)
    assert [s["count"] for s in synced["sources"]] == [11, 7]
    languages = [dict(code=c, name=n, label=label, count=count) for c, n, label, count in [
        ("zh", "chinese", "中文", 1), ("en", "english", "英语", 1), ("ja", "japanese", "日语", 1),
        ("ko", "korean", "韩语", 1), ("fr", "french", "法语", 2), ("de", "german", "德语", 1),
    ]]
    assert synced["facets"] == dict(
        character_subcategories=["女子", "男子"], character_hair_lengths=["短发", "长发"],
        costume_subcategories=["春季穿搭"],
        costume_sources=[
            {"id": "gia", "label": "写实穿搭"},
            {"id": "shisei", "label": "中国历代"},
            {"id": "gia-anime", "label": "二次元穿搭"},
            {"id": "charadb", "label": "CharaDB 二次元"},
        ],
        pose_subcategories=["站姿"], pose_systems=["人形"], pose_angles=["正面", "斜侧", "侧面", "俯视", "仰视"],
        voice_languages=languages, voice_genders=["female", "male"], voice_types=["english_accent", "native"])
    fallback = [url for url in upstream[0] if url.endswith("portrait-zh.json")]
    assert [httpx.URL(url).host for url in fallback] == ["cdn.jsdelivr.net", "raw.githubusercontent.com"]
    path = data_root.runtime_dir() / "online-library" / "catalog.json"
    rows = json.loads(path.read_text())["items"]
    face = rows["character:face"]
    assert (face["tags"], face["width"], face["height"], face["bytes"]) == (["女子", "短发"], 2, 3, len(IMAGE))
    costume = rows["costume:gia"]
    assert costume["content_urls"][0] == "https://charadb-2fi.pages.dev/original"
    assert costume["source_label"] == "图鉴" and costume["source_url"] == "https://example.org/look"
    assert costume["subtitle"] == "写实穿搭 · 春季穿搭"
    voice = rows["voice:zh_03"]
    assert voice["content_urls"] == [f"https://{host}/datasets/jaymunshi/open-swara/resolve/main/audio/zh_03.wav"
                                     for host in ("huggingface.co", "hf-mirror.com")]
    assert (voice["sample_rate"], voice["duration_seconds"]) == (24000, 2.4)
    assert "中文" in voice["title"] and voice["subtitle"] == "中文 · 女声 · 英语口音"
    assert client.get(API + "/status").json() == {k: v for k, v in synced.items() if k != "warnings"}


def test_sync_partial_and_total_failure(client, upstream, monkeypatch):
    def unavailable(*args):
        raise online.UpstreamError("上游请求失败")
    monkeypatch.setattr(online, "_load_voices", unavailable)
    partial = client.post(API + "/sync").json()
    assert len(partial["warnings"]) == 1 and partial["counts"]["all"] == 11
    monkeypatch.setattr(online, "_load_images", unavailable)
    assert client.post(API + "/sync").status_code == 502
    assert client.get(API + "/status").json()["synced_at"] == partial["synced_at"]


def test_filters_pagination_and_public_urls(client, synced):
    for filters, ids in [
        (dict(q="影棚 女子 短发", category="character", subcategory="女子", subfilter="短发"), ["character:face"]),
        (dict(q="影棚 未登记"), []),
        (dict(category="character", subfilter="长发"), ["character:long"]),
        (dict(category="costume", subcategory="春季穿搭", subfilter="charadb"), ["costume:charadb"]),
        (dict(category="pose", subfilter="人形", angle="侧面"), ["pose:P1-侧面"]),
        (dict(category="voice", language="zh", gender="female", voice_type="english_accent",
              q="CHINESE 女声 英语口音"), ["voice:zh_03"]),
        (dict(category="voice", language="zh", gender="male"), []),
        (dict(category="voice", language="zh", voice_type="native"), []),
        (dict(category="voice", downloaded_only=True), []),
    ]:
        result = get_items(client, **filters)
        assert [item["id"] for item in result["items"]] == ids
        assert result["total"] == len(ids) and not result["groups"] and not result["grouped"]
    page = get_items(client, category="voice", limit=2, offset=3)
    assert (page["total"], page["offset"], page["limit"], page["has_more"]) == (7, 3, 2, True)
    assert [v["id"] for v in page["items"]] == ["voice:zh_03", "voice:ja_04"]
    assert page["items"][0]["thumb_url"] is None
    assert not get_items(client, category="voice", offset=5, limit=2)["has_more"]
    pic = get_items(client, category="character", limit=1)["items"][0]
    assert pic["thumb_url"] == API + "/items/character%3Aface/thumb"
    assert pic["content_url"] == API + "/items/character%3Aface/content"
    assert "thumb_urls" not in pic and "content_urls" not in pic
    assert pic["downloaded"] is False and pic["cached_bytes"] is None
    for limit in (0, 201):
        assert client.get(API + "/items", params={"limit": limit}).status_code == 422


def test_pose_groups_cover_order_and_pagination(client, synced):
    result = get_items(client, category="pose", group_poses=True, limit=1)
    assert result["grouped"] and result["total"] == 2 and result["has_more"] and not result["items"]
    group, = result["groups"]
    assert (group["group_id"], group["title"], group["pose_code"]) == ("人形::P1", "举手", "P1")
    assert group["cover_item"] == group["variants"][0]
    assert [v["pose_angle"] for v in group["variants"]] == ["正面", "侧面", "俯视", "仰视"]
    last = get_items(client, category="pose", group_poses=True, offset=1)
    assert not last["has_more"] and last["groups"][0]["cover_item"]["pose_angle"] == "斜侧"
    assert get_items(client, category="pose", group_poses=True, angle="侧面")["total"] == 1


def test_media_cache_range_and_download_headers(client, synced, upstream):
    calls, _ = upstream
    calls.clear()
    pic = get_items(client, category="character", limit=1)["items"][0]
    thumb = client.get(pic["thumb_url"])
    assert thumb.content == IMAGE and thumb.headers["content-type"] == "image/png"
    assert thumb.headers["cache-control"] == "private, max-age=604800"
    assert thumb.headers["x-content-type-options"] == "nosniff"
    assert client.get(pic["thumb_url"]).content == IMAGE and len(calls) == 1
    assert get_items(client, downloaded_only=True)["total"] == 0
    full = client.get(pic["content_url"], params={"download": True})
    assert full.content == IMAGE and "attachment" in full.headers["content-disposition"]
    assert "人物小像.png" in unquote(full.headers["content-disposition"])
    assert client.get(pic["content_url"]).content == IMAGE and len(calls) == 2
    voice = get_items(client, language="zh")["items"][0]
    ranged = client.get(voice["content_url"], headers={"Range": "bytes=8-11"})
    assert ranged.status_code == 206 and ranged.content == b"WAVE"
    assert client.get(voice["content_url"]).content == WAV and len(calls) == 3
    assert client.get(voice["content_url"].replace("/content", "/thumb")).status_code == 404
    assert client.get(API + "/items/unknown/content").status_code == 404
    assert client.get(API + "/items/unknown/thumb").status_code == 404
    root = data_root.runtime_dir() / "online-library"
    assert len(list((root / "thumbs" / online.POSE).glob("*.png"))) == 1
    assert len(list((root / "files" / online.SWARA).glob("*.wav"))) == 1
    status = client.get(API + "/status").json()
    assert (status["downloaded_count"], status["downloaded_bytes"]) == (2, len(IMAGE) + len(WAV))


def test_invalid_redirect_and_lfs_never_cached(client, synced, upstream):
    calls, overrides = upstream
    calls.clear()
    rows = online.catalog()["items"]
    for url in rows["voice:zh_03"]["content_urls"]:
        overrides[url] = lambda: httpx.Response(200, content=b"version https://git-lfs.github.com/spec/v1")
    for url in rows["character:face"]["content_urls"]:
        overrides[url] = lambda: httpx.Response(302, headers={"Location": "https://example.org/outside"})
    for item_id in ("character:face", "voice:zh_03"):
        assert client.get(f"{API}/items/{item_id}/content").status_code == 502
    assert len(calls) == 4 and not any("example.org" in url for url in calls)
    assert not (data_root.runtime_dir() / "online-library" / "files").exists()
    assert get_items(client, downloaded_only=True)["total"] == 0


def test_fallback_for_bad_original_and_non_wave_mirror(client, synced, upstream):
    calls, overrides = upstream
    voice_urls = online.catalog()["items"]["voice:fr_00"]["content_urls"]
    overrides[voice_urls[0]] = lambda: httpx.Response(200, content=b"RIFF1234WAVE")
    assert client.get(API + "/items/voice:fr_00/content").content == WAV
    assert calls[-2:] == voice_urls
    assert client.get(API + "/items/costume:gia/content").content == IMAGE
    assert calls[-2].endswith("/original") and calls[-1].endswith("/preview.png")


def test_download_save_and_cached_only(client, synced, upstream):
    calls, _ = upstream
    calls.clear()
    ids = ["character:face", "voice:zh_03"]
    body = {"item_ids": [*ids, ids[0], "missing"]}
    batch = client.post(API + "/items/download", json=body).json()
    assert batch == dict(downloaded=ids, already_cached=[], failed=[dict(item_id="missing", error="找不到素材")],
                         total_bytes=len(IMAGE) + len(WAV))
    cached = client.post(API + "/items/download", json=body).json()
    assert cached["already_cached"] == ids and not cached["downloaded"] and len(calls) == 2
    selected = get_items(client, downloaded_only=True)["items"]
    assert [(v["id"], v["downloaded"], v["cached_bytes"]) for v in selected] == [
        (ids[0], True, len(IMAGE)), (ids[1], True, len(WAV))]
    folder = library.folder("本地")["id"]
    requests = [(folder, ids[0]), ("favorites", "costume:gia"), (library.subject("配音")["id"], ids[1])]
    for target, item_id in requests:
        result = client.post(API + "/items/save", json={"target": target, "item_ids": [item_id]}).json()
        assert result["failed"] == [] and len(result["saved"]) == 1
        assert result["saved"][0]["source"]["item_id"] == item_id
        catalog = client.get("/api/library").json()
        container, = [c for c in catalog["folders"] + catalog["subjects"] if c["id"] == target]
        saved, = [catalog["items"][key] for key in container["item_ids"]]
        assert saved["source"] == {"kind": "online", "provider": online.SWARA if item_id == ids[1] else online.POSE,
                                   "item_id": item_id}
        assert client.get(f"/api/library/{saved['id']}/content").content == (WAV if item_id == ids[1] else IMAGE)
    for data in ({"item_ids": []}, {"item_ids": ["a"] * 101}, {"item_ids": ids, "url": "https://example.org"}):
        assert client.post(API + "/items/download", json=data).status_code == 422


def test_concurrent_content_only_fetches_once(client, synced, upstream):
    calls, _ = upstream
    calls.clear()
    item = online.catalog()["items"]["character:face"]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(online.cache_media, [item] * 4))
    assert len(calls) == 1 and sum(cached for _, cached in results) == 3
    assert len({path for path, _ in results}) == 1


def test_proxy_rejects_oversize_media_and_invalid_image(client, synced, upstream, monkeypatch):
    # Scale the unit so the streaming limit is exercised without allocating 50 MiB in a test.
    monkeypatch.setattr(online, "MIB", 10)
    _, overrides = upstream
    rows = online.catalog()["items"]
    for item_id, kind, payload in [
        ("character:face", "thumb", b"<html>not an image</html>"),
        ("character:face", "content", IMAGE + bytes(300)),
        ("voice:zh_03", "content", WAV + bytes(500)),
    ]:
        for url in rows[item_id][kind + "_urls"]:
            overrides[str(httpx.URL(url))] = lambda data=payload: httpx.Response(200, content=data)
        assert client.get(f"{API}/items/{item_id}/{kind}").status_code == 502
    root = data_root.runtime_dir() / "online-library"
    assert not (root / "files").exists() and not (root / "thumbs").exists()


def test_huggingface_cdn_redirect_is_allowed_and_lookalike_rejected(client, synced, upstream):
    calls, overrides = upstream
    calls.clear()
    voice_urls = online.catalog()["items"]["voice:zh_03"]["content_urls"]
    cdn_target = "https://us.aws.cdn.hf.co/datasets/open-swara/zh_03.wav"
    overrides[voice_urls[0]] = lambda: httpx.Response(302, headers={"Location": cdn_target})
    overrides[cdn_target] = lambda: httpx.Response(200, content=WAV)
    assert client.get(API + "/items/voice:zh_03/content").content == WAV
    assert calls[-2:] == [voice_urls[0], cdn_target]

    bad_urls = online.catalog()["items"]["voice:fr_00"]["content_urls"]
    for url in bad_urls:
        overrides[url] = lambda: httpx.Response(302, headers={"Location": "https://evil-hf.co/bad.wav"})
    assert client.get(API + "/items/voice:fr_00/content").status_code == 502
    assert not any("evil-hf.co" in url for url in calls)


def test_redirect_checks_https_on_every_hop(client, synced, upstream):
    calls, overrides = upstream
    calls.clear()
    urls = online.catalog()["items"]["character:face"]["content_urls"]
    intermediate = "https://hf-mirror.com/temporary"
    for url in urls:
        overrides[url] = lambda: httpx.Response(302, headers={"Location": intermediate})
    overrides[intermediate] = lambda: httpx.Response(307, headers={"Location": "http://cdn.jsdelivr.net/bad"})
    response = client.get(API + "/items/character:face/content")
    assert response.status_code == 502 and calls == [urls[0], intermediate, urls[1], intermediate]
    assert get_items(client, downloaded_only=True)["total"] == 0
    overrides[intermediate] = lambda: httpx.Response(200, content=IMAGE)
    assert client.get(API + "/items/character:face/content").content == IMAGE
