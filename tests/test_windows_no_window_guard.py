"""Guard and unit tests ensuring Windows background subprocesses never spawn console windows."""
from __future__ import annotations

import ast
from pathlib import Path
import subprocess

import pytest

from character_workflow.lib import win_subprocess

REPO = Path(__file__).resolve().parents[1]
SUBPROCESS_METHODS = {"run", "Popen", "call", "check_call", "check_output"}

# Explicit allowlist of (repo-relative path, enclosing function name) that either:
# - intentionally opens an elevated interactive window on Windows,
# - is strictly macOS-only, or
# - explicitly passes CREATE_NO_WINDOW directly.
ALLOWED_RAW_SUBPROCESS = {
    ("src/viewer_server/windows_service.py", "install_service"),
    ("src/viewer_server/routes.py", "_run_folder_applet"),
    ("src/character_workflow/lib/cli_process.py", "_stop"),
    ("src/character_workflow/lib/cli_process.py", "run_json"),
    ("src/character_workflow/lib/jimeng_cli.py", "_run_cli"),
    ("src/character_workflow/lib/web_bridge/launcher.py", "launch"),
    # `--run` forwards arbitrary CLI / MCP stdio where Windows CREATE_NO_WINDOW breaks inherited stdout;
    # internal `viewer_server.server` start/stop inside run_in_venv still applies no_window_kwargs().
    ("scripts/bootstrap.py", "run_in_venv"),
}


def _scan_files() -> list[Path]:
    files = sorted((REPO / "src").rglob("*.py"))
    files.append(REPO / "scripts" / "bootstrap.py")
    return files


def _enclosing_func_map(tree: ast.AST) -> dict[ast.AST, str]:
    parent_func: dict[ast.AST, str] = {}

    def walk(node: ast.AST, func_name: str) -> None:
        current = node.name if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else func_name
        parent_func[node] = current
        for child in ast.iter_child_nodes(node):
            walk(child, current)

    walk(tree, "<module>")
    return parent_func


def _has_no_window_guard(call: ast.Call) -> bool:
    for kw in call.keywords:
        if kw.arg is None:
            text = ast.unparse(kw.value)
            if "no_window_kwargs" in text or "detached_no_window_kwargs" in text:
                return True
        elif kw.arg == "creationflags":
            text = ast.unparse(kw.value)
            if "CREATE_NO_WINDOW" in text:
                return True
    return False


def test_no_window_kwargs_windows_and_posix(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(win_subprocess.sys, "platform", "darwin")
    monkeypatch.setattr(win_subprocess.os, "name", "posix")
    assert win_subprocess.no_window_kwargs() == {}
    assert win_subprocess.detached_no_window_kwargs() == {"start_new_session": True}

    monkeypatch.setattr(win_subprocess.sys, "platform", "win32")
    monkeypatch.setattr(win_subprocess.os, "name", "nt")
    monkeypatch.setattr(win_subprocess.subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    monkeypatch.setattr(win_subprocess.subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200, raising=False)
    monkeypatch.setattr(win_subprocess.subprocess, "DETACHED_PROCESS", 0x00000008, raising=False)

    assert win_subprocess.no_window_kwargs() == {"creationflags": 0x08000000}
    assert win_subprocess.detached_no_window_kwargs() == {"creationflags": 0x08000200}
    with pytest.raises(ValueError, match="DETACHED_PROCESS"):
        win_subprocess.no_window_kwargs(0x00000008)


def test_windows_service_status_and_pid_probe_pass_create_no_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from viewer_server import pid, windows_service

    monkeypatch.setattr(win_subprocess.sys, "platform", "win32")
    monkeypatch.setattr(win_subprocess.os, "name", "nt")
    monkeypatch.setattr(win_subprocess.subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    monkeypatch.setattr(windows_service.sys, "platform", "win32")
    monkeypatch.setattr(pid.sys, "platform", "win32")

    captured: list[dict] = []

    def fake_run(cmd, **kwargs):
        captured.append({"cmd": cmd, "kwargs": kwargs})
        return subprocess.CompletedProcess(cmd, 0, stdout='{"state":"not_installed"}', stderr="")

    monkeypatch.setattr(windows_service.subprocess, "run", fake_run)
    monkeypatch.setattr(pid.subprocess, "run", fake_run)

    status = windows_service.service_status()
    assert status["state"] == "not_installed"
    line = pid.process_command_line(4321)
    assert line is not None
    assert len(captured) == 2
    for item in captured:
        assert item["kwargs"].get("creationflags", 0) & 0x08000000


def _has_explicit_stdio(call: ast.Call) -> bool:
    """Windows CREATE_NO_WINDOW requires explicit stdio handles (capture_output or stdout/stderr)
    so windowless children do not fail with invalid standard handles on print/flush."""
    names = {kw.arg for kw in call.keywords if kw.arg is not None}
    return "capture_output" in names or "stdout" in names


def test_no_unprotected_runtime_subprocess_calls_and_no_detached_process() -> None:
    offenders: list[str] = []
    missing_stdio: list[str] = []
    detached_hits: list[str] = []

    for path in _scan_files():
        rel = path.relative_to(REPO).as_posix()
        src = path.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=rel)
        funcs = _enclosing_func_map(tree)

        if rel != "src/character_workflow/lib/win_subprocess.py":
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and node.attr == "DETACHED_PROCESS":
                    detached_hits.append(f"{rel}:{node.lineno}")

        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            if not isinstance(node.func, ast.Attribute):
                continue
            if node.func.attr not in SUBPROCESS_METHODS:
                continue
            base = ast.unparse(node.func.value)
            if "subprocess" not in base:
                continue
            func_name = funcs.get(node, "<module>")
            if (rel, func_name) in ALLOWED_RAW_SUBPROCESS:
                continue
            if not _has_no_window_guard(node):
                offenders.append(f"{rel}:{node.lineno} ({func_name}): {ast.unparse(node)}")
            elif not _has_explicit_stdio(node):
                missing_stdio.append(f"{rel}:{node.lineno} ({func_name}): {ast.unparse(node)}")

    assert not detached_hits, (
        "DETACHED_PROCESS conflicts with CREATE_NO_WINDOW on Windows; "
        f"use detached_no_window_kwargs() instead: {detached_hits}"
    )
    assert not offenders, (
        "Background subprocess calls must pass **no_window_kwargs() or **detached_no_window_kwargs() "
        "to avoid popping up Windows Terminal windows:\n" + "\n".join(offenders)
    )
    assert not missing_stdio, (
        "Subprocess calls using CREATE_NO_WINDOW must explicitly pass capture_output or stdout "
        "to avoid invalid handle crashes on Windows:\n" + "\n".join(missing_stdio)
    )
