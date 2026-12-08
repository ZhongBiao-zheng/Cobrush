import json
from pathlib import Path
import sys
import time

import pytest

from character_workflow.lib import agy_cli, canvas_runs, data_root, job_runner, keys, structured_text_call
from character_workflow.lib.callers import dispatch_text
from character_workflow.lib.callers.openai_text import supports_input_modality, text_callable
from character_workflow.lib.canvas_agent_models import agent_can_use
from tests.test_canvas_text_revision import _project, _text
from viewer_server import routes


@pytest.fixture
def supplier(monkeypatch, tmp_path):
    script = Path(__file__).parent / "fakes/agy.py"
    log = tmp_path / "agy.jsonl"
    original = agy_cli.cli_process.run_json
    monkeypatch.setattr(agy_cli, "executable", lambda: str(script))
    monkeypatch.setattr(agy_cli.cli_process, "run_json", lambda argv, **kwargs: original([sys.executable, *argv], **kwargs))
    monkeypatch.setenv("AGY_FIXTURE_LOG", str(log))
    routes.create_key(routes._KeyCreatePayload(alias="local", provider="agy_cli"))
    return log


def test_settings_and_entry_points(supplier):
    assert routes.agy_status()["installed"] and not supplier.exists()
    key = keys.find_by_alias("local")
    default, = key.models
    assert default.id == "agy-default" and default.name == "Antigravity 默认"
    assert "agy_cli" not in data_root.keys_file().read_text()
    assert not agent_can_use(default) and not structured_text_call.text_models()
    assert text_callable(key.provider, default.protocol)
    assert supports_input_modality(key.provider, default.protocol, "text")
    assert not supports_input_modality(key.provider, default.protocol, "image")
    assert routes.test_agy_connection("local") == {"ok": True}
    routes.patch_key_endpoint("local", routes._KeyPatchPayload(models=[{"id": "variant", "name": "Model"}]))
    assert keys.find_by_alias("local").models[0].protocol == "agy_cli"
    usage = []
    texts = dispatch_text(prompt="仅通过输入发送", model="variant", alias="local", n=2,
                          params={"agy_effort": "max"}, on_text_usage=lambda _, value: usage.append(value))
    assert texts == ["一只纸鸟", "一只纸鸟"] and len(usage) == 2
    first, second, third = map(json.loads, supplier.read_text().splitlines())
    assert "--model" not in first["args"]
    for row in (second, third):
        args = row["args"]
        assert args[args.index("--model") + 1] == "variant"
        assert args[args.index("--effort") + 1] == "max"
        assert json.loads(args[args.index("--settings") + 1]) == {"agentMode": "default", "useG1Credits": False}
        assert "--sandbox" in args and "--disable-slash-commands" in args and "-p" not in args
        assert args[args.index("--print-timeout") + 1] == "5m" and "仅通过输入发送" not in args
        assert row["event"] == {"event": "user", "message": {"content": "仅通过输入发送"}}
        assert row["empty"] and not Path(row["cwd"]).exists()
    assert second["cwd"] != third["cwd"]


@pytest.mark.parametrize(("mode", "message"), [("error", "Available models"), ("empty", "没有返回结果"),
                                                ("auth", "请先在终端"), ("tool", "试图调用工具")])
def test_unsuccessful_stream(supplier, monkeypatch, mode, message):
    monkeypatch.setenv("AGY_FIXTURE_MODE", mode)
    start = time.monotonic()
    with pytest.raises(ValueError, match=message):
        dispatch_text(prompt="文字", alias="local", model="agy-default")
    if mode == "tool":
        assert time.monotonic() - start < 2
    assert not Path(json.loads(supplier.read_text())["cwd"]).exists()


def test_canvas_text_node_writes_text_and_usage(supplier):
    project, document = _project()
    job, _ = canvas_runs.submit_text_revision_run(project.project_id, "copy", document.revision,
        instruction="改短", selection=None, alias="local", model="agy-default")
    final = job_runner.run_job(job.job_id)
    assert final.status == "done", final.error
    assert final.params.agy_usage["total_tokens"] == 11 and final.params.actual_cost_cny == 0
    _, updated = canvas_runs.finalize_canvas_run(project.project_id, job.job_id)
    assert _text(updated) == "一只纸鸟"
