import json

from tests.local_client import LocalTestClient as TestClient

from character_workflow.lib import data_root
from character_workflow.lib.canvas_runs import (
    _normalized_image_preference_params, _resolve_default_image_model,
)
from character_workflow.lib.keys import KeySpec, KeysDB, ModelSpec, write_keys_db
from viewer_server.server_app import build_app


def _client(isolated_data_root) -> TestClient:
    return TestClient(base_url="http://127.0.0.1", app=build_app(dist_dir=isolated_data_root / "dist"))


def test_tuzi_gpt25_preferences_retain_quality_without_resolution():
    key = KeySpec(alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com",
                  billing_group="default", access_key="fake", created_at="2026-10-21")
    model = ModelSpec(id="gpt-image-2.5-flare", name="Flare")
    params = _normalized_image_preference_params(key, model, {
        "size_mode": "ratio", "ratio": "1:1", "size": "2048x2048",
        "resolution": "4K", "quality": "max",
    })
    assert params.resolution is None
    assert params.quality == "max"


def test_gpt_image_26_params_follow_the_model():
    """complexity / GIF 字段只在 2.6 上保留；换到 2.5 就丢掉，不带着旧值出图。"""
    key = KeySpec(alias="HK", provider="custom", base_url="https://api.openai-hk.com",
                  access_key="fake", created_at="2026-11-05")
    draft = {"size_mode": "auto", "size": "auto", "quality": "high", "complexity": "low",
             "output_format": "gif", "frame_count": 12, "frame_duration_ms": 80}
    kept = _normalized_image_preference_params(key, ModelSpec(id="gpt-image-2.6-flare", name="F"), draft)
    assert (kept.complexity, kept.output_format, kept.frame_count, kept.frame_duration_ms) == (
        "low", "gif", 12, 80)
    dropped = _normalized_image_preference_params(key, ModelSpec(id="gpt-image-2.5-flare", name="F"), draft)
    assert (dropped.complexity, dropped.output_format, dropped.frame_count) == (None, None, None)
    # 不是 GIF 就不该带帧参数。
    still = _normalized_image_preference_params(
        key, ModelSpec(id="gpt-image-2.6-flare", name="F"), {**draft, "output_format": None})
    assert (still.output_format, still.frame_count) == (None, None)
    assert still.complexity == "low"
    ratio = _normalized_image_preference_params(
        key, ModelSpec(id="gpt-image-2.6-flare", name="F"), {**draft, "size_mode": "ratio", "ratio": "1:1"})
    assert ratio.complexity == "low" and ratio.frame_count == 12
    # OpenRouter 协议不收这些字段，走它时一律丢。
    router = KeySpec(alias="OR", provider="openrouter", access_key="fake", created_at="2026-11-05")
    via = _normalized_image_preference_params(
        router, ModelSpec(id="openai/gpt-image-2.6-flare", name="F"), {**draft, "size_mode": "ratio", "ratio": "1:1"})
    assert (via.complexity, via.output_format, via.frame_count) == (None, None, None)
    tuzi = key.model_copy(update={"base_url": "https://api.tu-zi.com/v1"})
    for model in ("gpt-image-2.6-flare", "gpt-image-2.6-sunburst"):
        still_only = _normalized_image_preference_params(tuzi, ModelSpec(id=model, name=model), draft)
        assert still_only.complexity == "low"
        assert (still_only.output_format, still_only.frame_count, still_only.frame_duration_ms) == (None, None, None)
    gif = _normalized_image_preference_params(tuzi, ModelSpec(id="gpt-image-2.6-1k", name="1K"), draft)
    assert gif.output_format == "gif" and gif.frame_count == 12


def _payload(revision: int = 0) -> dict:
    return {
        "expected_revision": revision,
        "image_toolbar": {
            "tool_ids": ["info", "download"],
        },
        "generation_defaults": {
            "text": {
                "selection": {"alias": "text-main", "model": "gpt-5"},
                "params": {"n": 2, "reasoning_effort": "high"},
            },
            "image": {
                "selection": {"alias": "image-main", "model": "gpt-image-2"},
                "params": {"n": 3, "ratio": "16:9", "quality": "high"},
            },
            "video": {
                "selection": {"alias": "video-main", "model": "seedance-2.0"},
                "params": {
                    "duration": 8,
                    "ratio": "16:9",
                    "resolution": "720p",
                    "frame_mode": "auto",
                    "generate_audio": True,
                    "watermark": False,
                },
            },
            "audio": {
                "selection": {"alias": "audio-main", "model": "gpt-4o-mini-tts"},
                "params": {
                    "voice": "coral",
                    "response_format": "wav",
                    "speed": 1.25,
                    "instructions": "平静、克制",
                },
            },
        },
    }


