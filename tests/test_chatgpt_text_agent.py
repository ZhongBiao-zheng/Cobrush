import pytest

from character_workflow.lib import keys
from tests.test_canvas_agent_empty_reply import responses, _sse

pytest_plugins = ("tests.fakes.chatgpt_text",)


@pytest.mark.asyncio
async def test_agent_replays_tools_and_renews_token(subscription, upstream):
    from types import SimpleNamespace

    from agents import Runner, function_tool

    from character_workflow.lib import agent_usage, canvas_agent_models, canvas_agent_runtime

    calls, replies, tokens = upstream
    invoked = []

    @function_tool
    def lookup() -> str:
        """Return the fixture value."""
        invoked.append(True)
        return "found"

    tool = {
        "type": "function_call",
        "id": "fc_1",
        "call_id": "call_1",
        "name": "lookup",
        "arguments": "{}",
        "status": "completed",
    }
    end = {
        "id": "r1",
        "object": "response",
        "created_at": 1,
        "status": "completed",
        "model": "text-example",
        "output": [tool],
        "tools": [],
        "tool_choice": "auto",
        "parallel_tool_calls": False,
        "usage": {"input_tokens": 12, "output_tokens": 3, "total_tokens": 15},
    }
    events = [
        ("response.created", {"response": {**end, "status": "in_progress", "output": []}}),
        ("response.output_item.added", {"item": tool, "output_index": 0}),
        ("response.output_item.done", {"item": tool, "output_index": 0}),
        ("response.completed", {"response": end}),
    ]
    replies.extend(
        [
            (
                200,
                _sse(
                    [
                        (name, {"type": name, "sequence_number": i, **data})
                        for i, (name, data) in enumerate(events)
                    ]
                ),
            ),
            (200, responses("完成")),
        ]
    )
    models = canvas_agent_models.list_chat_models()["models"]
    assert [m["model"] for m in models] == ["text-example"]
    agent = canvas_agent_runtime.build_agent(
        SimpleNamespace(model_alias="sub", model="text-example", effort=None),
        workspace=SimpleNamespace(
            event="test", tools=lambda: [lookup], instructions=lambda _: "Use lookup"
        ),
    )
    result = Runner.run_streamed(agent, "lookup", context=SimpleNamespace(waits=None, choices=None))
    async for _ in result.stream_events():
        pass
    assert result.final_output == "完成" and invoked == [True]
    assert tokens == [None, None]
    for index, (headers, body) in enumerate(calls, 1):
        assert {k.lower(): v for k, v in headers.items()}[
            "authorization"
        ] == f"Bearer fixture-{index}"
        assert body["stream"] and body["store"] is False and "previous_response_id" not in body
    assert any(
        i.get("type") == "function_call_output" and i["output"] == "found"
        for i in calls[1][1]["input"]
    )
    row = agent_usage.record_request(
        project_id=None,
        session_id="session",
        key=keys.find_by_alias("sub"),
        alias="sub",
        model="text-example",
        input_tokens=12,
        output_tokens=3,
        cached_tokens=0,
    )
    assert (row["cost_cny"], row["cost_source"], row["output_tokens"]) == (0, "subscription", 3)
