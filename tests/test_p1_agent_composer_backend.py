import io
import json
import re
import struct
import zlib

import pytest
import requests
from PIL import Image, PngImagePlugin

from character_workflow.lib import agent_context, canvas_agent_runtime as runtime, trash
from character_workflow.lib import canvas_agent_sessions as sessions, studio_agent_sessions
from character_workflow.lib.canvas_projects import canvas_project_dir
from character_workflow.lib.image_metadata_unpack import extract_image_metadata
from character_workflow.lib.job_runner import _error_code
from tests.local_client import LocalTestClient
from viewer_server import canvas_chat_routes, studio_agent_routes
from viewer_server.server_app import build_app


def png(**chunks):
    info = PngImagePlugin.PngInfo()
    for key, value in chunks.items():
        info.add_itxt(key, value if isinstance(value, str) else json.dumps(value))
    out = io.BytesIO()
    Image.new("RGB", (12, 8), "orange").save(out, format="PNG", pnginfo=info)
    return out.getvalue()


def comfy_png():
    graph = {
        "1": {"class_type": "CLIPTextEncode", "inputs": {"text": "blurry"}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "红色列车"}},
        "3": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "base.safetensors"}},
        "4": {"class_type": "EmptyLatentImage", "inputs": {"width": 512, "height": 768}},
        "5": {"class_type": "KSampler", "inputs": {
            "positive": ["2", 0], "negative": ["1", 0], "steps": 28, "cfg": 6.5,
            "seed": 0, "sampler_name": "euler", "scheduler": "normal"}},
    }
    return png(prompt=graph, workflow={"nodes": [], "links": []})


@pytest.mark.parametrize("key", ["cobrush", "cobrush_recipe", "atelier_recipe"])
def test_cobrush_recipe(key):
    row = {"model": "墨", "prompt": "车站", "negative_prompt": "人群",
           "params": {"seed": 0, "watermark": False, "cfg": 4.5}}
    meta = extract_image_metadata(png(**{key: row}))
    assert meta == dict(source="cobrush", title="Cobrush 配方", summary="墨 · 车站",
                        raw_text=meta["raw_text"], **row)
    assert json.loads(meta["raw_text"]) == row


def test_comfy_api_graph():
    meta = extract_image_metadata(comfy_png())
    assert meta["source"] == "comfyui" and meta["title"] == "ComfyUI 配方"
    assert meta["prompt"] == "红色列车" and meta["negative_prompt"] == "blurry"
    assert meta["model"] == "base.safetensors"
    assert meta["params"] == dict(seed=0, steps=28, cfg=6.5, sampler="euler",
                                  scheduler="normal", size="512x768")


def test_trailing_png_recipe_after_image_data():
    image = png()
    payload = b"tEXtcobrush\0" + b'{"prompt":"night"}'
    chunk = struct.pack(">I", len(payload) - 4) + payload + struct.pack(">I", zlib.crc32(payload))
    meta = extract_image_metadata(image[:-12] + chunk + image[-12:])
    assert meta["source"] == "cobrush" and meta["prompt"] == "night"


def test_comfy_connected_inputs_take_precedence():
    graph = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "unused"}},
        "2": {"class_type": "EmptyLatentImage", "inputs": {"width": 1, "height": 1}},
        "3": {"class_type": "UNETLoader", "inputs": {"unet_name": "selected"}},
        "4": {"class_type": "EmptyLatentImage", "inputs": {"width": 1024, "height": 768}},
        "5": {"class_type": "KSampler", "inputs": {"model": ["3", 0], "latent_image": ["4", 0]}},
    }
    meta = extract_image_metadata(png(prompt=graph))
    assert meta["model"] == "selected" and meta["params"]["size"] == "1024x768"


def test_comfy_visual_workflow_only():
    nodes = [
        dict(id=1, type="CLIPTextEncode", widgets_values=["fog"]),
        dict(id=2, type="CLIPTextEncode", widgets_values=["sun"]),
        dict(id=3, type="UNETLoader", widgets_values=["unet.safetensors"]),
        dict(id=4, type="KSampler", widgets_values=[7, "fixed", 20, 5, "euler", "karras", 1],
             inputs=[{"name": "negative", "link": 10}, {"name": "positive", "link": 11}]),
    ]
    links = [[10, 1, 0, 4, 1, "CONDITIONING"], [11, 2, 0, 4, 0, "CONDITIONING"]]
    meta = extract_image_metadata(png(workflow={"nodes": nodes, "links": links}))
    assert (meta["prompt"], meta["negative_prompt"]) == ("sun", "fog")
    assert meta["model"] == "unet.safetensors"
    assert meta["params"]["steps"] == 20 and meta["params"]["sampler"] == "euler"


A1111 = ("列车\n穿过车站\nNegative prompt: 人群\n噪点\nSteps: 24, Sampler: DPM++ 2M, "
         "CFG scale: 7.5, Seed: 42, Size: 1024x768, Model: city")


