"""Loopback-only pages for exercising the bundled site drivers with real Chrome."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import sleep
from urllib.parse import urlsplit

from character_workflow.lib import keys
from character_workflow.lib.callers.web_account import DriverPage
from character_workflow.lib.web_bridge import accounts, sites
from character_workflow.lib.web_bridge.launcher import launch
from character_workflow.lib.web_bridge.pool import BrowserPool
from tests.local_client import LocalTestClient
from viewer_server.server_app import build_app
from .conftest import OFFLINE_ARGS
from .fake_site import PNG

FIXTURES = Path(__file__).parents[1] / "fixtures/web_sites"


@contextmanager
def local_site(monkeypatch, name, *, ws_url="", submissions=None, home_delay=0):
    template = sites.get_site(name)
    html = (FIXTURES / name / "index.html").read_bytes().replace(b"MOCK_WS_URL", ws_url.encode())

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path).path
            if path == "/" and home_delay:
                sleep(home_delay)
            if path == "/submitted" and submissions is not None:
                submissions.append(self.path)
                self.send_response(204)
                self.end_headers()
                return
            if path == "/stream" or path in template.network.values():
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for piece in (b"data: one\n\n", b"data: two\n\n"):
                    self.wfile.write(piece)
                    self.wfile.flush()
                    sleep(.06)
                return
            mime, body = "text/html; charset=utf-8", html
            if path == "/mock-ui.js":
                mime, body = "text/javascript", (FIXTURES / "mock-ui.js").read_bytes()
            if path == "/clip.mp4":
                mime, body = "video/mp4", (FIXTURES.parent / "video/h264-24f.mp4").read_bytes()
            if path.endswith(".png"):
                mime, body = "image/png", PNG + (b"preview" if "placeholder" in path else path.encode())
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        origin = f"http://127.0.0.1:{server.server_port}"
        site = template.model_copy(update={"home_url": origin + "/", "hosts": ["127.0.0.1"]})
        pool = BrowserPool(interval=lambda: 0, launcher=lambda *a, **kw: launch(*a, **kw, extra_args=OFFLINE_ARGS))
        monkeypatch.setattr(sites, "catalog", lambda: {name: site})
        monkeypatch.setattr(accounts, "browser_pool", pool)
        try:
            client = LocalTestClient(build_app(), base_url="http://127.0.0.1")
            response = client.post("/api/keys", json={"provider": "web_account", "web_site": name, "alias": name})
            assert response.status_code == 201, response.text
            yield site, keys.find_by_alias(name)
        finally:
            pool.close_all()
            server.shutdown()
            worker.join(3)


@contextmanager
def driver_page(site, model):
    driver = sites.driver_for(site)
    driver.model = next(m for m in site.models if m.id == model)
    with accounts.visit(site) as raw:
        yield driver, DriverPage(raw, lambda: None)
