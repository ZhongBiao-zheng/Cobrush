"""Cross-platform helpers for spawning silent background subprocesses on Windows.

On Windows 11, spawning a console-subsystem child (`powershell.exe`, `python.exe`,
`taskkill.exe`, `curl.exe`) from a windowless parent (Electron shell or detached service)
without `CREATE_NO_WINDOW` causes Windows Terminal to pop up a blank console window.

Note on Win32 `CreateProcessW`: `DETACHED_PROCESS` and `CREATE_NO_WINDOW` are mutually
exclusive (combining them causes `CREATE_NO_WINDOW` to be ignored). Detached background
daemons on Windows should therefore use `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`.
"""
from __future__ import annotations

import os
import subprocess
import sys
from typing import Any


def _is_windows() -> bool:
    return sys.platform == "win32" or os.name == "nt"


def no_window_kwargs(creationflags: int = 0) -> dict[str, Any]:
    """Return kwargs ensuring no console window is created on Windows.

    Returns `{}` on non-Windows when `creationflags` is 0 so POSIX callers do not pass
    Windows-only keyword arguments to `subprocess.run` / `subprocess.Popen`.
    """
    detached = getattr(subprocess, "DETACHED_PROCESS", 0)
    if detached and (creationflags & detached):
        raise ValueError(
            "DETACHED_PROCESS conflicts with CREATE_NO_WINDOW; use detached_no_window_kwargs()"
        )
    if _is_windows():
        flags = creationflags | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        return {"creationflags": flags} if flags else {}
    return {"creationflags": creationflags} if creationflags else {}


def detached_no_window_kwargs() -> dict[str, Any]:
    """Return kwargs for a detached background child without a console window."""
    if _is_windows():
        flags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        )
        return {"creationflags": flags} if flags else {}
    return {"start_new_session": True}
