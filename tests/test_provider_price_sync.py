"""贞贞工坊 / EvoLink / OpenRouter / OpenAI-HK 价格同步与估价测试（全部离线假响应）。"""
from __future__ import annotations

import pytest

from character_workflow.lib import (
    evolink_prices,
    generation_pricing as gp,
    keys,
    openai_hk_prices,
    openrouter_prices,
    zhenzhen_prices,
)
from character_workflow.lib.atomic_io import atomic_write_json
from character_workflow.lib.keys import KeySpec, ModelSpec


class _Resp:
    def __init__(self, body, status_code=200):
        self._body = body
        self.status_code = status_code

    def raise_for_status(self):
        if self.status_code >= 400:
            raise ValueError(f"http {self.status_code}")

    def json(self):
        return self._body


def test_zhenzhen_sync_and_estimates_image_video_text(monkeypatch):
    zz_key = KeySpec(
        alias="贞贞工坊", provider="custom", base_url="https://api.seedance.nz",
        access_key="sk-test", created_at="2026-12-12T00:00:00Z",
        models=[
            ModelSpec(id="flux-3-image", name="FLUX 3", modality="image"),
            ModelSpec(id="midjourney-imagine", name="MJ", modality="image", protocol="midjourney-v1"),
            ModelSpec(id="seedream-v5.5-t2i", name="Seedream 5.5", modality="image"),
            ModelSpec(id="qwen-image-3.0-t2i", name="Qwen Image", modality="image"),
            ModelSpec(id="magi-2", name="MAGI-2", modality="video", protocol="zhenzhen-video"),
            ModelSpec(id="happywan-prime-t2v", name="HappyWan Prime", modality="video", protocol="zhenzhen-video"),
            ModelSpec(id="qwen/qwen3.8-max", name="Qwen 3.8 Max", modality="text", protocol="openai-chat"),
        ],
    )
    keys.add_key(zz_key)

    payload = {
        "success": True,
        "data": [
            {"model_name": "flux-3-image", "quota_type": 1, "model_price": 0},
            {"model_name": "midjourney-imagine", "quota_type": 0, "model_price": 0},
            {"model_name": "seedream-v5.5-t2i", "quota_type": 1, "model_price": 0},
            {"model_name": "qwen-image-3.0-t2i", "quota_type": 1, "model_price": 0},
            {"model_name": "magi-2", "quota_type": 1, "model_price": 0, "billing_basis": {"unit": "second"}},
            {"model_name": "happywan-prime-t2v", "quota_type": 1, "model_price": 0, "billing_basis": {"unit": "second"}},
            {
                "model_name": "qwen/qwen3.8-max", "quota_type": 0, "model_ratio": 7.05882353,
                "completion_ratio": 3,
                "rh_llm_prices": {"currency": "CNY", "rows": [
                    {"dimension": "input", "price": 14.0, "start": 0},
                    {"dimension": "output", "price": 42.0, "start": 0},
                    {"dimension": "cache_read", "price": 2.0, "start": 0},
                ]},
            },
        ],
        "price_estimates": {
            "flux-3-image": {"entries": [
                {"params": {"resolution": "2k"}, "price_cny": 0.7875},
                {"params": {"resolution": "4k"}, "price_cny": 3.8241},
            ]},
            "midjourney-imagine": {"entries": [
                {"params": {"speed": "relax"}, "price_cny": 0.35469},
                {"params": {"speed": "fast"}, "price_cny": 0.43344},
            ]},
            "seedream-v5.5-t2i": {"entries": [
                {"params": {"resolution": "1k"}, "price_cny": 0.1157},
                {"params": {"resolution": "2k"}, "price_cny": 0.2047},
            ]},
            "qwen-image-3.0-t2i": {"entries": [{"params": {}, "price_cny": 0.16}]},
            "magi-2": {"entries": [
                {"params": {"duration_seconds": "4"}, "price_cny": 2.2},
                {"params": {"duration_seconds": "5"}, "price_cny": 2.75},
            ]},
        },
        "observed_prices": {
            "happywan-prime-t2v": {"entries": [
                {"params": {"metadata.resolution": "480p", "metadata.generate_audio": True, "seconds": 5},
                 "price_cny": 1.0},
                {"params": {"metadata.resolution": "720p", "metadata.generate_audio": False, "seconds": 5},
                 "price_cny": 2.5},
            ]},
        },
    }
    monkeypatch.setattr(zhenzhen_prices.requests, "get", lambda _u, timeout: _Resp(payload))
    zhenzhen_prices.sync()

    # 图片按分辨率 / 速度 / 固定价计价
    assert gp.estimate_cost_cny(kind="image", provider="custom", base_url="https://api.seedance.nz",
                                model_id="flux-3-image", resolution="2K", n=1) == 0.7875
    assert gp.estimate_cost_cny(kind="image", provider="custom", base_url="https://api.seedance.nz",
                                model_id="flux-3-image", resolution="4K", n=1) == 3.8241
    assert gp.estimate_cost_cny(kind="image", provider="custom", base_url="https://api.seedance.nz",
                                model_id="midjourney-imagine", protocol="midjourney-v1", n=4) == 0.43344
    assert gp.estimate_cost_cny(kind="image", provider="custom", base_url="https://api.seedance.nz",
                                model_id="seedream-v5.5-t2i", size="1024x1024", n=2) == 0.2314
    assert gp.estimate_cost_cny(kind="image", provider="custom", base_url="https://api.seedance.nz",
                                model_id="qwen-image-3.0-t2i", n=1) == 0.16
    # 视频每秒价与精准时长匹配
    assert gp.estimate_cost_cny(kind="video", provider="custom", base_url="https://api.seedance.nz",
                                model_id="magi-2", duration=5, resolution="1080p") == 2.75
    assert gp.estimate_cost_cny(kind="video", provider="custom", base_url="https://api.seedance.nz",
                                model_id="magi-2", duration=1, resolution="1080p") == 0.55
    assert gp.estimate_cost_cny(kind="video", provider="custom", base_url="https://api.seedance.nz",
                                model_id="happywan-prime-t2v", duration=1, resolution="720p",
                                generate_audio=False) == 0.5
    # 文本按 rh_llm_prices（含缓存读）计价
    assert gp.estimate_text_cost_cny("qwen/qwen3.8-max", 1000, 1000, key=zz_key, cached_tokens=500) == 0.05
    # 全部已启用模型不再标未计价
    for m in zz_key.models:
        assert gp.has_no_synced_price(zz_key, m) is False, m.id


