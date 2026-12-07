from character_workflow.lib import keys
from character_workflow.lib.callers import dispatch_video, volcengine_video


def test_official_ark_preset_routes_seedance(monkeypatch, tmp_path):
    model = 'doubao-seedance-2-0-260128'
    keys.add_key(keys.KeySpec(alias='ark-video', provider='seedream', access_key='test',
                              base_url='https://ark.cn-beijing.volces.com/api/v3', created_at='2026-12-07',
                              models=[keys.ModelSpec(id=model, name='Seedance 2.0', modality='video',
                                                     protocol='seedance')]))
    received = []
    def render(**kw):
        received.append(kw)
        return ['result.mp4']
    monkeypatch.setattr(volcengine_video, 'render_video', render)
    assert dispatch_video(prompt='sea', model=model, alias='ark-video', output_dir=tmp_path) == ['result.mp4']
    assert received[0]['model'] == model and received[0]['alias'] == 'ark-video'


def _speech_key(model='seed-tts-2.0'):
    keys.add_key(keys.KeySpec(alias='doubao', provider='custom', base_url='https://openspeech.bytedance.com',
                              access_key='test-only', created_at='2026-12-07',
                              models=[keys.ModelSpec(id=model, name='语音', modality='audio', protocol='ark-tts')]))


def test_official_speech_stream_and_auth(monkeypatch, tmp_path):
    from character_workflow.lib.callers import ark_speech, dispatch_audio
    from tests.test_audio_speech import _Stream, _frame
    _speech_key()
    sent = []
    def post(url, **kwargs):
        sent.append((url, kwargs))
        return _Stream([_frame({'code': 0, 'data': 'SUQz'}), _frame({'code': 0, 'data': 'dGFpbA=='}),
                        _frame({'code': 20000000, 'usage': {'text_words': 2}})])
    monkeypatch.setattr(ark_speech.requests, 'post', post)
    params = {}
    paths = dispatch_audio(prompt='你好', model='seed-tts-2.0', alias='doubao', params=params, output_dir=tmp_path)
    [(url, request)] = sent
    assert url == 'https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse'
    assert request['headers']['X-Api-Key'] == 'test-only' and 'Authorization' not in request['headers']
    assert request['headers']['X-Api-Resource-Id'] == 'seed-tts-2.0'
    assert request['allow_redirects'] is False and request['json']['user']['uid']
    assert request['json']['req_params']['speaker'] == 'zh_female_vv_uranus_bigtts'
    assert (tmp_path / 'speech.mp3').read_bytes() == b'ID3tail' and paths
    assert params['billed_characters'] == 2 and 'actual_cost_cny' not in params


def test_wrong_voice_and_unknown_result_do_not_submit_again(monkeypatch, tmp_path):
    import pytest
    import requests
    from character_workflow.lib.callers import ark_speech
    from character_workflow.lib.callers.task_submission import SubmissionUnconfirmed
    _speech_key()
    calls = []
    def timeout(url, **kwargs):
        calls.append(url)
        raise requests.ReadTimeout()
    monkeypatch.setattr(ark_speech.requests, 'post', timeout)
    request = dict(prompt='你好', alias='doubao', model='seed-tts-2.0', output_dir=tmp_path)
    with pytest.raises(ark_speech.ArkSpeechError, match='音色.*不匹配'):
        ark_speech.render(**request, params={'voice': 'zh_female_cancan_mars_bigtts'})
    with pytest.raises(SubmissionUnconfirmed):
        ark_speech.render(**request)
    assert len(calls) == 1


def test_official_voice_errors_reach_job_record(monkeypatch):
    import pytest
    from character_workflow.lib import jobs, job_runner
    from character_workflow.lib.callers import ark_speech
    from character_workflow.lib.schemas import JobKind, JobStatus
    from tests.test_audio_speech import _Stream, _frame
    _speech_key('seed-tts-1.0')
    for code, message in [(40402003, '朗读文本过长'), (45000000, '音色未获授权或并发已达上限')]:
        def post(*args, **kwargs):
            assert kwargs['json']['req_params']['speaker'] == 'zh_female_cancan_mars_bigtts'
            return _Stream([_frame({'code': code})])
        monkeypatch.setattr(ark_speech.requests, 'post', post)
        job = jobs.write_job(job_id=f'speech-{code}', character_id='doubao', model='seed-tts-1.0',
                             prompt='你好', alias='doubao', kind=JobKind.AUDIO, params={}, status=JobStatus.PENDING)
        with pytest.raises(job_runner.JobRunnerError):
            job_runner.run_job(job.job_id)
        assert message in jobs.read_job(job.job_id).error
