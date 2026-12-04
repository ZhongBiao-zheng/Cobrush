import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import time
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import requests

from character_workflow.lib import chatgpt_auth as auth
from character_workflow.lib.callers import chatgpt_image as caller


def jwt(**claims):
    return 'header.' + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=') + '.sig'


def login(expiry=None):
    path = auth.auth_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    value = {'auth_mode': 'chatgpt', 'keep': 'unrelated', 'tokens': {
        'access_token': jwt(exp=expiry if expiry is not None else time.time() + 3600),
        'refresh_token': 'refresh-old', 'account_id': 'account',
        'id_token': jwt(email='fixture@example.test', **{
            'https://api.openai.com/auth': {'chatgpt_plan_type': 'plus'}})}}
    path.write_text(json.dumps(value))
    return path, value


def response(status=200, value=None):
    return SimpleNamespace(status_code=status, text='upstream', json=lambda: value)


def test_status_is_read_only_and_safe(monkeypatch):
    assert auth.get_auth_status() == {'available': False, 'email': None, 'plan': None}
    path, value = login(0)
    post = Mock()
    monkeypatch.setattr(auth.requests, 'post', post)
    assert auth.get_auth_status() == {'available': True, 'email': 'fixture@example.test', 'plan': 'plus'}
    post.assert_not_called()
    assert json.loads(path.read_text()) == value
    assert 'refresh-old' not in repr(auth.get_auth_status())


def test_auth_isolates_real_home_and_refreshes_under_lock(tmp_path, monkeypatch):
    real = tmp_path / 'fake-real-home'
    (real / '.codex').mkdir(parents=True)
    protected = real / '.codex' / 'auth.json'
    protected.write_text('do not touch')
    monkeypatch.setattr(Path, 'home', lambda: real)
    path, value = login(0)
    held = []

    @contextmanager
    def lock(lock_path):
        assert str(lock_path).startswith(os.environ['GAME_ATELIER_DATA_ROOT'])
        held.append(True)
        yield
        held.pop()

    monkeypatch.setattr(auth, 'file_lock', lock)
    new_access = jwt(exp=time.time() + 4000)

    def post(url, **kwargs):
        assert held
        assert kwargs['allow_redirects'] is False
        assert url == 'https://auth.openai.com/oauth/token'
        assert kwargs['json']['refresh_token'] == 'refresh-old'
        assert kwargs['json']['scope'] == 'openid profile email'
        return response(value={'access_token': new_access, 'refresh_token': 'refresh-new'})

    monkeypatch.setattr(auth.requests, 'post', post)
    credentials = auth.get_credentials()
    assert credentials.access_token == new_access
    assert 'refresh' not in repr(credentials)
    saved = json.loads(path.read_text())
    assert saved['keep'] == value['keep']
    assert saved['tokens']['refresh_token'] == 'refresh-new'
    assert protected.read_text() == 'do not touch'
    if os.name != 'nt':
        assert path.stat().st_mode & 0o777 == 0o600


def test_refresh_rechecks_after_lock(monkeypatch):
    path, value = login(0)

    @contextmanager
    def lock(_):
        value['tokens']['access_token'] = jwt(exp=time.time() + 5000)
        path.write_text(json.dumps(value))
        yield

    monkeypatch.setattr(auth, 'file_lock', lock)
    post = Mock()
    monkeypatch.setattr(auth.requests, 'post', post)
    assert auth.get_credentials().access_token == value['tokens']['access_token']
    post.assert_not_called()


def test_refresh_does_not_overwrite_external_rotation(monkeypatch):
    path, value = login(0)

    def post(*args, **kwargs):
        value['tokens']['access_token'] = jwt(exp=time.time() + 6000)
        value['tokens']['refresh_token'] = 'cli-new'
        path.write_text(json.dumps(value))
        return response(value={'access_token': 'stale', 'refresh_token': 'stale'})

    monkeypatch.setattr(auth.requests, 'post', post)
    assert auth.get_credentials().access_token == value['tokens']['access_token']
    assert json.loads(path.read_text())['tokens']['refresh_token'] == 'cli-new'


@pytest.mark.parametrize('status', [400, 401, 403])
def test_refresh_failure_never_writes_tokens(monkeypatch, status):
    path, value = login(0)
    monkeypatch.setattr(auth.requests, 'post', lambda *a, **kw: response(status))
    with pytest.raises(auth.ChatGPTAuthError, match=auth.LOGIN_EXPIRED):
        auth.get_credentials()
    assert json.loads(path.read_text()) == value


@pytest.fixture
def image_setup(monkeypatch):
    monkeypatch.setattr(caller.keys, 'find_by_alias', lambda _: SimpleNamespace(provider='chatgpt'))
    monkeypatch.setattr(auth, 'get_credentials', lambda **_: auth.Credentials('private-token', 'account'))
    monkeypatch.setattr(caller, '_codex_version', lambda: '0.162.1')
    monkeypatch.setattr(caller.openai_image, '_write_outputs', lambda p, d: [str(d / 'v1.png')])
    monkeypatch.setattr(caller.time, 'sleep', lambda _: None)


