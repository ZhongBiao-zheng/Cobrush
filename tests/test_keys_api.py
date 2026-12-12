import pytest
from tests.local_client import LocalTestClient as TestClient

from character_workflow.lib import keys
from viewer_server.server_app import build_app


pytest_plugins = ("tests.fakes.jimeng_fixtures", "tests.fakes.jimeng_provider")


@pytest.fixture
def client(isolated_data_root):
    return TestClient(base_url="http://127.0.0.1", app=build_app())


def _make_payload(alias: str = "lov") -> dict:
    return {
        "alias": alias, "provider": "seedream",
        "access_key": "ak", "secret_key": "sk",
        "capabilities": ["portrait"], "models": ["gpt_image_2"],
        "notes": "test", "created_at": "2026-05-22T00:00:00+08:00",
    }


@pytest.mark.parametrize(("url", "expected"), [
    ("http://localhost:11434", True), ("http://127.10.0.1", True),
    ("http://192.168.1.20:11434", True), ("http://10.1.2.3", True),
    ("http://172.31.255.255", True), ("http://172.32.0.1", False),
    ("http://ollama.local:11434", True), ("http://[::1]:11434", True),
    ("http://[fd00::2]", True), ("http://169.254.2.3", True),
    ("http://8.8.8.8", False), ("https://api.x.ai/v1", False), ("", False),
    ("http://localhost:invalid", False), ("http://[", False),
])
def test_local_network_urls(url, expected):
    assert keys.is_local_network_url(url) is expected


def test_provider_storage_contract(monkeypatch):
    from types import SimpleNamespace
    from character_workflow.lib.web_bridge import sites
    monkeypatch.setattr(sites, "list_sites", lambda _: [SimpleNamespace(site="fake")])
    from typing import get_args

    import json
    from character_workflow.lib import data_root

    # ADR-0050: v5.154.1 stores these providers in keys.json; all newer CLI values live separately.
    legacy = {
        "comfyui", "chatgpt", "openai", "midjourney", "nano_banana",
        "seedream", "runway", "kling", "veo", "seedance", "tokendance", "openrouter",
        "evolink", "custom", "atelier",
    }
    providers = set(get_args(keys.Provider))
    assert providers - legacy <= {provider for provider, _ in keys.SIDE_RECORDS}
    records = [keys.KeySpec(alias=p, provider=p, created_at="now",
                            web_site="fake" if p == "web_account" else None,
                            auth_source="codex-cli" if p == "chatgpt" else None)
               for p in sorted(providers)]
    keys.write_keys_db(keys.KeysDB(keys=records))
    stored = json.loads(data_root.keys_file().read_text())
    assert {row["provider"] for row in stored["keys"]} == legacy
    assert [k.alias for k in keys.read_keys_db().keys] == [k.alias for k in records]
    key = keys.KeySpec.model_validate({
        "alias": "models", "provider": "custom", "created_at": "2026-12-07",
        "models": [{"name": "image", "id": "m", "protocol": "modelscope-image"}],
    })
    assert key.models[0].protocol == "modelscope-image"


def test_custom_provider_empty_key_requires_local_address(client):
    body = {**_make_payload(), "provider": "custom", "access_key": ""}
    public = "https://public.example"
    local = "http://192.168.1.20:11434/v1"
    assert client.post("/api/keys", json={**body, "base_url": public}).status_code == 422
    assert client.post("/api/keys", json={**body, "base_url": local}).status_code == 201
    assert client.patch("/api/keys/lov", json={"access_key": ""}).status_code == 200
    assert client.patch("/api/keys/lov", json={"base_url": public}).status_code == 422
    assert keys.find_by_alias("lov").base_url == local


def test_private_proxy_bypass(monkeypatch):
    from requests.utils import should_bypass_proxies
    from character_workflow.lib.llm_protocols.transport import environment_proxy_for
    from character_workflow.lib.net_env import configure_proxy_bypass

    for name in ("no_proxy", "NO_PROXY"):
        monkeypatch.setenv(name, "example.test")
    for name in ("HTTP_PROXY", "HTTPS_PROXY"):
        monkeypatch.setenv(name, "http://proxy.invalid:8080")
    configure_proxy_bypass()
    for host in ("192.168.1.20", "127.0.0.1", "example.test"):
        assert should_bypass_proxies(f"http://{host}:11434", no_proxy=None)
        assert environment_proxy_for(f"http://{host}:11434") is None


def test_list_keys_returns_empty_initially(client):
    resp = client.get("/api/keys")
    assert resp.status_code == 200
    assert resp.json() == {"keys": [], "default_alias": None}


def test_health_report_follows_alias_through_display_name_change_and_delete(client):
    alias = "health"
    url = f"/api/keys/{alias}/health"
    report = {"ok": False, "error": "失败" * 200}
    assert client.get("/api/keys/health").json() == {}
    assert client.post(url, json=report).status_code == 404
    assert client.post("/api/keys", json=_make_payload(alias)).status_code == 201
    response = client.post(url, json=report)
    assert response.status_code == 200
    row = response.json()
    assert row == {"at": row["at"], "source": "test", "ok": False, "error": report["error"][:300]}
    assert client.patch(f"/api/keys/{alias}", json={"display_name": "新名字"}).is_success
    assert client.get("/api/keys/health").json() == {alias: row}
    ok = client.post(url, json={"ok": True, "error": None}).json()
    assert ok == {"at": ok["at"], "source": "test", "ok": True, "error": None}
    assert client.get("/api/keys/health").json() == {alias: ok}
    assert client.delete(f"/api/keys/{alias}").status_code == 204
    assert client.post(url, json=report).status_code == 404
    assert client.get("/api/keys/health").json() == {}


