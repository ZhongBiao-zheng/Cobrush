"""Two HTTP origins and a WebSocket endpoint. No external resources."""
from contextlib import contextmanager, ExitStack
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
import time

from websockets.sync.server import serve

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI9sAAAAASUVORK5CYII=")
VIDEO = bytes.fromhex("000000106674797069736f6d") + bytes(10 * 1024 * 1024)
CHUNKS = [b"data: one\n\n", b"data: two\n\n", b"data: done\n\n"]


@contextmanager
def fake_site():
    def socket_echo(ws):
        ws.send("first")
        ws.send("second")
    with ExitStack() as stack:
        def start(server):
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            stack.callback(thread.join, 3)
            stack.callback(server.shutdown)
        ws = stack.enter_context(serve(socket_echo, "127.0.0.1", 0))
        start(ws)
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_GET(self):
                path = self.path.split("?")[0]
                headers = {}
                if path == "/":
                    html = Path(__file__).parents[1] / "fixtures/web_sites/fake/index.html"
                    data = html.read_text(encoding="utf-8").replace("CROSS_URL", cross).encode()
                    mime = "text/html; charset=utf-8"
                elif path in ("/child", "/captcha", "/risk", "/login"):
                    data = ("<button>Child</button>" + ("操作过于频繁" if path == "/risk" else "")).encode()
                    mime = "text/html; charset=utf-8"
                elif path == "/api/image":
                    data, mime = b'{"url":"/pixel.png"}', "application/json"
                elif path == "/api/chat":
                    data, mime = b"".join(CHUNKS), "text/event-stream"
                elif path in ("/pixel.png", "/attachment", "/large.mp4"):
                    data, mime = (VIDEO, "video/mp4") if path == "/large.mp4" else (PNG, "image/png")
                    if path == "/attachment":
                        headers["Content-Disposition"] = 'attachment; filename="pixel.png"'
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                for key, value in headers.items():
                    self.send_header(key, value)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    if path == "/api/chat":
                        for chunk in CHUNKS:
                            self.wfile.write(chunk)
                            self.wfile.flush()
                            time.sleep(.3)
                    else:
                        self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                self.do_GET()
        servers = [ThreadingHTTPServer(("127.0.0.1", 0), Handler) for _ in range(2)]
        cross = f"http://localhost:{servers[1].server_port}"
        for server in servers:
            stack.callback(server.server_close)
            start(server)
        yield f"http://127.0.0.1:{servers[0].server_port}", cross, f"ws://127.0.0.1:{ws.socket.getsockname()[1]}/frames"