def test_generation_preferences_default_get_is_v2_and_does_not_write(isolated_data_root):
    client = _client(isolated_data_root)

    response = client.get("/api/canvas/ui-preferences")

    assert response.status_code == 200
    assert response.json() == {
        "schema_version": 2,
        "revision": 0,
        "image_toolbar": {
            "tool_ids": [
                "upscale", "removeBackground", "split", "download", "info", "crop",
            ],
        },
        "generation_defaults": {
            mode: {"selection": None, "params": {}}
            for mode in ("text", "image", "video", "audio", "music")
        },
        "updated_at": None,
    }
    assert not data_root.canvas_ui_file().exists()


def test_generation_preferences_read_drops_retired_upscale_tiers(isolated_data_root):
    """旧版 AI高清的档位偏好（upscale.tiers）随智能超清退役：读盘丢弃，不把整份偏好判成损坏。"""
    path = data_root.canvas_ui_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "schema_version": 2,
        "revision": 3,
        "image_toolbar": {"tool_ids": ["upscale", "download"]},
        "generation_defaults": {},
        "upscale": {"tiers": {"2K": {"selection": None, "quality": "medium", "prompt": "旧提示词"}}},
    }), encoding="utf-8")

    response = _client(isolated_data_root).get("/api/canvas/ui-preferences")

    assert response.status_code == 200
    body = response.json()
    assert body["revision"] == 3
    assert body["image_toolbar"]["tool_ids"] == ["upscale", "download"]
    assert "upscale" not in body


def test_generation_preferences_save_atomically_and_reject_stale_revision(isolated_data_root):
    client = _client(isolated_data_root)

    saved = client.put("/api/canvas/ui-preferences", json=_payload())

    assert saved.status_code == 200
    assert saved.json()["revision"] == 1
    assert saved.json()["generation_defaults"]["audio"]["params"] == {
        "voice": "coral",
        "response_format": "wav",
        "speed": 1.25,
        "instructions": "平静、克制",
    }
    original = data_root.canvas_ui_file().read_bytes()

    stale = client.put("/api/canvas/ui-preferences", json=_payload())

    assert stale.status_code == 409
    assert stale.json()["detail"] == {"code": "revision_conflict", "current_revision": 1}
    assert data_root.canvas_ui_file().read_bytes() == original


def test_generation_preferences_reject_unsafe_or_cross_modality_params(isolated_data_root):
    client = _client(isolated_data_root)
    unsafe = _payload()
    unsafe["generation_defaults"]["image"]["params"]["reference_images"] = ["/tmp/a.png"]
    cross_modality = _payload()
    cross_modality["generation_defaults"]["audio"]["params"]["ratio"] = "16:9"

    assert client.put("/api/canvas/ui-preferences", json=unsafe).status_code == 422
    assert client.put("/api/canvas/ui-preferences", json=cross_modality).status_code == 422
    assert not data_root.canvas_ui_file().exists()


def test_generation_preferences_reject_paths_disguised_as_option_values(isolated_data_root):
    client = _client(isolated_data_root)
    image_path = _payload()
    image_path["generation_defaults"]["image"]["params"]["size"] = "/tmp/private.png"
    video_path = _payload()
    video_path["generation_defaults"]["video"]["params"]["ratio"] = r"C:\\private.mp4"

    assert client.put("/api/canvas/ui-preferences", json=image_path).status_code == 422
    assert client.put("/api/canvas/ui-preferences", json=video_path).status_code == 422
    assert not data_root.canvas_ui_file().exists()


def test_generation_preferences_roundtrip_incomplete_custom_size_draft(isolated_data_root):
    client = _client(isolated_data_root)
    payload = _payload()
    params = {"size_mode": "custom", "size": "x2048", "custom_size": "x2048", "ratio": "2:3"}
    payload["generation_defaults"]["image"]["params"] = params
    assert client.put("/api/canvas/ui-preferences", json=payload).status_code == 200
    assert client.get("/api/canvas/ui-preferences").json()["generation_defaults"]["image"]["params"] == params


def test_generation_preferences_do_not_silently_accept_v1_or_corrupt_files(isolated_data_root):
    client = _client(isolated_data_root)
    path = data_root.canvas_ui_file()
    legacy = {
        "schema_version": 1,
        "revision": 4,
        "image_toolbar": {"tool_ids": ["info"], "show_labels": False},
        "updated_at": None,
    }
    path.write_text(json.dumps(legacy), encoding="utf-8")
    original = path.read_bytes()

    response = client.get("/api/canvas/ui-preferences")

    assert response.status_code == 409
    assert path.read_bytes() == original