def test_unsupported_balance_returns_null_without_querying_cli(client, monkeypatch):
    from datetime import datetime
    from character_workflow.lib import jimeng_cli

    monkeypatch.setattr(jimeng_cli, "run", lambda *a, **kw: pytest.fail("unexpected CLI call"))
    assert client.get("/api/keys/missing/balance").status_code == 404
    assert client.post("/api/keys", json=_make_payload()).is_success
    response = client.get("/api/keys/lov/balance")
    assert response.status_code == 200
    row = response.json()
    assert datetime.fromisoformat(row["at"]).utcoffset() is not None
    assert row == {"at": row["at"], "value": None, "unit": None, "detail": None}


def test_jimeng_balance_caches_refreshes_and_expires(client, supplier, fake, monkeypatch):
    from character_workflow.lib import provider_balance

    calls = fake(**{"auth account": [
        {"data": {"availableCredits": amount, "vipLevel": "VIP"}} for amount in ("40", "0", "8")
    ]})
    now = 1000
    monkeypatch.setattr(provider_balance, "monotonic", lambda: now)
    url = f"/api/keys/{supplier.alias}/balance"
    first = client.get(url).json()
    assert first == {"value": 40, "unit": "credits", "detail": "VIP", "at": first["at"]}
    now += 299
    assert client.get(url).json() == first
    assert len(calls()) == 1
    refreshed = client.get(url, params={"refresh": 1}).json()
    assert refreshed["value"] == 0
    assert client.get(url).json() == refreshed
    now += 300
    assert client.get(url).json()["value"] == 8
    assert len(calls()) == 3


def test_jimeng_balance_timeout_keeps_health_and_returns_detail(client, supplier, fake, monkeypatch):
    from character_workflow.lib import jimeng_cli

    fake(**{"auth account": [{"sleep": 30}]})
    run = jimeng_cli.run

    def short_deadline(args, *, timeout):
        assert timeout == 8
        return run(args, timeout=0.15)

    monkeypatch.setattr(jimeng_cli, "run", short_deadline)
    response = client.get(f"/api/keys/{supplier.alias}/balance")
    assert response.status_code == 200
    row = response.json()
    assert row["value"] is None and row["unit"] is None and "超时" in row["detail"]
    assert client.get("/api/keys/health").json() == {}


def test_jimeng_balance_handles_unreadable_upstream_error(client, supplier, fake):
    fake(**{"auth account": [{"exit": 1, "payload": {
        "ok": False, "error": {"reason": "generation_vip_required", "diagnostics": 42},
    }}]})
    response = client.get(f"/api/keys/{supplier.alias}/balance")
    assert response.status_code == 200
    row = response.json()
    assert row["value"] is None and row["unit"] is None and row["detail"]


def test_provider_health_and_balance_require_management():
    from viewer_server.connection_capabilities import local_capability

    assert local_capability("GET", "/api/keys/health") == "manage"
    assert local_capability("POST", "/api/keys/lov/health") == "manage"
    assert local_capability("GET", "/api/keys/lov/balance") == "manage"


@pytest.mark.parametrize("provider", ["openai", "custom", "atelier"])
@pytest.mark.parametrize("secret", [None, "", " \t\n"])
def test_non_subscription_provider_requires_nonempty_key(client, provider, secret):
    payload = {"alias": "missing-secret", "provider": provider}
    if secret is not None:
        payload["access_key"] = secret
    response = client.post("/api/keys", json=payload)
    assert response.status_code == 422
    assert keys.find_by_alias("missing-secret") is None


def test_stored_keyless_provider_still_loads(client):
    """收紧只在写入边界：旧版允许的空密钥记录读盘不能拖垮整个 keys.json。"""
    import json
    from character_workflow.lib import data_root

    path = data_root.keys_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"keys": [{
        "alias": "local", "provider": "custom", "base_url": "http://127.0.0.1:11434/v1",
        "access_key": "", "created_at": "2026-10-01T00:00:00Z",
    }]}), encoding="utf-8")
    assert keys.find_by_alias("local").access_key == ""
    assert client.get("/api/keys").status_code == 200
    assert client.patch("/api/keys/local", json={"notes": "kept"}).status_code == 200
    assert keys.find_by_alias("local").notes == "kept"


def test_cannot_clear_existing_provider_key(client):
    assert client.post("/api/keys", json=_make_payload()).status_code == 201
    response = client.patch("/api/keys/lov", json={"access_key": "  "})
    assert response.status_code == 422
    assert keys.find_by_alias("lov").access_key == "ak"


def test_create_then_list_masks_secrets(client):
    r1 = client.post("/api/keys", json=_make_payload())
    assert r1.status_code == 201, r1.text
    # POST response must NOT echo the secret back（无 Reveal 流程）。
    post_body = r1.json()
    assert "secret_revealed" not in post_body
    assert post_body["alias"] == "lov"
    body = client.get("/api/keys").json()
    assert len(body["keys"]) == 1
    k = body["keys"][0]
    assert k["alias"] == "lov"
    assert k["access_key"] != "ak"
    assert k["secret_key"] is None
    # GET response must NEVER leak the raw secret.
    for row in body["keys"]:
        assert "secret_revealed" not in row


def test_create_custom_key_persists_base_url_without_leaking_secret(client):
    payload = _make_payload("volc")
    payload.update({
        "provider": "custom",
        "base_url": "https://ark.cn-beijing.volces.com/api/v3",
        "billing_group": "default",
        "access_key": "ark-secret",
        "secret_key": None,
    })
    r1 = client.post("/api/keys", json=payload)
    assert r1.status_code == 201, r1.text

    row = client.get("/api/keys").json()["keys"][0]
    assert row["base_url"] == "https://ark.cn-beijing.volces.com/api/v3"
    assert row["billing_group"] == "default"
    assert row["access_key"] != "ark-secret"
    assert row["secret_key"] is None


