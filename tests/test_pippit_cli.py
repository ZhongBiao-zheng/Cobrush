import json
from pathlib import Path
import sys

import pytest

from character_workflow.lib import data_root, job_runner, jobs, keys, pippit_cli as cli
from character_workflow.lib.callers import pippit_media as media
from tests.test_jimeng_generation import body
from viewer_server import routes


@pytest.fixture
def supplier(tmp_path, monkeypatch):
    script = Path(__file__).parent / "fakes/pippit.py"
    original = cli.cli_process.run_json
    monkeypatch.setattr(cli, "executable", lambda: str(script))
    monkeypatch.setattr(cli.cli_process, "run_json", lambda args, **kw: original([sys.executable, *args], **kw))
    log = tmp_path / "argv.jsonl"
    monkeypatch.setenv("PIPPIT_FAKE_LOG", str(log))
    routes.create_key(routes._KeyCreatePayload(alias="xyq", provider="pippit_cli", access_key="synthetic-private-key"))
    assert cli.status("")["logged_in"] and cli.credit_balance("") == 25
    assert [m.id for m in routes.refresh_pippit_models("xyq")["models"]] == ["测试图片模型", "fixture-video"]
    assert routes.describe_pippit_model("xyq", "image", "测试图片模型")["ratio"][1]["label"] == "1:1"
    return log


@pytest.mark.parametrize("kind", ["image", "video"])
def test_resume_from_job_and_secret_boundary(supplier, kind, monkeypatch):
    req = body(kind)
    req.alias, req.model = "xyq", "测试图片模型" if kind == "image" else "fixture-video"
    job = routes._create_user_job(req, namespace="studio")
    with monkeypatch.context() as patch:
        def interrupted(*args):
            raise SystemExit
        patch.setattr(cli, "query", interrupted)
        with pytest.raises(SystemExit):
            job_runner.run_job(job.job_id)
    persisted = jobs.read_job(job.job_id)
    assert jobs.is_resumable_studio_job(persisted)
    assert persisted.params.provider_task_ids == ["thread", kind]
    assert persisted.params.web_thread_link.endswith("/test")
    final = job_runner.run_job(job.job_id)
    assert final.status == "done"
    assert Path(final.output_paths[0]).suffix == (".png" if kind == "image" else ".mp4")
    calls = [json.loads(line) for line in supplier.read_text().splitlines()]
    submit, = [c for c in calls if c["args"][0] == "generate-" + kind]
    assert submit["has_ak"] and not set(submit["args"]).intersection({"--effort", "--ratio", "--resolution", "--duration", "--source", "--watermark"})
    public = final.model_dump_json() + data_root.keys_file().read_text() + supplier.read_text() + str(keys.keys_for_api())
    assert "synthetic-private-key" not in public
    assert not (data_root.runtime_dir() / "pippit" / job.job_id).exists()


@pytest.mark.parametrize("state, message", [("input_required", "补充输入"), ("unknown", "连续查询"),
                                           ("outside", "下载目录"), ("bad", "参数错误"), ("failed", "failed")])
def test_cli_failures(supplier, state, message, tmp_path, monkeypatch):
    monkeypatch.setenv("PIPPIT_FAKE_STATE", state)
    with pytest.raises(ValueError, match=message):
        media.render(job_id="failed-test", alias="xyq", model="测试图片模型", prompt="测试", params={},
                     output_dir=tmp_path, poll_interval=0, max_unknown=2)


@pytest.mark.parametrize("state", ["running-once", "partial"])
def test_poll_and_partial_receipt(supplier, state, tmp_path, monkeypatch):
    monkeypatch.setenv("PIPPIT_FAKE_STATE", state)
    params = {"pippit_options": {"ratio": 0, "resolution": "2K"}}
    paths = media.render(job_id="valid-test", alias="xyq", model="测试图片模型", prompt="测试", params=params,
                         output_dir=tmp_path, poll_interval=0)
    assert len(paths) == 1 and bool(params.get("warnings")) == (state == "partial")
    call = next(json.loads(s)["args"] for s in supplier.read_text().splitlines() if '"generate-image"' in s)
    assert call[call.index("--ratio") + 1] == "0" and "--generate-image-count" in call
