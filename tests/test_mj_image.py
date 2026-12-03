"""Midjourney 任务代理协议 caller 契约测试（mock HTTP，不真打 API）。

契约来源是 2026-08-17 对 Tuzi MJ 分组的实测：提交回 {code, description, result}，
轮询 /mj/task/{id}/fetch 看 status，SUCCESS 后 imageUrls 是 4 张独立单图。
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from character_workflow.lib import keys as _keys
from character_workflow.lib.callers import mj_image as mj


class _FakeResp:
    def __init__(self, status_code: int, payload: dict, content: bytes = b"PNG"):
        self.status_code = status_code
        self._payload = payload
        self.text = json.dumps(payload)
        self.content = content

    @property
    def ok(self) -> bool:
        return self.status_code < 400

    def json(self):
        return self._payload

    def raise_for_status(self):
        if not self.ok:
            raise RuntimeError(f"HTTP {self.status_code}")


def _success(n: int = 4) -> dict:
    return {
        "id": "1786973745670123",
        "status": "SUCCESS",
        "progress": "100%",
        "imageUrl": "https://cdn.mj/grid.png",
        "imageUrls": [{"url": f"https://cdn.mj/out{i}.png"} for i in range(1, n + 1)],
        "properties": {"finalPrompt": "p --ar 1:1 --v 7 --stylize 100 --fast"},
    }


@pytest.fixture
def mj_key(tmp_path, monkeypatch):
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    _keys.add_key(_keys.KeySpec(
        alias="mj",
        provider="midjourney",
        base_url="https://api.tu-zi.com",
        access_key="sk-fake",
        created_at="2026-08-17T00:00:00+00:00",
    ))
    return tmp_path


def _wire(
    monkeypatch,
    *,
    submit: dict,
    submit_status: int = 200,
    fetch: dict | None = None,
    seed: dict | None = None,
    seed_status: int = 200,
    seen_get: list[str] | None = None,
    seen_download_headers: list[dict[str, str]] | None = None,
):
    """把 submit / 轮询 / 下载三条 HTTP 都接上。返回收集到的提交 body 列表。

    轮询与下载都走 requests.get —— mj_image.requests 与 video_poll.requests 是同一个模块
    对象，patch 一处即覆盖两条路径，按 URL 分流。
    """
    posted: list[dict] = []

    def fake_post(url, headers=None, json=None, timeout=None):
        posted.append({"url": url, "body": json})
        return _FakeResp(submit_status, submit)

    def fake_get(url, headers=None, timeout=None):
        if seen_get is not None:
            seen_get.append(url)
        if "/fetch" in url:
            return _FakeResp(200, fetch if fetch is not None else _success())
        if "/image-seed" in url:
            payload = seed if seed is not None else {"code": 1, "result": "636646138"}
            return _FakeResp(seed_status, payload)
        if seen_download_headers is not None:
            seen_download_headers.append(dict(headers or {}))
        return _FakeResp(200, {}, content=b"PNG")

    monkeypatch.setattr(mj.requests, "post", fake_post)
    monkeypatch.setattr(mj.requests, "get", fake_get)
    return posted


def _render(tmp_path, **kw):
    kw.setdefault("params", {})
    return mj.render(
        prompt=kw.pop("prompt", "a knight"),
        model="mj_fast_imagine",
        alias="mj",
        output_dir=tmp_path / "o",
        poll_interval=0,
        **kw,
    )


def test_submits_polls_and_downloads_four_images(mj_key, tmp_path, monkeypatch):
    posted = _wire(monkeypatch, submit={"code": 1, "description": "Submit Success", "result": "t-1"})

    out = _render(tmp_path, n=4)

    assert posted[0]["url"] == "https://api.tu-zi.com/mj/submit/imagine"
    assert len(out) == 4, "imageUrls 的 4 张单图都要落盘"
    assert all(Path(p).read_bytes() == b"PNG" for p in out)


def test_imagine_persists_task(mj_key, tmp_path, monkeypatch):
    _wire(monkeypatch, submit={"code": 1, "result": "t-1"})
    params = {}
    changes = []
    _render(tmp_path, n=4, params=params,
            on_params_changed=lambda: changes.append(dict(params)))
    assert changes[0]["mj_submit_uncertain"] is True
    assert changes[1]["mj_submission_ids"] == ["t-1"]


def test_transient_cdn_failure_on_download_is_retried(mj_key, tmp_path, monkeypatch):
    """产物下载发生在任务已成功、已计费之后：CDN 一次 502 不能把这单判死。"""
    monkeypatch.setattr(mj.time, "sleep", lambda _s: None)
    attempts: list[int] = []

    def fake_post(url, headers=None, json=None, timeout=None):
        return _FakeResp(200, {"code": 1, "description": "Submit Success", "result": "t-1"})

    def fake_get(url, headers=None, timeout=None):
        if "/fetch" in url:
            return _FakeResp(200, _success(1))
        if "/image-seed" in url:
            return _FakeResp(200, {"code": 1, "result": "1"})
        attempts.append(1)
        return _FakeResp(502, {}) if len(attempts) == 1 else _FakeResp(200, {}, content=b"PNG")

    monkeypatch.setattr(mj.requests, "post", fake_post)
    monkeypatch.setattr(mj.requests, "get", fake_get)

    out = _render(tmp_path, n=4)

    assert len(attempts) == 2, "第一次 502 要重试，而不是把已计费的成功任务判失败"
    assert Path(out[0]).read_bytes() == b"PNG"


def test_download_failure_keeps_task_id_and_source_url(mj_key, tmp_path, monkeypatch):
    """报错文案不能拼原始异常：拼了会让 job_runner 在句首扣一顶「上游过载」的错帽子。"""
    from character_workflow.lib.job_runner import _error_hint

    monkeypatch.setattr(mj.time, "sleep", lambda _s: None)

    def fake_post(url, headers=None, json=None, timeout=None):
        return _FakeResp(200, {"code": 1, "description": "Submit Success", "result": "t-1"})

    def fake_get(url, headers=None, timeout=None):
        if "/fetch" in url:
            return _FakeResp(200, _success(1))
        if "/image-seed" in url:
            return _FakeResp(200, {"code": 1, "result": "1"})
        return _FakeResp(502, {})

    monkeypatch.setattr(mj.requests, "post", fake_post)
    monkeypatch.setattr(mj.requests, "get", fake_get)

    with pytest.raises(mj.MidjourneyError) as excinfo:
        _render(tmp_path, n=4)

    message = str(excinfo.value)
    assert "task_id=t-1" in message
    assert "https://cdn.mj/out1.png" in message
    assert "已经出图" in message
    assert _error_hint(message.lower()) is None, "不该再被冠以「上游过载或排队」那句通用提示"


def test_downloads_with_browser_image_headers(mj_key, tmp_path, monkeypatch):
    """产物 CDN 有 Cloudflare 反爬；裸 requests 会 403，图片请求头是下载契约。"""
    seen_headers: list[dict[str, str]] = []
    _wire(
        monkeypatch,
        submit={"code": 1, "description": "Submit Success", "result": "t-1"},
        seen_download_headers=seen_headers,
    )

    _render(tmp_path, n=4)

    assert len(seen_headers) == 4
    assert all("Mozilla" in headers.get("User-Agent", "") for headers in seen_headers)
    assert all(headers.get("Accept", "").startswith("image/") for headers in seen_headers)


def test_grid_image_is_not_saved(mj_key, tmp_path, monkeypatch):
    """imageUrl 是 2048² 四宫格，与 4 张单图内容重复 —— 不该多落一张。"""
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    assert len(_render(tmp_path, n=4)) == 4


@pytest.mark.parametrize("code", [1, 21, 22])
def test_accepted_submit_codes(mj_key, tmp_path, monkeypatch, code):
    """1=成功 21=任务已存在 22=排队中，都算受理。"""
    _wire(monkeypatch, submit={"code": code, "description": "d", "result": "t-1"})
    assert len(_render(tmp_path, n=4)) == 4


def test_insert_failed_is_translated_not_taken_as_param_error(mj_key, tmp_path, monkeypatch):
    """insert_midjourney_task_failed 字面像参数错，实际是渠道接不下任务 —— 文案必须说清。"""
    _wire(monkeypatch, submit_status=400,
          submit={"code": 4, "description": "insert_midjourney_task_failed ", "type": "upstream_error"})

    with pytest.raises(mj.MidjourneyError) as e:
        _render(tmp_path, n=4)
    msg = str(e.value)
    assert "渠道正忙或暂时不可用" in msg
    assert "与 prompt 内容和参数无关" in msg


def test_failure_status_raises_with_task_id(mj_key, tmp_path, monkeypatch):
    """任务已提交即已计费，失败消息必须带 task_id 供人工找回。"""
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-42"},
          fetch={"status": "FAILURE", "failReason": "banned prompt"})

    with pytest.raises(mj.MidjourneyError) as e:
        _render(tmp_path, n=4)
    assert "banned prompt" in str(e.value)
    assert "t-42" in str(e.value)


def test_success_without_urls_raises_with_task_id(mj_key, tmp_path, monkeypatch):
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-9"},
          fetch={"status": "SUCCESS", "imageUrls": []})

    with pytest.raises(mj.MidjourneyError) as e:
        _render(tmp_path, n=4)
    assert "t-9" in str(e.value)


def test_flags_appended_from_structured_params(mj_key, tmp_path, monkeypatch):
    """MJ 没有 size/quality 字段，一切控制拼进 prompt 尾部。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})

    _render(tmp_path, n=4, params={
        "ratio": "16:9", "mj_version": "7", "mj_stylize": 250, "mj_chaos": 10,
        "mj_weird": 500, "mj_seed": 12345, "mj_no": "text, watermark",
        "mj_tile": True, "mj_iw": 1.5,
    })

    sent = posted[0]["body"]["prompt"]
    for fragment in ("--ar 16:9", "--v 7", "--stylize 250", "--chaos 10",
                     "--weird 500", "--seed 12345", "--no text, watermark",
                     "--iw 1.5", "--tile"):
        assert fragment in sent, f"{fragment} 没拼进 prompt：{sent}"
    assert sent.startswith("a knight"), "画师原文必须在前"


