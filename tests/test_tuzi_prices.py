"""Tuzi 价格快照：表达式结果何时还要乘分组倍率（2026-11-13 账单核对）。"""
from character_workflow.lib import tuzi_estimate, tuzi_prices
from character_workflow.lib.tuzi_estimate import estimate

SEEDREAM_55 = "doubao-seedream-5-5-261028"
FLARE = "gpt-image-2.5-flare"
# 账单原文：Seedream 5.5 的表达式把官方人民币价除以 7，生效分组「官方优惠」再 ×7 扣成 $0.13。
SEEDREAM_55_EXPR = (
    'v2:(imagePixels(param("size")) > 0 && imagePixels(param("size")) <= 2610000)'
    ' ? tier("small", (input_image_count * 0.05 + output_image_count * 0.13) / 7)'
    ' : tier("large", (input_image_count * 0.05 + output_image_count * 0.23) / 7)'
)


class _Response:
    def __init__(self, body):
        self._body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self._body


def _pricing_body():
    return {
        "success": True,
        "data": [
            {"model_name": SEEDREAM_55, "quota_type": 1, "model_price": 0,
             "enable_groups": ["default"]},
            {"model_name": FLARE, "quota_type": 1, "model_price": 0,
             "enable_groups": ["default"]},
        ],
        "group_ratio": {"default": 1, "官方优惠": 7},
        "group_model_pricing": {"default": {
            "billing_expr": {
                SEEDREAM_55: SEEDREAM_55_EXPR,
                FLARE: 'v2:tier("flat", output_image_count * 0.3)',
            },
            "pricing_source": {SEEDREAM_55: "global_fallback", FLARE: "group_override"},
            "effective_group": {SEEDREAM_55: "官方优惠"},
        }},
    }


def _sync(monkeypatch):
    monkeypatch.setattr(tuzi_prices, "_configured_models", lambda: {"default": {SEEDREAM_55, FLARE}})
    bodies = {
        "pricing": _pricing_body(),
        "status": {"success": True, "data": {"usd_exchange_rate": 0.7}},
    }
    monkeypatch.setattr(
        tuzi_prices.requests, "get",
        lambda url, timeout: _Response(bodies[url.rsplit("/", 1)[-1]]),
    )
    return tuzi_prices.sync()


def _estimate(model, size, refs=0):
    return estimate(model_id=model, provider="custom", base_url="https://api.tu-zi.com/v1",
                    billing_group="default", protocol=None, n=1, size=size, quality=None,
                    reference_image_count=refs)


def test_gif_prices_each_chat_request_once_with_fixed_and_per_image_prices(monkeypatch):
    from character_workflow.lib.generation_pricing import estimate_cost_cny

    fixed, per_image = "gpt-image-2.6-1k", "gpt-image-2.6"
    monkeypatch.setattr(tuzi_estimate, "load_snapshot", lambda: {
        "usd_exchange_rate": 1,
        "models": {model: {"enable_groups": ["default"]} for model in [fixed, per_image]},
        "group_model_price": {"default": {fixed: 0.02}},
        "billing_expr": {"default": {per_image: 'v2:tier("image", output_image_count * 0.21)'}},
    })
    base = dict(kind="image", provider="custom", base_url="https://api.tu-zi.com/v1",
                billing_group="default", protocol="openai", n=3, size="2048x2048", quality="low")
    assert estimate_cost_cny(**base, model_id=fixed) == 0.02
    assert estimate_cost_cny(**base, model_id=fixed, output_format="gif") == 0.06
    assert estimate_cost_cny(**base, model_id=per_image, output_format="gif") == 0.63


def test_global_fallback_expression_is_multiplied_by_effective_group_ratio(monkeypatch):
    snapshot = _sync(monkeypatch)
    assert snapshot["expr_multiplier"] == {"default": {SEEDREAM_55: 7}}
    # 账单：1600x1600 无参考图扣 $0.13 = 0.091 元（汇率 0.7）。
    assert _estimate(SEEDREAM_55, "1600x1600") == 0.091
    assert _estimate(SEEDREAM_55, "1600x1600", refs=1) == 0.126
    assert _estimate(SEEDREAM_55, "2150x2150") == 0.161


def test_group_override_expression_is_already_final(monkeypatch):
    _sync(monkeypatch)
    # 账单：group_override 的 gpt-image-2.5-flare 表达式 0.3 即扣 $0.3。
    assert _estimate(FLARE, "1024x1024") == 0.21


def _count_sync_requests(monkeypatch, configured):
    calls = []
    bodies = {
        "pricing": _pricing_body(),
        "status": {"success": True, "data": {"usd_exchange_rate": 0.7}},
    }

    def get(url, timeout):
        calls.append(url)
        return _Response(bodies[url.rsplit("/", 1)[-1]])

    monkeypatch.setattr(tuzi_prices, "_configured_models", lambda: configured)
    monkeypatch.setattr(tuzi_prices.requests, "get", get)
    monkeypatch.setattr(tuzi_prices, "_next_stale_sync_at", 0.0)
    return calls


