"""Browser-only permission management. Agent tools can only submit requests."""
from fastapi import APIRouter

from character_workflow.lib import agent_permissions as permissions
from viewer_server.connection_auth import ConnectionError

router = APIRouter(prefix="/api/agent-permissions")


@router.get("")
def list_permissions():
    return permissions.list_permissions_state()


@router.post("/pending/{request_id}/approve")
def approve(request_id: str):
    try:
        return permissions.approve_request(request_id)
    except KeyError:
        raise ConnectionError("NOT_FOUND", "申请不存在", 404) from None
    except permissions.PermanentlyDenied as error:
        raise ConnectionError(str(error), "此目标禁止授权", 403) from None


@router.post("/pending/{request_id}/deny")
def deny(request_id: str):
    try:
        return permissions.deny_request(request_id)
    except KeyError:
        raise ConnectionError("NOT_FOUND", "申请不存在", 404) from None


@router.delete("/grants/{grant_id}")
def revoke(grant_id: str):
    try:
        return permissions.revoke_grant(grant_id)
    except KeyError:
        raise ConnectionError("NOT_FOUND", "授权不存在", 404) from None