def test_version_flag_follows_bot_type(mj_key, tmp_path, monkeypatch):
    """niji 与 Midjourney 是两套版本体系：--v 7 vs --niji 6，flag 名不能混。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})

    _render(tmp_path, n=4, params={"mj_version": "7"})
    assert "--v 7" in posted[-1]["body"]["prompt"]
    assert "--niji" not in posted[-1]["body"]["prompt"]

    _render(tmp_path, n=4, params={"mj_version": "6", "bot_type": "NIJI_JOURNEY"})
    assert "--niji 6" in posted[-1]["body"]["prompt"]
    assert "--v 6" not in posted[-1]["body"]["prompt"]


def test_no_version_flag_when_unset(mj_key, tmp_path, monkeypatch):
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    _render(tmp_path, n=4, params={"bot_type": "NIJI_JOURNEY"})
    prompt = posted[0]["body"]["prompt"]
    assert "--v" not in prompt and "--niji" not in prompt


def test_absent_params_send_no_flags(mj_key, tmp_path, monkeypatch):
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    _render(tmp_path, n=4)
    assert posted[0]["body"]["prompt"] == "a knight"
    # botType / accountFilter 没给就不发 —— 不传等于走上游默认预设（实测可用）。
    assert "botType" not in posted[0]["body"]
    assert "accountFilter" not in posted[0]["body"]


def test_bot_type_and_mode_are_body_fields(mj_key, tmp_path, monkeypatch):
    """niji 与速度档走 body（botType / accountFilter.modes），不是 prompt flag。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})

    _render(tmp_path, n=4, params={"bot_type": "NIJI_JOURNEY", "mode": "RELAX"})

    body = posted[0]["body"]
    assert body["botType"] == "NIJI_JOURNEY"
    assert body["accountFilter"] == {"modes": ["RELAX"]}
    assert "--niji" not in body["prompt"]


