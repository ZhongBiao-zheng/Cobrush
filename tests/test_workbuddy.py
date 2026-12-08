import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from stat import S_IMODE
from threading import Thread

import pytest

from character_workflow.lib import collab_borrow, data_root, gateway_access, job_runner, jobs, keys, model_routes, workbuddy
from character_workflow.lib.callers import dispatch_text
from character_workflow.lib.schemas import Job, JobParams
from viewer_server.server_app import build_app
from tests.local_client import LocalTestClient


FAKE_KEY = "test-key-9s97q"
MODELS = {"settings": {"availableTextModels": [
    {"id": "basic", "name": "Basic Text", "supportsImages": False},
    {"id": "vision", "name": "Vision Text", "supportsImages": True},
]}}
PAYLOAD = {"alias": "work", "provider": "workbuddy", "auth_mode": "key", "access_key": FAKE_KEY}


@pytest.fixture
def upstream(monkeypatch):
    calls, replies = [], []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def _answer(self, body=None):
            calls.append((self.path, {k.lower(): v for k, v in self.headers.items()}, body))
            status, result = replies.pop(0) if replies else (200, MODELS)
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream" if isinstance(result, bytes) else "application/json")
            if 300 <= status < 400:
                self.send_header("Location", "/unexpected-redirect")
            self.end_headers()
            self.wfile.write(result if isinstance(result, bytes) else json.dumps(result).encode())

        def do_GET(self):
            self._answer()

        def do_POST(self):
            self._answer(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(workbuddy, "BASE_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    try:
        yield calls, replies
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.fixture
def client(upstream):
    return LocalTestClient(app=build_app(), base_url="http://127.0.0.1")


def _stream():
    events = [
        {"choices": [{"delta": {"content": "你好"}}]},
        {"choices": [{"delta": {"content": "世界"}}]},
        {"choices": [], "usage": {"prompt_tokens": 31, "completion_tokens": 2}},
    ]
    return b"".join(f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode() for event in events) + b"data: [DONE]\n\n"


def test_catalog_route_storage_and_sharing(client, upstream, caplog):
    calls, _ = upstream
    result = client.post("/api/keys/models-preview", json={"provider": "workbuddy", "access_key": FAKE_KEY})
    assert result.status_code == 200, result.text
    assert result.json()["total"] == 2
    path, headers, _ = calls[-1]
    assert path == "/v3/config"
    assert headers["x-api-key"] == FAKE_KEY
    assert headers["x-product"] == "SaaS"
    assert "authorization" not in headers
    assert client.post("/api/keys", json=PAYLOAD).status_code == 201
    assert client.post("/api/keys", json={**PAYLOAD, "alias": "work2"}).status_code == 422
    rows = client.get("/api/keys").json()["keys"]
    assert rows[0]["auth_mode"] == "key" and rows[0]["access_key"] == "••••••••"
    assert [(row["protocol"], row["input_modalities"], row["agent_unverified"])
            for row in rows[0]["models"]] == [
                ("workbuddy-chat", ["text"], True), ("workbuddy-chat", ["text", "image"], True)]
    assert client.get("/api/keys/work/reveal").status_code == 403
    assert "workbuddy" not in data_root.keys_file().read_text()
    side = data_root.config_dir() / "workbuddy-key-provider.json"
    assert json.loads(side.read_text())["provider"]["access_key"] == FAKE_KEY
    if os.name != "nt":
        assert S_IMODE(side.stat().st_mode) == 0o600
    assert len(collab_borrow.borrowable_models()) == 2
    assert not gateway_access.member_relayable("text", model_routes.find_route("text", "basic").members[0])
    assert FAKE_KEY not in caplog.text + json.dumps(rows)


def test_stream_and_usage_from_text_job(client, upstream):
    assert client.post("/api/keys", json=PAYLOAD).status_code == 201
    calls, replies = upstream
    replies.append((200, _stream()))
    job = Job(job_id="workbuddy-example", character_id="studio", kind="text", prompt="请回复",
              model="vision", provider="workbuddy", alias="work", status="pending", error=None,
              output_paths=[], submitted_at="2026-12-08T08:00:00Z",
              params=JobParams(max_tokens=150, reference_images=["data:image/png;base64,YWJj"]))
    jobs.save_job(job)
    finished = job_runner._run_text_job(job)
    assert finished.status == "done"
    assert Path(finished.output_paths[0]).read_text(encoding="utf-8") == "你好世界"
    assert finished.params.workbuddy_usage == {"input_tokens": 31, "output_tokens": 2}
    assert finished.params.actual_cost_cny == 0
    path, headers, body = calls[-1]
    assert path == "/v2/chat/completions"
    assert headers["authorization"] == f"Bearer {FAKE_KEY}"
    assert headers["x-api-key"] == FAKE_KEY
    assert body == {"model": "vision", "stream": True, "max_tokens": 150, "messages": [
        {"role": "user", "content": [{"type": "text", "text": "请回复"}, {"type": "image_url", "image_url": {
            "url": "data:image/png;base64,YWJj"}}]},
    ]}
    with pytest.raises(workbuddy.WorkBuddyError, match="不支持图片输入"):
        dispatch_text(alias="work", prompt="hello", model="basic", params={"reference_images": ["x.png"]})
    assert len(calls) == 2


@pytest.mark.parametrize(("status", "answer", "expected"), [
    (200, {"unknown": [{"id": "unknown"}], "access_token": "another-private-test-token"}, "无法识别"),
    (302, {}, "重定向"),
    (401, {"detail": FAKE_KEY}, "Key 无效或已过期"),
    (429, {"detail": f"rate limit for {FAKE_KEY}"}, "rate limit for [已隐藏]"),
])
def test_catalog_errors_are_redacted_and_never_follow_redirects(client, upstream, caplog, status, answer, expected):
    calls, replies = upstream
    replies.append((status, answer))
    result = client.post("/api/keys/models-preview", json={"provider": "workbuddy", "access_key": FAKE_KEY})
    assert result.status_code == (429 if status == 429 else 502)
    assert expected in result.json()["detail"]
    assert all(secret not in result.text + caplog.text for secret in (FAKE_KEY, "another-private-test-token"))
    assert len(calls) == 1


def test_rotation_and_refresh_share_the_catalog(client, upstream):
    calls, replies = upstream
    assert client.post("/api/keys", json=PAYLOAD).status_code == 201
    assert client.patch("/api/keys/work", json={"base_url": "http://127.0.0.1:2/"}).status_code == 422
    assert client.patch("/api/keys/work", json={"auth_mode": "account"}).status_code == 422
    replies.append((401, {}))
    assert client.patch("/api/keys/work", json={"access_key": "bad"}).status_code == 502
    assert keys.find_by_alias("work").access_key == FAKE_KEY
    assert client.patch("/api/keys/work", json={"access_key": "rotated-fake"}).status_code == 200
    replies.append((200, {"models": [{"id": "new", "name": "New", "supportsImages": True}]}))
    assert client.post("/api/subscriptions/workbuddy/work/models").json() == {"count": 1}
    assert calls[-1][1]["x-api-key"] == "rotated-fake"
    assert keys.find_by_alias("work").models[0].id == "new"
