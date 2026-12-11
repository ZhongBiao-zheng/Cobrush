"""画布图片按显示宽度下发缩略图，而不是每张都发原图。"""
from __future__ import annotations

import json
from io import BytesIO

import pytest
from tests.local_client import LocalTestClient as TestClient
from PIL import Image

from viewer_server.server_app import build_app


def _png(width: int, height: int) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (width, height), (200, 90, 40)).save(buffer, format="PNG")
    return buffer.getvalue()


@pytest.fixture
def client(isolated_data_root):
    (isolated_data_root / ".config" / "keys.json").write_text(json.dumps({
        "version": 1, "default_alias": None, "keys": [],
    }))
    return TestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=isolated_data_root / "dist"))


def _upload(client: TestClient, body: bytes, name: str = "wide.png") -> tuple[str, str]:
    created = client.post("/api/canvas/projects", json={"name": "缩略图"})
    assert created.status_code == 201, created.text
    project_id = created.json()["project_id"]
    uploaded = client.post(
        f"/api/canvas/projects/{project_id}/uploads",
        files={"file": (name, body, "image/png")},
        data={"expected_revision": "0"},
    )
    assert uploaded.status_code == 201, uploaded.text
    return project_id, uploaded.json()["version"]["version_id"]


def _size(body: bytes) -> tuple[int, int]:
    with Image.open(BytesIO(body)) as opened:
        return opened.size


def test_display_width_gets_a_downscaled_webp_not_the_original(client):
    original = _png(2048, 1024)
    project_id, version_id = _upload(client, original)
    url = f"/api/canvas/projects/{project_id}/versions/{version_id}/media"

    full = client.get(url)
    assert full.status_code == 200
    assert full.content == original

    # 320 CSS px 的节点卡：档位向上取到 512，位图小了 16 倍。
    thumbnail = client.get(url, params={"w": 320})
    assert thumbnail.status_code == 200
    assert thumbnail.headers["content-type"] == "image/webp"
    assert _size(thumbnail.content) == (512, 256)
    assert len(thumbnail.content) < len(original)

    # 第二次请求走缓存，内容逐字节相同。
    assert client.get(url, params={"w": 320}).content == thumbnail.content
    # 缩略图按 URL 维度不可变；连接中间件不得把它覆盖成 no-store（本机直服也过浏览器缓存）。
    assert thumbnail.headers["cache-control"] == "private, max-age=31536000, immutable"


def test_requests_wider_than_the_top_tier_and_small_originals_get_the_original(client):
    original = _png(2048, 1024)
    project_id, version_id = _upload(client, original)
    url = f"/api/canvas/projects/{project_id}/versions/{version_id}/media"
    assert client.get(url, params={"w": 4000}).content == original

    small = _png(200, 100)
    small_project, small_version = _upload(client, small, "small.png")
    small_url = f"/api/canvas/projects/{small_project}/versions/{small_version}/media"
    # 原图本来就比档位小，缩略图只会更糊也更慢——照发原图。
    assert client.get(small_url, params={"w": 320}).content == small


def test_thumbnail_cache_lives_outside_the_project_and_goes_with_it(client, isolated_data_root):
    project_id, version_id = _upload(client, _png(2048, 1024))
    url = f"/api/canvas/projects/{project_id}/versions/{version_id}/media"
    assert client.get(url, params={"w": 320}).status_code == 200

    cache = isolated_data_root / ".runtime" / "canvas-thumbnails" / project_id
    assert list(cache.glob("*.webp")), "缩略图应当落盘缓存"
    # 派生文件不能进项目目录：导出包会按 content_versions 逐一核对项目目录里的文件。
    project_dir = isolated_data_root / "canvases" / project_id
    assert not list(project_dir.rglob("*.webp"))

    revision = client.get(f"/api/canvas/projects/{project_id}/document").json()["revision"]
    deleted = client.request(
        "DELETE",
        f"/api/canvas/projects/{project_id}",
        json={"expected_revision": revision},
    )
    assert deleted.status_code == 200, deleted.text
    assert not cache.exists()


def _mp4_bytes(tmp_path, *, width: int = 320, height: int = 240, dark_prefix: int = 0) -> bytes:
    import cv2
    import numpy as np

    out = tmp_path / f"sample-{width}x{height}-{dark_prefix}.mp4"
    writer = cv2.VideoWriter(str(out), cv2.VideoWriter_fourcc(*"mp4v"), 10.0, (width, height))
    try:
        for _ in range(dark_prefix):
            writer.write(np.zeros((height, width, 3), dtype=np.uint8))
        bright = np.full((height, width, 3), (40, 120, 230), dtype=np.uint8)
        for _ in range(6):
            writer.write(bright)
    finally:
        writer.release()
    return out.read_bytes()