def test_actual_count_written_back_with_warning(mj_key, tmp_path, monkeypatch):
    """skill 侧默认 n=1；不回写实际张数，job_runner 会按 n 裁掉 3 张已计费的图。"""
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {"n": 1}

    out = _render(tmp_path, n=1, params=params)

    assert len(out) == 4
    assert params["n"] == 4
    assert any("4 张" in w for w in params["warnings"])


def test_no_warning_when_count_matches(mj_key, tmp_path, monkeypatch):
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {"n": 4}
    _render(tmp_path, n=4, params=params)
    assert params["n"] == 4
    assert "warnings" not in params


def test_generated_seed_is_fetched_and_written_back(mj_key, tmp_path, monkeypatch):
    """随机 seed 不在 fetch 终态里，必须通过 image-seed 接口取回并持久化。"""
    seen_get: list[str] = []
    _wire(
        monkeypatch,
        submit={"code": 1, "description": "ok", "result": "t-1"},
        seed={"code": 1, "result": "636646138"},
        seen_get=seen_get,
    )
    params: dict = {"n": 4}

    _render(tmp_path, n=4, params=params)

    assert params["mj_seed"] == 636646138
    assert "https://api.tu-zi.com/mj/task/t-1/image-seed" in seen_get


def test_explicit_seed_does_not_call_image_seed_endpoint(mj_key, tmp_path, monkeypatch):
    """画师已经指定 seed 时，历史直接沿用该值，不额外依赖私信取种子接口。"""
    seen_get: list[str] = []
    _wire(
        monkeypatch,
        submit={"code": 1, "description": "ok", "result": "t-1"},
        seen_get=seen_get,
    )
    params: dict = {"n": 4, "mj_seed": 12345}

    _render(tmp_path, n=4, params=params)

    assert params["mj_seed"] == 12345
    assert not any("/image-seed" in url for url in seen_get)


def test_seed_lookup_failure_does_not_discard_paid_images(mj_key, tmp_path, monkeypatch):
    """取 seed 是补充元数据；接口没配置时不能让已经生成并计费的图变成 FAILED。"""
    _wire(
        monkeypatch,
        submit={"code": 1, "description": "ok", "result": "t-1"},
        seed_status=503,
        seed={"code": 4, "description": "private channel unavailable"},
    )
    params: dict = {"n": 4}

    out = _render(tmp_path, n=4, params=params)

    assert len(out) == 4
    assert "mj_seed" not in params
    # 没有改写任何参数，就不该往 warnings 里塞东西（卡片上只显示真正的静默改写）。
    assert not params.get("warnings")


