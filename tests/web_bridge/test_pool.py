from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
import sys
import threading
import time

import pytest

from character_workflow.lib.web_bridge import launcher, pool


@pytest.mark.parametrize(("platform", "filename"), [("darwin", "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
                                                     ("linux", "google-chrome"), ("win32", "msedge.exe")])
def test_discovery(monkeypatch, tmp_path, platform, filename):
    expected = tmp_path / filename
    expected.parent.mkdir(exist_ok=True, parents=True)
    expected.touch()
    expected.chmod(0o700)
    monkeypatch.setattr(launcher.sys, "platform", platform)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(launcher.Path, "is_file", lambda p: p == expected)
    monkeypatch.setattr(launcher.shutil, "which", lambda n: str(expected) if n == filename else None)
    opened = []
    def win_candidates(exe):
        opened.append(exe)
        return [expected] if exe == filename else []
    monkeypatch.setattr(launcher, "_windows_candidates", win_candidates)
    assert launcher.find_browser() == expected
    if platform == "win32":
        assert opened == ["chrome.exe", "msedge.exe"]
    assert launcher.find_browser(expected) == expected


def test_default_profile_and_live_foreign_port(monkeypatch, tmp_path):
    import socket
    monkeypatch.setattr(launcher.sys, "platform", "linux")
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    with pytest.raises(launcher.WebBridgeError, match="web_profile_in_use"):
        launcher.launch(Path(sys.executable), tmp_path / "chromium", start_url="about:blank")
    profile = tmp_path / "owned-by-someone-else"
    profile.mkdir()
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen()
        (profile / "DevToolsActivePort").write_text(f"{server.getsockname()[1]}\n/devtools/browser/foreign\n")
        with pytest.raises(launcher.WebBridgeError, match="web_profile_in_use"):
            launcher.launch(Path(sys.executable), profile, start_url="about:blank")


def test_pool_serializes_and_expires(tmp_path, monkeypatch):
    from character_workflow.lib.web_bridge import page
    made, closed = [], threading.Event()
    process = SimpleNamespace(poll=lambda: None)
    client = SimpleNamespace(send=lambda *a, **kw: {"targetInfos": [{"type":"page","url":"about:blank","targetId":"a"}]})
    def start(*args, **kwargs):
        made.append(True)
        return SimpleNamespace(process=process,client=client,close=closed.set)
    class Stub:
        def __init__(self, *a, **kw): pass
        def minimize(self): pass
        def close(self): pass
    monkeypatch.setattr(page, "PageSession", Stub)
    owned = pool.BrowserPool(interval=lambda: .1, idle_seconds=.5, launcher=start)
    kwargs = dict(browser=Path(sys.executable), profile_dir=tmp_path, start_url="about:blank", host_match=lambda _: True)
    def second():
        with owned.acquire("fake", **kwargs):
            return time.monotonic()
    with ThreadPoolExecutor(1) as executor:
        with owned.acquire("fake", **kwargs):
            wait = executor.submit(second)
            assert not wait.done()
        released = time.monotonic()
        assert wait.result(timeout=2) - released >= .08
    assert made == [True] and closed.wait(2)
    assert not owned.running("fake")
    owned.close_all()
