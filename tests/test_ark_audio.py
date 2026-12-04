import base64
import json
from pathlib import Path
from unittest.mock import Mock

import pytest
import requests

from character_workflow.lib import collab_borrow
from character_workflow.lib import generation_pricing as pricing, keys, model_routes
from character_workflow.lib.callers import ark_audio, dispatch_audio

MODEL = "doubao-seed-audio-1-5-261128"
BASE = "https://ark.cn-beijing.volces.com/api/v3"
WAV = b"RIFF\x04\0\0\0WAVE"
NOW = "2026-12-04T00:00:00Z"


def response(body, status=200):
    result = requests.Response()
    result.status_code = status
    result._content = json.dumps(body).encode()
    result._content_consumed = True
    return result


def success(*types):
    items = [{"url": f"https://media.example/{index}", "type": name, "description": f"轨 {index}"}
             for index, name in enumerate(types or ("composite",), 1)]
    return response({"content": {"audios": items}, "usage": {"duration_ms": 25080, "final_duration_ms": 12345}})


@pytest.fixture
def key():
    result = keys.KeySpec(alias="ark-test", provider="seedream", access_key="test-only",
                          created_at=NOW, modalities=["audio"], models=[keys.ModelSpec(
                              name="Seed Audio", id=MODEL, modality="audio", protocol="ark-audio")])
    keys.add_key(result)
    return result


@pytest.fixture
def upstream(monkeypatch):
    post = Mock(return_value=success())
    monkeypatch.setattr(ark_audio.requests, "post", post)
    monkeypatch.setattr(ark_audio.outbound_guard, "fetch", Mock(return_value=WAV))
    monkeypatch.setattr(ark_audio.time, "sleep", lambda _delay: None)
    return post


def render(tmp_path, key, params, **kwargs):
    return dispatch_audio(model=MODEL, alias=key.alias, prompt=kwargs.pop("prompt", " 声音 "),
                          output_dir=tmp_path, params=params, **kwargs)


def test_text_payload_and_usage(tmp_path, key, upstream):
    params = {"speed": 1.25}
    changed = Mock()
    paths = render(tmp_path, key, params, on_params_changed=changed)
    upstream.assert_called_once_with(f"{BASE}/contents/generations", headers={"Authorization": "Bearer test-only"},
                                     json={"model": MODEL, "content": [{"type": "text", "text": "声音"}],
                                           "audio_config": {"sample_rate": 44100, "speech_rate": 25},
                                           "output_format": "wav", "watermark": False},
                                     timeout=(15, 900), allow_redirects=False)
    assert paths == [str(tmp_path / "audio.wav")]
    assert Path(paths[0]).read_bytes() == WAV
    assert params["billed_duration_ms"] == 25080
    assert params["actual_cost_cny"] == pytest.approx(0.418)
    changed.assert_called_once()


@pytest.mark.parametrize("sources,field,mime", [(["a.wav", "b.WAV"], "audio", "audio/wav"),
                                                 (["picture.PNG"], "image", "image/png")])
def test_reference_payload(tmp_path, key, upstream, sources, field, mime):
    for source in sources:
        (tmp_path / source).write_bytes(source.encode())
    render(tmp_path, key, {f"reference_{field}s": [str(tmp_path / source) for source in sources]})
    refs = upstream.call_args.kwargs["json"]["content"][1:]
    assert refs == [{"type": f"{field}_url", "role": f"reference_{field}", f"{field}_url": {
        "url": f"data:{mime};base64,{base64.b64encode(source.encode()).decode()}"}} for source in sources]


def test_tracks_and_rate(tmp_path, key, upstream, monkeypatch):
    upstream.return_value = success("speaker", "sfx", "../")
    fetch = Mock(return_value=b"ID3audio")
    monkeypatch.setattr(ark_audio.outbound_guard, "fetch", fetch)
    source = "data:audio/mpeg;base64,SUQz"
    params = {"audio_task": "separate", "reference_audios": [source], "speed": 2, "response_format": "mp3"}
    paths = render(tmp_path, key, params)
    body = upstream.call_args.kwargs["json"]
    assert body["audio_config"] == {"sample_rate": 44100}
    assert body["content"][1:] == [{"type": "audio_url", "role": "separate_audio", "audio_url": {"url": source}}]
    assert [Path(path).name for path in paths] == ["track-1-speaker.mp3", "track-2-sfx.mp3", "track-3-track.mp3"]
    assert [call.args[0] for call in fetch.call_args_list] == [f"https://media.example/{index}" for index in (1, 2, 3)]
    assert params["audio_tracks"] == [{"type": name, "description": f"轨 {index}"}
                                      for index, name in enumerate(("speaker", "sfx", "../"), 1)]
    assert params["actual_cost_cny"] == pytest.approx(0.35 * 25080 / 60000)