def test_more_than_four_wanted_submits_twice(mj_key, tmp_path, monkeypatch):
    """一次 imagine 回 4 张，要 8 张就提交两次（ceil），不是提交 8 次。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    out = _render(tmp_path, n=8)
    assert len(posted) == 2
    assert len(out) == 8


def test_empty_prompt_rejected_before_any_request(mj_key, tmp_path, monkeypatch):
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    with pytest.raises(mj.MidjourneyError, match="非空 prompt"):
        _render(tmp_path, prompt="   ", n=4)
    assert posted == [], "prompt 都没有就别打上游"


def test_missing_task_id_raises(mj_key, tmp_path, monkeypatch):
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": ""})
    with pytest.raises(mj.MidjourneyError, match="未返回任务 ID"):
        _render(tmp_path, n=4)


def test_unknown_alias_raises(mj_key, tmp_path, monkeypatch):
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    with pytest.raises(mj.MidjourneyError, match="未找到 Key"):
        mj.render(prompt="p", model="mj_fast_imagine", alias="nope",
                  output_dir=tmp_path / "o", n=4, params={}, poll_interval=0)


def test_on_phase_reports_sent_then_downloading(mj_key, tmp_path, monkeypatch):
    """MJ 是唯一异步图片协议，出图期间前端靠 progress_phase 显示卡点。"""
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    phases: list[str] = []
    _render(tmp_path, n=4, on_phase=phases.append)
    assert phases == ["sent", "downloading"]

def test_reference_flags_go_through_oss(mj_key, tmp_path, monkeypatch):
    """sref/cref/oref 只吃公网 URL —— 本地路径必须先经 OSS 转**无签名**直链再拼 flag。

    presigned 那串 ?OSSAccessKeyId=...&Signature=... 会被 MJ 判 prompt 格式错误。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    uploaded: list[str] = []
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: uploaded.append(str(path)) or f"https://oss.example/{Path(path).name}",
    )

    # v6：sref 与 cref 可用，oref 不可用（它只在 v7）——被摘掉的那张不该白传一遍 OSS。
    _render(tmp_path, n=4, params={
        "mj_version": "6",
        "mj_sref": ["/local/style.png"], "mj_sw": 300,
        "mj_cref": ["/local/char.png"], "mj_cw": 60,
    })

    sent = posted[0]["body"]["prompt"]
    assert "--sref https://oss.example/style.png --sw 300" in sent
    assert "--cref https://oss.example/char.png --cw 60" in sent
    assert uploaded == ["/local/style.png", "/local/char.png"]


def test_sref_code_takes_precedence_without_upload(mj_key, tmp_path, monkeypatch):
    """编号式 sref 与图片式 sref 互斥：编号存在时绝不上传图片，但 sw 仍生效。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})

    def _boom(path):
        raise AssertionError(f"编号式 sref 生效时不应上传: {path}")

    monkeypatch.setattr("character_workflow.lib.oss_upload.upload_for_public_url", _boom)
    params = {
        "mj_version": "8.2",
        "mj_sref_code": "1967932137",
        "mj_sref": ["/local/style.png"],
        "mj_sw": 250,
    }
    _render(tmp_path, n=4, params=params)

    sent = posted[0]["body"]["prompt"]
    assert "--sref 1967932137 --sw 250" in sent
    assert "/local/style.png" not in sent


def test_profile_is_appended_as_structured_flag(mj_key, tmp_path, monkeypatch):
    """Profile code 由 caller 追加，原始 prompt 保持纯描述并写回真实 flags。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {"mj_version": "8.2", "mj_profile": "e6wl24r"}

    _render(tmp_path, n=4, params=params)

    assert posted[0]["body"]["prompt"] == "a knight --v 8.2 --profile e6wl24r"
    assert params["mj_flags"] == "--v 8.2 --profile e6wl24r"


@pytest.mark.parametrize("profile", ["bad profile", "--profile e6wl24r", "e6wl24r,"])
def test_profile_rejects_prompt_syntax(mj_key, tmp_path, monkeypatch, profile):
    """结构化字段只接 code/ID 本体，避免借 profile 值注入额外 prompt 参数。"""
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})

    with pytest.raises(mj.MidjourneyError, match="profile"):
        _render(tmp_path, n=4, params={"mj_profile": profile})


def test_unsupported_ref_is_not_uploaded(mj_key, tmp_path, monkeypatch):
    """版本不支持的参考图要在上传前就摘掉 —— 否则白往 OSS 传一张没人用的图。"""
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    uploaded: list[str] = []
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: uploaded.append(str(path)) or "https://oss.example/x.png",
    )
    _render(tmp_path, n=4, params={"mj_version": "8.2", "mj_oref": ["/local/omni.png"]})
    assert uploaded == []


def test_reference_urls_skip_oss(mj_key, tmp_path, monkeypatch):
    """已经是公网直链的参考图不该再上传一遍。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})

    def _boom(path):
        raise AssertionError(f"不该为 http 直链调 OSS: {path}")

    monkeypatch.setattr("character_workflow.lib.oss_upload.upload_for_public_url", _boom)

    _render(tmp_path, n=4, params={"mj_sref": ["https://cdn.example/a.png"]})
    assert "--sref https://cdn.example/a.png" in posted[0]["body"]["prompt"]


def test_multiple_reference_urls_share_one_semantic_flag(mj_key, tmp_path, monkeypatch):
    """同一语义槽的多张图要跟在同一个 flag 后，且逐张完成本地→公网转换。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: f"https://oss.example/{Path(path).name}",
    )

    _render(tmp_path, n=4, params={
        "mj_version": "8.2",
        "mj_sref": ["/local/a.png", "/local/b.png"],
        "mj_sw": 300,
    })

    sent = posted[0]["body"]["prompt"]
    assert "--sref https://oss.example/a.png https://oss.example/b.png --sw 300" in sent


