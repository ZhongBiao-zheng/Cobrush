import pytest
from fastapi.testclient import TestClient

from character_workflow.lib import keys, tokendance_prices
from character_workflow.lib.generation_pricing import estimate_submission, has_no_synced_price
from tests.local_client import LocalTestClient
from viewer_server.server_app import build_app


URL = "/api/pricing/video-rates"


def _sku(resolution, rate, feature=None, unit="seconds"):
    specs = {"resolution": resolution}
    if feature:
        specs["feature"] = feature
    return {"specs": specs, "rate": rate, "unit": unit}


def test_video_rate_rows_match_unpriced_flags(monkeypatch):
    skus = {
        "kling-3.0": [_sku("720P", 0.48, "silent"), _sku("720P", 0.72, "sound"),
                      _sku("1080P", 1, "silent"), _sku("4K", 2, "sound")],
        "minimax-h3": [_sku("768P", 0.425), _sku("2K", 1.2)],
        "seedance-2.0": [_sku("*", 32, unit="millionTokens")],
        "sound-only": [_sku("480P", 0.25, "silent"), _sku("720P", 0.5, "sound")],
        "only-sound-anywhere": [_sku("1080P", 0.72, "sound")],
    }
    monkeypatch.setattr(tokendance_prices, "model_pricing",
                        lambda model: {"items": [{"skus": skus.get(model, [])}]})
    key = keys.KeySpec(alias="td", provider="tokendance", created_at="test", models=[
        *(keys.ModelSpec(id=name, name=name, modality="video") for name in skus),
        keys.ModelSpec(id="manual", name="手设", modality="video", per_second_cny=0.25),
        keys.ModelSpec(id="free", name="免费", modality="video", per_second_cny=0),
        keys.ModelSpec(id="legacy", name="旧视频", modality="video", per_call_cny=9),
        keys.ModelSpec(id="image", name="图片", modality="image"),
    ])
    keys.add_key(key)
    app = build_app()
    client = LocalTestClient(app=app, base_url="http://127.0.0.1")
    items = [{"alias": "td", "model_id": model.id} for model in key.models]
    items.extend([{"alias": "missing", "model_id": "manual"}, {"alias": "td", "model_id": "absent"}])
    response = client.post(URL, json={"items": items})
    assert response.status_code == 200, response.text
    rates = response.json()["rates"]
    assert rates["td:kling-3.0"] == {
        "default_resolution": "720p", "per_second": 0.48, "per_second_sound": False,
        "source": "synced", "by_resolution": [
            {"resolution": "720p", "silent": 0.48, "sound": 0.72},
            {"resolution": "1080p", "silent": 1, "sound": None},
            {"resolution": "4k", "silent": None, "sound": 2},
        ]}
    assert rates["td:minimax-h3"]["default_resolution"] == "768p"
    assert rates["td:minimax-h3"]["per_second"] == 0.425
    assert rates["td:seedance-2.0"]["default_resolution"] == "720p"
    assert rates["td:seedance-2.0"]["per_second"] == 0.6912
    assert rates["td:sound-only"]["per_second_sound"] is True
    assert rates["td:sound-only"]["per_second"] == 0.5
    assert rates["td:only-sound-anywhere"]["per_second_sound"] is True
    assert rates["td:only-sound-anywhere"]["per_second"] == 0.72
    assert rates["td:manual"] == {
        "default_resolution": "720p", "per_second": 0.25, "per_second_sound": False,
        "source": "manual", "by_resolution": [{"resolution": "720p", "silent": 0.25, "sound": None}]}
    assert rates["td:free"]["per_second"] == 0
    assert rates["td:legacy"] is rates["td:image"] is rates["missing:manual"] is rates["td:absent"] is None
    for model in key.models:
        if model.modality == "video":
            assert has_no_synced_price(key, model) is (rates["td:" + model.id] is None)
    stored = keys.find_by_alias("td")
    legacy = next(model for model in stored.models if model.id == "legacy")
    assert legacy.per_call_cny == 9 and "per_second_cny" not in legacy.model_dump()
    assert estimate_submission(stored, "legacy", "video", {"duration": 6, "n": 3}) is None


def test_video_rates_require_local_session_and_limit_batch():
    app = build_app()
    client = LocalTestClient(app=app, base_url="http://127.0.0.1")
    item = {"alias": "fixture", "model_id": "fake"}
    assert client.post(URL, json={"items": [item] * 200}).is_success
    assert client.post(URL, json={"items": [item] * 201}).status_code == 422
    anonymous = TestClient(app=app, base_url="http://127.0.0.1")
    assert anonymous.post(URL, json={"items": []},
                          headers={"Origin": "http://127.0.0.1"}).status_code == 401


def test_local_video_job_freezes_the_same_estimate_as_confirmation():
    from character_workflow.lib import job_runner
    from character_workflow.lib.jobs import read_job, save_job
    from character_workflow.lib.schemas import Job, JobParams

    model = keys.ModelSpec(id="v", name="视频", modality="video", per_second_cny=0.25)
    key = keys.KeySpec(alias="local", provider="custom", created_at="test", models=[model])
    keys.add_key(key)
    job = Job(job_id="job-video", character_id="studio", prompt="灯塔",
              submitted_at="2026-12-04T00:00:00Z", model=model.id, output_paths=[],
              params=JobParams(duration=6, n=3), status="pending", error=None,
              kind="video", namespace="studio", alias=key.alias, provider=key.provider)
    save_job(job)
    params = job.params.model_dump(exclude_none=True)
    confirmation = estimate_submission(key, model.id, "video", params)
    job_runner._freeze_estimated_cost(job, params)
    assert read_job(job.job_id).params.estimated_cost_cny == confirmation == 4.5


def test_only_video_model_accepts_per_second_on_write():
    client = LocalTestClient(app=build_app(), base_url="http://127.0.0.1")
    model = {"name": "weave", "id": "weave", "per_second_cny": 0}
    body = {"alias": "local", "provider": "custom", "access_key": "fixture",
            "modalities": ["image"], "models": [model]}
    assert client.post("/api/keys", json=body).status_code == 422
    assert client.post("/api/keys", json={**body, "modalities": ["video"]}).status_code == 201
    assert client.patch("/api/keys/local", json={"modalities": ["image"]}).status_code == 422
    assert client.patch("/api/keys/local", json={"models": [{**model, "modality": "audio"}]}).status_code == 422
    assert keys.find_by_alias("local").models[0].per_second_cny == 0


@pytest.mark.parametrize("price", [-0.01, 10001, float("nan"), float("inf")])
def test_invalid_video_rate(price):
    with pytest.raises(ValueError):
        keys.ModelSpec(id="video", name="视频", modality="video", per_second_cny=price)


def test_lan_atelier_video_is_never_flagged_unpriced():
    # 局域网 Atelier 供应商的价格在主机那边：视频模型也不给「未计价」标记。
    key = keys.KeySpec(alias="lan", provider="atelier", created_at="test", models=[
        keys.ModelSpec(id="kling-3.0", name="Kling", modality="video")])
    assert has_no_synced_price(key, key.models[0]) is None