def test_generation_headers_and_minimal_payload(tmp_path, monkeypatch, image_setup):
    post = Mock(return_value=response(value={'data': []}))
    monkeypatch.setattr(caller.requests, 'post', post)
    caller.render(prompt='fixture', model='gpt-image-2', alias='sub', output_dir=tmp_path,
                  size='auto', params={'quality': 'high', 'background': 'transparent'})
    args, kwargs = post.call_args
    assert args[0].endswith('/images/generations')
    assert kwargs['json'] == {'prompt': 'fixture', 'model': 'gpt-image-2', 'n': 1}
    assert kwargs['allow_redirects'] is False
    headers = kwargs['headers']
    assert headers['Authorization'] == 'Bearer private-token'
    assert headers['chatgpt-account-id'] == 'account'
    assert headers['originator'] == 'codex_cli_rs'
    assert headers['version'] == '0.162.1'
    assert headers['User-Agent'].startswith('codex_cli_rs/0.162.1')
    assert headers['OpenAI-Beta'] == 'responses=experimental'
    assert headers['Accept'] == 'application/json'
    assert len(headers['x-codex-imagegen-request-id']) == 36
    assert headers['x-codex-image-turn-id'] != headers['x-codex-imagegen-request-id']


def test_edit_is_json_data_urls(tmp_path, monkeypatch, image_setup):
    ref = tmp_path / 'source.png'
    ref.write_bytes(b'fixture-image')
    post = Mock(return_value=response(value={'data': []}))
    monkeypatch.setattr(caller.requests, 'post', post)
    caller.render(prompt='edit', model='gpt-image-2', alias='sub', output_dir=tmp_path,
                  params={'source_image': str(ref), 'reference_images': [str(ref)]})
    args, kwargs = post.call_args
    assert args[0].endswith('/images/edits')
    assert 'files' not in kwargs
    assert kwargs['json']['images'] == [{'image_url': 'data:image/png;base64,' +
                                         base64.b64encode(b'fixture-image').decode()}]


@pytest.mark.parametrize(('status', 'message'), [(401, auth.LOGIN_EXPIRED), (403, caller.FORBIDDEN)])
def test_generation_auth_errors(tmp_path, monkeypatch, image_setup, status, message):
    from character_workflow.lib.job_runner import _friendly_error
    from character_workflow.lib.model_routes import failover_reason
    post = Mock(return_value=response(status))
    monkeypatch.setattr(caller.requests, 'post', post)
    with pytest.raises(RuntimeError) as error:
        caller.render(prompt='x', model='gpt-image-2', alias='sub', output_dir=tmp_path)
    assert _friendly_error(error.value) == message
    assert failover_reason(error.value) == 'auth'
    assert post.call_count == (2 if status == 401 else 1)


@pytest.mark.parametrize(('status', 'count'), [(502, 3), (503, 3), (504, 3), (500, 1), (429, 1)])
def test_retry_rules(monkeypatch, image_setup, status, count):
    post = Mock(return_value=response(status))
    monkeypatch.setattr(caller.requests, 'post', post)
    with pytest.raises(RuntimeError):
        caller._post('https://example.test', {}, 30)
    assert post.call_count == count
    ids = [c.kwargs['headers']['x-codex-imagegen-request-id'] for c in post.call_args_list]
    assert len(set(ids)) == count


def test_read_timeout_never_resubmits(monkeypatch, image_setup):
    from character_workflow.lib.model_routes import failover_reason
    post = Mock(side_effect=requests.ReadTimeout('secret server details'))
    monkeypatch.setattr(caller.requests, 'post', post)
    with pytest.raises(RuntimeError, match='网络') as error:
        caller._post('https://example.test', {}, 30)
    assert 'ReadTimeout' in str(error.value)
    assert 'secret server details' not in str(error.value)
    assert post.call_count == 1
    assert failover_reason(error.value) is None


@pytest.mark.parametrize('failure', [FileNotFoundError(), subprocess.TimeoutExpired('codex', 5),
                                    subprocess.CalledProcessError(1, 'codex'), None])
def test_codex_version_falls_back_without_cli(monkeypatch, failure):
    caller._codex_version.cache_clear()
    run = Mock(side_effect=failure, return_value=SimpleNamespace(stdout='unknown'))
    monkeypatch.setattr(caller.subprocess, 'run', run)
    try:
        headers = caller._headers(auth.Credentials('fixture', 'account'))
        assert headers['version'] == caller.DEFAULT_CODEX_VERSION
        assert headers['User-Agent'].startswith(f'codex_cli_rs/{caller.DEFAULT_CODEX_VERSION}')
    finally:
        caller._codex_version.cache_clear()