def test_reference_groups_are_capped_at_four(mj_key, tmp_path, monkeypatch):
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: f"https://oss.example/{Path(path).name}",
    )
    refs = [str(tmp_path / f"{index}.png") for index in range(5)]
    for ref in refs:
        Path(ref).write_bytes(b"PNG")
    params: dict = {"mj_sref": refs, "reference_images": refs}

    _render(tmp_path, n=4, params=params)

    body = posted[0]["body"]
    assert "https://oss.example/4.png" not in body["prompt"]
    assert len(body["base64Array"]) == 4
    assert len(params["warnings"]) == 2


def test_reference_weight_omitted_when_unset(mj_key, tmp_path, monkeypatch):
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: "https://oss.example/x.png",
    )
    _render(tmp_path, n=4, params={"mj_cref": ["/local/c.png"], "mj_version": "6"})
    sent = posted[0]["body"]["prompt"]
    assert "--cref https://oss.example/x.png" in sent
    assert "--cw" not in sent


def test_mj_flags_written_back_for_card(mj_key, tmp_path, monkeypatch):
    """卡片展示的是「实际发出去的」flag 串，所以由 caller 回写而不是前端再拼一遍。"""
    _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {"n": 4, "ratio": "16:9", "mj_version": "8.2", "mj_chaos": 10}
    _render(tmp_path, n=4, params=params)
    assert params["mj_flags"] == "--v 8.2 --ar 16:9 --chaos 10"


def test_cref_dropped_on_unsupported_version_with_warning(mj_key, tmp_path, monkeypatch):
    """--cref 只在 v6 / niji 6 支持。v8.2 下带它整个任务会 FAILURE（2026-08-19 实测），
    所以提交前就摘掉，并把「忽略了这张图」回传给画师 —— 否则等于白付一次钱还不知道为什么。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: "https://oss.example/x.png",
    )
    params: dict = {"n": 4, "mj_version": "8.2", "mj_cref": ["/local/c.png"], "mj_cw": 50}

    _render(tmp_path, n=4, params=params)

    sent = posted[0]["body"]["prompt"]
    assert "--cref" not in sent
    assert "--cw" not in sent
    assert any("角色参考" in w and "v6" in w for w in params["warnings"])


def test_tile_dropped_on_niji_7_with_warning(mj_key, tmp_path, monkeypatch):
    """niji 7 / niji 8 + --tile 会让整条任务失败：提交前摘掉并回传。"""
    for version in ("7", "8"):
        posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
        params: dict = {"bot_type": "NIJI_JOURNEY", "mj_version": version, "mj_tile": True, "ratio": "1:1"}

        _render(tmp_path, n=4, params=params)

        assert "--tile" not in posted[0]["body"]["prompt"]
        assert any(f"niji {version}" in w for w in params["warnings"])


def test_niji_8_and_style_raw_flags(mj_key, tmp_path, monkeypatch):
    """niji 8 拼出 --niji 8，mj_style_raw 拼出 --style raw 并回写 mj_flags。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {
        "bot_type": "NIJI_JOURNEY",
        "mj_version": "8",
        "mj_style_raw": True,
        "ratio": "1:1",
    }

    _render(tmp_path, n=4, params=params)

    assert posted[0]["body"]["botType"] == "NIJI_JOURNEY"
    assert posted[0]["body"]["prompt"] == "a knight --niji 8 --ar 1:1 --style raw"
    assert params["mj_flags"] == "--niji 8 --ar 1:1 --style raw"


def test_hd_flag_on_niji_8(mj_key, tmp_path, monkeypatch):
    """niji 8 + mj_hd 拼出 --hd 并回写 mj_flags。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {"bot_type": "NIJI_JOURNEY", "mj_version": "8", "mj_hd": True, "ratio": "1:1"}

    _render(tmp_path, n=4, params=params)

    assert posted[0]["body"]["prompt"] == "a knight --niji 8 --ar 1:1 --hd"
    assert params["mj_flags"] == "--niji 8 --ar 1:1 --hd"
    assert not params.get("warnings")


@pytest.mark.parametrize("bot_type,version", [
    ("NIJI_JOURNEY", "7"), ("MID_JOURNEY", "8.2"), ("MID_JOURNEY", "7"),
])
def test_hd_dropped_on_untested_versions(mj_key, tmp_path, monkeypatch, bot_type, version):
    """没实测过的组合可能被上游静默换成兜底模型照样计费：摘掉 --hd 并回传提示。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {"bot_type": bot_type, "mj_version": version, "mj_hd": True, "ratio": "1:1"}

    _render(tmp_path, n=4, params=params)

    assert "--hd" not in posted[0]["body"]["prompt"]
    assert any("niji 8" in w for w in params["warnings"])


