import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest
from character_workflow.lib import chatgpt_auth, chatgpt_models, keys


@pytest.fixture
def subscription():
    keys.add_key(
        keys.KeySpec(provider="chatgpt", auth_source="codex-cli", alias="sub", created_at="now")
    )
    path = chatgpt_auth.auth_path().with_name("models_cache.json")
    path.parent.mkdir(parents=True, exist_ok=True)
    row = dict(
        slug="text-example",
        display_name="Test GPT",
        visibility="list",
        supported_in_api=True,
        supported_reasoning_levels=[{"effort": "high"}],
        input_modalities=["text", "image", "audio"],
    )
    path.write_text(
        json.dumps(
            {
                "identity": "private-fixture",
                "models": [
                    row,
                    {**row, "slug": "hidden", "visibility": "hide"},
                    {**row, "slug": "disabled", "supported_in_api": False},
                ],
            }
        )
    )
    assert chatgpt_models.refresh("sub") == {"count": 1, "hint": None}
    return path


@pytest.fixture
def upstream(monkeypatch):
    calls, replies, tokens = [], [], []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((dict(self.headers.items()), body))
            status, reply = replies.pop(0)
            self.send_response(status)
            self.send_header(
                "Content-Type", "text/event-stream" if status == 200 else "application/json"
            )
            self.end_headers()
            self.wfile.write(reply)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(chatgpt_auth, "BASE_URL", f"http://127.0.0.1:{server.server_port}/v1")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")

    def credentials(**kwargs):
        tokens.append(kwargs.get("rejected_access_token"))
        return chatgpt_auth.Credentials(f"fixture-{len(tokens)}", "fixture-account")

    monkeypatch.setattr(chatgpt_auth, "get_credentials", credentials)
    yield calls, replies, tokens
    server.shutdown()
    server.server_close()
    thread.join()
