"""Local canvas recipe library and incremental application."""
from contextlib import contextmanager
from typing import Any

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from character_workflow.lib import canvas_recipes as recipes
from character_workflow.lib.canvas_tool_common import CanvasToolError
from character_workflow.lib.schemas import CanvasPoint
from viewer_server.routes import _canvas_if_match

router = APIRouter(prefix="/api")
capture_router = APIRouter(prefix="/api")


class CaptureRecipe(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str
    node_ids: list[str] = Field(min_length=1)
    name: str
    description: str = ""
    params: list[dict[str, Any]] | None = None
    replacements: list[dict[str, str]] | None = None


class UpdateRecipe(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = None
    description: str | None = None
    params: list[dict[str, Any]] | None = None
    ops: list[dict[str, Any]] | None = None


class ApplyRecipe(BaseModel):
    model_config = ConfigDict(extra="forbid")
    param_values: dict[str, Any] = Field(default_factory=dict)
    center: CanvasPoint | None = None
    expected_revision: int | None = Field(default=None, ge=0)


@contextmanager
def _errors():
    try:
        yield
    except CanvasToolError as error:
        status = 409 if error.code == "DOCUMENT_CONFLICT" else error.status
        raise HTTPException(status, error.message) from error
    except (KeyError, FileNotFoundError):
        raise HTTPException(404, "找不到配方、画布或所选节点") from None
    except (ValueError, PermissionError) as error:
        raise HTTPException(422, str(error)) from error


@router.get("/library/recipes")
def list_recipes():
    return {"items": recipes.list_recipes()}


@capture_router.post("/library/recipes/capture", status_code=201)
def capture_recipe(body: CaptureRecipe):
    with _errors():
        return recipes.capture_recipe(**body.model_dump())


@router.get("/library/recipes/{recipe_id}")
def get_recipe(recipe_id: str):
    with _errors():
        return recipes.get_recipe(recipe_id)


@router.patch("/library/recipes/{recipe_id}")
def update_recipe(recipe_id: str, body: UpdateRecipe):
    with _errors():
        return recipes.update_recipe(recipe_id, **body.model_dump(exclude_unset=True))


@router.delete("/library/recipes/{recipe_id}")
def delete_recipe(recipe_id: str):
    with _errors():
        return recipes.delete_recipe(recipe_id)


@router.post("/canvas/projects/{project_id}/recipes/{recipe_id}/apply")
def apply_recipe(project_id: str, recipe_id: str, body: ApplyRecipe = ApplyRecipe(),
                 if_match: str | None = Header(default=None, alias="If-Match")):
    with _errors():
        revision = body.expected_revision
        if if_match is not None:
            header_revision = _canvas_if_match(if_match, "画布")
            if revision is not None and revision != header_revision:
                raise ValueError("If-Match 与 expected_revision 不一致")
            revision = header_revision
        return recipes.apply_recipe(project_id, recipe_id, body.param_values, expected_revision=revision,
                                    center=body.center.model_dump() if body.center else None)