@pytest.mark.parametrize("bot_type,version", [
    ("NIJI_JOURNEY", "6"), ("NIJI_JOURNEY", "5"), ("MID_JOURNEY", "8.2"),
])
def test_tile_kept_on_verified_versions(mj_key, tmp_path, monkeypatch, bot_type, version):
    """只剔除已证伪的那一个组合，别给 tile 建版本白名单把没测过的一起关掉。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    params: dict = {"bot_type": bot_type, "mj_version": version, "mj_tile": True, "ratio": "1:1"}

    _render(tmp_path, n=4, params=params)

    assert "--tile" in posted[0]["body"]["prompt"]
    assert not params.get("warnings")


def test_only_sref_survives_on_v8(mj_key, tmp_path, monkeypatch):
    """v8.2 实测：--sref 正常出图，--cref / --oref 都让任务 FAILURE，所以只有 sref 活着。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: f"https://oss.example/{Path(path).name}",
    )
    params: dict = {
        "mj_version": "8.2", "mj_sref": ["/local/s.png"], "mj_oref": ["/local/o.png"]
    }
    _render(tmp_path, n=4, params=params)
    sent = posted[0]["body"]["prompt"]
    assert "--sref https://oss.example/s.png" in sent
    assert "--oref" not in sent
    assert any("Omni 参考" in w and "v7" in w for w in params["warnings"])


def test_oref_survives_on_v7(mj_key, tmp_path, monkeypatch):
    """--oref 在 v7 实测可用（v7 引入 Omni Reference）。"""
    posted = _wire(monkeypatch, submit={"code": 1, "description": "ok", "result": "t-1"})
    monkeypatch.setattr(
        "character_workflow.lib.oss_upload.upload_for_public_url",
        lambda path: "https://oss.example/o.png",
    )
    _render(
        tmp_path, n=4,
        params={"mj_version": "7", "mj_oref": ["/local/o.png"], "mj_ow": 200},
    )
    sent = posted[0]["body"]["prompt"]
    assert "--oref https://oss.example/o.png" in sent
    assert "--ow 200" in sent


@pytest.fixture
def v1_key(mj_key):
    _keys.patch_key("mj", {"models": [{"id": "mj_fast_imagine", "name": "MJ",
                                       "modality": "image", "protocol": mj.MIDJOURNEY_V1}]})


def _v1_wire(monkeypatch, polls, *, submit=None):
    submitted = []
    queried = []
    responses = iter(polls)
    task_url = "https://api.tu-zi.com/v1/midjourney/tasks/task_42"

    def post(url, *, headers, json, timeout):
        assert url == "https://api.tu-zi.com/v1/midjourney/generations"
        submitted.append(json)
        return submit or _FakeResp(200, {"code": 200, "data": [{"task_id": "task_42"}]})

    def get(url, *, headers, timeout):
        queried.append(url)
        if url == task_url:
            return next(responses)
        assert url.startswith("https://cdn.mj/")
        return _FakeResp(200, {})

    monkeypatch.setattr(mj.requests, "post", post)
    monkeypatch.setattr(mj.requests, "get", get)
    return submitted, queried


def test_v1_imagine_writes_four_images_and_persists_receipt(v1_key, tmp_path, monkeypatch):
    images = [f"https://cdn.mj/{i}.png" for i in range(4)]
    submitted, queried = _v1_wire(monkeypatch, [
        _FakeResp(503, {}), _FakeResp(200, {"status": "IN_PROGRESS"}),
        _FakeResp(200, {"status": "SUCCESS", "image_urls": images, "grid_image_url": "https://cdn.mj/grid",
                        "usage": {"amount": 2, "currency": "CNY"}}),
    ])
    ref = "data:image/png;base64,cG5n"
    params = {"mj_version": "7", "bot_type": "NIJI_JOURNEY", "ratio": "3:2",
              "mode": "FAST", "reference_images": [ref]}
    changes = []
    paths = _render(tmp_path, params=params, max_polls=2,
                    on_params_changed=lambda: changes.append(dict(params)))

    assert submitted == [{"prompt": "a knight --niji 7 --ar 3:2", "speed": "fast", "image_urls": [ref]}]
    assert queried == ["https://api.tu-zi.com/v1/midjourney/tasks/task_42"] * 3 + images
    assert len(set(paths)) == 4 and all(Path(p).read_bytes() == b"PNG" for p in paths)
    before, accepted, settled = changes
    assert before["mj_submit_uncertain"] and "mj_submission_ids" not in before
    assert not accepted["mj_submit_uncertain"] and accepted["mj_submission_ids"] == ["task_42"]
    assert accepted["mj_protocol"] == mj.MIDJOURNEY_V1
    assert params["mj_flags"] == "--niji 7 --ar 3:2"
    assert "actual_cost_cny" not in accepted
    assert settled["actual_cost_cny"] == params["actual_cost_cny"] == 2
    assert not {"mj_seed", "warnings", "usage"}.intersection(params)


@pytest.mark.parametrize("status,payload,message", [
    (402, {"error": {"message": "账户余额不足，请充值后再试"}}, "账户余额不足，请充值后再试"),
    (200, {"data": []}, "Midjourney 上游 HTTP 200"),
    (302, {"data": [{"task_id": "task_42"}]}, "Midjourney 上游 HTTP 302"),
])
def test_v1_submit_rejected(v1_key, tmp_path, monkeypatch, status, payload, message):
    submitted, queried = _v1_wire(monkeypatch, [], submit=_FakeResp(status, payload))
    params = {}
    with pytest.raises(mj.MidjourneyError) as error:
        _render(tmp_path, params=params)
    assert str(error.value) == message
    assert params["mj_submit_uncertain"] and "mj_submission_ids" not in params
    with pytest.raises(mj.MidjourneyUnconfirmed):
        _render(tmp_path, params=params)
    assert submitted == [{"prompt": "a knight"}] and not queried


