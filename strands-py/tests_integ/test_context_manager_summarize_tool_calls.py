"""Summarizing a tool-call history against real providers.

Regression tests for https://github.com/strands-agents/harness-sdk/issues/5291: summarizing a history that
holds a tool call takes a single summarizer request on every provider, and the summary reflects the call.
"""

import unittest.mock

import pytest

from strands import Agent
from strands.context_manager import ContextState, Offload
from strands.types.content import ContentBlock, Message, Messages
from strands.types.tools import ToolResult, ToolUse
from tests_integ.models import providers

ORDER_ID = "ORD-48213"
# The default instructions ask for what was about to happen next, which some models (gpt-4o) answer by describing
# the pending lookup instead of its result; these make the result's identifiers part of what the summary must keep.
SUMMARY_INSTRUCTIONS = (
    "Summarize the conversation above, including the result of every tool call. Keep every identifier, tracking"
    " number and date exactly as written. Output only the summary."
)

PROVIDERS = [
    pytest.param(provider, id=provider.id, marks=provider.mark)
    for provider in [providers.openai_responses, providers.openai, providers.bedrock, providers.anthropic]
    if provider is not None
]


def _tool_call_history() -> Messages:
    tool_use = ToolUse(toolUseId="call_1", name="lookup_order", input={"orderId": ORDER_ID})
    tool_result = ToolResult(
        toolUseId="call_1",
        status="success",
        content=[{"text": "Shipped via FedEx, tracking FX-7731, arriving Thursday."}],
    )
    return [
        Message(role="user", content=[ContentBlock(text="Where is my order?")]),
        Message(role="assistant", content=[ContentBlock(toolUse=tool_use)]),
        Message(role="user", content=[ContentBlock(toolResult=tool_result)]),
        Message(role="assistant", content=[ContentBlock(text="Your order shipped and arrives Thursday.")]),
        Message(role="user", content=[ContentBlock(text="Thanks. Can I change the delivery address?")]),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", PROVIDERS)
async def test_summarize_tool_call_history_in_single_request(provider: providers.ProviderInfo) -> None:
    model = provider.create_model()
    agent = Agent(model=model, messages=_tool_call_history(), callback_handler=None)
    strategy = Offload.summarize("*", {"model": model, "system_prompt": SUMMARY_INSTRUCTIONS}).when(
        context_utilization="50%", preserve_recent=2
    )

    with unittest.mock.patch.object(model, "stream", wraps=model.stream) as stream:
        acted = await strategy.apply(ContextState(messages=agent.messages, agent=agent, utilization=1.0))

    assert acted is True
    assert stream.call_count == 1
    summaries = [
        block["text"]
        for message in agent.messages
        for block in message["content"]
        if block.get("text", "").startswith("[Summarized: earlier messages")
    ]
    assert len(summaries) == 1
    assert "FX-7731" in summaries[0]
