"""From prototypes/embedded-login: python offline_checks.py (no ports, browsers or accounts)."""
import asyncio
import json
import queue
import runpy
import tempfile
from contextlib import aclosing
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from character_workflow.lib.web_bridge.client import CDPClient
from demo_app import create_app
from fake_site.app import app as site
from screencast import ScreencastSession

ROOT = Path(__file__).parent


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
        elif method == "Network.getCookies":
            result = {"cookies": [{"name": "sessionid"}]}  # No value available to inspect.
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

    def frame(self, sid, token, w=960, h=640):
        self.emit("Page.screencastFrame", {"data": "ZmFrZQ==", "sessionId": token,
                  "metadata": {"deviceWidth": w, "deviceHeight": h}}, sid)

    def args_for(self, method):
        return [c["params"] for c in self.commands if c["method"] == method]


def fixture_check():
    with TestClient(site) as http:
        assert "data:image/png;base64," in http.get("/").text
        claim = "/commerce/v1/benefits/credit_receive"
        assert http.post(claim).headers["x-fixture-login"] == "false"
        issued = http.post("/login").headers.get_list("set-cookie")
        assert len(issued) == 5
        r = http.post(claim)
        assert r.json() == {"ret": "0"} and r.headers["x-fixture-login"] == "true"
        assert "window.close()" in http.get("/authorize").text
        return {"set_cookie_names": sorted(c.split("=", 1)[0] for c in issued),
                "claim_status": r.status_code, "ret": r.json()["ret"]}


def stream_check(app, expected):
    async def read_one():
        route = next(r for r in app.routes if r.path == "/frames")
        response = await route.endpoint()
        async with aclosing(response.body_iterator) as iterator:
            event = await anext(iterator)
            assert response.media_type == "text/event-stream"
            payload = next(line[6:] for line in event.splitlines() if line.startswith("data: "))
            assert json.loads(payload) == expected

    asyncio.run(read_one())


def cdp_check(profile):
    replay = Replay()

    class Owned:
        client = replay.client

        def close(self):
            self.client.close()

    origin = "http://127.0.0.1:49123"
    with patch("screencast.launcher.launch", return_value=Owned()) as launch, \
            ScreencastSession(Path("test-browser"), profile, origin) as session:
        assert launch.call_args.kwargs["start_url"] == "about:blank"
        app = create_app(session, origin)
        app.state.origin = origin
        with TestClient(app, base_url=origin) as http:
            replay.frame("sid1", 10)
            frame = session.next_frame(0)
            stream_check(app, frame)
            ref = {k: frame[k] for k in ("generation", "width", "height")}
            assert http.get("/status").json() == {"logged_in": True}

            def post(kind, **params):
                return http.post("/input", json={**ref, "type": kind, **params})

            assert post("click", x=.25, y=.75).is_success
            assert replay.args_for("Input.dispatchMouseEvent")[-1] == {
                "type": "mouseReleased", "button": "left", "clickCount": 1, "x": 240, "y": 480}
            assert post("move", x=.2, y=.4).is_success
            assert post("wheel", x=.2, y=.4, dy=31).is_success
            assert replay.args_for("Input.dispatchMouseEvent")[-1]["deltaY"] == 31
            assert post("insert_text", text="离线中文").is_success
            assert replay.args_for("Input.insertText") == [{"text": "离线中文"}]
            assert post("key", key="Backspace", code="Backspace").is_success
            assert [p["type"] for p in replay.args_for("Input.dispatchKeyEvent")] == ["keyDown", "keyUp"]
            assert post("resize", w=640, h=480).is_success
            assert post("click", x=.25, y=.75).status_code == 409
            replay.frame("sid1", 11, 640, 480)
            resized = session.next_frame(frame["seq"])
            ref.update(width=640, height=480)
            assert post("click", x=.25, y=.75).is_success
            assert replay.args_for("Input.dispatchMouseEvent")[-1]["x"] == 160
            info = {"type": "page", "targetId": "popup", "openerId": "main"}
            replay.targets["popup"] = info
            replay.emit("Target.targetCreated", {"targetInfo": info})
            replay.frame("sid1", 12, 640, 480)  # Late parent frame must still be acknowledged.
            replay.frame("sid2", 13, 640, 480)
            popup = session.next_frame(resized["seq"])
            assert popup["generation"] > frame["generation"]
            assert post("click", x=.25, y=.75).status_code == 409
            del replay.targets["popup"]
            replay.emit("Target.targetDestroyed", {"targetId": "popup"})
            replay.frame("sid3", 14, 640, 480)
            restored = session.next_frame(popup["seq"])
            assert restored["generation"] > popup["generation"]
            assert [p["targetId"] for p in replay.args_for("Target.attachToTarget")] == ["main", "popup", "main"]
            assert post("click", x=3, y=1).status_code == 422
            assert http.get("/status", headers={"Host": "wrong.test"}).status_code == 403
            assert http.get("/frames", headers={"Origin": "https://wrong.test"}).status_code == 403
            assert http.post("/input", content="{}").status_code == 403
    assert replay.closed
    ack = replay.args_for("Page.screencastFrameAck")
    assert [p["sessionId"] for p in ack] == [10, 11, 12, 13, 14]
    return {"acked": len(ack), "targets": ["main", "popup", "main"],
            "sse": True, "insert_text_zh": True, "resize": True, "stale_input_rejected": True}


def conversion_check():
    mod = runpy.run_path(str(ROOT / "electron/sync-to-chrome.py"))
    origin = "http://127.0.0.1:49123"
    sample = dict(name="partitioned", value="fixture", domain="127.0.0.1", path="/",
                  secure=True, httpOnly=True, session=False, sameSite="None", expires=9999999999,
                  partitionKey={"topLevelSite": "http://127.0.0.1", "hasCrossSiteAncestor": False})
    p = mod["cookie_param"](sample, origin)
    assert p["partitionKey"] == sample["partitionKey"] and p["sameSite"] == "None" and p["httpOnly"]
    assert p["expires"] == sample["expires"] and "domain" not in p and p["url"] == origin
    sample.pop("partitionKey")
    try:
        mod["cookie_param"](sample, origin)
    except ValueError:
        pass
    else:
        raise AssertionError("missing partition key accepted")
    p = mod["cookie_param"]({**sample, "name": "session_only", "session": True}, origin)
    assert "expires" not in p
    return {"host_only": True, "session_expiry_omitted": True, "http_only": True,
            "same_site": True, "partition_key": True}


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        print(json.dumps({"fixture_asgi": fixture_check(), "cdp_replay": cdp_check(Path(tmp) / "chrome"),
                          "B_parameter_mapping": conversion_check()}, ensure_ascii=False))
