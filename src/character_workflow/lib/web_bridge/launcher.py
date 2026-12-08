"""Launch and own only dedicated browser profiles, without touching desktop sessions."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

from .client import CDPClient
from .errors import NO_BROWSER, PROFILE_IN_USE, TIMEOUT, WebBridgeError
from .transport import WebSocketTransport


def _windows_candidates(filename):
    import winreg

    for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        try:
            with winreg.OpenKey(hive, rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{filename}") as key:
                yield Path(winreg.QueryValue(key, None).strip('"'))
        except OSError:
            pass


def find_browser(override: Path | None = None) -> Path | None:
    def candidates():
        if override:
            yield override
        if sys.platform == "darwin":
            for name in ("Google Chrome", "Microsoft Edge", "Chromium"):
                for root in (Path("/Applications"), Path.home() / "Applications"):
                    yield root / f"{name}.app/Contents/MacOS/{name}"
        elif sys.platform == "win32":
            for folder, exe in (("Google/Chrome", "chrome.exe"), ("Microsoft/Edge", "msedge.exe"),
                                ("Chromium", "chrome.exe")):
                yield from _windows_candidates(exe)
                for key in ("ProgramFiles", "ProgramFiles(x86)", "LocalAppData"):
                    if root := os.getenv(key):
                        yield Path(root) / folder / "Application" / exe
        else:
            for name in ("google-chrome", "google-chrome-stable", "microsoft-edge", "chromium"):
                if located := shutil.which(name):
                    yield Path(located)
    return next((p for p in candidates() if p.is_file() and os.access(p, os.X_OK)), None)


def _check_profile(path: Path):
    if sys.platform == "darwin":
        root = Path.home() / "Library/Application Support"
        names = ("Google/Chrome", "Microsoft Edge", "Chromium")
    elif sys.platform == "win32":
        root = Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData/Local")
        names = ("Google/Chrome/User Data", "Microsoft/Edge/User Data", "Chromium/User Data")
    else:
        root = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config")
        names = ("google-chrome", "microsoft-edge", "chromium")
    if any(path.is_relative_to((root / name).resolve()) or (root / name).resolve().is_relative_to(path)
           for name in names):
        raise WebBridgeError(PROFILE_IN_USE, "profile")


def _address(port_file):
    try:
        port, route = port_file.read_text(encoding="utf-8").splitlines()
        if (0 < int(port) < 65536 and route.startswith("/devtools/browser/") and
                route[18:] and all(c.isalnum() or c in "-_" for c in route[18:])):
            return int(port), f"ws://127.0.0.1:{int(port)}{route}"
    except (OSError, ValueError, UnicodeError):
        pass
    return None


_owned = {}
_lock = threading.RLock()


@dataclass
class LaunchedBrowser:
    process: subprocess.Popen
    client: CDPClient
    profile_dir: Path

    def close(self):
        with _lock:
            if _owned.get(self.profile_dir) is not self:
                return
            try:
                if self.process.poll() is None:
                    try:
                        self.client.send("Browser.close", timeout=1)
                    except WebBridgeError:
                        pass
                    _stop(self.process, 5)
            finally:
                self.client.close()
                _owned.pop(self.profile_dir, None)


def _stop(process, grace):
    try:
        process.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        process.terminate()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def launch(browser: Path, profile_dir: Path, *, start_url: str,
           extra_args: Sequence[str] = ()) -> LaunchedBrowser:
    path = profile_dir.resolve()
    _check_profile(path)
    if start_url != "about:blank" and urlsplit(start_url).scheme not in {"http", "https"}:
        raise ValueError("浏览器起始地址无效")
    with _lock:
        previous = _owned.get(path)
        if previous:
            if previous.process.poll() is None:
                return previous
            previous.close()
        path.mkdir(parents=True, exist_ok=True)
        port_file = path / "DevToolsActivePort"
        if address := _address(port_file):
            try:
                with socket.create_connection(("127.0.0.1", address[0]), timeout=.3):
                    raise WebBridgeError(PROFILE_IN_USE, "launch")
            except OSError:
                pass
        port_file.unlink(missing_ok=True)
        args = [str(browser), f"--user-data-dir={path}", "--remote-debugging-port=0",
                "--remote-debugging-address=127.0.0.1", "--no-first-run", "--no-default-browser-check",
                *extra_args, start_url]
        try:
            proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except OSError:
            raise WebBridgeError(NO_BROWSER, "launch") from None
        try:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise WebBridgeError(PROFILE_IN_USE, "launch")
                if address := _address(port_file):
                    try:
                        transport = WebSocketTransport(address[1], open_timeout=.5)
                    except WebBridgeError:
                        pass
                    else:
                        owned = LaunchedBrowser(proc, CDPClient(transport), path)
                        _owned[path] = owned
                        return owned
                threading.Event().wait(.05)
            raise WebBridgeError(TIMEOUT, "launch")
        except BaseException:
            _stop(proc, 0)
            raise
