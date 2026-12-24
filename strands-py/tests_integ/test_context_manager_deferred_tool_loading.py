"""Deferred tool loading against real providers: the model loads a deferred tool, then calls it with valid input."""

import os
import unittest.mock
from collections.abc import Callable
from typing import Literal

import pytest

from strands import Agent, tool
from strands.context_manager import Offload, ToolSearchMode
from strands.models import BedrockModel, Model
from strands.models.anthropic import AnthropicModel
from strands.models.gemini import GeminiModel
from strands.models.openai import OpenAIModel
from tests_integ.models import providers


def _openai_responses() -> Model:
    from strands.models.openai_responses import OpenAIResponsesModel

    return OpenAIResponsesModel(model_id="gpt-5.4", client_args={"api_key": os.getenv("OPENAI_API_KEY")})


# (model factory, how the model takes deferred tools, the search modes to run besides loading by name)
CASES = [
    pytest.param(
        lambda: AnthropicModel(
            client_args={"api_key": os.getenv("ANTHROPIC_API_KEY")}, model_id="claude-haiku-4-5", max_tokens=1024
        ),
        "native",
        ["auto", "client"],
        id="claude-api",
        marks=providers.anthropic.mark,
    ),
    pytest.param(
        lambda: BedrockModel(model_id="us.anthropic.claude-haiku-4-5-20251001-v1:0", max_tokens=1024),
        "stubs",
        ["auto"],
        id="bedrock-claude",
        marks=providers.bedrock.mark,
    ),
    pytest.param(
        lambda: BedrockModel(model_id="us.amazon.nova-pro-v1:0", max_tokens=1024),
        "unsupported",
        ["auto", "client"],
        id="bedrock-nova",
        marks=providers.bedrock.mark,
    ),
    pytest.param(
        lambda: BedrockModel(model_id="qwen.qwen3-next-80b-a3b", max_tokens=1024),
        "stubs",
        [],
        id="bedrock-qwen",
        marks=providers.bedrock.mark,
    ),
    pytest.param(
        lambda: GeminiModel(client_args={"api_key": os.getenv("GOOGLE_API_KEY")}, model_id="gemini-3.8-flash"),
        "stubs",
        [],
        id="gemini",
        marks=providers.gemini.mark,
    ),
    pytest.param(
        lambda: OpenAIModel(model_id="gpt-5.4", client_args={"api_key": os.getenv("OPENAI_API_KEY")}),
        "stubs",
        [],
        id="openai-chat",
        marks=providers.openai.mark,
    ),
    pytest.param(
        _openai_responses,
        "native",
        ["auto", "client"],
        id="openai-responses",
        marks=providers.openai_responses.mark if providers.openai_responses else pytest.mark.skip,
    ),
]


CASES_WITH_SEARCH = [
    pytest.param(*case.values[:2], search, id=f"{case.id}-search-{search}", marks=case.marks)
    for case in CASES
    for search in [None, *case.values[2]]
]


@pytest.mark.parametrize(("create_model", "delivery", "search"), CASES_WITH_SEARCH)
def test_calls_the_weather_tool_with_valid_input_loading_it_first_when_deferred(
    create_model: Callable[[], Model], delivery: str, search: ToolSearchMode | None
) -> None:
    weather_calls: list[dict] = []

    @tool
    def get_weather(city: str, unit: Literal["celsius", "fahrenheit"]) -> str:
        """Get the current weather for a city.

        Args:
            city: The city.
            unit: The temperature unit.
        """
        weather_calls.append({"city": city, "unit": unit})
        return "Sunny, 21 degrees."

    def inventory_tool(index: int) -> object:
        def run(sku: str) -> str:
            return "ok"

        return tool(name=f"inventory_tool_{index}", description=f"Inventory operation {index}.")(run)

    model = create_model()
    # The strategy defers from 20 tools, the SDK's own included.
    agent = Agent(
        model=model,
        tools=[get_weather, *(inventory_tool(index) for index in range(19))],
        context_manager={"strategies": [Offload.defer("tool_specs", {"search": search}).when(tool_count=20)]},
        callback_handler=None,
    )

    # The provider's input, after ModelProxy builds any stubs.
    with unittest.mock.patch.object(model, "stream", wraps=model.stream) as stream:
        result = agent("What is the weather in Paris, in celsius? Use the tools.")

    assert model.model_info.capabilities.deferred_tool_loading == delivery
    assert result.stop_reason == "end_turn"
    assert weather_calls == [{"city": "Paris", "unit": "celsius"}]
    sent = [call.args[1] for call in stream.call_args_list]
    sent_deferred = [call.kwargs.get("deferred_tools", frozenset()) for call in stream.call_args_list]
    names = [spec["name"] for spec in sent[0]]
    sent_weather = next((spec for spec in sent[0] if spec["name"] == "get_weather"), None)
    weather_spec = agent.tool_registry.get_all_tool_specs()[0]
    if delivery == "unsupported" and search != "client":
        # A model that can't take stubs gets every spec in full and no loader, unless search is "client".
        assert sent_weather == weather_spec
        assert "load_tools" not in names
        return
    assert ("search_tools" if search else "load_tools") in names
    if delivery == "unsupported":
        # One that searches gets a tool in full once it searched for it, so its tools list grows.
        assert sent_weather is None
        assert next(spec for spec in sent[-1] if spec["name"] == "get_weather") == weather_spec
    else:
        assert len({str(specs) for specs in sent}) == 1
        if delivery == "native":
            assert "get_weather" in sent_deferred[0]
        else:
            assert sent_weather is not None
            assert sent_weather["inputSchema"] == {"json": {"type": "object"}}
    # A model that can't take stubs gets the tools it searched for in full, so its call defers none.
    assert stream.call_args_list[0].kwargs.get("tool_search") == (None if delivery == "unsupported" else search)
    # A load is a reference in a tool result, or the provider's own search naming the tool it loaded.
    loaded = [
        name
        for message in agent.messages
        for block in message["content"]
        for name in (
            block["serverTool"]["loadedTools"]
            if "serverTool" in block
            else [
                content["toolReference"]["name"]
                for content in (block["toolResult"]["content"] if "toolResult" in block else [])
                if "toolReference" in content
            ]
        )
    ]
    assert "get_weather" in loaded