def test_evolink_sync_and_estimates_nb3_video_audio_text(monkeypatch):
    evo_key = KeySpec(
        alias="evolink", provider="evolink", base_url="https://api.evolink.ai/v1",
        access_key="sk-test", created_at="2026-12-12T00:00:00Z",
        models=[
            ModelSpec(id="gemini-nano-banana-3", name="NB3", modality="image", protocol="evolink"),
            ModelSpec(id="gpt-image-2", name="GPT Image 2", modality="image", protocol="evolink"),
            ModelSpec(id="mj-v8.2", name="MJ", modality="image", protocol="evolink"),
            ModelSpec(id="magi-2-text-to-video", name="MAGI-2", modality="video", protocol="evolink"),
            ModelSpec(id="seed-audio-1.5", name="Seed Audio", modality="audio", protocol="ark-audio"),
            ModelSpec(id="claude-fable-5", name="Claude", modality="text", protocol="openai-chat"),
        ],
    )
    keys.add_key(evo_key)

    payload = {
        "models": [
            {
                "model_id": "gemini-nano-banana-3", "modality": "image", "pricing_status": "available",
                "components": [
                    {"id": "input_image", "role": "input_image", "dimension": "image_input",
                     "unit": "image", "billing_rule": "per_image", "rate": {"cny": "0.01029"}},
                    {"id": "output_image_1k", "role": "output_image", "label_key": "output_1k",
                     "dimension": "image_output", "unit": "image", "billing_rule": "per_image",
                     "rate": {"cny": "0.20808"}},
                    {"id": "output_image_2k", "role": "output_image", "label_key": "output_2k",
                     "dimension": "image_output", "unit": "image", "billing_rule": "per_image",
                     "rate": {"cny": "0.30845"}},
                    {"id": "output_image_4k", "role": "output_image", "label_key": "output_4k",
                     "dimension": "image_output", "unit": "image", "billing_rule": "per_image",
                     "rate": {"cny": "0.69401"}},
                    {"id": "output_image_8k", "role": "output_image", "label_key": "output_8k",
                     "dimension": "image_output", "unit": "image", "billing_rule": "per_image",
                     "rate": {"cny": "2.08203"}},
                ],
            },
            {
                "model_id": "magi-2-text-to-video", "modality": "video", "pricing_status": "available",
                "components": [
                    {"id": "video_output", "role": "video_output", "dimension": "video_output",
                     "unit": "output_second", "billing_rule": "per_second", "rate": {"cny": "0.544"}},
                ],
            },
            {
                "model_id": "seed-audio-1.5", "modality": "audio", "pricing_status": "available",
                "components": [
                    {"id": "audio_output", "role": "audio_output", "dimension": "audio_output",
                     "unit": "output_second", "billing_rule": "per_second", "rate": {"cny": "0.00799"}},
                ],
            },
            {
                "model_id": "claude-fable-5", "modality": "text", "pricing_status": "available",
                "components": [
                    {"id": "input", "dimension": "input_token", "unit": "1k_tokens",
                     "billing_unit_size": 1000, "billing_rule": "per_token", "rate": {"cny": "0.01"}},
                    {"id": "output", "dimension": "output_token", "unit": "1k_tokens",
                     "billing_unit_size": 1000, "billing_rule": "per_token", "rate": {"cny": "0.05"}},
                ],
            },
            {
                "model_id": "gpt-image-2", "modality": "image", "pricing_status": "available",
                "components": [
                    {"id": "image_output", "role": "output_image", "dimension": "output_token",
                     "unit": "1k_tokens", "billing_unit_size": 1000, "billing_rule": "per_1k_tokens",
                     "rate": {"cny": "0.21"}},
                ],
            },
        ],
    }
    monkeypatch.setattr(evolink_prices.requests, "get", lambda _u, timeout: _Resp(payload))
    evolink_prices.sync()

    assert gp.estimate_cost_cny(kind="image", provider="evolink", base_url="https://api.evolink.ai/v1",
                                model_id="gemini-nano-banana-3", protocol="evolink", resolution="1K") == 0.20808
    assert gp.estimate_cost_cny(kind="image", provider="evolink", base_url="https://api.evolink.ai/v1",
                                model_id="gemini-nano-banana-3", protocol="evolink", resolution="4K",
                                reference_image_count=2) == pytest.approx(0.71459)
    # mj-v8.2 保持原有静态价兼容
    assert gp.estimate_cost_cny(kind="image", provider="evolink", base_url="https://api.evolink.ai/v1",
                                model_id="mj-v8.2", protocol="evolink") == 0.56
    assert gp.estimate_cost_cny(kind="video", provider="evolink", base_url="https://api.evolink.ai/v1",
                                model_id="magi-2-text-to-video", protocol="evolink", duration=5) == 2.72
    assert gp.ark_audio_cost_cny(provider="evolink", base_url="https://api.evolink.ai/v1",
                                 model_id="seed-audio-1.5", task="generate", duration_ms=60000) == 0.4794
    assert gp.estimate_text_cost_cny("claude-fable-5", 1000, 1000, key=evo_key) == 0.06
    assert gp.estimate_cost_cny(kind="image", provider="evolink", base_url="https://api.evolink.ai/v1",
                                model_id="gpt-image-2", protocol="evolink") == 0.2415
    assert gp.is_price_approximate(evo_key, evo_key.models[1]) is True
    assert gp.is_price_approximate(evo_key, evo_key.models[0]) is False
    for m in evo_key.models:
        assert gp.has_no_synced_price(evo_key, m) is False, m.id


