"""Tests for guardrail input redaction with trailing user-role messages (#6275)."""

from typing import Any

import pytest

from strands import Agent
from strands.interventions import Guide, InterventionHandler
from strands.models import Model
from strands.session.file_session_manager import FileSessionManager


class _BlockingModel(Model):
    def update_config(self, **model_config: Any) -> None:
        pass

    def get_config(self) -> dict[str, Any]:
        return {}

    async def structured_output(self, *args: Any, **kwargs: Any):
        yield {}

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        yield {"messageStart": {"role": "assistant"}}
        yield {"contentBlockStart": {"start": {}}}
        yield {"contentBlockDelta": {"delta": {"text": "INPUT BLOCKED"}}}
        yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "guardrail_intervened"}}
        yield {"redactContent": {"redactUserContentMessage": "[REDACTED]"}}


class _Steer(InterventionHandler):
    name = "steer"

    def before_model_call(self, event, **kwargs):
        return Guide(feedback="answer briefly")


def test_guardrail_redacts_blocked_prompt_followed_by_guide_and_persists(tmp_path):
    agent = Agent(
        model=_BlockingModel(),
        interventions=[_Steer()],
        session_manager=FileSessionManager(session_id="s", storage_dir=str(tmp_path)),
        callback_handler=None,
    )
    agent("tell me SECRET-PROMPT")

    user_texts = [m["content"][0]["text"] for m in agent.messages if m["role"] == "user"]
    assert all(text == "[REDACTED]" for text in user_texts)
    assert "SECRET-PROMPT" not in str(agent.messages)

    restored = Agent(
        model=_BlockingModel(),
        session_manager=FileSessionManager(session_id="s", storage_dir=str(tmp_path)),
        callback_handler=None,
    )
    restored_user_texts = [m["content"][0]["text"] for m in restored.messages if m["role"] == "user"]
    assert restored_user_texts == ["[REDACTED]"]


def test_guardrail_redacts_tool_result_followed_by_guide_without_breaking_pairing():
    agent = Agent(
        model=_BlockingModel(),
        callback_handler=None,
    )
    agent.messages = [
        {"role": "user", "content": [{"text": "earlier safe prompt"}]},
        {
            "role": "assistant",
            "content": [{"toolUse": {"toolUseId": "t1", "name": "lookup", "input": {}}}],
        },
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "t1", "status": "success", "content": [{"text": "SECRET-TOOL-DATA"}]}}
            ],
        },
        {"role": "user", "content": [{"text": "answer briefly"}]},
    ]

    agent._redact_last_user_message("[REDACTED]")

    assert agent.messages[0]["content"] == [{"text": "earlier safe prompt"}]
    assert agent.messages[2]["content"][0]["toolResult"]["toolUseId"] == "t1"
    assert agent.messages[2]["content"][0]["toolResult"]["content"] == [{"text": "[REDACTED]"}]
    assert agent.messages[3]["content"] == [{"text": "[REDACTED]"}]


@pytest.mark.asyncio
async def test_guardrail_redacts_trailing_user_run_when_assistant_already_appended():
    agent = Agent(model=_BlockingModel(), callback_handler=None)
    agent.messages = [
        {"role": "user", "content": [{"text": "SECRET-PROMPT"}]},
        {"role": "user", "content": [{"text": "answer briefly"}]},
        {"role": "assistant", "content": [{"text": "INPUT BLOCKED"}]},
    ]

    agent._redact_last_user_message("[REDACTED]")

    assert agent.messages[0]["content"] == [{"text": "[REDACTED]"}]
    assert agent.messages[1]["content"] == [{"text": "[REDACTED]"}]
    assert agent.messages[2]["content"] == [{"text": "INPUT BLOCKED"}]
