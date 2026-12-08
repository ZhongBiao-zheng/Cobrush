"""Execute local provider CLIs without a shell, and read JSON or JSON-line replies."""
from __future__ import annotations

import json
import os
import queue
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class CliOutcome:
    exit_code: int
    payload: dict | None
    lines: list[dict]
    stderr_tail: str


def _object(data: bytes) -> dict | None:
    try:
        value = json.loads(data.decode("utf-8", errors="replace"))
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _stop(proc):
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       creationflags=subprocess.CREATE_NO_WINDOW, check=False)
    else:
        # macOS returns EPERM when the group leader is already a zombie; the rest of the group
        # is still signalled, so treat it like an already-gone group.
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=.25)
        except (ProcessLookupError, PermissionError, subprocess.TimeoutExpired):
            pass
        # A child may keep the pipes open even after the parent exits.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    if proc.poll() is None:
        proc.kill()
    proc.wait()


def run_json(argv: list[str], *, deadline: float, should_cancel=None, cancel_error=InterruptedError,
             env_extra: dict[str, str] | None = None, cwd: Path | None = None,
             stdin_text: str | None = None, keep_stderr: bool = True, on_line=None,
             creationflags: int | None = None) -> CliOutcome:
    def remaining():
        if should_cancel and should_cancel():
            raise cancel_error()
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError("CLI 响应超时")
        return min(.1, seconds)

    remaining()
    proc = subprocess.Popen(argv, stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd,
                            env={**os.environ, **(env_extra or {})}, start_new_session=os.name != "nt",
                            creationflags=(getattr(subprocess, "CREATE_NO_WINDOW", 0)
                                           if creationflags is None else creationflags))
    lines = []
    try:
        if on_line is None:
            data = stdin_text.encode() if stdin_text is not None else None
            while True:
                try:
                    stdout, stderr = proc.communicate(input=data, timeout=remaining())
                    break
                except subprocess.TimeoutExpired:
                    data = None  # communicate resumes its pending stdin write on retry.
            payload = _object(stdout)
            if payload is None:
                payload = _object(stderr)
        else:
            events = queue.Queue()
            def read(pipe, name):
                with pipe:
                    for line in pipe:
                        events.put((name, line))
                events.put((name, None))

            def feed():
                try:
                    with proc.stdin:
                        proc.stdin.write(stdin_text.encode())
                except BrokenPipeError:
                    pass

            for pipe, name in ((proc.stdout, "stdout"), (proc.stderr, "stderr")):
                threading.Thread(target=read, args=(pipe, name), daemon=True).start()
            if stdin_text is not None:
                threading.Thread(target=feed, daemon=True).start()
            stderr = b""
            payload = None
            error_payload = None
            streams = 2
            while streams:
                try:
                    name, line = events.get(timeout=remaining())
                except queue.Empty:
                    continue
                if line is None:
                    streams -= 1
                elif name == "stderr":
                    if keep_stderr:
                        stderr = (stderr + line)[-2048:]
                    if error_payload is None:
                        error_payload = _object(line)
                elif (event := _object(line)) is not None:
                    if payload is None:
                        payload = event
                    lines.append(event)
                    if on_line(event) is False:
                        _stop(proc)
                        break
            if payload is None:
                payload = error_payload
            while proc.poll() is None:
                try:
                    proc.wait(timeout=remaining())
                except subprocess.TimeoutExpired:
                    pass
        tail = stderr[-2048:].decode("utf-8", errors="replace") if keep_stderr else ""
        return CliOutcome(proc.returncode, payload, lines, tail)
    except BaseException:
        _stop(proc)
        raise
    finally:
        if on_line is None:
            for pipe in (proc.stdin, proc.stdout, proc.stderr):
                if pipe is not None:
                    pipe.close()
