"""Local browser session endpoints for embedded website login."""
import asyncio
import json
from time import monotonic
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from character_workflow.lib import web_login
from character_workflow.lib.web_bridge.errors import WebBridgeError, friendly

router = APIRouter(prefix="/api/web-login")

X = Annotated[float, Field(ge=0, le=1280)]
Y = Annotated[float, Field(ge=0, le=800)]
Delta = Annotated[float, Field(ge=-2000, le=2000)]


class Event(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Mouse(Event):
    type: Literal["mouse"]
    action: Literal["down", "up", "move"]
    x: X
    y: Y
    button: Literal["left", "right", "none"]


class Wheel(Event):
    type: Literal["wheel"]
    x: X
    y: Y
    dx: Delta
    dy: Delta


class Key(Event):
    type: Literal["key"]
    action: Literal["down", "up"]
    key: str = Field(max_length=32)
    code: str = Field(max_length=32)
    modifiers: int = Field(ge=0, le=15)


class Text(Event):
    type: Literal["text"]
    text: str = Field(min_length=1, max_length=2000)


def _session(id: str):
    try:
        return web_login.get(id)
    except KeyError:
        raise HTTPException(404, "登录会话不存在") from None


@router.post("/{site}")
def start(site: str):
    if site not in web_login.SITES:
        raise HTTPException(404, "未知登录站点")
    try:
        return web_login.start(site).description()
    except WebBridgeError as error:
        raise HTTPException(409, friendly(error)) from None
    except web_login.LoginBusy as error:
        raise HTTPException(409, str(error)) from None


@router.get("/{id}/frames")
async def frames(id: str):
    session = _session(id)

    async def events():
        with web_login.Stream(session) as stream:
            heartbeat = monotonic() + 15
            while True:
                remaining = max(0, heartbeat - monotonic())
                kind, payload = await asyncio.to_thread(stream.read, min(1, remaining))
                if kind == "end":
                    break
                if kind:
                    yield f"event: {kind}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                if monotonic() >= heartbeat:
                    yield ": heartbeat\n\n"
                    heartbeat = monotonic() + 15

    return StreamingResponse(events(), media_type="text/event-stream", headers={"Cache-Control": "no-store"})


@router.post("/{id}/input", status_code=204)
def send_input(event: Annotated[Mouse | Wheel | Key | Text, Field(discriminator="type")],
               session=Depends(_session)):
    session.input(event.model_dump())
    return Response(status_code=204)


@router.delete("/{id}", status_code=204)
def close(id: str):
    try:
        web_login.close(id)
    except KeyError:
        raise HTTPException(404, "登录会话不存在") from None
    return Response(status_code=204)
