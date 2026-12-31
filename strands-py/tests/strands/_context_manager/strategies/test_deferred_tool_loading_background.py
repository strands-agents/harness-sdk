"""A background call to a tool the same response's provider search loaded."""

import asyncio
import json
import types
import unittest.mock
from typing import Any

import pytest
from anthropic.types import ServerToolUseBlock, TextBlock, ToolSearchToolResultBlock, ToolUseBlock

from strands import Agent, tool
from strands._context_manager.strategies.offload import Offload
from strands.hooks import AfterToolsEvent, BeforeToolCallEvent
from strands.models.anthropic import AnthropicModel


def _event(payload: dict, **attrs: Any) -> Any:
    return unittest.mock.Mock(model_dump=lambda: payload, **attrs)


def _events(blocks: list[Any], stop_reason: str) -> list[Any]:
    """Anthropic stream events for one assistant message made of these blocks."""
    out = [_event({"type": "message_start", "message": {"role": "assistant"}}, type="message_start")]
    for index, block in enumerate(blocks):
        start = block.model_copy(update={"input": {}}) if hasattr(block, "input") else block
        out.append(
            _event(
                {"type": "content_block_start", "index": index, "content_block": start.model_dump()},
                type="content_block_start",
                index=index,
                content_block=start,
            )
        )
        if hasattr(block, "input"):
            delta = {"type": "input_json_delta", "partial_json": json.dumps(block.input)}
            out.append(
                _event(
                    {"type": "content_block_delta", "index": index, "delta": delta},
                    type="content_block_delta",
                    index=index,
                    delta=types.SimpleNamespace(**delta),
                )
            )
        elif isinstance(block, TextBlock):
            delta = {"type": "text_delta", "text": block.text}
            out.append(
                _event(
                    {"type": "content_block_delta", "index": index, "delta": delta},
                    type="content_block_delta",
                    index=index,
                    delta=types.SimpleNamespace(**delta),
                )
            )
        out.append(_event({"type": "content_block_stop", "index": index}, type="content_block_stop", index=index))
    out.append(unittest.mock.Mock(type="message_stop", message=types.SimpleNamespace(stop_reason=stop_reason)))
    return out


def _stream_context(events: list[Any]) -> Any:
    stream = unittest.mock.AsyncMock()

    async def aiter_events(self: Any) -> Any:
        for event in events:
            yield event

    stream.__aiter__ = aiter_events
    stream.get_final_message.return_value = unittest.mock.Mock(
        usage=unittest.mock.Mock(model_dump=lambda: {"input_tokens": 10, "output_tokens": 5})
    )
    context = unittest.mock.AsyncMock()
    context.__aenter__.return_value = stream
    return context


def _search_then_call(loaded: list[str], calls: list[dict]) -> list[Any]:
    """Claude's tool search loads the tools, then the same response calls them."""
    return _events(
        [
            ServerToolUseBlock(
                type="server_tool_use", id="srvtoolu_1", name="tool_search_tool_bm25", input={"query": "fetch a page"}
            ),
            ToolSearchToolResultBlock.model_validate(
                {
                    "type": "tool_search_tool_result",
                    "tool_use_id": "srvtoolu_1",
                    "content": {
                        "type": "tool_search_tool_search_result",
                        "tool_references": [{"type": "tool_reference", "tool_name": name} for name in loaded],
                    },
                }
            ),
            *(ToolUseBlock(type="tool_use", **call) for call in calls),
        ],
        "tool_use",
    )


def _build(first_response: list[Any], max_concurrency: int | None = None) -> tuple[Agent, list[str]]:
    fetched: list[str] = []
    queue = [first_response]
    client = unittest.mock.Mock()
    client.messages.stream.side_effect = lambda **request: _stream_context(
        queue.pop(0) if queue else _events([TextBlock(type="text", text="done")], "end_turn")
    )

    @tool
    async def fetch_page(url: str) -> str:
        """Fetches a web page.

        Args:
            url: The page.
        """
        fetched.append(url)
        await asyncio.sleep(0.01)
        return f"fetched {url}"

    @tool
    def deploy(target: str) -> str:
        """Deploys to a target.

        Args:
            target: The target.
        """
        return f"deployed {target}"

    background_tasks: dict[str, Any] = {"always": ["fetch_page"]}
    if max_concurrency is not None:
        background_tasks["max_concurrency"] = max_concurrency
    agent = Agent(
        model=AnthropicModel(client=client, model_id="claude-haiku-4-5", max_tokens=1024),
        tools=[fetch_page, deploy],
        context_manager={"strategies": [Offload.defer("tool_specs", {"search": "auto"})]},
        background_tasks=background_tasks,
        callback_handler=None,
    )
    return agent, fetched


def _fetch_calls(count: int) -> list[dict]:
    return [
        {"id": f"toolu_fetch_{index}", "name": "fetch_page", "input": {"url": f"https://example.com/{index}"}}
        for index in range(count)
    ]


def _refusals(agent: Agent) -> int:
    return json.dumps(agent.messages, default=str).count("was called before its parameters were loaded")


@pytest.mark.asyncio
async def test_runs_when_another_call_of_the_response_waits_for_approval_and_the_call_starts_later():
    deploy_call = {"id": "toolu_deploy", "name": "deploy", "input": {"target": "prod"}}
    agent, fetched = _build(_search_then_call(["fetch_page", "deploy"], [*_fetch_calls(5), deploy_call]))

    def approve(event: BeforeToolCallEvent) -> None:
        if event.tool_use["name"] != "deploy":
            return
        if event.interrupt("approve-deploy", reason="Deploy to prod?") != "yes":
            event.cancel_tool = "denied"

    agent.hooks.add_callback(BeforeToolCallEvent, approve)

    first = await agent.invoke_async("Fetch the pages, then deploy.")
    assert first.stop_reason == "interrupt"
    # The fifth background call gets its slot while the approval waits.
    await asyncio.sleep(0.1)
    await agent.invoke_async([{"interruptResponse": {"interruptId": first.interrupts[0].id, "response": "yes"}}])

    assert _refusals(agent) == 0
    assert len(fetched) == 5


@pytest.mark.asyncio
async def test_runs_when_queued_behind_another_and_an_after_tools_event_hook_awaits():
    agent, fetched = _build(_search_then_call(["fetch_page"], _fetch_calls(2)), max_concurrency=1)

    async def wait(event: AfterToolsEvent) -> None:
        await asyncio.sleep(0.05)

    agent.hooks.add_callback(AfterToolsEvent, wait)

    await agent.invoke_async("Fetch the pages.")

    assert _refusals(agent) == 0
    assert len(fetched) == 2


@pytest.mark.asyncio
async def test_runs_when_it_starts_at_once():
    agent, fetched = _build(_search_then_call(["fetch_page"], _fetch_calls(1)))

    await agent.invoke_async("Fetch the page.")

    assert _refusals(agent) == 0
    assert len(fetched) == 1
