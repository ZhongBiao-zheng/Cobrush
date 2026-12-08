"""From prototypes/embedded-login: python electron/sync-to-chrome.py "$PROTO_DIR/fixture-cookies.json" """
import argparse
import json
import tempfile
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from character_workflow.lib.web_bridge import launcher
from character_workflow.lib.web_bridge.errors import WebBridgeError

FIXTURE = ("sessionid", "session_only", "http_only", "strict_site", "partitioned")
ATTRS = ("domain", "path", "secure", "httpOnly", "sameSite", "session", "partitionKey", "expires")


def metadata(cookie):
    if cookie is None:
        return None
    return {k: cookie[k] for k in ATTRS if k in cookie}


def cookie_param(cookie, origin):
    if (cookie["name"] not in FIXTURE or cookie["value"] != "fixture"
            or cookie["domain"] != "127.0.0.1" or cookie["path"] != "/"):
        raise ValueError("unexpected_fixture_cookie")
    param = {k: cookie[k] for k in ("name", "value", "path", "secure", "httpOnly", "sameSite",
                                     "partitionKey") if k in cookie}
    if cookie["name"] == "partitioned" and not param.get("partitionKey"):
        raise ValueError("partition_key_missing")
    if not cookie["session"]:
        param["expires"] = cookie["expires"]
    # A URL without a Domain attribute preserves the fixture's host-only cookie.
    param["url"] = origin
    return param


@contextmanager
def chrome(browser, profile):
    handle = launcher.launch(browser, profile, start_url="about:blank", extra_args=("--headless=new",))
    try:
        client = handle.client
        target = next(t for t in client.send("Target.getTargets")["targetInfos"] if t["type"] == "page")
        sid = client.send("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True})["sessionId"]

        def send(method, params):
            return client.send(method, params, session_id=None if method == "Storage.getCookies" else sid)

        yield send
    finally:
        handle.close()


def observe(send):
    # Storage.getCookies also reports partition keys when the active page is about:blank.
    return {c["name"]: {**metadata(c), "fixture_value_matches": c["value"] == "fixture"}
            for c in send("Storage.getCookies", {})["cookies"]
            if c["domain"] == "127.0.0.1" and c["name"] in FIXTURE}


def sync(path, browser):
    source = json.loads(path.read_text(encoding="utf-8"))
    origin = source["origin"]
    url = urlsplit(origin)
    if url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port or url.username or url.password:
        raise ValueError("fixture_origin_required")
    records = {c["name"]: c for c in source["cookies"]}
    if not records.get("sessionid"):
        raise ValueError("fixture_login_missing")
    import_errors = {}
    with tempfile.TemporaryDirectory() as tmp:
        profile = Path(tmp) / "chrome"
        with chrome(browser, profile) as send:
            for name, cookie in records.items():
                try:
                    send("Network.setCookies", {"cookies": [cookie_param(cookie, origin)]})
                except (WebBridgeError, ValueError) as exc:
                    import_errors[name] = exc.code if isinstance(exc, WebBridgeError) else str(exc)
            immediate = observe(send)
        with chrome(browser, profile) as send:
            restarted = observe(send)
    rows = {}
    for name in FIXTURE:
        before = metadata(records.get(name))
        after = restarted.get(name)
        rows[name] = {"source": before, "imported": immediate.get(name), "restarted": after,
                      "error": import_errors.get(name), "lost_on_restart": name in immediate and after is None,
                      "changed_attributes": [k for k in ATTRS if before.get(k) != after.get(k)]
                      if before and after else None}
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path)
    parser.add_argument("--browser", type=Path)
    args = parser.parse_args()
    try:
        browser = launcher.find_browser(args.browser)
        if not browser:
            raise FileNotFoundError("browser_missing")
        rows = sync(args.export, browser)
        persisted = rows["sessionid"]["restarted"] or {}
        result = {"experiment": "B", "ok": persisted.get("fixture_value_matches", False), "cookies": rows}
    except Exception as exc:
        result = {"experiment": "B", "ok": False, "error": getattr(exc, "code", type(exc).__name__)}
    print(json.dumps(result, ensure_ascii=False))
    raise SystemExit(0 if result["ok"] else 1)
