"""Shared random-port server for the standalone demo and measurements."""
import json
import socket
import threading
import time
from contextlib import contextmanager

import uvicorn


@contextmanager
def running(app):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
        app.state.origin = origin
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="warning",
                                              timeout_graceful_shutdown=2))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 5
            while not server.started:
                if not thread.is_alive() or time.monotonic() >= deadline:
                    raise RuntimeError("HTTP 服务启动失败")
                time.sleep(.01)
            yield origin
        finally:
            server.should_exit = True
            thread.join()


def serve(app):
    with running(app) as origin:
        print(json.dumps({"origin": origin}), flush=True)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass
