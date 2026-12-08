"""From prototypes/embedded-login: python demo_app.py --url http://127.0.0.1:PORT/"""
import argparse
import asyncio
import json
import tempfile
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from character_workflow.lib.web_bridge import launcher
from character_workflow.lib.web_bridge.errors import WebBridgeError
from loopback import serve
from screencast import ScreencastSession


class FrameReference(BaseModel):
    generation: int
    width: int
    height: int


class Point(FrameReference):
    type: Literal["click", "move"]
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)


class Wheel(Point):
    type: Literal["wheel"]
    dy: float = Field(allow_inf_nan=False)


class Key(FrameReference):
    type: Literal["key"]
    key: str = Field(max_length=64)
    code: str = Field(max_length=64)


class Text(FrameReference):
    type: Literal["insert_text"]
    text: str = Field(max_length=65536)


class Resize(FrameReference):
    type: Literal["resize"]
    w: int = Field(ge=64, le=4096)
    h: int = Field(ge=64, le=4096)


Input = Annotated[Point | Wheel | Key | Text | Resize, Field(discriminator="type")]


def create_app(session, start_url, cookie_name="sessionid"):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def local_only(request: Request, call_next):
        origin = app.state.origin
        if (request.headers.get("host") != urlsplit(origin).netloc
                or request.headers.get("origin", origin) != origin
                or request.headers.get("sec-fetch-site") in {"cross-site", "same-site"}
                or (request.method == "POST" and
                    request.headers.get("content-type", "").split(";")[0] != "application/json")):
            return JSONResponse({"error": "local_only"}, status_code=403)
        response = await call_next(request)
        response.headers.update({"Cache-Control": "no-store", "X-Frame-Options": "DENY",
                                 "Cross-Origin-Resource-Policy": "same-origin",
                                 "Referrer-Policy": "no-referrer"})
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid_input(request, exc):
        return JSONResponse({"error": "invalid_input"}, status_code=422)

    @app.exception_handler(WebBridgeError)
    async def bridge_error(request, exc):
        return JSONResponse({"error": exc.code}, status_code=503)

    @app.get("/")
    def index():
        return FileResponse(Path(__file__).with_name("demo.html"))

    @app.get("/frames")
    async def frames():
        async def stream():
            seq = 0
            while True:
                try:
                    frame = await asyncio.to_thread(session.next_frame, seq)
                except RuntimeError:
                    yield 'event: closed\ndata: {}\n\n'
                    return
                if frame:
                    seq = frame["seq"]
                    yield f"id: {seq}\ndata: {json.dumps(frame, separators=(',', ':'))}\n\n"
                else:
                    yield ": keepalive\n\n"
        return StreamingResponse(stream(), media_type="text/event-stream")

    @app.post("/input")
    def send(event: Input):
        if not session.from_frame(event.model_dump(), event.generation, event.width, event.height):
            raise HTTPException(409, "frame_changed")
        return {"ok": True}

    @app.get("/status")
    def status():
        if session.error:
            raise HTTPException(503, session.error)
        return {"logged_in": session.logged_in(cookie_name, start_url)}

    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--browser", type=Path)
    parser.add_argument("--profile-dir", type=Path, help="复用本次实验在临时目录下的 Chrome 配置")
    parser.add_argument("--quality", type=int, default=75)
    parser.add_argument("--max-width", type=int, default=960)
    parser.add_argument("--cookie-name", default="sessionid")
    args = parser.parse_args()
    if urlsplit(args.url).scheme not in {"http", "https"}:
        parser.error("--url 需要 HTTP(S) 地址")
    browser = launcher.find_browser(args.browser)
    if not browser:
        parser.error("找不到 Chrome / Edge")
    with tempfile.TemporaryDirectory() as tmp:
        with ScreencastSession(browser, args.profile_dir or Path(tmp) / "chrome", args.url, quality=args.quality,
                               max_width=args.max_width) as session:
            serve(create_app(session, args.url, args.cookie_name))
