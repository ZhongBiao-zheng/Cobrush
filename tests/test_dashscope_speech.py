import pytest

from character_workflow.lib import outbound_guard
from character_workflow.lib.callers import dispatch_audio
from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
from tests.fake_http_vendor import FakeVendor
from tests.test_dashscope_image import configure

ENDPOINT = "/api/v1/services/audio/tts/SpeechSynthesizer"


@pytest.mark.parametrize(("model", "voice"), [
    ("qwen-audio-3.1-tts-flash", None), ("qwen-audio-3.1-tts-plus", "longanlingxin_v3.1"),
    ("cosyvoice-v3.5-flash", "cosyvoice-test-voice"), ("cosyvoice-v3.5-plus", "cosyvoice-test-voice"),
])
def test_speech_request_and_audio_download(tmp_path, monkeypatch, model, voice):
    urls = []
    def fetch(url, *, max_bytes):
        urls.append(url)
        return b"ID3fixture"
    monkeypatch.setattr(outbound_guard, "fetch", fetch)
    with FakeVendor() as vendor:
        configure(vendor.url, model, "audio", "dashscope-tts")
        vendor.on("POST", ENDPOINT, {"output": {"audio": {"url": "https://cdn.example/audio.wav"}}})
        result = dispatch_audio(prompt="你好", alias="百炼", model=model, output_dir=tmp_path,
                                params={"voice": voice, "speed": 2})
        [request] = vendor.received
        assert request.json() == {"model": model, "input": {"text": "你好", "voice": voice or "longanhuan_v3.1",
                                                            "format": "mp3", "sample_rate": 24000}}
        assert urls == ["https://cdn.example/audio.wav"] and result == [str(tmp_path / "speech.mp3")]
        assert (tmp_path / "speech.mp3").read_bytes() == b"ID3fixture"


def test_custom_voice_required_before_submission(tmp_path):
    model = "cosyvoice-v3.5-flash"
    with FakeVendor() as vendor:
        configure(vendor.url, model, "audio", "dashscope-tts")
        for voice in (None, "longanyang", "longanhuan_v3.1"):
            with pytest.raises(ValueError, match="已创建的音色"):
                dispatch_audio(prompt="hi", model=model, alias="百炼", output_dir=tmp_path, params={"voice": voice})
        assert not vendor.received


@pytest.mark.parametrize(("status","error"), [(403, ValueError), (500, SubmissionUnconfirmed), (200, SubmissionUnconfirmed)])
def test_speech_failure_never_resubmits(tmp_path, status, error):
    model = "qwen-audio-3.1-tts-flash"
    with FakeVendor() as vendor:
        configure(vendor.url, model, "audio", "dashscope-tts")
        vendor.on("POST", ENDPOINT, (status, {}))
        with pytest.raises(error):
            dispatch_audio(prompt="hi", model=model, alias="百炼", output_dir=tmp_path)
        assert len(vendor.received) == 1