@pytest.mark.parametrize("status,payload,message", [
    (200, {"status": "FAILURE", "fail_reason": "审核未过"}, "审核未过"),
    (200, {"status": "MODAL"}, "Midjourney 任务进入 MODAL 状态，当前不支持"),
    (200, {"status": "SUCCESS"}, "成功但未返回图片地址"),
    (404, {}, "Midjourney 上游 HTTP 404"),
])
def test_v1_poll_failure_identifies_task(v1_key, tmp_path, monkeypatch, status, payload, message):
    _v1_wire(monkeypatch, [_FakeResp(status, payload)])
    with pytest.raises(mj.MidjourneyError) as error:
        _render(tmp_path)
    assert message in str(error.value) and "task_id=task_42" in str(error.value)


@pytest.mark.parametrize("configured_v1", [True, False])
def test_v1_resume_uses_saved_protocol(mj_key, tmp_path, monkeypatch, configured_v1):
    if configured_v1:
        _keys.patch_key("mj", {"models": [{"id": "mj_fast_imagine", "name": "MJ", "protocol": mj.MIDJOURNEY_V1}]})
    grid = "https://cdn.mj/grid.png"
    submitted, queried = _v1_wire(monkeypatch, [
        _FakeResp(200, {"status": "SUCCESS", "grid_image_url": grid, "usage": {"amount": 0.3, "currency": "CNY"}}),
    ])
    params = {"mj_submission_ids": ["task_42"], "mj_protocol": mj.MIDJOURNEY_V1,
              "reference_images": ["missing-original.png"]}
    paths = _render(tmp_path, params=params)
    assert len(paths) == 1 and not submitted
    assert params["actual_cost_cny"] == 0.3
    assert queried == ["https://api.tu-zi.com/v1/midjourney/tasks/task_42", grid]


def test_legacy_task_resumes_on_proxy_after_model_switch_to_v1(v1_key, tmp_path, monkeypatch):
    queried = []
    posted = _wire(monkeypatch, submit={}, seen_get=queried)
    assert len(_render(tmp_path, params={"mj_submission_ids": ["old"]})) == 4
    assert posted == [] and queried[0] == "https://api.tu-zi.com/mj/task/old/fetch"


@pytest.mark.parametrize("message,code,hint", [
    ("账户余额不足，请充值后再试", "insufficient_balance", "供应商额度 / 余额不足"),
    ("图片或提示词未通过内容审核，已自动退款", "content_rejected", "未通过内容审核"),
    ("Banned prompt detected", "content_rejected", "内容审核"),
    ("No available upstream", "model_unavailable", "没有可用的上游渠道"),
])
def test_v1_friendly_error(message, code, hint):
    from character_workflow.lib.job_runner import _error_code, _friendly_error

    error = mj.MidjourneyError(message)
    assert _error_code(error) == code
    assert hint in _friendly_error(error) and message in _friendly_error(error)


@pytest.fixture
def mj_success():
    return json.loads((Path(__file__).parent / "fixtures/mj-task-success.json").read_text(encoding="utf-8"))


def _wire_usage(monkeypatch, images, tasks):
    """每个任务有独立的轮询与补查响应，记录请求顺序，未声明的请求直接失败。"""
    root = "https://api.tu-zi.com/v1/midjourney"
    orders = iter(tasks)
    replies = {f"{root}/tasks/{task_id}": iter(responses) for task_id, responses in tasks.items()}
    calls = []

    def post(url, **kwargs):
        assert url == f"{root}/generations"
        calls.append(url)
        return _FakeResp(200, {"data": [{"task_id": next(orders)}]})

    def get(url, **kwargs):
        calls.append(url)
        if url in images:
            return _FakeResp(200, {})
        reply = next(replies[url])
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(mj.requests, "post", post)
    monkeypatch.setattr(mj.requests, "get", get)
    return calls


def test_v1_usage_from_vendor_receipt(v1_key, mj_success, tmp_path, monkeypatch):
    images = mj_success["image_urls"]
    task_id = mj_success["id"]
    calls = _wire_usage(monkeypatch, images, {task_id: [_FakeResp(200, mj_success)]})
    params = {}
    snapshots = []
    paths = _render(tmp_path, params=params, on_params_changed=lambda: snapshots.append(dict(params)))
    assert len(set(paths)) == 4 and all(Path(path).read_bytes() == b"PNG" for path in paths)
    root = "https://api.tu-zi.com/v1/midjourney"
    assert calls == [f"{root}/generations", f"{root}/tasks/{task_id}", *images]
    assert [state.get("actual_cost_cny") for state in snapshots] == [None, None, 0.43344]
    assert params["actual_cost_cny"] == 0.43344
    assert "estimated_cost_cny" not in params


