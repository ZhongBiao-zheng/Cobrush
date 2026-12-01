import json
from types import SimpleNamespace

import httpx2
import pytest

from character_workflow.lib import canvas_agent_runtime as runtime
from character_workflow.lib.llm_protocols import agent_cache, transport


MESSAGES = [{"role": "system", "content": "rules"}, {"role": "user", "content": "hello"}]
MARK = {"type": "ephemeral"}


@pytest.mark.parametrize(("host", "model", "protocol", "field", "parallel"), [
    ("api.openai.com", "gpt-4.1", "openai-chat", "prompt_cache_key", True),
    ("api.openai.com", "gpt-5", "openai-responses", "prompt_cache_key", True),
    ("openrouter.ai", "openai/gpt-4.1", "openai-chat", "prompt_cache_key", True),
    ("openrouter.ai", "anthropic/claude-sonnet-4", "openai-chat", "cache_control", True),
    ("openrouter.ai", "google/gemini-2.5-pro", "openai-chat", "cache_control", True),
    ("openrouter.ai", "unknown/model", "openai-chat", None, False),
    ("tokendance.space", "seed-2.0-lite", "openai-chat", "prompt_cache_key", False),
    ("tokendance.space", "gpt-4.1", "openai-chat", None, False),
    ("api.anthropic.com", "claude-sonnet-4", "anthropic-messages", "cache_control", True),
    ("api.anthropic.com", "claude-sonnet-4", "openai-chat", None, False),
    ("other.invalid", "claude-sonnet-4", "anthropic-messages", None, False),
    ("other.invalid", "gpt-4.1", "openai-chat", None, False),
    ("google.invalid", "gemini-2.5-pro", "gemini-generate-content", None, True),
])
async def test_agent_wire_cache_and_parallel_settings(monkeypatch, host, model, protocol, field, parallel):
    seen = []
    def upstream(request):
        seen.append(json.loads(request.content))
        return httpx2.Response(403, json={"error": {"message": "fixture stop"}})

    from openai import PermissionDeniedError
    from character_workflow.lib import keys

    key = keys.KeySpec(provider="custom", base_url=f"https://{host}/v1", access_key="fixture", alias="fake",
                       created_at="test", text_protocol=protocol,
                       models=[keys.ModelSpec(id=model, name=model, modality="text", protocol=protocol)])
    monkeypatch.setattr(runtime.keys, "find_by_alias", lambda _: key)
    monkeypatch.setattr(transport, "direct_or_proxied", lambda _: httpx2.MockTransport(upstream))
    workspace = SimpleNamespace(event="test", instructions=lambda _: "rules", tools=lambda: [])
    session = SimpleNamespace(model=model, model_alias="fake", session_id="session-1", effort=None)
    agent = runtime.build_agent(session, workspace=workspace)
    assert agent.model_settings.parallel_tool_calls is (True if parallel else None)
    async with agent.model._client as client:
        with pytest.raises(PermissionDeniedError):
            if protocol == "openai-responses":
                await client.responses.create(model=model, input="hello")
            else:
                await client.chat.completions.create(model=model, messages=MESSAGES)
    [body] = seen
    if field == "prompt_cache_key":
        assert body[field] == session.session_id and "cache_control" not in json.dumps(body)
    elif field == "cache_control":
        assert json.dumps(body).count('"cache_control"') == 2
        system = body["system"] if protocol == "anthropic-messages" else body["messages"][0]["content"]
        assert system == [{"type": "text", "text": "rules", "cache_control": MARK}]
        assert body["messages"][-1]["content"] == [{"type": "text", "text": "hello", "cache_control": MARK}]
    else:
        assert not any(f in json.dumps(body) for f in ("cache_control", "prompt_cache_key"))


@pytest.mark.parametrize(("status", "message", "count"), [
    (400, "Unknown parameter: 'prompt_cache_key'", 2),
    (422, "prompt_cache_key is not supported", 2),
    (400, "unsupported image input", 1),
    (400, "unsupported image input; payload included prompt_cache_key", 1),
    (408, "unknown parameter: prompt_cache_key", 1),
    (500, "unknown parameter: prompt_cache_key", 1),
])
async def test_rejection_retries_once_and_remembers_exact_endpoint_and_model(monkeypatch, status, message, count):
    from character_workflow.lib.direct_text_retry import DirectTextTransport

    monkeypatch.setattr(agent_cache, "_disabled", set())
    seen = []
    def upstream(request):
        seen.append(json.loads(request.content))
        return httpx2.Response(status, json={"error": {"message": message}})
    async def send(model):
        policy = agent_cache.CachePolicy("openai", "https://api.openai.com/v1", model, "openai-chat")
        wrapper = DirectTextTransport(httpx2.MockTransport(upstream), cache_policy=policy, session_id="abc")
        async with httpx2.AsyncClient(transport=wrapper) as client:
            response = await client.post("https://api.openai.com/v1/chat/completions",
                                         json={"model": model, "messages": MESSAGES})
            assert response.status_code == status and response.json()["error"]["message"] == message
    await send("gpt-4.1")
    assert len(seen) == count and seen[0]["prompt_cache_key"] == "abc"
    if count == 2:
        assert seen[1] == {k: v for k, v in seen[0].items() if k != "prompt_cache_key"}
        await send("gpt-4.1")
        assert len(seen) == 3 and seen[-1] == seen[1]
        await send("gpt-5")
        assert len(seen) == 5 and seen[-2]["prompt_cache_key"] == "abc"