def test_url_reference_keeps_signature_and_query(tmp_path, key, upstream):
    source = "https://media.example/voice.MP3?token=example"
    render(tmp_path, key, {"reference_audios": [source]})
    assert upstream.call_args.kwargs["json"]["content"][1]["audio_url"]["url"] == source


def test_only_retry_connection_refusal(tmp_path, key, upstream):
    upstream.side_effect = [requests.ConnectionError(ConnectionRefusedError()), success()]
    assert render(tmp_path, key, {})
    assert upstream.call_count == 2


def test_download_retry_does_not_resubmit(tmp_path, key, upstream, monkeypatch):
    fetch = Mock(side_effect=[requests.ConnectionError(ConnectionRefusedError()), WAV])
    monkeypatch.setattr(ark_audio.outbound_guard, "fetch", fetch)
    assert render(tmp_path, key, {})
    assert fetch.call_count == 2
    upstream.assert_called_once()


@pytest.mark.parametrize("status,code,message", [(400, "InvalidParameter", "invalid input"),
                                                  (502, "BadGateway", "bad gateway"),
                                                  (429, "RateLimit", "quota exceeded"),
                                                  (200, "InputError", "input rejected")])
def test_upstream_errors_never_replay(tmp_path, key, upstream, status, code, message):
    upstream.return_value = response({"error": {"code": code, "message": message}}, status)
    with pytest.raises(RuntimeError, match=f"audio api {status} {code}: {message}") as caught:
        render(tmp_path, key, {})
    upstream.assert_called_once()
    assert model_routes.failover_reason(caught.value) is None


def test_read_timeout(tmp_path, key, upstream):
    upstream.side_effect = requests.ReadTimeout()
    with pytest.raises(RuntimeError, match="上游可能仍在生成并计费"):
        render(tmp_path, key, {})
    upstream.assert_called_once()


def test_reject_wrong_output_header(tmp_path, key, upstream):
    with pytest.raises(RuntimeError, match="文件头与 mp3 不符"):
        render(tmp_path, key, {"response_format": "mp3"})
    upstream.assert_called_once()


def test_no_outputs(tmp_path, key, upstream):
    upstream.return_value = response({"content": {"audios": []}})
    with pytest.raises(RuntimeError, match="audio api 没有返回音频"):
        render(tmp_path, key, {})
    upstream.assert_called_once()


@pytest.mark.parametrize("task,mb", [("generate", 15), ("separate", 90)])
def test_input_size_limit_before_post(tmp_path, key, upstream, task, mb):
    source = tmp_path / "sample.wav"
    with source.open("wb") as handle:
        handle.truncate(mb * 1024 * 1024 + 1)
    with pytest.raises(ValueError, match=f"不能超过 {mb} MB"):
        render(tmp_path, key, {"audio_task": task, "reference_audios": [str(source)]})
    upstream.assert_not_called()


@pytest.mark.parametrize("prompt,params,error", [(" \t", {}, "请输入提示词"), ("声" * 10001, {}, "10000"),
                                                ("声", {"reference_audios": ["a.flac"]}, "只接受 wav 或 mp3")])
def test_invalid_request_never_sends(tmp_path, key, upstream, prompt, params, error):
    with pytest.raises(ValueError, match=error):
        render(tmp_path, key, params, prompt=prompt)
    upstream.assert_not_called()


def test_price(key):
    model = key.models[0]
    assert pricing.audio_unit_cost_cny(key, model) == 1
    assert pricing.has_no_synced_price(key, model) is False
    assert pricing.estimate_cost_cny(kind="audio", provider="seedream", model_id=MODEL,
                                     protocol="ark-audio", text_length=5000) is None
    for provider, base, expected in [("seedream", None, 1), ("custom", BASE, 1),
                                     ("custom", None, None), ("seedream", "https://other.example", None)]:
        assert pricing.ark_audio_cost_cny(provider=provider, base_url=base, model_id=MODEL,
                                          task="generate", duration_ms=60000) == expected
    assert collab_borrow._price(key, model, "audio") == {"cost_unit": "minute", "cost_cny": None, "unit_cost_cny": 1}