def _upload_video(client: TestClient, body: bytes, name: str = "clip.mp4") -> tuple[str, str, dict]:
    created = client.post("/api/canvas/projects", json={"name": "视频封面"})
    assert created.status_code == 201, created.text
    project_id = created.json()["project_id"]
    uploaded = client.post(
        f"/api/canvas/projects/{project_id}/uploads",
        files={"file": (name, body, "video/mp4")},
        data={"expected_revision": "0"},
    )
    assert uploaded.status_code == 201, uploaded.text
    version = uploaded.json()["version"]
    return project_id, version["version_id"], version


def test_video_display_width_returns_webp_poster_and_skips_dark_intro(client, tmp_path):
    body = _mp4_bytes(tmp_path, width=640, height=360, dark_prefix=4)
    project_id, version_id, version = _upload_video(client, body)
    assert version["kind"] == "video"
    assert isinstance(version["duration_ms"], int) and version["duration_ms"] >= 500

    url = f"/api/canvas/projects/{project_id}/versions/{version_id}/media"
    raw = client.get(url)
    assert raw.status_code == 200
    assert raw.headers["content-type"] == "video/mp4"
    assert raw.content == body

    # 请求 ?w=512 必须返回静态 WebP 首帧，并自动跳过前 4 帧纯黑场。
    poster = client.get(url, params={"w": 512})
    assert poster.status_code == 200
    assert poster.headers["content-type"] == "image/webp"
    assert poster.headers["cache-control"] == "private, max-age=31536000, immutable"
    with Image.open(BytesIO(poster.content)) as opened:
        assert opened.size == (512, 288)
        pixel = opened.convert("RGB").getpixel((256, 144))
        assert sum(pixel) / 3 > 50, f"expected bright skipped frame, got pixel={pixel}"

    # 超出最大档位仍应封顶返回 WebP 封面（绝不给 <img> 回传 video/mp4），且不放大原始尺寸。
    large_poster = client.get(url, params={"w": 4000})
    assert large_poster.status_code == 200
    assert large_poster.headers["content-type"] == "image/webp"
    assert _size(large_poster.content) == (640, 360)


def test_video_poster_singleflight_deduplicates_concurrent_extractions(client, tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from character_workflow.lib import canvas_thumbnails

    body = _mp4_bytes(tmp_path, width=480, height=270)
    project_id, version_id, _ = _upload_video(client, body)
    from character_workflow.lib.canvas_projects import resolve_canvas_media
    source, version = resolve_canvas_media(project_id, version_id)

    calls = 0
    original = canvas_thumbnails._render_video_poster

    def counting(src, target_w):
        nonlocal calls
        calls += 1
        return original(src, target_w)

    monkeypatch.setattr(canvas_thumbnails, "_render_video_poster", counting)
    with ThreadPoolExecutor(max_workers=12) as pool:
        results = list(pool.map(
            lambda _: canvas_thumbnails.resolve_canvas_thumbnail(project_id, version, source, 512),
            range(12),
        ))
    assert calls == 1
    assert all(path is not None and path.is_file() for path in results)


def test_resolve_canvas_media_fast_cache_preserves_deletion_and_cross_project_isolation(client, tmp_path):
    from character_workflow.lib import canvas_projects

    body = _mp4_bytes(tmp_path, width=320, height=240)
    project_a, version_a, _ = _upload_video(client, body, "a.mp4")
    project_b, _version_b, _ = _upload_video(client, body, "b.mp4")

    # 首次冷查填充缓存，二次命中快查返回同一路径。
    path1, ver1 = canvas_projects.resolve_canvas_media(project_a, version_a)
    path2, ver2 = canvas_projects.resolve_canvas_media(project_a, version_a)
    assert path1 == path2 and ver1.version_id == ver2.version_id

    # 跨项目访问仍严格拒权（403 / PermissionError）。
    with pytest.raises(PermissionError):
        canvas_projects.resolve_canvas_media(project_b, version_a)

    # 源文件被删除后缓存不得返回已删除路径。
    path1.unlink()
    with pytest.raises(FileNotFoundError):
        canvas_projects.resolve_canvas_media(project_a, version_a)