def test_401_reloads_cli_rotated_token_without_refresh(monkeypatch):
    path, value = login()
    previous = value['tokens']['access_token']
    replacement = jwt(exp=time.time() + 5000)
    sent = []

    def post(url, **kwargs):
        assert url.endswith('/images/generations')
        sent.append(kwargs['headers']['Authorization'])
        if len(sent) == 1:
            value['tokens']['access_token'] = replacement
            path.write_text(json.dumps(value))
            return response(401)
        return response(value={'data': []})

    monkeypatch.setattr(caller, '_codex_version', lambda: '0.162.1')
    monkeypatch.setattr(caller.requests, 'post', post)
    assert caller._post(caller.BASE_URL + '/images/generations', {}, 30) == {'data': []}
    assert sent == [f'Bearer {previous}', f'Bearer {replacement}']
    assert json.loads(path.read_text()) == value


@pytest.mark.parametrize('second_status', [200, 401])
def test_401_refreshes_once_even_for_unexpired_token(monkeypatch, second_status):
    path, value = login()
    previous = value['tokens']['access_token']
    replacement = jwt(exp=time.time() + 5000)
    sent, refreshes = [], []

    def post(url, **kwargs):
        if url == 'https://auth.openai.com/oauth/token':
            refreshes.append(kwargs['json'])
            return response(value={'access_token': replacement, 'refresh_token': 'rotated'})
        sent.append(kwargs['headers']['Authorization'])
        return response(401 if len(sent) == 1 else second_status, value={'data': []})

    monkeypatch.setattr(caller, '_codex_version', lambda: '0.162.1')
    monkeypatch.setattr(caller.requests, 'post', post)
    if second_status == 200:
        assert caller._post(caller.BASE_URL + '/images/generations', {}, 30) == {'data': []}
    else:
        from character_workflow.lib.model_routes import failover_reason
        with pytest.raises(auth.ChatGPTAuthError, match=auth.LOGIN_EXPIRED) as error:
            caller._post(caller.BASE_URL + '/images/generations', {}, 30)
        assert failover_reason(error.value) == 'auth'
    assert len(refreshes) == 1
    assert sent == [f'Bearer {previous}', f'Bearer {replacement}']
    saved = json.loads(path.read_text())
    assert saved['tokens']['refresh_token'] == 'rotated'
    assert saved['keep'] == value['keep']


def test_rejected_token_rechecks_rotation_after_lock(monkeypatch):
    path, value = login()
    rejected = value['tokens']['access_token']

    @contextmanager
    def lock(_):
        value['tokens']['access_token'] = jwt(exp=time.time() + 5000)
        path.write_text(json.dumps(value))
        yield

    monkeypatch.setattr(auth, 'file_lock', lock)
    post = Mock()
    monkeypatch.setattr(auth.requests, 'post', post)
    assert auth.get_credentials(rejected_access_token=rejected).access_token == value['tokens']['access_token']
    post.assert_not_called()


def test_connection_probe_handles_unauthenticated():
    result = caller.test_connection()
    assert result == {
        'ok': False, 'available': False, 'email': None, 'plan': None,
        'latency_ms': None, 'error': auth.LOGIN_REQUIRED, 'detail': None,
    }


def test_connection_probe_succeeds_and_recovers_from_401(monkeypatch):
    path, value = login()
    replacement = jwt(exp=time.time() + 5000)
    calls = []

    def get(url, **kwargs):
        calls.append(kwargs['headers']['Authorization'])
        assert '/models?client_version=' in url
        return response(401 if len(calls) == 1 else 200, value={'models': []})

    def post(url, **kwargs):
        assert url == 'https://auth.openai.com/oauth/token'
        return response(value={'access_token': replacement, 'refresh_token': 'rotated'})

    monkeypatch.setattr(caller, '_codex_version', lambda: '0.166.0')
    monkeypatch.setattr(caller.requests, 'get', get)
    monkeypatch.setattr(auth.requests, 'post', post)
    result = caller.test_connection()
    assert result['ok'] is True
    assert result['available'] is True
    assert result['email'] == 'fixture@example.test'
    assert result['plan'] == 'plus'
    assert isinstance(result['latency_ms'], int) and result['latency_ms'] >= 1
    assert len(calls) == 2
    assert json.loads(path.read_text())['tokens']['refresh_token'] == 'rotated'


def test_connection_probe_redacts_network_errors(monkeypatch):
    login()
    monkeypatch.setattr(caller, '_codex_version', lambda: '0.166.0')
    monkeypatch.setattr(
        caller.requests, 'get',
        Mock(side_effect=requests.exceptions.ProxyError('http://user:secret@127.0.0.1:1082 failed')),
    )
    result = caller.test_connection()
    assert result['ok'] is False
    assert result['available'] is True
    assert '网络或代理' in result['error']
    assert result['detail'].startswith('ProxyError')
    assert 'secret' not in repr(result)
