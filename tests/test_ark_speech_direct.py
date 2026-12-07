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
