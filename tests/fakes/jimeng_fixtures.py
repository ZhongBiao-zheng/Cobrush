import json
import sys
from pathlib import Path

import pytest

from character_workflow.lib import jimeng_cli as cli


@pytest.fixture
def fake(tmp_path, monkeypatch):
    script = Path(__file__).parent / "dreamina_cli.py"
    config, log = tmp_path / "scenario.json", tmp_path / "commands.jsonl"
    monkeypatch.setenv("DREAMINA_FAKE_SCRIPT", str(config))
    monkeypatch.setenv("DREAMINA_FAKE_LOG", str(log))
    monkeypatch.setattr(cli, "_command", lambda: [sys.executable, str(script)])
    monkeypatch.setattr(cli, "executable", lambda: "fake")
    cli.invalidate()
    cli.cancel_login()

    def configure(**commands):
        config.write_text(json.dumps(commands), "utf-8")
        return lambda: [json.loads(line) for line in log.read_text("utf-8").splitlines()]
    yield configure
    cli.cancel_login()
    cli.invalidate()
