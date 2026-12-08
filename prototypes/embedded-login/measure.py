"""From prototypes/embedded-login: python measure.py [--seconds 3 --clicks 5 --max-width 480]"""
import argparse
import base64
import io
import json
import queue
import statistics
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import httpx
from PIL import Image

from character_workflow.lib.web_bridge import launcher
from demo_app import create_app
from fake_site.app import app as fixture
from loopback import running
from screencast import ScreencastSession


@contextmanager
def frames(origin):
    """Timestamp frames on the SSE reader, independently of the POST response."""
    events = queue.Queue(maxsize=256)
    stop = threading.Event()

    def read():
        try:
            with httpx.Client(base_url=origin, trust_env=False, timeout=8) as client:
                with client.stream("GET", "/frames") as response:
                    response.raise_for_status()
                    for line in response.iter_lines():
                        if stop.is_set():
                            return
                        if line.startswith("data:"):
                            events.put_nowait((time.monotonic(), json.loads(line[5:])))
            raise RuntimeError("sse_closed")
        except Exception as exc:
            # Keep the exception visible even if a stalled test consumer filled the queue.
            if events.full():
                events.get_nowait()
            events.put_nowait(exc)

    reader = threading.Thread(target=read, name="measure-sse", daemon=True)
    reader.start()
    try:
        yield events
    finally:
        stop.set()
        reader.join(10)


def take(events, deadline):
    try:
        item = events.get(timeout=max(0, deadline - time.monotonic()))
    except queue.Empty:
        raise TimeoutError("frame_timeout") from None
    if isinstance(item, Exception):
        raise item
    return item


def until_frame(events, predicate, timeout=8):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        ts, frame = take(events, deadline)
        if predicate(frame):
            return ts, frame
    raise TimeoutError("frame_timeout")


def marker(frame, rgb, point=(.73, .17)):
    with Image.open(io.BytesIO(base64.b64decode(frame["jpeg"]))) as img:
        pixel = img.getpixel((int(point[0] * img.width), int(point[1] * img.height)))
    return max(abs(a - b) for a, b in zip(pixel, rgb)) < 36


def post(client, frame, action, **params):
    ref = {k: frame[k] for k in ("generation", "width", "height")}
    r = client.post("/input", json={**ref, "type": action, **params})
    r.raise_for_status()


def fixture_eval(session, expression):
    # Only this in-process experiment inspects the known fake document.
    with session._lock:
        result = session._send("Runtime.evaluate", {"expression": expression, "returnByValue": True})
    if "exceptionDetails" in result:
        raise RuntimeError("fixture_evaluation_failed")
    return result["result"]["value"]


def click_button(client, session, frame, selector):
    rect = fixture_eval(session, f'document.querySelector({json.dumps(selector)}).getBoundingClientRect().toJSON()')
    post(client, frame, "click", x=(rect["x"] + rect["width"]/2) / frame["width"],
         y=(rect["y"] + rect["height"]/2) / frame["height"])


def measure(args, result):
    red, green, purple = (223, 32, 32), (32, 207, 64), (215, 40, 200)
    browser = launcher.find_browser(args.browser)
    if not browser:
        raise FileNotFoundError("browser_missing")
    result["step"] = "fixture_listen"
    with running(fixture) as site, tempfile.TemporaryDirectory() as tmp:
        profile = Path(tmp) / "chrome"
        result["step"] = "chrome_start"
        with ScreencastSession(browser, profile, site + "/?animate", max_width=args.max_width,
                               quality=args.quality) as session:
            with running(create_app(session, site)) as origin, frames(origin) as events, \
                    httpx.Client(base_url=origin, trust_env=False) as client:
                result["step"] = "animated_frames"
                first_ts, frame = until_frame(events, lambda f: marker(f, red))
                ts = first_ts
                sizes = [len(base64.b64decode(frame["jpeg"]))]
                first_seq = frame["seq"]
                while ts - first_ts < args.seconds:
                    ts, frame = take(events, time.monotonic() + 8)
                    sizes.append(len(base64.b64decode(frame["jpeg"])))
                result.update(frame_bytes=sizes, sampled_seconds=round(ts-first_ts, 3),
                              frames_received=len(sizes), seq_gaps=frame["seq"]-first_seq+1-len(sizes),
                              actual_fps=round((len(sizes)-1)/(ts-first_ts), 2))
                result["step"] = "click_latency"
                latencies = []
                for i in range(args.clicks):
                    color = green if i % 2 == 0 else red
                    started = time.monotonic()
                    post(client, frame, "click", x=.73, y=.17)
                    ts, frame = until_frame(events, lambda f: marker(f, color))
                    assert ts >= started
                    latencies.append(round(1000 * (ts-started), 2))
                result.update(click_ms=latencies, median_click_ms=statistics.median(latencies))
                result["step"] = "resize"
                post(client, frame, "resize", w=720, h=480)
                _, frame = until_frame(events, lambda f: f["width"] == 720 and marker(f, color))
                post(client, frame, "click", x=.73, y=.17)
                _, frame = until_frame(events, lambda f: marker(f, red if color == green else green))
                result["resized_click"] = True
                result["step"] = "chinese_input"
                click_button(client, session, frame, "#code")
                post(client, frame, "insert_text", text="离线中文")
                result["insert_text_zh"] = fixture_eval(session, 'document.querySelector("#code").value === "离线中文"')
                result["step"] = "popup"
                initial = frame["generation"]
                click_button(client, session, frame, "#authorize")
                _, popup = until_frame(events, lambda f: f["generation"] != initial and marker(f, purple))
                result["popup_visible"] = True
                post(client, popup, "click", x=80/popup["width"], y=40/popup["height"])
                _, frame = until_frame(events, lambda f: f["generation"] > popup["generation"]
                                       and marker(f, red if color == green else green))
                result["popup_returned"] = True
                result["step"] = "login"
                assert not client.get("/status").raise_for_status().json()["logged_in"]
                click_button(client, session, frame, "#login")
                deadline = time.monotonic() + 5
                while not client.get("/status").raise_for_status().json()["logged_in"]:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("login_timeout")
                    time.sleep(.03)
                result["logged_in"] = True
        result["step"] = "restart"
        with ScreencastSession(browser, profile, site) as restarted:
            result["cookie_after_restart"] = restarted.logged_in("sessionid", site)
    result["step"] = "complete"
    return result["insert_text_zh"] and result["cookie_after_restart"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=float, default=3)
    parser.add_argument("--clicks", type=int, default=5)
    parser.add_argument("--max-width", type=int, default=480)
    parser.add_argument("--quality", type=int, default=75)
    parser.add_argument("--browser", type=Path)
    args = parser.parse_args()
    if args.seconds <= 0 or args.clicks < 1:
        parser.error("--seconds 和 --clicks 必须为正数")
    result = {"experiment": "C", "ok": False}
    try:
        result["ok"] = measure(args, result)
    except Exception as exc:
        result["error"] = getattr(exc, "code", type(exc).__name__)
        if isinstance(exc, OSError) and exc.errno:
            result["errno"] = exc.errno
    print(json.dumps(result, ensure_ascii=False))
    raise SystemExit(0 if result["ok"] else 1)