def test_openrouter_sync_and_estimates_image_video_text(monkeypatch):
    or_key = KeySpec(
        alias="OpenRouter", provider="openrouter", base_url="https://openrouter.ai/api/v1",
        access_key="sk-test", created_at="2026-12-12T00:00:00Z",
        models=[
            ModelSpec(id="bytedance-seed/seedream-4.5", name="Seedream 4.5", modality="image"),
            ModelSpec(id="black-forest-labs/flux-3-image", name="FLUX 3", modality="image"),
            ModelSpec(id="black-forest-labs/flux.2-pro", name="FLUX 2 Pro", modality="image"),
            ModelSpec(id="google/gemini-nano-banana-3", name="NB3", modality="image"),
            ModelSpec(id="openai/gpt-image-2", name="GPT Image 2", modality="image"),
            ModelSpec(id="google/veo-3.1", name="Veo 3.1", modality="video", protocol="openrouter"),
            ModelSpec(id="bytedance/seedance-2.0", name="Seedance 2.0", modality="video", protocol="openrouter"),
            ModelSpec(id="openai/sora-2-pro", name="Sora 2 Pro", modality="video", protocol="openrouter"),
            ModelSpec(id="kwaivgi/kling-v3.0-std", name="Kling 3.0", modality="video", protocol="openrouter"),
            ModelSpec(id="anthropic/claude-sonnet-5.5", name="Sonnet 5.5", modality="text", protocol="openai-chat"),
        ],
    )
    keys.add_key(or_key)

    endpoints_map = {
        "/api/v1/models": {"data": [
            {"id": "anthropic/claude-sonnet-5.5",
             "pricing": {"prompt": "0.000002", "completion": "0.00001", "input_cache_read": "0.0000001"}},
        ]},
        "/api/v1/videos/models": {"data": [
            {"id": "google/veo-3.1", "supported_resolutions": ["720p", "1080p", "4K"],
             "pricing_skus": {
                 "duration_seconds_with_audio": "0.40", "duration_seconds_with_audio_4k": "0.60",
                 "duration_seconds_without_audio": "0.20", "duration_seconds_without_audio_4k": "0.40",
             }},
            {"id": "bytedance/seedance-2.0", "supported_resolutions": ["480p", "720p", "1080p"],
             "pricing_skus": {"video_tokens": "0.000007", "video_tokens_1080p": "0.0000077"}},
        ]},
        "/api/v1/images/models/bytedance-seed/seedream-4.5/endpoints": {"endpoints": [
            {"pricing": [{"billable": "output_image", "unit": "image", "cost_usd": 0.04}]},
        ]},
        "/api/v1/images/models/black-forest-labs/flux-3-image/endpoints": {"endpoints": [
            {"pricing": [
                {"billable": "output_image", "unit": "image", "cost_usd": 0.048, "variant": "1k"},
                {"billable": "output_image", "unit": "image", "cost_usd": 0.1, "variant": "2k"},
            ]},
        ]},
        "/api/v1/images/models/black-forest-labs/flux.2-pro/endpoints": {"endpoints": [
            {"pricing": [{"billable": "output_image", "unit": "megapixel", "cost_usd": 0.03}]},
        ]},
        "/api/v1/images/models/google/gemini-nano-banana-3/endpoints": {"endpoints": [
            {"pricing": [{"billable": "output_image", "unit": "token", "cost_usd": 0.00003}]},
        ]},
        "/api/v1/images/models/openai/gpt-image-2/endpoints": {"endpoints": [
            {"pricing": [{"billable": "output_image", "unit": "token", "cost_usd": 0.00003}]},
        ]},
    }

    def fake_get(url, timeout):
        from urllib.parse import urlsplit
        path = urlsplit(url).path
        return _Resp(endpoints_map[path]) if path in endpoints_map else _Resp({}, 404)

    monkeypatch.setattr(openrouter_prices.requests, "get", fake_get)
    openrouter_prices.sync()

    assert gp.estimate_cost_cny(kind="image", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="bytedance-seed/seedream-4.5") == 0.28
    assert gp.estimate_cost_cny(kind="image", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="black-forest-labs/flux-3-image", resolution="2K") == 0.7
    assert gp.estimate_cost_cny(kind="image", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="black-forest-labs/flux.2-pro", size="1024x1024") == 0.21
    assert gp.estimate_cost_cny(kind="image", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="google/gemini-nano-banana-3", resolution="1K") == 0.2352
    # OpenAI GPT Image 2 系按质量档典型输出 token 基准作参考估算（标 ≈），完成后由 usage.cost 回写实付
    assert gp.estimate_cost_cny(kind="image", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="openai/gpt-image-2") == 0.2415
    assert gp.estimate_cost_cny(kind="image", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="openai/gpt-image-2", quality="low") == 0.084
    assert gp.estimate_cost_cny(kind="image", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="openai/gpt-image-2", quality="high") == 0.8736
    # 视频：Veo 3.1 按秒，Seedance 2.0 按视频 token；暂缺实时 SKU 的存量视频用官方参考价（标 ≈）
    assert gp.estimate_cost_cny(kind="video", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="google/veo-3.1", duration=5, resolution="1080p",
                                generate_audio=False) == 7.0
    assert gp.estimate_cost_cny(kind="video", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="google/veo-3.1", duration=5, resolution="4k",
                                generate_audio=True) == 21.0
    assert gp.estimate_cost_cny(kind="video", provider="openrouter", base_url="https://openrouter.ai/api/v1",
                                model_id="bytedance/seedance-2.0", duration=5, resolution="720p",
                                ratio="16:9") is not None
    sora_rate = gp.video_rate(or_key, or_key.models[7])
    assert sora_rate == {
        "default_resolution": "720p", "per_second": 2.1, "per_second_sound": False,
        "source": "synced", "approximate": True,
        "by_resolution": [
            {"resolution": "720p", "silent": 2.1, "sound": 2.1},
            {"resolution": "1080p", "silent": 4.9, "sound": 4.9},
        ],
    }
    kling_rate = gp.video_rate(or_key, or_key.models[8])
    assert kling_rate == {
        "default_resolution": "720p", "per_second": 0.588, "per_second_sound": False,
        "source": "synced", "approximate": True,
        "by_resolution": [{"resolution": "720p", "silent": 0.588, "sound": 0.882}],
    }
    # 文本：美元每 token × 7
    assert gp.estimate_text_cost_cny("anthropic/claude-sonnet-5.5", 1000, 1000, key=or_key) == 0.084
    for m in or_key.models:
        assert gp.has_no_synced_price(or_key, m) is False, m.id
    api_models = {row["id"]: row for row in keys.keys_for_api()[0]["models"]}
    assert api_models["openai/gpt-image-2"].get("price_approximate") is True
    assert api_models["openai/sora-2-pro"].get("price_approximate") is True
    assert api_models["kwaivgi/kling-v3.0-std"].get("price_approximate") is True
    assert "price_approximate" not in api_models["google/gemini-nano-banana-3"]
    assert "price_approximate" not in api_models["google/veo-3.1"]

    # 用户手填单价后立即覆盖 ≈ 估算价并去掉 approximate 标记；精确同步价仍不受手填影响
    patched = [
        {**m.model_dump(), "per_call_cny": 0.33} if m.id == "openai/gpt-image-2" else
        {**m.model_dump(), "per_call_cny": 9.9} if m.id == "bytedance-seed/seedream-4.5" else
        {**m.model_dump(), "per_second_cny": 0.75} if m.id == "kwaivgi/kling-v3.0-std" else
        m.model_dump()
        for m in or_key.models
    ]
    keys.patch_key("OpenRouter", {"models": patched})
    updated = keys.find_by_alias("OpenRouter")
    assert gp.estimate_submission(updated, "openai/gpt-image-2", "image", {}) == 0.33
    assert gp.estimate_submission(updated, "bytedance-seed/seedream-4.5", "image", {}) == 0.28
    assert gp.estimate_submission(updated, "kwaivgi/kling-v3.0-std", "video", {"duration": 4, "resolution": "720p"}) == 3.0
    kling_manual = gp.video_rate(updated, next(m for m in updated.models if m.id == "kwaivgi/kling-v3.0-std"))
    assert kling_manual == {
        "default_resolution": "720p", "per_second": 0.75, "per_second_sound": False,
        "source": "manual", "by_resolution": [{"resolution": "720p", "silent": 0.75, "sound": None}],
    }
    api_after = {row["id"]: row for row in keys.keys_for_api()[0]["models"]}
    assert "price_approximate" not in api_after["openai/gpt-image-2"]
    assert "price_approximate" not in api_after["kwaivgi/kling-v3.0-std"]

    # 上游恢复实时视频 SKU 后自动切换为精确同步价并去掉 ≈（精确同步价优先于手填）
    endpoints_map["/api/v1/videos/models"]["data"].append({
        "id": "kwaivgi/kling-v3.0-std", "supported_resolutions": ["720p"],
        "pricing_skus": {"duration_seconds_720p": "0.10"},
    })
    openrouter_prices.sync()
    kling_live = gp.video_rate(updated, next(m for m in updated.models if m.id == "kwaivgi/kling-v3.0-std"))
    assert kling_live == {
        "default_resolution": "720p", "per_second": 0.7, "per_second_sound": False,
        "source": "synced", "by_resolution": [{"resolution": "720p", "silent": 0.7, "sound": 0.7}],
    }
    assert gp.is_price_approximate(updated, next(m for m in updated.models if m.id == "kwaivgi/kling-v3.0-std")) is False