@pytest.mark.parametrize("fmt", ["PNG", "WEBP", "JPEG"])
def test_a1111_parameters(fmt):
    if fmt == "PNG":
        data = png(parameters=A1111)
    else:
        out = io.BytesIO()
        exif = Image.Exif()
        exif[0x8769] = {0x9286: b"UNICODE\0" + A1111.encode("utf-16-be")}
        Image.new("RGB", (4, 4)).save(out, format=fmt, exif=exif)
        data = out.getvalue()
    meta = extract_image_metadata(data)
    assert meta["source"] == "a1111" and meta["model"] == "city"
    assert meta["prompt"] == "列车\n穿过车站" and meta["negative_prompt"] == "人群\n噪点"
    assert meta["params"] == dict(steps=24, sampler="DPM++ 2M", cfg=7.5, seed=42, size="1024x768")


@pytest.mark.parametrize("data", [
    png(), b"not an image", comfy_png()[:60], png(prompt={"foo": "bar"}),
    png(workflow={"nodes": "broken"}), png(cobrush_recipe="{"), png(parameters="photo by Jane"),
], ids=["plain", "invalid", "truncated", "unknown", "bad-workflow", "malformed", "comment"])
def test_unrecognized_or_corrupt(data):
    assert extract_image_metadata(data) is None


def test_redaction_and_limits_cover_each_returned_field():
    secret = "sk-superprivate123456789"
    row = dict(prompt=("提示" + secret + " ") * 1600, negative_prompt="password=hidden-123",
               model="/Users/artist/model/file", params={"api_key": "raw-secret", secret: secret})
    meta = extract_image_metadata(png(cobrush=row))
    assert meta and len(meta["summary"]) <= 200 and len(meta["raw_text"]) <= 8000
    stored = json.dumps(meta, ensure_ascii=False)
    for private in [secret, "hidden-123", "/Users/artist", "raw-secret"]:
        assert private not in stored
    assert "[已隐藏]" in stored


@pytest.fixture
def api(isolated_data_root):
    with LocalTestClient(base_url="http://127.0.0.1",
                         app=build_app(dist_dir=isolated_data_root / "dist")) as client:
        yield client


@pytest.fixture
def canvas(api):
    pid = api.post("/api/canvas/projects", json={"name": "当前画布"}).json()["project_id"]
    base = f"/api/canvas/projects/{pid}/agent/sessions"
    sid = api.post(base, json={}).json()["session_id"]
    assert api.patch(f"{base}/{sid}", json={"model": "chat", "model_alias": "local"}).is_success
    return pid, sid, f"{base}/{sid}"


def upload(api, base, data):
    response = api.post(base + "/attachments", files={"file": ("folder/列车.png", data, "image/png")})
    assert response.status_code == 201, response.text
    row = response.json()
    assert row["title"] == "列车.png" and row["kind"] == "image"
    assert re.fullmatch(r"[0-9a-f]{32}\.png", row["attachment_id"])
    return row


def test_canvas_upload_roundtrip_and_trash(api, canvas):
    pid, sid, base = canvas
    body = comfy_png()
    row = upload(api, base, body)
    assert row["metadata"] == extract_image_metadata(body)
    url = base + "/attachments/" + row["attachment_id"]
    assert api.get(url).content == body
    assert api.get(base + "/attachments/not-an-id.png").status_code == 404
    assert api.get(base + "/attachments/" + "0" * 32 + ".png").status_code == 404
    for filename, data in [("bad.png", b"invalid"), ("bad.svg", body), ("bad.jpg", body)]:
        assert api.post(base + "/attachments", files={"file": (filename, data)}).status_code == 422
    # A valid IHDR declaring over 40 million pixels is enough to exercise the pre-decode guard.
    dimensions = struct.pack(">II", 9000, 4445)
    ihdr = body[12:16] + dimensions + body[24:29]
    oversized = body[:12] + ihdr + struct.pack(">I", zlib.crc32(ihdr)) + body[33:]
    rejected = api.post(base + "/attachments", files={"file": ("large.png", oversized)})
    assert rejected.status_code == 422
    missing = base.replace(sid, "session-absent000")
    assert api.post(missing + "/attachments", files={"file": ("ref.png", body)}).status_code == 404
    directory = sessions.canvas_agent_uploads_dir(pid, sid)
    deleted = api.delete(base, headers={"If-Match": str(api.get(base).json()["revision"])})
    assert deleted.is_success, deleted.text
    assert not directory.exists()
    trash.restore(deleted.json()["trash_id"])
    assert api.get(url).content == body


@pytest.fixture
def reference(api):
    pid = api.post("/api/canvas/projects", json={"name": "参考方案"}).json()["project_id"]
    path = f"/api/canvas/projects/{pid}/document"
    doc = api.get(path).json()
    draft = dict(mode="image", prompt="草稿列车", model="base-xl", params={"n": 2},
                 updated_at=doc["updated_at"])
    doc["nodes"] = [
        dict(id="text-1", title="正文", type="text", position={"x": 0, "y": 0},
             data={"current_version_id": "version-text"}),
        dict(id="image-1", title="分镜", type="image", position={"x": 1, "y": 1},
             data={"generation_draft": draft}),
    ]
    doc["content_versions"]["version-text"] = dict(
        version_id="version-text", kind="text", text="雨中的列车 password=hidden " + "雪" * 250,
        created_at=doc["updated_at"], sha256="0" * 64, origin={"kind": "user_edit"})
    saved = api.put(path, json=doc, headers={"If-Match": "0"})
    assert saved.is_success, saved.text
    return pid