def test_create_key_persists_provider_metadata(client):
    payload = _make_payload("seedream-main")
    payload.update({
        "provider": "seedream",
        "base_url": "https://ark.cn-beijing.volces.com/api/v3",
        "access_key": "ark-secret",
        "secret_key": None,
        "homepage_url": "https://www.volcengine.com",
        "docs_url": "https://www.volcengine.com/docs",
        "api_key_url": "https://console.volcengine.com/ark",
        "modalities": ["image"],
        "notes": "",
    })

    r1 = client.post("/api/keys", json=payload)
    assert r1.status_code == 201, r1.text

    row = client.get("/api/keys").json()["keys"][0]
    assert row["homepage_url"] == "https://www.volcengine.com"
    assert row["docs_url"] == "https://www.volcengine.com/docs"
    assert row["api_key_url"] == "https://console.volcengine.com/ark"
    assert row["modalities"] == ["image"]
    assert row["notes"] == ""
    assert row["access_key"] != "ark-secret"


def test_create_custom_key_accepts_per_model_modality(client):
    """「分类 API」已删，改为模型级 modality 标注（image/video，未标注=兜底）。"""
    payload = _make_payload("zz-gpt")
    payload.update({
        "provider": "custom",
        "base_url": "https://api.aggregator.test",
        "access_key": "zz-secret",
        "secret_key": None,
        "models": [
            {"name": "GPT Image 2", "id": "gpt-image-2-all", "modality": "image"},
            {"name": "Sora 2", "id": "sora-2", "modality": "video"},
            {"name": "Nano Banana Pro", "id": "nano-banana-pro"},
        ],
        "modalities": ["image", "video"],
    })

    resp = client.post("/api/keys", json=payload)
    assert resp.status_code == 201, resp.text

    row = client.get("/api/keys").json()["keys"][0]
    assert row["provider"] == "custom"
    assert [m["modality"] for m in row["models"]] == ["image", "video", None]
    assert row["access_key"] != "zz-secret"


def test_create_key_persists_named_models(client):
    payload = _make_payload("volc")
    payload.update({
        "provider": "seedream",
        "access_key": "ark-test",
        "secret_key": None,
        "models": [
            {"name": "图片 5.0 Lite", "id": "doubao-seedream-5-0-260128"},
            {"name": "图片 4.7", "id": "doubao-seedream-4-5-251128"},
        ],
    })
    r1 = client.post("/api/keys", json=payload)
    assert r1.status_code == 201, r1.text

    row = client.get("/api/keys").json()["keys"][0]
    assert row["models"] == [
        {
            "name": "图片 5.0 Lite",
            "id": "doubao-seedream-5-0-260128",
            "modality": None,
            "protocol": None,
            "input_modalities": [],
        },
        {
            "name": "图片 4.7",
            "id": "doubao-seedream-4-5-251128",
            "modality": None,
            "protocol": None,
            "input_modalities": [],
        },
    ]


def test_create_duplicate_alias_409(client):
    client.post("/api/keys", json=_make_payload())
    r = client.post("/api/keys", json=_make_payload())
    assert r.status_code == 409


def test_create_and_patch_reject_3d_models(client):
    payload = _make_payload()
    models = [*payload["models"], {"id": "Meshy-6", "name": "Custom", "modality": "image"}]
    created = client.post("/api/keys", json={**payload, "models": models})
    assert created.status_code == 422
    assert created.json()["detail"] == "当前不支持 3D 生成"
    assert keys.find_by_alias("lov") is None

    assert client.post("/api/keys", json=payload).status_code == 201
    patched = client.patch("/api/keys/lov", json={"models": models})
    assert patched.status_code == 422
    assert patched.json()["detail"] == "当前不支持 3D 生成"
    assert [m.id for m in keys.find_by_alias("lov").models] == payload["models"]


def test_stored_3d_model_survives_unrelated_patch(client):
    assert client.post("/api/keys", json=_make_payload()).status_code == 201
    keys.patch_key("lov", {"models": [{"id": "hunyuan3d", "name": "Legacy"}]})
    assert client.patch("/api/keys/lov", json={"notes": "updated"}).status_code == 200
    [stored] = client.get("/api/keys").json()["keys"]
    assert [m["id"] for m in stored["models"]] == ["hunyuan3d"]


def test_patch_key_updates_notes(client):
    client.post("/api/keys", json=_make_payload())
    r = client.patch("/api/keys/lov", json={"notes": "updated"})
    assert r.status_code == 200
    found = next(k for k in client.get("/api/keys").json()["keys"] if k["alias"] == "lov")
    assert found["notes"] == "updated"


def test_patch_key_updates_billing_group(client):
    client.post("/api/keys", json=_make_payload())
    assert client.patch("/api/keys/lov", json={"billing_group": "绘画"}).status_code == 200
    found = client.get("/api/keys").json()["keys"][0]
    assert found["billing_group"] == "绘画"


def test_patch_key_clears_billing_group(client):
    payload = _make_payload()
    payload["billing_group"] = "default"
    client.post("/api/keys", json=payload)

    assert client.patch("/api/keys/lov", json={"billing_group": None}).status_code == 200
    found = client.get("/api/keys").json()["keys"][0]
    assert found["billing_group"] is None


def test_patch_preserves_secret_when_not_provided(client):
    client.post("/api/keys", json=_make_payload())
    client.patch("/api/keys/lov", json={"notes": "x"})
    k = keys.find_by_alias("lov")
    assert k.access_key == "ak"
    assert k.secret_key == "sk"