def test_stale_sync_pulls_once_when_a_model_or_group_is_not_in_the_snapshot(monkeypatch):
    configured = {"default": {SEEDREAM_55}}
    calls = _count_sync_requests(monkeypatch, configured)
    # 还没有快照（新装、或刚把计费分组填上）：当场同步，这张图马上有价。
    assert tuzi_prices.sync_if_stale()["configured"] == {"default": [SEEDREAM_55]}
    assert _estimate(SEEDREAM_55, "1600x1600") == 0.091
    assert len(calls) == 2
    # 快照已覆盖：不再联网。
    tuzi_prices.sync_if_stale()
    assert len(calls) == 2
    # 供应商里新加了模型：再补拉一次。
    configured["default"].add(FLARE)
    tuzi_prices.sync_if_stale()
    assert len(calls) == 4
    assert _estimate(FLARE, "1024x1024") == 0.21


def test_failed_stale_sync_cools_down_instead_of_hitting_the_network_every_job(monkeypatch):
    calls = []

    def offline(url, timeout):
        calls.append(url)
        raise tuzi_prices.requests.ConnectionError("offline")

    monkeypatch.setattr(tuzi_prices, "_configured_models", lambda: {"default": {SEEDREAM_55}})
    monkeypatch.setattr(tuzi_prices.requests, "get", offline)
    monkeypatch.setattr(tuzi_prices, "_next_stale_sync_at", 0.0)
    tuzi_prices.sync_if_stale()
    tuzi_prices.sync_if_stale()
    assert len(calls) == 1


def test_saving_tuzi_models_or_billing_group_starts_backfill(monkeypatch, isolated_data_root):
    from tests.local_client import LocalTestClient as TestClient
    from viewer_server.server_app import build_app

    started = []
    monkeypatch.setattr(tuzi_prices, "start_stale_sync", lambda: started.append(True))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    assert client.post("/api/keys", json={
        "alias": "Tuzi", "provider": "custom", "access_key": "sk-test",
        "base_url": "https://api.tu-zi.com", "models": [],
    }).status_code == 201
    assert client.patch("/api/keys/Tuzi", json={"billing_group": "default"}).status_code == 200
    assert client.post("/api/keys", json={
        "alias": "other", "provider": "custom", "access_key": "sk-test",
        "base_url": "https://example.com/v1", "models": [],
    }).status_code == 201
    assert started == [True, True]


def test_tuzi_nano_banana_3_prices_by_quality_tier(monkeypatch):
    expr = (
        'v2: upper(param("generationConfig.imageConfig.imageSize")) == "8K"'
        ' ? tier("8K", output_image_count * 0.328571428571)'
        ' : (upper(param("generationConfig.imageConfig.imageSize")) == "4K" || upper(param("quality")) == "4K")'
        ' ? tier("4K", output_image_count * 0.3)'
        ' : (upper(param("generationConfig.imageConfig.imageSize")) == "2K" || upper(param("quality")) == "2K")'
        ' ? tier("2K", output_image_count * 0.228571428571)'
        ' : tier("1K", output_image_count * 0.171428571429)'
    )
    snapshot = {
        "usd_exchange_rate": 0.7,
        "group_ratio": {"default": 1.0},
        "models": {"gemini-nano-banana-3": {"quota_type": 1, "model_price": 0, "enable_groups": ["default"]}},
        "billing_expr": {"default": {"gemini-nano-banana-3": expr}},
        "expr_multiplier": {"default": {"gemini-nano-banana-3": 1}},
    }
    monkeypatch.setattr(tuzi_estimate, "load_snapshot", lambda: snapshot)
    assert tuzi_estimate.estimate(
        model_id="gemini-nano-banana-3", provider="custom", base_url="https://api.tu-zi.com",
        billing_group="default", protocol="openai", n=1, size="1:1", quality="low",
    ) == 0.12
    assert tuzi_estimate.estimate(
        model_id="gemini-nano-banana-3", provider="custom", base_url="https://api.tu-zi.com",
        billing_group="default", protocol="openai", n=1, size="1:1", quality="medium",
    ) == 0.16
    assert tuzi_estimate.estimate(
        model_id="gemini-nano-banana-3", provider="custom", base_url="https://api.tu-zi.com",
        billing_group="default", protocol="openai", n=1, size="1:1", quality="high",
    ) == 0.21
    for res, expected in [("1K", 0.12), ("2K", 0.16), ("4K", 0.21), ("8K", 0.23)]:
        assert tuzi_estimate.estimate(
            model_id="gemini-nano-banana-3", provider="custom", base_url="https://api.tu-zi.com",
            billing_group="default", protocol=None, n=1, size="16:9", quality=None, resolution=res,
        ) == expected