def test_canvas_turn_uses_readonly_reference_recipe_and_compact_image(api, canvas, reference,
                                                                    monkeypatch):
    pid, sid, base = canvas
    aid = upload(api, base, png())["attachment_id"]
    doc = canvas_project_dir(reference) / "canvas.json"
    before = doc.read_bytes()
    monkeypatch.setattr(canvas_chat_routes, "_schedule", lambda *_: None)
    response = api.post(base + "/messages", json={
        "text": "对照参考", "referenced_project_ids": [pid, reference, reference, "canvas-absent000"],
        "attachment_ids": [aid],
        "recipe_contexts": [" ", "steps=30 api_key=secret123 " + "光" * 5000],
    })
    assert response.status_code == 202, response.text
    history = sessions.read_canvas_agent_session(pid, sid).history
    texts = [part["text"] for part in history[-1]["content"] if part["type"] == "input_text"]
    summaries = [t for t in texts if t.startswith("[只读参考画布")]
    assert len(summaries) == 1 and len(summaries[0]) <= 3000
    assert summaries[0].startswith(f"[只读参考画布「参考方案」({reference})：仅用于参数与结构对照，禁止修改该画布]")
    for word in ["text-1", "正文", "雨中的列车", "分镜", "草稿列车", "base-xl", '"n":2']:
        assert word in summaries[0]
    assert "hidden" not in summaries[0] and "雪" * 200 not in summaries[0]
    assert doc.read_bytes() == before
    recipes = [t for t in texts if t.startswith("[用户附带的图像生成配方]\n")]
    assert len(recipes) == 1 and len(recipes[0].split("\n")[1]) == 4000
    assert "steps=30" in recipes[0] and "secret123" not in recipes[0]
    assert "data:image" not in json.dumps(history)
    ref = next(p for p in history[-1]["content"] if p["type"] == "input_image")
    assert ref["image_url"].startswith("atelier-media://agent-image:")
    workspace = runtime.CanvasWorkspace(pid, sid)
    wire = agent_context.hydrate_user_images(history, workspace.media, "missing")
    assert any(p.get("image_url", "").startswith("data:image/jpeg;base64,")
               for p in wire[-1]["content"])


def test_canvas_turn_rejects_invalid_targets_and_omits_unused_context(api, canvas):
    pid, sid, base = canvas
    second = api.post(base.rsplit("/", 1)[0], json={}).json()["session_id"]
    foreign_aid = upload(api, base.replace(sid, second), png())["attachment_id"]
    for extra in [{"attachment_ids": [foreign_aid]}, {"attachment_ids": ["../anything.png"]},
                  {"referenced_project_ids": ["../anything"]}, {"recipe_contexts": ["r"] * 9},
                  {"referenced_project_ids": [pid] * 5}, {"attachment_ids": [foreign_aid] * 17}]:
        assert api.post(base + "/messages", json={"text": "test", **extra}).status_code == 422
    turn = runtime.begin_user_turn(pid, sid, "照常", [])
    assert not any(part.get("text", "").startswith(("[用户附带", "[只读参考"))
                   or part["type"] == "input_image" for part in turn.history[-1]["content"])


def test_studio_attachment_and_context_only_turn(api, reference, monkeypatch):
    base = "/api/studio/agent/sessions"
    sid = api.post(base, json={"model": "chat", "model_alias": "local"}).json()["session_id"]
    base += "/" + sid
    row = upload(api, base, comfy_png())
    assert row["metadata"]["source"] == "comfyui" and row["metadata"]["prompt"] == "红色列车"
    monkeypatch.setattr(studio_agent_routes, "launch", lambda *_: None)
    response = api.post(base + "/messages", json={
        "client_message_id": "ref", "referenced_project_ids": [reference, reference],
        "recipe_contexts": ["Seed: 42"], "attachment_ids": [],
    })
    assert response.status_code == 202, response.text
    parts = studio_agent_sessions.read(sid).history[-1]["content"]
    assert sum(p["text"].startswith("[只读参考画布「参考方案」") for p in parts) == 1
    assert dict(type="input_text", text="[用户附带的图像生成配方]\nSeed: 42") in parts


@pytest.mark.parametrize("message", ["HTTP 429", "429", "rate limit exceeded", "Too Many Requests",
                                     "上游限流", "请求过于频繁"])
def test_rate_limited_errors(message):
    assert _error_code(RuntimeError(message)) == "rate_limited"


def test_http_rate_limited_without_status_in_message():
    response = requests.Response()
    response.status_code = 429
    assert _error_code(requests.HTTPError("busy", response=response)) == "rate_limited"