def test_patch_missing_alias_404(client):
    r = client.patch("/api/keys/missing", json={"notes": "x"})
    assert r.status_code == 404


def test_delete_key(client):
    client.post("/api/keys", json=_make_payload())
    r = client.delete("/api/keys/lov")
    assert r.status_code == 204
    assert client.get("/api/keys").json()["keys"] == []


def test_models_preview_attaches_video_protocol_guess(tmp_path, monkeypatch):
    """视频模型附带 protocol guess；图片模型返回 None。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())

    upstream_models = [
        {"id": "doubao-seedance-2-0"},
        {"id": "happyhorse-1.0-t2v"},
        {"id": "gpt-image-2"},
    ]

    import unittest.mock as mock

    fake_resp = mock.MagicMock()
    fake_resp.status_code = 200
    fake_resp.json.return_value = {"data": upstream_models}

    with mock.patch("requests.get", return_value=fake_resp):
        r = client.post(
            "/api/keys/models-preview",
            json={
                "provider": "tokendance",
                "base_url": "https://tokendance.space/gateway/v1",
                "access_key": "x",
            },
        )

    assert r.status_code == 200, r.text
    by_id = {m["id"]: m for m in r.json()["models"]}

    assert by_id["doubao-seedance-2-0"]["protocol"] == "seedance"
    assert by_id["happyhorse-1.0-t2v"]["protocol"] == "dashscope"
    assert by_id["gpt-image-2"]["protocol"] is None  # 上游没标协议 → 留空，caller 端兜底


def test_models_preview_reads_image_protocol_from_upstream_annotation(tmp_path, monkeypatch):
    """图片协议直接取上游标注：只声明 ark 的必须走 Ark 端点，否则网关判 503 无可用端点。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())

    upstream_models = [
        # 只有 ark 图片协议（词元跳动 seedream-5.0-pro 的真实标注）
        {"id": "seedream-5.0-pro", "supported_protocols": ["ark:image-generations"]},
        # 双协议 → 走更通用的 OpenAI 兼容入口
        {
            "id": "seedream-5.0-lite",
            "supported_protocols": ["ark:image-generations", "openai:image-generations"],
        },
        # 文本模型 → 作为 Canvas 文本生成模型返回
        {"id": "some-chat", "supported_protocols": ["openai:chat-completions"]},
    ]

    import unittest.mock as mock

    fake_resp = mock.MagicMock()
    fake_resp.status_code = 200
    fake_resp.json.return_value = {"data": upstream_models}

    with mock.patch("requests.get", return_value=fake_resp):
        r = client.post(
            "/api/keys/models-preview",
            json={
                "provider": "tokendance",
                "base_url": "https://tokendance.space/gateway/v1",
                "access_key": "x",
            },
        )

    assert r.status_code == 200, r.text
    by_id = {m["id"]: m for m in r.json()["models"]}

    assert by_id["seedream-5.0-pro"]["protocol"] == "ark"
    assert by_id["seedream-5.0-lite"]["protocol"] == "openai"
    assert by_id["some-chat"]["modality"] == "text"
    assert by_id["some-chat"]["protocol"] == "openai-chat"
    assert r.json()["excluded"] == 0


def test_reveal_returns_stored_plaintext(client):
    """/reveal 是唯一回明文的接口：返回真实密钥，且与列表里的掩码不同。"""
    payload = _make_payload("lov")
    payload["access_key"] = "ak-plaintext-secret"
    client.post("/api/keys", json=payload)

    masked = client.get("/api/keys").json()["keys"][0]["access_key"]
    assert masked != "ak-plaintext-secret"  # 列表仍掩码

    r = client.get("/api/keys/lov/reveal")
    assert r.status_code == 200
    assert r.json()["access_key"] == "ak-plaintext-secret"


def test_reveal_unknown_alias_404(client):
    r = client.get("/api/keys/does-not-exist/reveal")
    assert r.status_code == 404




# --- models-preview 的密钥外发边界 ---

def _stub_models_get(monkeypatch_ctx, seen: dict):
    import unittest.mock as mock

    fake = mock.MagicMock()
    fake.status_code = 200
    fake.json.return_value = {"data": [{"id": "m1"}]}

    def _get(url, headers=None, timeout=None):
        seen["url"] = url
        seen["auth"] = (headers or {}).get("Authorization", "")
        return fake

    return mock.patch("requests.get", side_effect=_get)


def _make_key(client, alias="td", base_url="https://tokendance.space/gateway/v1"):
    r = client.post("/api/keys", json={
        "alias": alias, "provider": "tokendance", "base_url": base_url,
        "access_key": "secret-stored-key", "capabilities": [],
    })
    assert r.status_code in (200, 201), r.text


def test_models_preview_refuses_stored_key_to_a_different_host(tmp_path, monkeypatch):
    """存储的是明文密钥：不许调用方指定把它发去哪个域名（DNS rebinding 可从本机页面触发）。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    _make_key(client)
    seen: dict = {}
    with _stub_models_get(monkeypatch, seen):
        r = client.post("/api/keys/models-preview",
                        json={"alias": "td", "base_url": "https://attacker.tld/v1"})
    assert r.status_code == 400
    assert "密钥" in r.json()["detail"]
    assert seen == {}  # 一个出站请求都没发


def test_models_preview_allows_same_host_path_change_with_stored_key(tmp_path, monkeypatch):
    """同 host 换路径是正常编辑行为，照常用存储密钥。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    _make_key(client)
    seen: dict = {}
    with _stub_models_get(monkeypatch, seen):
        r = client.post("/api/keys/models-preview",
                        json={"alias": "td", "base_url": "https://tokendance.space/gateway/v2"})
    assert r.status_code == 200, r.text
    assert seen["url"] == "https://tokendance.space/gateway/v2/models"
    assert seen["auth"] == "Bearer secret-stored-key"