def test_tuzi_pricescale_and_group_model_price(monkeypatch):
    from character_workflow.lib.tuzi_billing_expr import evaluate

    val, _ = evaluate('v2:priceScale((tier("out", output_image_count * 0.31428571428571433)), 0.1)',
                      params={}, variables={"output_image_count": 1})
    assert round(val, 6) == 0.031429

    bodies = {
        "pricing": {
            "success": True,
            "data": [
                {"model_name": "flux-3-image", "quota_type": 1, "model_price": 0, "enable_groups": ["default"]},
                {"model_name": "doubao-seedream-5-0-lite-260128", "quota_type": 1, "model_price": 0,
                 "enable_groups": ["default", "官方优惠"]},
            ],
            "group_ratio": {"default": 1, "官方优惠": 7},
            "group_model_pricing": {"default": {
                "billing_expr": {
                    "doubao-seedream-5-0-lite-260128": (
                        'v2:priceScale((output_image_count <= 0 ? tier("no_output", 0.0)'
                        ' : tier("output_image", output_image_count * 0.31428571428571433)), 0.1)'
                    ),
                },
                "model_price": {"flux-3-image": 0.214285714286},
                "pricing_source": {
                    "flux-3-image": "group_override",
                    "doubao-seedream-5-0-lite-260128": "global_fallback",
                },
                "effective_group": {"doubao-seedream-5-0-lite-260128": "官方优惠"},
            }},
        },
        "status": {"success": True, "data": {"usd_exchange_rate": 0.7}},
    }
    monkeypatch.setattr(
        tuzi_prices, "_configured_models",
        lambda: {"default": {"flux-3-image", "doubao-seedream-5-0-lite-260128"}},
    )
    monkeypatch.setattr(
        tuzi_prices.requests, "get",
        lambda url, timeout: _Response(bodies[url.rsplit("/", 1)[-1]]),
    )
    tuzi_prices.sync()
    assert _estimate("flux-3-image", "1024x1024") == 0.15
    assert _estimate("doubao-seedream-5-0-lite-260128", "2048x2048") == 0.154


def test_tuzi_midjourney_approximate_and_manual_override(monkeypatch):
    from character_workflow.lib import generation_pricing as gp, keys
    from character_workflow.lib.keys import KeySpec, ModelSpec

    bodies = {
        "pricing": {
            "success": True,
            "data": [
                {"model_name": "mj_imagine", "quota_type": 0, "model_price": 0.5,
                 "enable_groups": ["mj", "default"]},
            ],
            "group_ratio": {"default": 1, "mj": 1},
            "group_model_pricing": {"default": {"model_price": {"mj_imagine": 0.5}}},
        },
        "status": {"success": True, "data": {"usd_exchange_rate": 0.7}},
    }
    monkeypatch.setattr(tuzi_prices, "_configured_models", lambda: {"default": {"mj_imagine"}})
    monkeypatch.setattr(tuzi_prices.requests, "get", lambda url, timeout: _Response(bodies[url.rsplit("/", 1)[-1]]))
    tuzi_prices.sync()

    # Midjourney 无 billing_expr 时按 model_price * rate 估算（不乘 n）并标 ≈
    assert estimate(model_id="mj_imagine", provider="custom", base_url="https://api.tu-zi.com",
                    billing_group="default", protocol=None, n=4, size="1:1", quality=None) == 0.35
    assert tuzi_estimate.is_approximate(model_id="mj_imagine", billing_group="default") is True

    tz = KeySpec(
        alias="Tuzi", provider="custom", base_url="https://api.tu-zi.com", billing_group="default",
        access_key="sk-test", created_at="2026-12-12T00:00:00Z",
        models=[ModelSpec(id="mj_imagine", name="Midjourney", modality="image")],
    )
    keys.add_key(tz)
    assert gp.has_no_synced_price(tz, tz.models[0]) is False
    assert gp.is_price_approximate(tz, tz.models[0]) is True
    assert keys.keys_for_api()[0]["models"][0].get("price_approximate") is True

    # 手填单价覆盖 ≈ 估算价并去掉标记
    keys.patch_key("Tuzi", {"models": [{**tz.models[0].model_dump(), "per_call_cny": 0.45}]})
    updated = keys.find_by_alias("Tuzi")
    assert gp.estimate_submission(updated, "mj_imagine", "image", {"n": 4}) == 0.45
    assert gp.is_price_approximate(updated, updated.models[0]) is False
    assert "price_approximate" not in keys.keys_for_api()[0]["models"][0]

    # 上游补充 billing_expr 后切回精确同步价（精确同步价优先于手填）
    bodies["pricing"]["group_model_pricing"]["default"]["billing_expr"] = {
        "mj_imagine": 'v2:tier("flat", 0.6)',
    }
    bodies["pricing"]["group_model_pricing"]["default"]["pricing_source"] = {"mj_imagine": "group_override"}
    tuzi_prices.sync()
    assert tuzi_estimate.is_approximate(model_id="mj_imagine", billing_group="default") is False
    assert gp.estimate_submission(updated, "mj_imagine", "image", {}) == 0.42
