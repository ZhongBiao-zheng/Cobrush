import os
import sys
import time

import pytest

from character_workflow.lib.cli_process import run_json


def run(script, *, timeout=4, **kwargs):
    return run_json([sys.executable, "-c", script], deadline=time.monotonic() + timeout, **kwargs)


def test_json_stream_priority_and_diagnostics():
    script = """import sys
print('{"where":"stderr"}', file=sys.stderr)
print('{"where":"stdout"}')
"""
    result = run(script)
    assert result.exit_code == 0 and result.payload == {"where": "stdout"} and result.lines == []
    assert "stderr" in result.stderr_tail
    result = run("import sys; print('{}', file=sys.stderr); sys.exit(2)", keep_stderr=False)
    assert result.payload == {} and result.stderr_tail == "" and result.exit_code == 2
    assert run("print('not JSON')").payload is None


def test_stdin_and_environment(tmp_path):
    variable = "COBRUSH_CLI_TEST_ENV"
    previous = os.environ.get(variable)
    result = run("import json, os, sys; print(json.dumps(dict(input=sys.stdin.read(), "
                 "extra=os.environ['COBRUSH_CLI_TEST_ENV'], path=os.getcwd())))",
                 cwd=tmp_path, stdin_text="一段文字", env_extra={variable: "child", "PYTHONUTF8": "1"})
    assert result.payload == {"input": "一段文字", "extra": "child", "path": str(tmp_path)}
    assert os.environ.get(variable) == previous


def test_timeout_cancel_and_missing_program(tmp_path):
    with pytest.raises(TimeoutError):
        run("import time;time.sleep(30)", timeout=.15)
    start = time.monotonic()
    with pytest.raises(RuntimeError, match="cancel"):
        run("import time;time.sleep(30)", should_cancel=lambda: time.monotonic()-start > .1,
            cancel_error=lambda: RuntimeError("cancel"))
    with pytest.raises(FileNotFoundError):
        run_json([str(tmp_path/"missing")], deadline=time.monotonic()+3)


def test_stream_callback_stops_process_and_descendants(tmp_path):
    marker = tmp_path / "child-finished"
    child = "import time,pathlib;time.sleep(1);pathlib.Path(" + repr(str(marker)) + ").touch()"
    script = ("import subprocess,sys,time\nsubprocess.Popen([sys.executable,'-c'," + repr(child) + "])\n"
              "print('not json');print('{}');import json;print(json.dumps(dict(step_type='tool')),flush=True);time.sleep(30)")
    start = time.monotonic()
    seen = []
    def inspect(event):
        seen.append(event)
        return event.get("step_type") != "tool"
    result = run(script, on_line=inspect)
    assert time.monotonic() - start < 2
    assert result.lines == seen == [{}, {"step_type": "tool"}]
    assert result.payload == {}
    time.sleep(1.1)
    assert not marker.exists()