def test_models_preview_allows_any_host_when_caller_brings_its_own_key(tmp_path, monkeypatch):
    """自带密钥时地址随它——泄露面止于调用方自己刚输入的密钥。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    _make_key(client)
    seen: dict = {}
    with _stub_models_get(monkeypatch, seen):
        r = client.post("/api/keys/models-preview", json={
            "alias": "td", "base_url": "https://other.example/v1", "access_key": "caller-key",
        })
    assert r.status_code == 200, r.text
    assert seen["auth"] == "Bearer caller-key"


# --- 模型列表分类：只丢明确的非视觉模型 ---

def test_classify_model_uses_protocol_annotation():
    from viewer_server.routes import _classify_model, _text_protocol
    assert _classify_model({"id": "a", "supported_protocols": ["ark:image-generations"]}) == "image"
    assert _classify_model({"id": "b", "supported_protocols": ["seedance:generations"]}) == "video"
    assert _classify_model({"id": "c", "supported_protocols": ["openai:chat-completions"]}) == "text"
    assert _classify_model({
        "id": "d", "supported_protocols": ["openai:chat-completions", "anthropic:messages"],
    }) == "text"
    # 已知可执行协议优先于同一模型的未知附加协议。
    assert _classify_model({
        "id": "e", "supported_protocols": ["openai:chat-completions", "acme:mystery-thing"],
    }) == "text"
    assert _classify_model({
        "id": "f", "supported_protocols": ["openai:responses"],
    }) == "text"
    assert _text_protocol({
        "id": "f", "supported_protocols": ["openai:responses"],
    }) == "openai-responses"


def test_classify_model_does_not_short_circuit_on_unknown_protocols():
    """旧版 `if protocols: return None` 会让协议词表不认识的网关整片判空。

    协议词汇是各厂自造的（实测同一份数据里就有 zai:layout-parsing / bocha:web-search），
    认不出来必须落到 id 关键词兜底，而不是早退。
    """
    from viewer_server.routes import _classify_model
    item = {"id": "acme-seedream-x", "supported_protocols": ["acme:brand-new-verb"]}
    assert _classify_model(item) == "image"


def test_classify_model_reads_output_modalities_before_guessing_id():
    """OpenRouter 409 个模型全都没有 supported_protocols，但都有这个权威字段。"""
    from viewer_server.routes import _classify_model
    assert _classify_model({
        "id": "openrouter/auto", "architecture": {"output_modalities": ["text", "image"]},
    }) == "image"
    assert _classify_model({
        "id": "thinkingmachines/inkling", "architecture": {"output_modalities": ["text"]},
    }) == "text"
    # 音频输出但不是明确 TTS：保守留作 unknown，不能包装成可执行语音模型。
    assert _classify_model({
        "id": "google/lyria-3-pro", "architecture": {"output_modalities": ["audio"]},
    }) == "unknown"


def test_id_keyword_match_respects_word_boundaries():
    """裸子串会把 inkling 判成 kling 视频、把 wanx（通义万相，图像）判成视频。"""
    from viewer_server.routes import _classify_model
    assert _classify_model({"id": "thinkingmachines/inkling"}) == "unknown"
    assert _classify_model({"id": "kwaivgi/kling-v3.0-std"}) == "video"
    assert _classify_model({"id": "wanx-v1"}) == "unknown"
    # seededit 是真图生图模型，image_family 早就认它，此前 _IMAGE_ID_HINTS 漏了
    assert _classify_model({"id": "doubao-seededit-3-0-i2i"}) == "image"


def test_classify_model_recognizes_doubao_conversation_without_misclassifying_media():
    from viewer_server.routes import _classify_model

    assert _classify_model({"id": "doubao-seed-1-8-251228"}) == "text"
    assert _classify_model({"id": "doubao-seed-1-6-vision-250815"}) == "text"
    assert _classify_model({"id": "doubao-embedding-text-240715"}) == "unknown"
    assert _classify_model({"id": "doubao-seed3d-2-0-260328"}) == "3d"
    assert _classify_model({"id": "doubao-future-media-260101"}) == "unknown"


def test_classify_model_keeps_only_midjourney_entry_as_image():
    """Tuzi 把 MJ 的任务动作和速度档都挂成独立 id（81 个）；只有出图入口能单独生成。"""
    from viewer_server.routes import _classify_model

    for mid in ("mj_imagine", "mj-v8.2", "midjourney", "niji-7", "niji_journey"):
        assert _classify_model({"id": mid}) == "image", mid
    for mid in ("mj_fast_imagine", "mj_relax_blend", "mj_turbo_upscale_4x", "mj_describe",
                "mj_fast_video", "mj_variation", "mj_relax_prompt_analyzer", "niji_upscale"):
        assert _classify_model({"id": mid, "supported_endpoint_types": ["midjourney-proxy"]}) \
            == "excluded", mid


@pytest.mark.parametrize("mid", ["tripo-v2", "meshy-6", "rodin", "trellis", "hunyuan3d", "xxx-3d"])
def test_classify_model_recognizes_3d_ids(mid):
    from viewer_server.routes import _classify_model
    assert _classify_model({"id": mid}) == "3d"


def test_classify_model_recognizes_relay_conversation_families():
    """Tuzi 上标注「文本」+ OpenAI 对话接口、却因 id 词表缺失落进未识别的家族。"""
    from viewer_server.routes import _classify_model

    for mid in ("grok-4.7", "kimi-k3", "glm-5.3-flash", "gemma-7b-it", "o1", "o3-mini",
                "o4-mini-2025-04-16", "MiniMax-M2.5-highspeed"):
        assert _classify_model({"id": mid}) == "text", mid
    # 同一厂商的视频模型与「o 开头但不是 o 系列」的 id 不能被带进对话。
    assert _classify_model({"id": "MiniMax-H3"}) == "video"
    assert _classify_model({"id": "omni-flash"}) == "unknown"


def _preview_with_upstream(client, rows, **payload):
    import unittest.mock as mock
    fake = mock.MagicMock()
    fake.status_code = 200
    fake.json.return_value = {"data": rows}
    with mock.patch("requests.get", return_value=fake):
        return client.post("/api/keys/models-preview", json={
            "provider": "tokendance", "base_url": "https://tokendance.space/gateway/v1",
            "access_key": "x", **payload,
        })


def test_models_preview_filters_non_visual_and_reports_counts(tmp_path, monkeypatch):
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    rows = [
        {"id": "seedream-5.0-pro", "supported_protocols": ["ark:image-generations"]},
        {"id": "seedance-2.0", "supported_protocols": ["seedance:generations"]},
        {"id": "glm-4.7", "supported_protocols": ["openai:chat-completions"]},
        {"id": "text-embed", "supported_protocols": ["openai:embeddings"]},
        {"id": "mystery-model"},
    ]
    body = _preview_with_upstream(client, rows).json()
    ids = [m["id"] for m in body["models"]]

    assert "glm-4.7" in ids and "text-embed" not in ids
    assert body["excluded"] == 1
    assert body["total"] == 5
    # unknown 留在列表里，标成 category=unknown 让画师自己确认（不是「其他垃圾」）
    assert [m["category"] for m in body["models"] if m["id"] == "mystery-model"] == ["unknown"]
    assert [m["modality"] for m in body["models"] if m["id"] == "mystery-model"] == [None]
    assert [m["protocol"] for m in body["models"] if m["id"] == "glm-4.7"] == ["openai-chat"]


def test_models_preview_include_all_is_the_escape_hatch(tmp_path, monkeypatch):
    """deny 词表判过头时，画师要能自己看到全量，不能变成死路。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    rows = [{"id": "glm-4.7", "supported_protocols": ["openai:chat-completions"]}]
    body = _preview_with_upstream(client, rows, include_all=True).json()
    assert [m["id"] for m in body["models"]] == ["glm-4.7"]
    assert body["excluded"] == 0


