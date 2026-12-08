import pytest

from character_workflow.lib import chatgpt_auth, chatgpt_models, data_root, keys
from character_workflow.lib.callers import dispatch_text
from character_workflow.lib.callers.openai_text import OpenAITextError
from tests.test_canvas_agent_empty_reply import responses, _sse


pytest_plugins = ("tests.fakes.chatgpt_text",)


def test_refresh_replaces_snapshot_and_keeps_legacy_record(subscription, caplog):
    assert [m.id for m in keys.find_by_alias("sub").models] == ["gpt-image-2", "text-example"]
    model = keys.find_by_alias("sub").models[-1]
    assert model.reasoning_levels == ["high"] and model.input_modalities == ["text", "image"]
    keys.patch_key("sub", {"enabled": False})
    assert [m.id for m in keys.find_by_alias("sub").models] == ["gpt-image-2", "text-example"]
    assert "text-example" not in data_root.keys_file().read_text()
    assert "private-fixture" not in chatgpt_models.snapshot_path("sub").read_text() + caplog.text
    subscription.write_text("bad")
    assert chatgpt_models.refresh("sub")["hint"] == "先打开一次 Codex"
    assert len(keys.find_by_alias("sub").models) == 2
    subscription.write_text('{"models":[]}')
    assert chatgpt_models.refresh("sub")["count"] == 0
    assert [m.id for m in keys.find_by_alias("sub").models] == ["gpt-image-2"]
    keys.delete_key("sub")
    assert not chatgpt_models.snapshot_path("sub").exists()


def test_node_posts_stream_and_rotates_rejected_token(subscription, upstream):
    calls, replies, tokens = upstream
    delta = _sse(
        [("response.output_text.delta", {"type": "response.output_text.delta", "delta": "你好"})]
    )
    replies.extend([(401, b"{}"), (200, delta + responses("你好"))])
    used = []
    assert dispatch_text(
        prompt="你好",
        model="text-example",
        alias="sub",
        params={"temperature": 1, "max_tokens": 200, "reasoning_effort": "high"},
        on_text_usage=lambda key, u: used.append(u),
    ) == ["你好"]
    headers, body = calls[-1]
    assert tokens == [None, "fixture-1"]
    assert {k.lower(): v for k, v in headers.items()}["authorization"] == "Bearer fixture-2"
    assert "originator" not in {k.lower() for k in headers}
    assert body == {
        "model": "text-example",
        "instructions": "",
        "input": "你好",
        "store": False,
        "stream": True,
        "reasoning": {"effort": "high"},
    }
    assert used[0]["input_tokens"] == 100


@pytest.mark.parametrize("statuses", [[401, 401], [200]])
def test_node_rejected_login_and_interrupted_stream(subscription, upstream, statuses):
    calls, replies, _ = upstream
    replies.extend((code, b"{}" if code == 401 else b"data: [DONE]\n\n") for code in statuses)
    with pytest.raises(
        (OpenAITextError, chatgpt_auth.ChatGPTAuthError), match="登录已失效|响应中断"
    ):
        dispatch_text(prompt="test", model="text-example", alias="sub")
    assert len(calls) == len(statuses)