@pytest.mark.parametrize("usage,expected", [
    ({"currency": " CNY ", "amount": 0}, 0), ({"currency": "cny", "amount": 2}, 2),
    ({"currency": "￥", "amount": 0.4}, 0.4), ({"currency": "USD", "amount": 1}, None),
    ({"amount": 1}, None), ({"currency": "CNY"}, None), ({"currency": "CNY", "amount": -1}, None),
    ({"currency": "CNY", "amount": "1"}, None), ({"currency": "CNY", "amount": True}, None),
    ({"currency": "CNY", "amount": float("nan")}, None),
    ({"currency": "CNY", "amount": float("inf")}, None),
])
def test_v1_usage_currency_and_amount(v1_key, mj_success, tmp_path, monkeypatch, usage, expected):
    receipt = _FakeResp(200, {**mj_success, "usage": usage})
    images = mj_success["image_urls"]
    calls = _wire_usage(monkeypatch, images, {"one": [receipt, receipt]})
    params = {}
    assert len(_render(tmp_path, params=params)) == 4
    if expected is None:
        assert "actual_cost_cny" not in params
        assert calls[1:] == [calls[1], *images, calls[1]]
    else:
        assert params["actual_cost_cny"] == expected
        assert calls[2:] == images


@pytest.mark.parametrize("recheck", ["settled", "503", "non-json", "missing", "network", "nonterminal"])
def test_v1_rechecks_unsettled_usage_once_after_download(v1_key, mj_success, tmp_path, monkeypatch, caplog, recheck):
    images = mj_success["image_urls"]
    first = _FakeResp(200, {**mj_success, "usage": None})
    reply = _FakeResp(200, mj_success)
    if recheck == "503":
        reply = _FakeResp(503, mj_success)
    elif recheck == "non-json":
        def invalid_json():
            raise ValueError("not JSON")
        monkeypatch.setattr(reply, "json", invalid_json)
    elif recheck == "missing":
        reply = first
    elif recheck == "network":
        reply = mj.requests.Timeout()
    elif recheck == "nonterminal":
        reply = _FakeResp(200, {**mj_success, "status": "IN_PROGRESS"})
    calls = _wire_usage(monkeypatch, images, {"one": [first, reply]})
    params = {}
    with caplog.at_level("INFO", logger=mj.__name__):
        paths = _render(tmp_path, params=params)
    assert len(set(paths)) == 4
    query = "https://api.tu-zi.com/v1/midjourney/tasks/one"
    assert calls[1:] == [query, *images, query]
    messages = [r.getMessage() for r in caplog.records if r.name == mj.__name__]
    if recheck == "settled":
        assert params["actual_cost_cny"] == 0.43344 and not messages
    else:
        assert "actual_cost_cny" not in params
        assert len(messages) == 1 and "one" in messages[0] and "实际扣费" in messages[0]


@pytest.mark.parametrize("complete", [True, False])
def test_v1_batch_records_one_complete_total(v1_key, mj_success, tmp_path, monkeypatch, complete):
    images = mj_success["image_urls"]
    first = _FakeResp(200, mj_success)
    second = _FakeResp(200, {**mj_success, "usage": {"amount": 0.12345678, "currency": "￥"} if complete else None})
    calls = _wire_usage(monkeypatch, images, {"one": [first], "two": [second, second]})
    params = {}
    snapshots = []
    paths = _render(tmp_path, n=8, params=params, on_params_changed=lambda: snapshots.append(dict(params)))
    assert len(set(paths)) == 8
    assert params["mj_submission_ids"] == ["one", "two"]
    assert calls.count("https://api.tu-zi.com/v1/midjourney/tasks/two") == (1 if complete else 2)
    recorded = [s["actual_cost_cny"] for s in snapshots if "actual_cost_cny" in s]
    assert recorded == ([0.556897] if complete else [])
    assert params.get("actual_cost_cny") == (0.556897 if complete else None)


@pytest.mark.parametrize("status,payload", [
    (200, {"status": "FAILURE"}), (200, {"status": "MODAL"}), (404, {}),
])
def test_v1_unsuccessful_order_does_not_record_usage(v1_key, tmp_path, monkeypatch, status, payload):
    params = {}
    _v1_wire(monkeypatch, [_FakeResp(status, {**payload, "usage": {"amount": 0, "currency": "¥"}})])
    with pytest.raises(mj.MidjourneyError):
        _render(tmp_path, params=params)
    assert "actual_cost_cny" not in params


def test_v1_cancel_during_download_still_records_charged_cost(v1_key, mj_success, tmp_path, monkeypatch):
    # 上游 SUCCESS 时已扣费；下载期间停止不改变已花的钱。
    images = mj_success["image_urls"]
    calls = _wire_usage(monkeypatch, images, {"one": [_FakeResp(200, mj_success)]})
    params = {}
    _render(tmp_path, params=params, should_cancel=lambda: images[-1] in calls)
    assert params["actual_cost_cny"] == mj_success["usage"]["amount"]


def test_legacy_success_ignores_usage(mj_key, tmp_path, monkeypatch):
    queried = []
    _wire(monkeypatch, submit={"code": 1, "result": "old"}, seen_get=queried,
          fetch={**_success(), "usage": {"amount": 2, "currency": "CNY"}})
    params = {}
    assert len(_render(tmp_path, params=params)) == 4
    assert "actual_cost_cny" not in params
    assert queried.count("https://api.tu-zi.com/mj/task/old/fetch") == 1