@pytest.mark.parametrize("include_all", [False, True])
def test_models_preview_lists_3d_models_by_id_and_pricing_tag(client, monkeypatch, include_all):
    from viewer_server import new_api_site

    rows = [
        {"id": "tripo-v2", "supported_endpoint_types": [], "supported_protocols": ["mesh:generate"]},
        {"id": "sculpt-v1", "supported_endpoint_types": []},
    ]
    site_data = {"/api/status": {}, "/api/pricing": [{"model_name": "sculpt-v1", "tags": "3d,image"}]}
    monkeypatch.setattr(new_api_site, "_get_data", lambda base, path, timeout: site_data[path])
    response = _preview_with_upstream(client, rows, provider="custom", base_url="https://relay.test/v1",
                                      include_all=include_all)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["total"] == 2
    assert body["excluded"] == 0
    assert [(m["id"], m["category"], m["modality"], m["protocol"]) for m in body["models"]] == [
        ("tripo-v2", "3d", None, "mesh:generate"), ("sculpt-v1", "3d", None, None),
    ]


def test_models_preview_dedupes_upstream_ids(tmp_path, monkeypatch):
    """聚合商常给同一模型挂多个别名条目，重复 id 会让前端 key 冲突。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    rows = [
        {"id": "seedream-5.0-pro", "supported_protocols": ["ark:image-generations"]},
        {"id": "seedream-5.0-pro", "supported_protocols": ["ark:image-generations"]},
    ]
    body = _preview_with_upstream(client, rows).json()
    assert [m["id"] for m in body["models"]] == ["seedream-5.0-pro"]
    assert body["total"] == 1


@pytest.mark.parametrize("include_all", [False, True])
def test_models_preview_fetches_complete_openrouter_catalog(tmp_path, monkeypatch, include_all):
    """全量目录同时包含纯图像、视频和 speech；不用文本目录加视频补丁。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    import unittest.mock as mock

    def fake_get(url, headers=None, timeout=None):
        resp = mock.MagicMock()
        resp.status_code = 200
        assert url == "https://openrouter.ai/api/v1/models?output_modalities=all"
        resp.json.return_value = {"data": [
            {"id": "google/veo-3.1", "architecture": {"output_modalities": ["video"]}},
            {"id": "some/image", "architecture": {"output_modalities": ["image"]}},
            {"id": "some/chat", "architecture": {"output_modalities": ["text"]}},
            {"id": "fish-audio/s2-pro", "architecture": {
                "output_modalities": ["speech"], "input_modalities": ["text", "audio"],
            }},
            {"id": "some/transcriber", "architecture": {"output_modalities": ["transcription"]}},
        ]}
        return resp

    with mock.patch("requests.get", side_effect=fake_get) as get:
        r = client.post("/api/keys/models-preview", json={
            "provider": "openrouter", "base_url": "https://openrouter.ai/api/v1",
            "access_key": "x", "include_all": include_all,
        })
    get.assert_called_once()

    body = r.json()
    by_id = {m["id"]: m for m in body["models"]}
    assert "google/veo-3.1" in by_id, "视频模型必须被合并进来"
    assert by_id["google/veo-3.1"]["modality"] == "video"
    assert by_id["google/veo-3.1"]["protocol"] == "openrouter"  # 可路由，不是留空
    assert body["total"] == 5
    assert by_id["some/image"]["modality"] == "image"
    assert by_id["some/chat"]["modality"] == "text"
    assert by_id["fish-audio/s2-pro"]["modality"] == "audio"
    assert by_id["fish-audio/s2-pro"]["protocol"] == "openai-speech"
    assert by_id["fish-audio/s2-pro"]["input_modalities"] == ["text", "audio"]
    assert body["excluded"] == (0 if include_all else 1)
    assert ("some/transcriber" in by_id) is include_all