def test_openai_hk_prices_all_synced_per_call_models_including_nb2_and_nb3():
    atomic_write_json(openai_hk_prices.snapshot_path(), {
        "models": {
            "nano-banana-2": {"quota_type": 1, "model_price": 0.48, "enable_groups": ["default"]},
            "gemini-nano-banana-3": {"quota_type": 1, "model_price": 0.12, "enable_groups": ["default"]},
        },
        "group_ratio": {"default": 1},
    })
    hk_key = KeySpec(
        alias="OpenAI-HK", provider="custom", base_url="https://api.openai-hk.com",
        access_key="sk-test", created_at="2026-12-12T00:00:00Z",
        models=[
            ModelSpec(id="nano-banana-2", name="NB2", modality="image"),
            ModelSpec(id="gemini-nano-banana-3", name="NB3", modality="image", protocol="gemini-generate-content"),
        ],
    )
    assert gp.estimate_cost_cny(kind="image", provider="custom", base_url="https://api.openai-hk.com",
                                model_id="nano-banana-2") == 0.48
    assert gp.estimate_cost_cny(kind="image", provider="custom", base_url="https://api.openai-hk.com",
                                model_id="gemini-nano-banana-3", protocol="gemini-generate-content") == 0.12
    assert gp.has_no_synced_price(hk_key, hk_key.models[0]) is False
    assert gp.has_no_synced_price(hk_key, hk_key.models[1]) is False
