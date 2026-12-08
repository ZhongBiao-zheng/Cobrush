"""Synthetic local account protocol. All paths, headers and tokens belong to the test fixture."""
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import json

import pytest
import requests

from character_workflow.lib.file_lock import file_lock
from character_workflow.lib.private_json import read_private_json, write_private_json


class DemoAuthorizationError(RuntimeError):
    pass


@pytest.fixture
def account_demo(tmp_path):
    now = datetime(2026, 12, 8, tzinfo=timezone.utc)
    events = []
    path = tmp_path.resolve() / "fixture-account.json"
    lock_path = path.with_suffix(".lock")

    def tokens(revision):
        return {"access_token": f"fake-access-{revision}", "refresh_token": f"fake-refresh-{revision}",
                "expires_at": (now + timedelta(minutes=5)).isoformat(),
                "refresh_expires_at": (now + timedelta(minutes=15)).isoformat(), "account": "测试用户"}

    class Upstream(BaseHTTPRequestHandler):
        polls = 0
        revision = 1
        fail = False

        def log_message(self, *_args):
            pass

        def do_POST(self):
            events.append(self.path)
            status = 200
            if self.headers.get("X-Fixture-Client") != "localhost-account-test":
                status, payload = 403, {}
            elif self.path == "/fixture/start":
                type(self).polls = 0
                payload = {"ticket": "local-ticket"}
            elif self.path == "/fixture/poll":
                type(self).polls += 1
                if type(self).fail:
                    status, payload = 502, {}
                else:
                    payload = {"pending": True} if self.polls <= 2 else tokens(self.revision)
            elif self.path == "/fixture/renew":
                if self.headers.get("X-Fixture-Refresh") != f"fake-refresh-{self.revision}":
                    status, payload = 401, {}
                else:
                    type(self).revision += 1
                    payload = tokens(self.revision)
            else:
                status, payload = 404, {}
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    thread = Thread(target=upstream.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{upstream.server_port}"

    def request(step, headers=None):
        try:
            with requests.Session() as session:
                session.trust_env = False
                with session.post(f"{origin}/fixture/{step}", allow_redirects=False, timeout=5,
                                  headers={"X-Fixture-Client": "localhost-account-test", **(headers or {})}) as reply:
                    if reply.status_code == 200:
                        return reply.json()
        except (requests.RequestException, ValueError):
            pass
        raise DemoAuthorizationError("本机测试授权失败")

    class DemoLogin:
        status = "idle"
        ticket = None
        deadline = None
        next_poll = None

        def advance(self, seconds):
            nonlocal now
            now += timedelta(seconds=seconds)

        def state(self):
            with file_lock(lock_path):
                data = {"status": self.status}
                if self.status == "done":
                    data["account"] = read_private_json(path)["account"]
                if self.status == "failed":
                    data["reason"] = "本机测试授权失败"
                return data

        def start(self):
            with file_lock(lock_path):
                if self.status != "pending":
                    self.ticket = request("start")["ticket"]
                    self.status = "pending"
                    self.deadline = now + timedelta(minutes=10)
                    self.next_poll = now + timedelta(seconds=2)
            return self.state()

        def poll(self):
            with file_lock(lock_path):
                if self.status == "pending" and now >= self.next_poll:
                    if now >= self.deadline:
                        self.status = "expired"
                    else:
                        self.next_poll = now + timedelta(seconds=2)
                        try:
                            token_set = request("poll", {"X-Fixture-Ticket": self.ticket})
                            if not token_set.get("pending"):
                                write_private_json(path, token_set)
                                self.status = "done"
                        except DemoAuthorizationError:
                            self.status = "failed"
            return self.state()

        def credential(self, rejected=None):
            with file_lock(lock_path):
                if self.status != "done":
                    raise DemoAuthorizationError("请重新授权")
                saved = read_private_json(path)
                if datetime.fromisoformat(saved["refresh_expires_at"]) <= now:
                    raise DemoAuthorizationError("请重新授权")
                if (datetime.fromisoformat(saved["expires_at"]) - now < timedelta(minutes=2)
                        or rejected == saved["access_token"]):
                    saved = request("renew", {"X-Fixture-Refresh": saved["refresh_token"]})
                    write_private_json(path, saved)
                return saved["access_token"]

        def logout(self):
            with file_lock(lock_path):
                path.unlink(missing_ok=True)
                self.status = "idle"
                self.ticket = None
            return self.state()

    try:
        yield DemoLogin(), events, path, Upstream
    finally:
        upstream.shutdown()
        upstream.server_close()
        thread.join()
