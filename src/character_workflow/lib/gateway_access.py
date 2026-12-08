"""Gateway route and upstream-member permissions; never relay to another gateway."""
from character_workflow.lib import model_routes
from character_workflow.lib.gateway_keys import GatewayKeyRecord


def member_in_scope(key: GatewayKeyRecord, member: model_routes.RouteMember) -> bool:
    """这把密钥能不能用这个路由成员（某供应商的某个模型）。范围判定的唯一来源（第 7 批）：
    成员列表、执行时挑成员、文本中转、「自动」都只用它。"""
    if key.scope is None:
        return True
    entry = next((item for item in key.scope if item.alias == member.alias), None)
    return entry is not None and (entry.models is None or member.model_id in entry.models)


def text_wire_protocol(protocol: str | None) -> str | None:
    from character_workflow.lib.llm_protocols import OPENAI_CHAT, OPENAI_RESPONSES, TEXT_PROTOCOLS
    if protocol not in TEXT_PROTOCOLS:
        return None
    return OPENAI_RESPONSES if protocol == OPENAI_RESPONSES else OPENAI_CHAT


def member_relayable(modality: str, member: model_routes.RouteMember, wire_protocol: str | None = None) -> bool:
    if member.provider == "web_account":
        return False
    if modality != "text":
        return True
    wire = text_wire_protocol(member.protocol)
    return wire is not None and (wire_protocol is None or wire == wire_protocol)


def route_visible(key: GatewayKeyRecord, route: model_routes.ModelRoute) -> bool:
    # 未计价的路由限额密钥也能用（飙哥 2026-11-18 定）：额度用光后由受理时的额度检查一律拦下。
    return any(
        m.provider != "atelier" and member_in_scope(key, m) and member_relayable(route.modality, m)
        for m in route.members)


def check_route(key: GatewayKeyRecord, modality, route_id: str) -> model_routes.ModelRoute:
    from character_workflow.lib.gateway_tasks import GatewayRequestError

    try:
        route = model_routes.find_route(modality, route_id)
    except model_routes.NoSuchRouteError as error:
        raise GatewayRequestError(404, f"网关没有模型 {route_id}") from error
    if not any(m.provider != "atelier" for m in route.members):
        raise GatewayRequestError(404, f"网关没有模型 {route_id}")
    if not route_visible(key, route):
        raise GatewayRequestError(403, f"这把密钥不能用模型 {route_id}")
    return route
