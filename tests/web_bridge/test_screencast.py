import json
import queue
from unittest.mock import Mock

from character_workflow.lib.web_bridge import screencast
from character_workflow.lib.web_bridge.client import CDPClient


class Replay:
    def __init__(self):
        self.incoming = queue.Queue()
        self.commands = []
        self.targets = {"main": {"type": "page", "targetId": "main"}}
        self.serial = 0
        self.client = CDPClient(self)
        self.closed = False

    def send(self, raw):
        cmd = json.loads(raw)
        self.commands.append(cmd)
        method = cmd["method"]
        result = {}
        if method == "Browser.getVersion":
            result = {"userAgent": "HeadlessChrome/fixture"}
        elif method == "Target.getTargets":
            result = {"targetInfos": list(self.targets.values())}
        elif method == "Target.attachToTarget":
            self.serial += 1
            result = {"sessionId": f"sid{self.serial}"}
        elif method == "Storage.getCookies":
            # No value available to inspect; one cookie belongs to another site.
            result = {"cookies": [{"name": "sessionid", "domain": ".other.test"},
                                  {"name": "sessionid", "domain": ".fixture.test"}]}
        self.incoming.put(json.dumps({"id": cmd["id"], "result": result}))

    def recv(self, timeout):
        try:
            return self.incoming.get(timeout=timeout)
        except queue.Empty:
            return None

    def close(self):
        self.closed = True

    def emit(self, method, params, sid=None):
        self.incoming.put(json.dumps({"method": method, "params": params, "sessionId": sid}))

    def frame(self, sid, token, w=1280, h=800):
        self.emit("Page.screencastFrame", {"data": "ZmFrZQ==", "sessionId": token,
                  "metadata": {"deviceWidth": w, "deviceHeight": h}}, sid)

    def args_for(self, method):
        return [c["params"] for c in self.commands if c["method"] == method]


def test_replays_frames_input_and_authorization_popup(tmp_path, monkeypatch):
    replay = Replay()
    owned = Mock(client=replay.client)
    owned.close.side_effect = replay.client.close
    launch = Mock(return_value=owned)
    monkeypatch.setattr(screencast.launcher, "launch", launch)
    frames, hosts, loads = queue.Queue(), queue.Queue(), queue.Queue()
    url = "https://fixture.test/"
    with screencast.ScreencastSession("chrome", tmp_path, url, on_frame=frames.put,
                                      on_host=hosts.put, on_load=lambda: loads.put(True)) as session:
        launch.assert_called_once_with("chrome", tmp_path, start_url="about:blank",
                                      extra_args=("--headless=new", "--window-size=1280,800",
                                                  "--force-device-scale-factor=2"))
        assert replay.args_for("Emulation.setUserAgentOverride") == [{"userAgent": "Chrome/fixture"}]
        assert replay.args_for("Emulation.setDeviceMetricsOverride") == [
            {"width": 1280, "height": 800, "deviceScaleFactor": 2, "mobile": False}]
        cast_args = replay.args_for("Page.startScreencast")[0]
        assert (cast_args["maxWidth"], cast_args["maxHeight"]) == (2560, 1600)
        replay.emit("Page.loadEventFired", {}, "sid1")
        assert loads.get(timeout=2)
        replay.frame("sid1", 10)
        assert frames.get(timeout=2) == "ZmFrZQ=="
        for action in ("down", "move", "up"):
            session.input(dict(type="mouse", action=action, x=5, y=9,
                               button="none" if action == "move" else "left"))
        assert [(p["type"], p["buttons"]) for p in replay.args_for("Input.dispatchMouseEvent")] == [
            ("mousePressed", 1), ("mouseMoved", 1), ("mouseReleased", 0)]
        session.input(dict(type="text", text="中文"))
        assert replay.args_for("Input.insertText") == [{"text": "中文"}]
        session.input(dict(type="wheel", x=3, y=5, dx=-31, dy=17))
        assert replay.args_for("Input.dispatchMouseEvent")[-1]["deltaX"] == -31
        for action in ("down", "up"):
            session.input(dict(type="key", action=action, key="End", code="End", modifiers=9))
        assert replay.args_for("Input.dispatchKeyEvent") == [
            dict(type=t, key="End", code="End", modifiers=9, windowsVirtualKeyCode=35)
            for t in ("keyDown", "keyUp")]
        assert session.logged_in("sessionid", url)
        assert not session.logged_in("sessionid", "https://third.test/")
        assert all("sessionId" not in cmd for cmd in replay.commands if cmd["method"] == "Storage.getCookies")

        replay.targets["main"]["url"] = url
        popup = dict(type="page", targetId="popup", openerId="main", url="https://auth.test/?private")
        replay.targets["popup"] = popup
        replay.emit("Target.targetCreated", {"targetInfo": popup})
        assert hosts.get(timeout=2) == "auth.test"
        replay.frame("sid1", 11)
        replay.frame("sid2", 12)
        assert frames.get(timeout=2) == "ZmFrZQ=="
        del replay.targets["popup"]
        replay.emit("Target.targetDestroyed", {"targetId": "popup"})
        assert hosts.get(timeout=2) == "fixture.test"
        replay.frame("sid3", 13)
        assert frames.get(timeout=2) == "ZmFrZQ=="
    assert [p["sessionId"] for p in replay.args_for("Page.screencastFrameAck")] == [10, 11, 12, 13]
    assert frames.empty()
    assert replay.closed