def test_models_preview_reports_failed_complete_catalog(tmp_path, monkeypatch):
    """全量目录失败应报错，不能把不完整的默认目录伪装成成功。"""
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    client = TestClient(base_url="http://127.0.0.1", app=build_app())
    import unittest.mock as mock

    def fake_get(url, headers=None, timeout=None):
        resp = mock.MagicMock()
        assert "output_modalities=all" in url
        resp.status_code = 500
        resp.text = "boom"
        return resp

    with mock.patch("requests.get", side_effect=fake_get):
        r = client.post("/api/keys/models-preview", json={
            "provider": "openrouter", "base_url": "https://openrouter.ai/api/v1",
            "access_key": "x",
        })

    assert r.status_code == 502
    assert "boom" in r.json()["detail"]["raw"]


@pytest.mark.parametrize("base,provider,expected", [
    ("https://openrouter.ai/api/v1", "openrouter",
     "https://openrouter.ai/api/v1/models?output_modalities=all"),
    ("https://openrouter.ai/api/v1/models/", "custom",
     "https://openrouter.ai/api/v1/models?output_modalities=all"),
    ("https://openrouter.ai/api/v1?output_modalities=text&limit=10&offset=5&category=tools",
     "custom", "https://openrouter.ai/api/v1/models?category=tools&output_modalities=all"),
    ("https://proxy.example/v1", "openrouter",
     "https://proxy.example/v1/models?output_modalities=all"),
    ("https://tokendance.space/gateway/v1", "tokendance",
     "https://tokendance.space/gateway/v1/models"),
    ("https://openrouter.ai.example/v1?limit=10", "custom",
     "https://openrouter.ai.example/v1/models?limit=10"),
    # 只填根域名时与出图同规则补 /v1：拼成 /models 时 OpenAI-HK 回 404、Tuzi 回首页 HTML。
    ("https://api.openai-hk.com", "custom", "https://api.openai-hk.com/v1/models"),
    ("https://api.tu-zi.com/", "custom", "https://api.tu-zi.com/v1/models"),
])
def test_model_list_url(base, provider, expected):
    from viewer_server.routes import _model_list_url
    assert _model_list_url(base, provider) == expected


def test_key_enabled_round_trip_retains_management_data(client):
    assert client.post("/api/keys", json=_make_payload()).status_code == 201
    assert client.get("/api/keys").json()["keys"][0]["enabled"] is True
    for enabled in (False, True):
        response = client.patch("/api/keys/lov", json={"enabled": enabled})
        assert response.status_code == 200
        row = client.get("/api/keys").json()["keys"][0]
        assert row["enabled"] is enabled
        assert row["models"]
        assert keys.find_by_alias("lov").access_key == "ak"


@pytest.mark.parametrize("provider", ["custom", "openrouter"])
def test_provider_disk_write_errors_keep_previous_configuration(client, monkeypatch, provider):
    import errno
    from character_workflow.lib import data_root

    saved = {**_make_payload("first"), "provider": provider}
    models = [{"name": model, "id": model, "modality": "image"} for model in (
        "gemini-3.1-flash-lite-image", "gpt-image-2.5-1k", "gpt-image-2.6",
        "gpt-image-2.6-1k", "nano-banana-2-2k", "qwen-image-3.0",
    )]
    assert client.post("/api/keys", json=saved).status_code == 201
    before = data_root.keys_file().read_bytes()

    def out_of_space(*_):
        raise OSError(errno.ENOSPC, "private-path-that-must-not-be-returned")

    with monkeypatch.context() as patch:
        patch.setattr(keys, "_replace_with_retry", out_of_space)
        for response in [
            client.post("/api/keys", json={**_make_payload("second"), "provider": provider}),
            client.patch("/api/keys/first", json={"models": models}),
        ]:
            assert response.status_code == 503
            assert "磁盘空间不足" in response.json()["detail"]
            assert "private-path" not in response.text
    assert data_root.keys_file().read_bytes() == before
    assert not list(data_root.keys_file().parent.glob("keys.*.tmp"))
    assert client.patch("/api/keys/first", json={"models": models}).status_code == 200
    stored = keys.find_by_alias("first")
    assert stored.access_key == saved["access_key"]
    assert [model.id for model in stored.models] == [model["id"] for model in models]


