"""Two isolated CLI installations and an interrupted overseas job."""
import json
import os
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException

from character_workflow.lib import data_root, jimeng_cli as cli, jimeng_edition as editions, job_runner, jobs, keys
from tests.test_jimeng_generation import body, create_job, scenario
from viewer_server import routes

pytest_plugins = ("tests.fakes.jimeng_provider",)


def test_two_accounts_and_overseas_resume(tmp_path, monkeypatch, supplier):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    domestic = tmp_path / "path"
    domestic.mkdir()
    monkeypatch.setenv("PATH", str(domestic))
    template = (Path(__file__).parent / "fakes/dreamina_cli.py").read_text("utf-8")
    paths = {}
    logs = {}
    for edition, directory in [(editions.CN, domestic), (editions.INTL, editions.INTL.install_dir)]:
        directory.mkdir(exist_ok=True, parents=True)
        binary = directory / ("dreamina-canvas.exe" if os.name == "nt" else "dreamina-canvas")
        cfg, log = directory / "steps.json", directory / "calls.jsonl"
        responses = scenario(**{
            "canvas create": [{"data": {"project": {"projectId": edition.id}}}],
            "auth login": [{"challenge": True}],
            "auth wait": [{"sleep": 10, "data": {"status": "logged_in"}}],
        })
        cfg.write_text(json.dumps(responses), "utf-8")
        program = template.replace('os.environ["DREAMINA_FAKE_SCRIPT"]', repr(str(cfg))).replace(
            'os.environ["DREAMINA_FAKE_LOG"]', repr(str(log)))
        binary.write_text(f"#!{sys.executable}\n" + program, "utf-8")
        binary.chmod(0o755)
        paths[edition], logs[edition] = binary, log
        with editions.using(edition):
            assert Path(cli.executable()).resolve() == binary.resolve()
            cli.invalidate()
    if os.name == "nt":
        monkeypatch.setattr(cli, "_command", lambda: [sys.executable, cli.executable()])
    main = data_root.config_dir() / "keys.json"
    cn = data_root.config_dir() / "jimeng-cli-provider.json"
    before = main.read_bytes(), cn.read_bytes()
    intl = supplier.model_copy(update={"alias": "overseas", "cli_edition": "intl"})
    keys.add_key(intl)
    assert before == (main.read_bytes(), cn.read_bytes())
    record = json.loads((main.parent / "dreamina-intl-cli-provider.json").read_text("utf-8"))
    assert record["provider"]["alias"] == "overseas"
    try:
        for edition in paths:
            with editions.using(edition):
                assert cli.login()["state"] == "pending"
        with editions.using(editions.CN):
            cli.cancel_login()
        with editions.using(editions.INTL):
            assert cli.login_state()["state"] == "pending"
    finally:
        for edition in paths:
            with editions.using(edition):
                cli.cancel_login()
    routes.quote_jimeng(body())
    request = body()
    request.alias = "overseas"
    job = create_job(request, routes.quote_jimeng(request))
    for edition in paths:
        assert json.loads((main.parent / edition.canvas_file).read_text())["project_id"] == edition.id
    original = cli.run
    def crash_after_submit(args, **kwargs):
        result = original(args, **kwargs)
        if args[:2] == ["node", "run"]:
            raise SystemExit
        return result
    with monkeypatch.context() as patch:
        patch.setattr(cli, "run", crash_after_submit)
        with pytest.raises(SystemExit):
            job_runner.run_job(job.job_id)
    assert jobs.is_resumable_studio_job(jobs.read_job(job.job_id))
    assert job_runner.run_job(job.job_id).status == "done"
    for edition, log in logs.items():
        calls = [json.loads(row) for row in log.read_text("utf-8").splitlines()]
        for args in calls:
            if edition == editions.INTL:
                assert args[args.index("--profile") + 1] == "cobrush-intl"
            else:
                assert "--profile" not in args
        assert sum(args[:2] == ["node", "run"] for args in calls) == int(edition == editions.INTL)
        assert any(args[:2] == ["operation", "wait"] for args in calls) == (edition == editions.INTL)
    paths[editions.INTL].unlink()
    assert cli.executable(editions.INTL) is None


def test_edition_validation():
    payload = routes._KeyCreatePayload(provider="openai", alias="invalid", cli_edition="intl")
    with pytest.raises(HTTPException) as exc:
        routes.create_key(payload)
    assert exc.value.status_code == 422
    assert keys.KeySpec(provider="jimeng_cli", alias="ok", cli_edition="future", created_at="now").cli_edition is None