def test_reverse_prompt_recovery_uses_saved_routable_image_default(isolated_data_root):
    write_keys_db(KeysDB(default_alias="fallback", keys=[
        KeySpec(
            alias="fallback",
            provider="openai",
            access_key="secret",
            created_at="2026-08-25T00:00:00Z",
            models=[ModelSpec(name="Fallback", id="gpt-image-1", modality="image")],
        ),
        KeySpec(
            alias="preferred",
            provider="tokendance",
            base_url="https://api.tokendance.example/gateway/v1",
            access_key="secret",
            created_at="2026-08-25T00:00:00Z",
            models=[ModelSpec(
                name="Preferred",
                id="seedream-5.0-pro",
                modality="image",
                protocol="ark",
            )],
        ),
    ]))
    payload = _payload()
    payload["generation_defaults"]["image"] = {
        "selection": {"alias": "preferred", "model": "seedream-5.0-pro"},
        "params": {"n": 2, "ratio": "9:16", "resolution": "2K"},
    }
    assert _client(isolated_data_root).put(
        "/api/canvas/ui-preferences", json=payload
    ).status_code == 200

    key, model, params = _resolve_default_image_model()

    assert (key.alias, model.id) == ("preferred", "seedream-5.0-pro")
    assert params.model_dump(exclude_none=True) == {"n": 2, "ratio": "9:16", "resolution": "2K"}


def test_reverse_prompt_recovery_falls_back_without_leaking_stale_params(isolated_data_root):
    write_keys_db(KeysDB(default_alias="stub", keys=[
        KeySpec(
            alias="stub",
            provider="nano_banana",
            access_key="secret",
            created_at="2026-08-25T00:00:00Z",
            models=[ModelSpec(name="Stub", id="nano-banana-pro", modality="image")],
        ),
        KeySpec(
            alias="fallback",
            provider="openai",
            access_key="secret",
            created_at="2026-08-25T00:00:00Z",
            models=[ModelSpec(name="Fallback", id="gpt-image-1", modality="image")],
        ),
    ]))
    payload = _payload()
    payload["generation_defaults"]["image"] = {
        "selection": {"alias": "removed", "model": "removed-model"},
        "params": {"n": 4, "ratio": "9:16", "quality": "high"},
    }
    assert _client(isolated_data_root).put(
        "/api/canvas/ui-preferences", json=payload
    ).status_code == 200

    key, model, params = _resolve_default_image_model()

    assert (key.alias, model.id) == ("fallback", "gpt-image-1")
    assert params.model_dump(exclude_none=True) == {"n": 1, "size_mode": "auto", "size": "auto"}


def test_reverse_prompt_recovery_applies_auto_model_params(isolated_data_root):
    write_keys_db(KeysDB(default_alias="fallback", keys=[
        KeySpec(
            alias="fallback",
            provider="openai",
            access_key="secret",
            created_at="2026-08-25T00:00:00Z",
            models=[ModelSpec(name="Fallback", id="gpt-image-1", modality="image")],
        ),
    ]))
    payload = _payload()
    payload["generation_defaults"]["image"] = {
        "selection": None,
        "params": {
            "n": 3,
            "ratio": "16:9",
            "size": "4096x4096",
            "quality": "high",
        },
    }
    assert _client(isolated_data_root).put(
        "/api/canvas/ui-preferences", json=payload
    ).status_code == 200

    key, model, params = _resolve_default_image_model()

    assert (key.alias, model.id) == ("fallback", "gpt-image-1")
    assert params.model_dump(exclude_none=True) == {
        "n": 3,
        "ratio": "16:9",
        "size": "2880x2880",
        "quality": "high",
    }


def test_reverse_prompt_recovery_normalizes_auto_params_for_selected_model(isolated_data_root):
    write_keys_db(KeysDB(default_alias="fallback", keys=[
        KeySpec(
            alias="fallback",
            provider="tokendance",
            access_key="secret",
            created_at="2026-08-25T00:00:00Z",
            models=[ModelSpec(
                name="Fallback",
                id="seedream-5.0-pro",
                modality="image",
                protocol="ark",
            )],
        ),
    ]))
    payload = _payload()
    payload["generation_defaults"]["image"] = {
        "selection": None,
        "params": {
            "n": 3,
            "ratio": "16:9",
            "resolution": "4K",
            "size": "2048x2048",
            "quality": "high",
        },
    }
    assert _client(isolated_data_root).put(
        "/api/canvas/ui-preferences", json=payload
    ).status_code == 200

    _, _, params = _resolve_default_image_model()

    assert params.model_dump(exclude_none=True) == {
        "n": 3,
        "ratio": "16:9",
        "resolution": "2K",
        "size": "2048x2048",
    }