@pytest.mark.parametrize(("statuses", "marks"), [
    ([503, 503, 400, 504, 504, 200], [True, True, True]),
    ([503, 400, 504, 200], [True, True, False]),
    ([400, 504, 200], [True, False]),
])
async def test_fallback_and_backoff_share_send_budget(monkeypatch, statuses, marks):
    from character_workflow.lib import direct_text_retry as retry

    monkeypatch.setattr(agent_cache, "_disabled", set())
    monkeypatch.setattr(retry, "BACKOFF", (0, 0))
    seen = []
    def send(req):
        seen.append("prompt_cache_key" in json.loads(req.content))
        return httpx2.Response(statuses[len(seen) - 1], json={"error": {
            "code": "unknown_parameter", "param": "prompt_cache_key"}})
    policy = agent_cache.CachePolicy("openai", "https://api.openai.com", "gpt-4", "openai-chat")
    wrapper = retry.DirectTextTransport(httpx2.MockTransport(send), cache_policy=policy, session_id="session")
    async with httpx2.AsyncClient(transport=wrapper) as client:
        response = await client.post("https://api.openai.com", json={"messages": MESSAGES})
    assert seen == marks and response.status_code == statuses[len(marks) - 1]


def test_router_counts_preexisting_breakpoints_and_stabilizes_tool_content(monkeypatch):
    from character_workflow.lib.llm_protocols import ProtocolError

    monkeypatch.setattr(agent_cache, "_disabled", set())
    policy = agent_cache.CachePolicy("custom", "https://openrouter.ai", "anthropic/claude-x", "openai-chat")
    body = {"messages": [*MESSAGES, {"role": "tool", "content": "a", "tool_call_id": "c"}]}
    marked, paths = policy.apply(body, "s")
    assert paths == {"messages.0.content.0.cache_control", "messages.2.content.0.cache_control"}
    later, _ = policy.apply({"messages": [*body["messages"], {"role": "user", "content": "b"}]}, "s")
    assert later["messages"][2]["content"] == [{"type": "text", "text": "a"}]
    assert marked["messages"][2]["content"][0] == {**later["messages"][2]["content"][0], "cache_control": MARK}
    for existing in range(5):
        limited, added = policy.apply({**body, "tools": [{"cache_control": MARK}] * existing}, "s")
        assert len(added) == min(4 - existing, 2)
        assert json.dumps(limited).count('"cache_control"') == existing + len(added)
    with pytest.raises(ProtocolError):
        policy.apply({**body, "tools": [{"cache_control": MARK}] * 5}, "s")


@pytest.mark.parametrize(("error", "extra", "accepted"), [
    ({"param": "tools[0].function.parameters.properties.cache_control"}, {}, False),
    ({"param": "messages[0].content[1].cache_control"}, {}, False),
    ({"param": "messages[0].content[0].cache_control"}, {"usage": None}, True),
    ({"param": "messages[0].content[0].cache_control"}, {"usage": {}}, True),
    ({"param": "messages[0].content[0].cache_control"}, {"usage": {"input_tokens": None}}, True),
    ({"param": "messages[0].content[0].cache_control"}, {"usage": {"total_tokens": 0}}, False),
    ({"param": "messages[0].content[0].cache_control"}, {"usage": {"prompt_tokens": 10}}, False),
    ({"message": "unknown field: cache_control"}, {}, False),
    ({"message": "unknown field: tools[0].messages[0].content[0].cache_control"}, {}, False),
    ({"message": "unknown field: messages[0].content[0].cache_control"}, {}, True),
    ({"param": "messages[0].content[0].cache_control"}, {}, True),
])
def test_reject_only_inserted_paths_without_usage(monkeypatch, error, extra, accepted):
    monkeypatch.setattr(agent_cache, "_disabled", set())
    policy = agent_cache.CachePolicy("custom", "https://openrouter.ai", "anthropic/claude-x", "openai-chat")
    _, paths = policy.apply({"messages": MESSAGES}, "s")
    body = {"error": {"code": "unknown_parameter", **error}, **extra}
    assert policy.reject(400, json.dumps(body).encode(), paths) is accepted