@pytest.mark.parametrize("patch_models", [True, False])
def test_retired_model_is_read_only_until_its_provider_is_saved(client, patch_models):
    import json

    from character_workflow.lib import canvas_model_catalog, data_root, model_routes
    from character_workflow.lib.callers import dispatch

    path = data_root.keys_file()
    legacy = {"id": "gpt-image-2", "name": "旧出图", "modality": "image",
              "protocol": "declarative", "declarative_id": "hp-111111111111",
              "declared_snapshot": {"kind": "image"}}
    active = {"id": "active", "name": "可用", "modality": "image"}
    path.write_text(json.dumps({"keys": [{**_make_payload("old"), "provider": "custom",
                                          "models": [legacy, active]}]}), encoding="utf-8")

    old, current = keys.read_keys_db().keys[0].models
    assert old.retired_interface and old.protocol is None
    assert not current.retired_interface
    rows = client.get("/api/keys").json()["keys"][0]["models"]
    assert rows[0]["retired_interface"] is True
    assert {"protocol", "declarative_id", "declared_snapshot", "declared"}.isdisjoint(rows[0])
    assert "retired_interface" not in rows[1]
    assert [m["model"] for m in canvas_model_catalog.model_rows("image")] == ["active"]
    assert [r.id for r in model_routes.list_routes("image")] == ["active"]
    with pytest.raises(ValueError, match="自定义接口已移除"):
        dispatch(prompt="test", model=old.id, alias="old")
    assert client.post("/api/studio/jobs", json={
        "alias": "old", "model": old.id, "prompt": "test", "params": {},
    }).status_code == 422

    assert client.post("/api/keys", json=_make_payload("other")).is_success
    assert json.loads(path.read_text())["keys"][0]["models"][0] == legacy
    patch = {"models": rows} if patch_models else {"notes": "updated"}
    assert client.patch("/api/keys/old", json=patch).is_success
    stored = json.loads(path.read_text())["keys"][0]["models"]
    assert [model["id"] for model in stored] == ["active"]
    assert "retired_interface" not in stored[0]


def test_old_gateway_member_is_unavailable_on_disk_and_after_sync(client):
    import json

    from character_workflow.lib import data_root, model_routes
    from character_workflow.lib.callers.atelier_gateway import gateway_models

    member = {"model_id": "m", "name": "M", "alias": "source", "provider": "custom",
              "protocol": "declarative"}
    route = {"id": "legacy", "name": "旧模型", "modality": "image", "members": [member]}
    path = data_root.keys_file()
    path.write_text(json.dumps({"keys": [{**_make_payload("hub"), "provider": "atelier",
                    "models": [{"id": "legacy", "name": "旧模型", "via": [member],
                                "declared_snapshot": {"kind": "image"}}]}]}), encoding="utf-8")
    [row] = client.get("/api/keys").json()["keys"][0]["models"]
    assert row["retired_interface"] and "via" not in row
    assert not model_routes.list_routes()
    assert not gateway_models([route])


def test_models_preview_rejects_removed_catalog_parameter(client, monkeypatch):
    from viewer_server import routes

    response = client.post("/api/keys/models-preview", json={"protocol_id": "old"})
    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"] == ["body", "protocol_id"]

    monkeypatch.setattr(routes, "_fetch_model_rows", lambda *args: [
        {"id": "gpt-image-2"}, {"id": "opaque", "supported_protocols": ["declarative"]},
    ])
    normal = client.post("/api/keys/models-preview", json={
        "provider": "openai", "base_url": "https://example.invalid/v1",
    })
    assert normal.is_success
    assert [m["id"] for m in normal.json()["models"]] == ["gpt-image-2"]
    assert "discovered" not in normal.json()


def test_volcengine_billing_bind_reuse_and_unbind_never_leaks_secret(client, monkeypatch):
    from character_workflow.lib import volcengine_billing

    client.post("/api/keys", json={**_make_payload("ark"), "provider": "seedream", "secret_key": None})
    client.post("/api/keys", json={**_make_payload("oa"), "provider": "openai", "secret_key": None})

    # 非火山引擎拒绝绑定
    wrong = client.put("/api/keys/oa/volcengine-billing", json={
        "access_key_id": "AKLT1234567890", "secret_access_key": "secret-val",
    })
    assert wrong.status_code == 422

    # 校验失败不落盘
    monkeypatch.setattr(
        volcengine_billing,
        "query_balance",
        lambda ak, sk: (_ for _ in ()).throw(volcengine_billing.VolcengineBillingError("密钥无效")),
    )
    bad = client.put("/api/keys/ark/volcengine-billing", json={
        "access_key_id": "AKLTbadkey1234", "secret_access_key": "bad-secret",
    })
    assert bad.status_code == 422
    assert keys.find_by_alias("ark").billing_access_key is None

    # 校验通过后落盘，列表只回 hint 永不回明文
    monkeypatch.setattr(volcengine_billing, "query_balance", lambda ak, sk: (74.18, "cny", None))
    ok = client.put("/api/keys/ark/volcengine-billing", json={
        "access_key_id": "AKLT1234567890", "secret_access_key": "super-secret-value",
    })
    assert ok.status_code == 200
    body = ok.json()
    assert body["billing_access_key_hint"] == "AKLT…7890"
    assert body["balance"]["value"] == 74.18 and body["balance"]["unit"] == "cny"

    listed = next(row for row in client.get("/api/keys").json()["keys"] if row["alias"] == "ark")
    assert listed["billing_access_key_hint"] == "AKLT…7890"
    assert "billing_access_key" not in listed and "billing_secret_key" not in listed

    # 支持一键复用即梦超清密钥
    keys.set_jimeng_credentials(keys.JimengCredentials(
        access_key_id="AKLTjimeng9999", secret_access_key="jimeng-secret-value",
    ))
    reused = client.put("/api/keys/ark/volcengine-billing", json={"reuse_jimeng": True})
    assert reused.status_code == 200
    assert reused.json()["billing_access_key_hint"] == "AKLT…9999"

    # 解绑只清余额密钥，保留方舟 API Key
    removed = client.delete("/api/keys/ark/volcengine-billing")
    assert removed.status_code == 200
    assert removed.json()["billing_access_key_hint"] is None
    stored = keys.find_by_alias("ark")
    assert stored.access_key == "ak"
    assert stored.billing_access_key is None and stored.billing_secret_key is None
