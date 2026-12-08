"""Run from prototypes/embedded-login: python -m fake_site.app"""
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse

from loopback import serve

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
root = Path(__file__).parent


@app.get("/")
def home():
    return FileResponse(root / "index.html", headers={"Cache-Control": "no-store"})


@app.get("/authorize", response_class=HTMLResponse)
def authorize():
    return ('<!doctype html><meta charset="utf-8"><body style="background:#d728c8">'
            '<button style="position:absolute;left:16px;top:16px;width:160px;height:48px" '
            'onclick="window.close()">同意并关闭</button>')


@app.post("/login")
def login():
    response = JSONResponse({"ok": True})
    # All values are public fixture constants. Each attribute has a separate witness.
    for cookie in (
        "sessionid=fixture; Max-Age=3600; SameSite=Lax",
        "session_only=fixture; SameSite=Lax",
        "http_only=fixture; Max-Age=3600; HttpOnly; SameSite=Lax",
        "strict_site=fixture; Max-Age=3600; SameSite=Strict",
        "partitioned=fixture; Max-Age=3600; Secure; SameSite=None; Partitioned",
    ):
        response.headers.append("Set-Cookie", cookie + "; Path=/")
    return response


@app.post("/commerce/v1/benefits/credit_receive")
def receive(request: Request):
    return JSONResponse({"ret": "0"}, headers={
        "X-Fixture-Login": str(request.cookies.get("sessionid") == "fixture").lower()})


if __name__ == "__main__":
    serve(app)
