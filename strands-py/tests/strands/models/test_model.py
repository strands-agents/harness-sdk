import asyncio
import json
import logging
import math
import threading
import warnings
from unittest.mock import MagicMock

import pytest
from pydantic import BaseModel

from strands.agent.agent_metadata import AgentMetadata
from strands.hooks.events import AfterInvocationEvent
from strands.models import CacheConfig, ModelCapabilities, ModelInfo, ModelLimits, SummarizeResult
from strands.models import Model as SAModel
from strands.models._model_info import lookup_model_info
from strands.models._summarize import _SUMMARIZE_GUARD, DEFAULT_SUMMARIZE_INSTRUCTIONS
from strands.models.model import (
    _CANCELLED,
    _EXHAUSTED,
    _await_unless_cancelled,
    _estimate_tokens_with_heuristic,
    _ModelPlugin,
    _read_unless_cancelled,
)


class Person(BaseModel):
    name: str
    age: int


class TestModel(SAModel):
    def update_config(self, **model_config):
        return model_config

    def get_config(self):
        return

    async def structured_output(self, output_model, prompt=None, system_prompt=None, **kwargs):
        yield {"output": output_model(name="test", age=20)}

    async def stream(self, messages, tool_specs=None, system_prompt=None):
        yield {"messageStart": {"role": "assistant"}}
        yield {"contentBlockStart": {"start": {}}}
        yield {"contentBlockDelta": {"delta": {"text": f"Processed {len(messages)} messages"}}}
        yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "end_turn"}}
        yield {
            "metadata": {
                "usage": {"inputTokens": 10, "outputTokens": 15, "totalTokens": 25},
                "metrics": {"latencyMs": 100},
            }
        }


@pytest.fixture
def model():
    return TestModel()


@pytest.fixture
def messages():
    return [
        {
            "role": "user",
            "content": [{"text": "hello"}],
        },
    ]


@pytest.fixture
def tool_specs():
    return [
        {
            "name": "test_tool",
            "description": "A test tool",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {
                        "input": {"type": "string"},
                    },
                    "required": ["input"],
                },
            },
        },
    ]


@pytest.fixture
def model_plugin():
    return _ModelPlugin()


@pytest.fixture
def system_prompt():
    return "s1"


@pytest.mark.asyncio
async def test_stream(model, messages, tool_specs, system_prompt, alist):
    response = model.stream(messages, tool_specs, system_prompt)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"text": "Processed 1 messages"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 10, "outputTokens": 15, "totalTokens": 25},
                "metrics": {"latencyMs": 100},
            }
        },
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_structured_output(model, messages, system_prompt, alist):
    response = model.structured_output(Person, prompt=messages, system_prompt=system_prompt)
    events = await alist(response)

    tru_output = events[-1]["output"]
    exp_output = Person(name="test", age=20)
    assert tru_output == exp_output


@pytest.mark.asyncio
async def test_stream_without_tool_choice_parameter(messages, alist):
    """Test that model implementations without tool_choice parameter are still valid."""

    class LegacyModel(SAModel):
        def update_config(self, **model_config):
            return model_config

        def get_config(self):
            return

        async def structured_output(self, output_model, prompt=None, system_prompt=None, **kwargs):
            yield {"output": output_model(name="test", age=20)}

        async def stream(self, messages, tool_specs=None, system_prompt=None):
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockDelta": {"delta": {"text": "Legacy model works"}}}
            yield {"messageStop": {"stopReason": "end_turn"}}

    model = LegacyModel()
    response = model.stream(messages)
    events = await alist(response)

    assert len(events) == 3
    assert events[1]["contentBlockDelta"]["delta"]["text"] == "Legacy model works"


@pytest.mark.asyncio
async def test_stream_with_tool_choice_parameter(messages, tool_specs, system_prompt, alist):
    """Test that model can accept tool_choice parameter."""

    class ModernModel(SAModel):
        def update_config(self, **model_config):
            return model_config

        def get_config(self):
            return

        async def structured_output(self, output_model, prompt=None, system_prompt=None, **kwargs):
            yield {"output": output_model(name="test", age=20)}

        async def stream(self, messages, tool_specs=None, system_prompt=None, *, tool_choice=None, **kwargs):
            yield {"messageStart": {"role": "assistant"}}
            if tool_choice:
                yield {"contentBlockDelta": {"delta": {"text": f"Tool choice: {tool_choice}"}}}
            else:
                yield {"contentBlockDelta": {"delta": {"text": "No tool choice"}}}
            yield {"messageStop": {"stopReason": "end_turn"}}

    model = ModernModel()

    # Test with tool_choice="auto"
    response = model.stream(messages, tool_specs, system_prompt, tool_choice="auto")
    events = await alist(response)
    assert events[1]["contentBlockDelta"]["delta"]["text"] == "Tool choice: auto"

    # Test with tool_choice="any"
    response = model.stream(messages, tool_specs, system_prompt, tool_choice="any")
    events = await alist(response)
    assert events[1]["contentBlockDelta"]["delta"]["text"] == "Tool choice: any"

    # Test with tool_choice={"type": "tool", "name": "test_tool"}
    response = model.stream(messages, tool_specs, system_prompt, tool_choice={"tool": {"name": "SampleModel"}})
    events = await alist(response)
    assert events[1]["contentBlockDelta"]["delta"]["text"] == "Tool choice: {'tool': {'name': 'SampleModel'}}"

    # Test without tool_choice
    response = model.stream(messages, tool_specs, system_prompt)
    events = await alist(response)
    assert events[1]["contentBlockDelta"]["delta"]["text"] == "No tool choice"


def test_context_window_limit_from_dict_config():
    class DictConfigModel(SAModel):
        def update_config(self, **model_config):
            pass

        def get_config(self):
            return {"context_window_limit": 200_000}

        async def structured_output(self, output_model, prompt=None, system_prompt=None, **kwargs):
            yield {}

        async def stream(self, messages, tool_specs=None, system_prompt=None):
            yield {}

    assert DictConfigModel().context_window_limit == 200_000


def test_context_window_limit_none_when_not_configured(model):
    assert model.context_window_limit is None


def test_stateful_false(model):
    """Model.stateful defaults to False."""
    assert not model.stateful


class ConfigurableModel(SAModel):
    def __init__(self, context_window_limit=None):
        self._config = {"context_window_limit": context_window_limit}

    def update_config(self, **model_config):
        self._config.update(model_config)

    def get_config(self):
        return self._config

    async def structured_output(self, output_model, prompt=None, system_prompt=None, **kwargs):
        yield {}

    async def stream(self, messages, tool_specs=None, system_prompt=None):
        yield {}


class TestModelInfo:
    """Tests for the resolved Model.model_info record."""

    @pytest.fixture
    def provider(self):
        return ConfigurableModel()

    def test_knows_only_that_temporary_messages_are_off_and_deferred_tools_go_as_stubs_without_a_model_id(
        self, provider
    ):
        assert provider.model_info == ModelInfo(
            capabilities=ModelCapabilities(temporary_messages=False, deferred_tool_loading="stubs")
        )
        assert provider.stateful is False

    @pytest.mark.parametrize(
        ("model_id", "expected"),
        [
            ("us.anthropic.claude-sonnet-4-6", "stubs"),
            ("some-gateway-model", "stubs"),
            ("us.amazon.nova-pro-v1:0", "unsupported"),
        ],
        ids=[
            "a model whose own API defers natively",
            "a model the shared data does not list",
            "a model the shared data says can not take stubs",
        ],
    )
    def test_reports_deferred_tool_loading(self, provider, model_id, expected):
        provider.update_config(model_id=model_id)

        assert provider.model_info.capabilities.deferred_tool_loading == expected

    def test_resolves_facts_from_the_shared_model_info_by_model_id(self, provider):
        provider.update_config(model_id="us.anthropic.claude-sonnet-4-6")

        assert provider.model_info.limits.context_window == 1_000_000
        assert provider.model_info.capabilities.prompt_caching == "cache_points"

    def test_leaves_temporary_messages_off_for_a_model_the_shared_data_says_takes_them(self, provider):
        provider.update_config(model_id="vertex.claude-opus-5-5")

        assert provider.model_info.capabilities.temporary_messages is False

    def test_treats_a_non_string_model_id_as_unknown(self, provider):
        provider.update_config(model_id=1234)

        assert provider.model_info == ModelInfo(
            capabilities=ModelCapabilities(temporary_messages=False, deferred_tool_loading="stubs")
        )
        assert provider.stateful is False

    def test_lookup_treats_a_non_string_model_id_as_unknown(self):
        assert lookup_model_info(None) == ModelInfo()
        assert lookup_model_info(1234) == ModelInfo()

    def test_lets_a_provider_put_its_facts_over_the_shared_model_info_with_the_user_override_over_both(self):
        class GatewayModel(ConfigurableModel):
            @property
            def model_info(self):
                return ModelInfo.merge(
                    super().model_info,
                    ModelInfo(capabilities=ModelCapabilities(prompt_caching="unsupported")),
                    self.get_config().get("model_info"),
                )

        provider = GatewayModel()
        provider.update_config(model_id="claude-sonnet-4-6", context_window_limit=8_000)

        # The shared model info resolves to cache_points for this id.
        assert provider.model_info.capabilities.prompt_caching == "unsupported"
        assert provider.model_info.limits.context_window == 8_000

        provider.update_config(model_info=ModelInfo(capabilities=ModelCapabilities(prompt_caching="cache_points")))

        assert provider.model_info.capabilities.prompt_caching == "cache_points"

    def test_lets_the_override_set_stateful_and_the_stateful_property_reads_it(self, provider):
        assert provider.stateful is False

        provider.update_config(model_info=ModelInfo(capabilities=ModelCapabilities(stateful=True)))

        assert provider.model_info.capabilities.stateful is True
        assert provider.stateful is True

    def test_lets_the_override_win_over_context_window_limit(self, provider):
        provider.update_config(
            context_window_limit=50_000, model_info=ModelInfo(limits=ModelLimits(context_window=10_000))
        )

        assert provider.model_info.limits.context_window == 10_000

    def test_takes_the_context_window_from_the_config(self, provider):
        provider.update_config(context_window_limit=50_000)

        assert provider.model_info.limits.context_window == 50_000

    def test_reads_stateful_from_what_a_provider_puts_in_the_record(self):
        class StatefulModel(ConfigurableModel):
            @property
            def model_info(self):
                return ModelInfo.merge(
                    super().model_info,
                    ModelInfo(capabilities=ModelCapabilities(stateful=True)),
                    self.get_config().get("model_info"),
                )

        provider = StatefulModel()
        assert provider.stateful is True

        provider.update_config(model_info=ModelInfo(capabilities=ModelCapabilities(stateful=False)))

        assert provider.stateful is False

    def test_reflects_config_changes_on_the_next_read(self, provider):
        assert provider.model_info.limits == ModelLimits()

        provider.update_config(context_window_limit=4_096)

        assert provider.model_info.limits.context_window == 4_096


def test_model_plugin_clears_messages_when_stateful(model_plugin):
    """Messages are cleared when model is stateful."""
    agent = MagicMock()
    agent.model.stateful = True
    agent._model_state = {"response_id": "resp_123"}
    agent.messages = [{"role": "user", "content": [{"text": "hello"}]}]

    event = AfterInvocationEvent(agent=agent, invocation_state={})
    model_plugin._on_after_invocation(event)

    assert agent.messages == []


def test_model_plugin_preserves_messages_when_not_stateful(model_plugin):
    """Messages are preserved when model is not stateful."""
    agent = MagicMock()
    agent.model.stateful = False
    agent._model_state = {}
    agent.messages = [{"role": "user", "content": [{"text": "hello"}]}]

    event = AfterInvocationEvent(agent=agent, invocation_state={})
    model_plugin._on_after_invocation(event)

    assert len(agent.messages) == 1


@pytest.mark.asyncio
async def test_count_tokens_empty_messages(model):
    assert await model.count_tokens(messages=[]) == 0


@pytest.mark.asyncio
async def test_count_tokens_system_prompt_only(model):
    result = await model.count_tokens(messages=[], system_prompt="You are a helpful assistant.")
    assert result == 7  # ceil(28/4)


@pytest.mark.asyncio
async def test_count_tokens_text_messages(model, messages):
    result = await model.count_tokens(messages=messages)
    assert result == 2  # ceil(5/4)


@pytest.mark.asyncio
async def test_count_tokens_with_tool_specs(model, messages, tool_specs):
    without_tools = await model.count_tokens(messages=messages)
    with_tools = await model.count_tokens(messages=messages, tool_specs=tool_specs)
    assert without_tools == 2  # ceil(5/4)
    assert with_tools == 84  # ceil(5/4) + ceil(164/2)


@pytest.mark.asyncio
async def test_count_tokens_with_system_prompt(model, messages, system_prompt):
    without_prompt = await model.count_tokens(messages=messages)
    with_prompt = await model.count_tokens(messages=messages, system_prompt=system_prompt)
    assert without_prompt == 2  # ceil(5/4)
    assert with_prompt == 3  # ceil(5/4) + ceil(2/4)


@pytest.mark.asyncio
async def test_count_tokens_combined(model, messages, tool_specs, system_prompt):
    result = await model.count_tokens(messages=messages, tool_specs=tool_specs, system_prompt=system_prompt)
    assert result == 85  # ceil(5/4) + ceil(164/2) + ceil(2/4)


@pytest.mark.asyncio
async def test_count_tokens_tool_use_block(model):
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "123",
                        "name": "my_tool",
                        "input": {"query": "test"},
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    # name "my_tool" ceil(7/4)=2 + json.dumps(input) ceil(17/2)=9 = 11
    assert result == 11


@pytest.mark.asyncio
async def test_count_tokens_tool_result_block(model):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "123",
                        "content": [{"text": "tool output here"}],
                        "status": "success",
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result == 4  # ceil(16/4)


@pytest.mark.asyncio
async def test_count_tokens_tool_result_with_json(model):
    obj = {"x": "lorem ipsum " * 1000}
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "123",
                        "content": [{"json": obj}],
                        "status": "success",
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result == math.ceil(len(json.dumps(obj)) / 2)
    assert result > 0


@pytest.mark.asyncio
async def test_count_tokens_tool_result_with_text_and_json(model):
    text = "Here is the data"
    obj = {"key": "value", "count": 42}
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "123",
                        "content": [
                            {"text": text},
                            {"json": obj},
                        ],
                        "status": "success",
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result == math.ceil(len(text) / 4) + math.ceil(len(json.dumps(obj)) / 2)


@pytest.mark.asyncio
async def test_count_tokens_reasoning_block(model):
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "reasoningContent": {
                        "reasoningText": {
                            "text": "Let me think about this step by step.",
                        }
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result == 10  # ceil(37/4)


@pytest.mark.asyncio
async def test_count_tokens_skips_binary_content(model):
    messages = [
        {
            "role": "user",
            "content": [{"image": {"format": "png", "source": {"bytes": b"fake image data"}}}],
        }
    ]
    assert await model.count_tokens(messages=messages) == 0


@pytest.mark.asyncio
async def test_count_tokens_tool_result_with_bytes_only(model):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "123",
                        "content": [{"image": {"format": "png", "source": {"bytes": b"image data"}}}],
                        "status": "success",
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result == 0


@pytest.mark.asyncio
async def test_count_tokens_tool_result_with_text_and_bytes(model):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "123",
                        "content": [
                            {"text": "Here is the screenshot"},
                            {"image": {"format": "png", "source": {"bytes": b"image data"}}},
                        ],
                        "status": "success",
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result > 0


@pytest.mark.asyncio
async def test_count_tokens_guard_content_block(model):
    messages = [
        {
            "role": "assistant",
            "content": [{"guardContent": {"text": {"text": "This content was filtered by guardrails."}}}],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result == 10  # ceil(40/4)


@pytest.mark.asyncio
async def test_count_tokens_tool_use_with_bytes(model):
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "123",
                        "name": "my_tool",
                        "input": {"data": b"binary data"},
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    # Should still count the tool name even though input has non-serializable bytes
    assert result == 2  # ceil(7/4) name only


@pytest.mark.asyncio
async def test_count_tokens_non_serializable_tool_spec(model, messages):
    tool_specs = [
        {
            "name": "test",
            "description": "a tool",
            "inputSchema": {"json": {"default": b"bytes"}},
        }
    ]
    result = await model.count_tokens(messages=messages, tool_specs=tool_specs)
    # Should still count the message tokens even though tool spec fails
    assert result == 2  # ceil(5/4) only, tool spec skipped


@pytest.mark.asyncio
async def test_count_tokens_citations_block(model):
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "citationsContent": {
                        "content": [{"text": "According to the document, the answer is 42."}],
                        "citations": [],
                    }
                }
            ],
        }
    ]
    result = await model.count_tokens(messages=messages)
    assert result == 11  # ceil(44/4)


@pytest.mark.asyncio
async def test_count_tokens_injected_block(model):
    messages = [{"role": "user", "content": [{"injected": {"text": "cwd: /repo, date: today", "source": "test"}}]}]

    result = await model.count_tokens(messages=messages)

    assert result == math.ceil(len("cwd: /repo, date: today") / 4)


@pytest.mark.asyncio
async def test_count_tokens_counts_only_the_injected_blocks_of_the_latest_user_message(model):
    messages = [
        {"role": "user", "content": [{"injected": {"text": "x" * 400, "source": "test"}}]},
        {"role": "assistant", "content": [{"text": "ok"}]},
        {"role": "user", "content": [{"injected": {"text": "cwd: /repo", "source": "test"}}]},
    ]

    result = await model.count_tokens(messages=messages)

    assert result == math.ceil(len("ok") / 4) + math.ceil(len("cwd: /repo") / 4)


@pytest.mark.asyncio
async def test_count_tokens_system_prompt_content(model):
    result = await model.count_tokens(
        messages=[],
        system_prompt_content=[{"text": "You are a helpful assistant."}],
    )
    assert result == 7  # ceil(28/4)


@pytest.mark.asyncio
async def test_count_tokens_system_prompt_content_with_cache_point(model):
    result = await model.count_tokens(
        messages=[],
        system_prompt_content=[
            {"text": "You are a helpful assistant."},
            {"cachePoint": {"type": "default"}},
        ],
    )
    assert result == 7  # ceil(28/4), cachePoint adds 0


@pytest.mark.asyncio
async def test_count_tokens_system_prompt_content_takes_priority(model):
    content_only = await model.count_tokens(
        messages=[],
        system_prompt_content=[{"text": "Short."}],
    )
    # When both are provided, system_prompt_content wins — system_prompt is ignored
    both = await model.count_tokens(
        messages=[],
        system_prompt="This is a much longer system prompt that should have more tokens.",
        system_prompt_content=[{"text": "Short."}],
    )
    assert content_only == 2  # ceil(6/4)
    assert content_only == both


@pytest.mark.asyncio
async def test_count_tokens_all_inputs(model):
    messages = [
        {"role": "user", "content": [{"text": "hello world"}]},
        {"role": "assistant", "content": [{"text": "hi there"}]},
    ]
    result = await model.count_tokens(
        messages=messages,
        tool_specs=[{"name": "test", "description": "a test tool", "inputSchema": {"json": {}}}],
        system_prompt="Be helpful.",
        system_prompt_content=[{"text": "Additional system context."}],
    )
    # system_prompt_content (7) + "hello world" (3) + "hi there" (2) + tool_spec (38) = 50
    assert result == 50


class TestHeuristicEstimation:
    """Tests for _estimate_tokens_with_heuristic."""

    def test_all_content_types(self):
        """One call covering text, toolUse, toolResult, reasoning, guard, citations, system prompt, tool specs."""
        from strands.models.model import _estimate_tokens_with_heuristic

        messages = [
            {"role": "user", "content": [{"text": "hello world!"}]},
            {
                "role": "assistant",
                "content": [
                    {"toolUse": {"toolUseId": "1", "name": "my_tool", "input": {"q": "test"}}},
                    {"reasoningContent": {"reasoningText": {"text": "Let me think."}}},
                    {"guardContent": {"text": {"text": "Filtered."}}},
                    {"citationsContent": {"content": [{"text": "Citation."}]}},
                ],
            },
            {
                "role": "user",
                "content": [
                    {"toolResult": {"toolUseId": "1", "content": [{"text": "tool output here"}]}},
                ],
            },
        ]
        result = _estimate_tokens_with_heuristic(
            messages=messages,
            tool_specs=[{"name": "test", "description": "a tool"}],
            system_prompt="ignored",
            system_prompt_content=[{"text": "Be helpful."}],
        )
        assert result > 0

    def test_non_serializable_inputs(self):
        """Heuristic gracefully handles non-serializable tool input and tool specs."""
        from strands.models.model import _estimate_tokens_with_heuristic

        result = _estimate_tokens_with_heuristic(
            messages=[
                {
                    "role": "assistant",
                    "content": [
                        {"toolUse": {"toolUseId": "1", "name": "my_tool", "input": {"data": b"bytes"}}},
                    ],
                },
            ],
            tool_specs=[{"name": "t", "inputSchema": {"json": {"default": b"bytes"}}}],
        )
        assert result == 2  # only tool name counted: ceil(len("my_tool") / 4)

    @pytest.mark.asyncio
    async def test_model_uses_heuristic(self, model):
        """Model.count_tokens uses heuristic estimation."""
        result = await model.count_tokens(messages=[{"role": "user", "content": [{"text": "hello world!"}]}])
        assert result == 3  # ceil(12 / 4)


class TestEstimateUtilization:
    """Tests for Model.estimate_utilization."""

    def test_returns_ratio_of_tokens_to_limit(self):
        """Returns input_tokens / context_window_limit when limit is configured."""
        model = ConfigurableModel(context_window_limit=100_000)

        assert model.estimate_utilization(50_000) == 0.5

    def test_uses_default_when_limit_not_set(self):
        """Falls back to DEFAULT_CONTEXT_WINDOW_LIMIT (200_000) when not configured."""
        model = ConfigurableModel(context_window_limit=None)

        assert model.estimate_utilization(100_000) == 100_000 / 200_000

    def test_uses_the_context_window_from_model_info_including_an_override(self):
        """Reads the window from model_info, where a model_info override beats context_window_limit."""
        model = ConfigurableModel(context_window_limit=100_000)
        model.update_config(model_info=ModelInfo(limits=ModelLimits(context_window=10_000)))

        assert model.estimate_utilization(5_000) == 0.5

    def test_returns_above_one_on_overflow(self):
        """Returns > 1.0 when tokens exceed the limit."""
        model = ConfigurableModel(context_window_limit=1000)

        assert model.estimate_utilization(1500) > 1.0

    def test_returns_zero_for_zero_tokens(self):
        """Returns 0 for zero input tokens."""
        model = ConfigurableModel(context_window_limit=100_000)

        assert model.estimate_utilization(0) == 0

    def test_handles_zero_context_window_limit(self):
        """Falls back to default when context_window_limit is 0."""
        model = ConfigurableModel(context_window_limit=0)

        assert model.estimate_utilization(100_000) == 100_000 / 200_000

    def test_warns_when_limit_not_set(self):
        """Nudges the developer through warnings.warn when context_window_limit is unset."""
        model = ConfigurableModel(context_window_limit=None)

        with pytest.warns(UserWarning, match="context_window_limit is not set on the model"):
            model.estimate_utilization(1000)

    def test_warning_is_deduplicated_across_calls_and_instances(self):
        """The fallback nudge surfaces once per process, not per call or per model instance."""
        with warnings.catch_warnings(record=True) as recorded:
            warnings.simplefilter("default", UserWarning)

            ConfigurableModel(context_window_limit=None).estimate_utilization(1000)
            ConfigurableModel(context_window_limit=None).estimate_utilization(2000)

        assert len(recorded) == 1


class TestCacheConfig:
    """Tests for the CacheConfig dataclass."""

    def test_cache_key_defaults_to_none(self):
        """cache_key defaults to None."""
        assert CacheConfig().cache_key is None

    def test_cache_key_round_trips(self):
        """cache_key preserves the value it was constructed with."""
        assert CacheConfig(cache_key="tenant-42").cache_key == "tenant-42"


class RecordingModel(TestModel):
    """Replies with ``reply`` blocks and ``stop_reason``, recording each stream call."""

    def __init__(self, reply=("the summary",), stop_reason="end_turn", error=None, usage=None):
        self.reply = reply
        self.stop_reason = stop_reason
        self.error = error
        self.usage = usage
        self.calls = []

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.calls.append({"messages": messages, "tool_specs": tool_specs, "system_prompt": system_prompt, **kwargs})
        if self.error:
            raise self.error
        yield {"messageStart": {"role": "assistant"}}
        for text in self.reply:
            yield {"contentBlockStart": {"start": {}}}
            yield {"contentBlockDelta": {"delta": {"text": text}}}
            yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": self.stop_reason}}
        if self.usage:
            yield {"metadata": {"usage": self.usage, "metrics": {"latencyMs": 0}}}


HISTORY = [
    {"role": "user", "content": [{"text": "task"}]},
    {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "lookup", "input": {"q": "x"}}}]},
    {
        "role": "user",
        "content": [{"toolResult": {"toolUseId": "t1", "status": "success", "content": [{"text": "42"}]}}],
    },
]


@pytest.mark.asyncio
async def test_summarize_base_replays_the_request_with_the_instructions_closing_it(tool_specs):
    model = RecordingModel(reply=("first", "second"))
    prompt_content = [{"text": "live prompt"}, {"cachePoint": {"type": "default"}}]

    result = await model.summarize(
        HISTORY,
        tool_specs=tool_specs,
        system_prompt="live prompt",
        system_prompt_content=prompt_content,
        instructions="Summarize briefly.",
    )

    assert result == SummarizeResult(
        content=[{"summary": {"provider": None, "text": "first\nsecond"}}],
        usage={"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
    )
    [call] = model.calls
    assert call["messages"] == [
        *HISTORY[:2],
        {"role": "user", "content": [*HISTORY[2]["content"], {"text": f"{_SUMMARIZE_GUARD}\n\nSummarize briefly."}]},
    ]
    assert call["tool_specs"] == tool_specs
    assert call["system_prompt"] == "live prompt"
    assert call["system_prompt_content"] == prompt_content
    assert HISTORY[2]["content"] == [
        {"toolResult": {"toolUseId": "t1", "status": "success", "content": [{"text": "42"}]}}
    ]


@pytest.mark.asyncio
async def test_summarize_base_sends_the_agent_metadata():
    model = RecordingModel()
    agent_metadata = AgentMetadata(session_id="session")

    await model.summarize(HISTORY[:2], agent_metadata=agent_metadata)

    assert model.calls == [
        {
            "messages": [
                *HISTORY[:2],
                {"role": "user", "content": [{"text": f"{_SUMMARIZE_GUARD}\n\n{DEFAULT_SUMMARIZE_INSTRUCTIONS}"}]},
            ],
            "tool_specs": None,
            "system_prompt": None,
            "tool_choice": None,
            "system_prompt_content": None,
            "invocation_state": None,
            "model_state": None,
            "cancel_signal": None,
            "agent_metadata": agent_metadata,
        }
    ]


@pytest.mark.asyncio
async def test_summarize_base_sends_only_the_latest_injected_text():
    model = RecordingModel()
    history = [
        {"role": "user", "content": [{"text": "task"}, {"injected": {"text": "<todos>v1</todos>", "source": "todos"}}]},
        {"role": "assistant", "content": [{"text": "working"}]},
        {"role": "user", "content": [{"text": "next"}, {"injected": {"text": "<todos>v2</todos>", "source": "todos"}}]},
    ]

    await model.summarize(history, instructions="Summarize briefly.")

    assert model.calls[0]["messages"] == [
        {"role": "user", "content": [{"text": "task"}]},
        {"role": "assistant", "content": [{"text": "working"}]},
        {
            "role": "user",
            "content": [
                {"text": "next"},
                {"text": "\n\n<todos>v2</todos>"},
                {"text": f"{_SUMMARIZE_GUARD}\n\nSummarize briefly."},
            ],
        },
    ]


@pytest.mark.asyncio
async def test_summarize_base_adds_a_user_turn_after_an_assistant_turn():
    model = RecordingModel()

    await model.summarize(HISTORY[:2], instructions="Summarize briefly.")

    assert model.calls[0]["messages"] == [
        *HISTORY[:2],
        {"role": "user", "content": [{"text": f"{_SUMMARIZE_GUARD}\n\nSummarize briefly."}]},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("instructions", [None, ""])
async def test_summarize_base_sends_no_system_prompt_and_the_default_instructions(instructions):
    model = RecordingModel()

    await model.summarize([{"role": "user", "content": [{"text": "hi"}]}], instructions=instructions)

    assert model.calls[0]["system_prompt"] is None
    assert model.calls[0]["system_prompt_content"] is None
    assert model.calls[0]["messages"][-1]["content"][-1] == {
        "text": f"{_SUMMARIZE_GUARD}\n\n{DEFAULT_SUMMARIZE_INSTRUCTIONS}"
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_reason", ["tool_use", "guardrail_intervened", "content_filtered"])
async def test_summarize_base_returns_an_empty_summary_for_an_unfinished_reply(stop_reason, caplog):
    model = RecordingModel(
        reply=("canned",), stop_reason=stop_reason, usage={"inputTokens": 10, "outputTokens": 1, "totalTokens": 11}
    )

    with caplog.at_level(logging.WARNING):
        result = await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    assert result == SummarizeResult(content=[], usage={"inputTokens": 10, "outputTokens": 1, "totalTokens": 11})
    assert f"stop_reason=<{stop_reason}> | summary reply did not finish" in caplog.text


class ToolCallingModel(RecordingModel):
    """Answers with a tool call for the first ``tool_calling_attempts`` streams and with text after that."""

    def __init__(self, tool_calling_attempts=1):
        super().__init__()
        self.tool_calling_attempts = tool_calling_attempts
        self.attempt = 0

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.calls.append({"messages": messages, "tool_specs": tool_specs, "system_prompt": system_prompt, **kwargs})
        self.attempt += 1
        yield {"messageStart": {"role": "assistant"}}
        if self.attempt <= self.tool_calling_attempts:
            yield {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "t1", "name": "lookup"}}}}
            yield {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"q": "x"}'}}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "tool_use"}}
            yield {"metadata": {"usage": {"inputTokens": 10, "outputTokens": 1, "totalTokens": 11}}}
        else:
            yield {"contentBlockStart": {"start": {}}}
            yield {"contentBlockDelta": {"delta": {"text": "the summary"}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}
            yield {"metadata": {"usage": {"inputTokens": 12, "outputTokens": 4, "totalTokens": 16}}}


@pytest.mark.asyncio
async def test_summarize_base_asks_again_without_the_tool_specs_when_the_reply_calls_a_tool(tool_specs):
    """A summarizer that answers with a tool call still gives the summary, and the tool is never run."""
    model = ToolCallingModel()

    result = await model.summarize(HISTORY, tool_specs=tool_specs)

    assert result == SummarizeResult(
        content=[{"summary": {"provider": None, "text": "the summary"}}],
        usage={"inputTokens": 22, "outputTokens": 5, "totalTokens": 27},
    )
    assert len(model.calls) == 2
    assert model.calls[0]["tool_specs"] == tool_specs
    assert not model.calls[1]["tool_specs"]


@pytest.mark.asyncio
async def test_summarize_base_keeps_the_first_reply_when_the_retry_fails(tool_specs):
    """A failed retry leaves the summary empty rather than raising."""
    model = ToolCallingModel()

    original_stream = model.stream

    async def failing_stream(messages, tool_specs=None, system_prompt=None, **kwargs):
        if model.attempt == 0:
            async for event in original_stream(messages, tool_specs=tool_specs, system_prompt=system_prompt, **kwargs):
                yield event
            return
        model.calls.append({"messages": messages, "tool_specs": tool_specs, "system_prompt": system_prompt, **kwargs})
        raise RuntimeError("provider is down")
        yield  # pragma: no cover

    model.stream = failing_stream

    result = await model.summarize(HISTORY, tool_specs=tool_specs)

    assert result == SummarizeResult(content=[], usage={"inputTokens": 10, "outputTokens": 1, "totalTokens": 11})
    assert len(model.calls) == 2
    assert model.calls[0]["tool_specs"] == tool_specs
    assert not model.calls[1]["tool_specs"]


@pytest.mark.asyncio
async def test_summarize_base_returns_an_empty_summary_when_the_retry_calls_a_tool_too(tool_specs):
    """A retry that calls a tool again leaves the summary empty, with both calls counted."""
    model = ToolCallingModel(tool_calling_attempts=2)

    result = await model.summarize(HISTORY, tool_specs=tool_specs)

    assert result == SummarizeResult(content=[], usage={"inputTokens": 20, "outputTokens": 2, "totalTokens": 22})
    assert len(model.calls) == 2
    assert not model.calls[1]["tool_specs"]


@pytest.mark.asyncio
async def test_summarize_base_returns_an_empty_summary_when_cancelled_mid_stream():
    cancel_signal = threading.Event()

    class CancellingModel(RecordingModel):
        async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockStart": {"start": {}}}
            yield {"contentBlockDelta": {"delta": {"text": "partial"}}}
            cancel_signal.set()
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}

    result = await CancellingModel().summarize(
        [{"role": "user", "content": [{"text": "hi"}]}], cancel_signal=cancel_signal
    )

    assert result.content == []


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_reason", ["max_tokens", "stop_sequence"])
async def test_summarize_base_keeps_a_reply_that_stopped_at_a_limit(stop_reason):
    model = RecordingModel(reply=("partial",), stop_reason=stop_reason)

    result = await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    assert result == SummarizeResult(
        content=[{"summary": {"provider": None, "text": "partial"}}],
        usage={"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
    )


@pytest.mark.asyncio
async def test_summarize_base_returns_an_empty_summary_when_the_reply_holds_no_text():
    model = RecordingModel(reply=("  ",), usage={"inputTokens": 10, "outputTokens": 1, "totalTokens": 11})

    result = await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    assert result == SummarizeResult(content=[], usage={"inputTokens": 10, "outputTokens": 1, "totalTokens": 11})


@pytest.mark.asyncio
async def test_summarize_base_returns_its_usage():
    model = RecordingModel(usage={"inputTokens": 10, "outputTokens": 5, "totalTokens": 15})

    result = await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    assert result.usage == {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15}


@pytest.mark.asyncio
async def test_summarize_base_forwards_the_cancel_signal():
    model = RecordingModel()
    cancel_signal = threading.Event()

    await model.summarize([{"role": "user", "content": [{"text": "hi"}]}], cancel_signal=cancel_signal)

    assert model.calls[0]["cancel_signal"] is cancel_signal


@pytest.mark.asyncio
async def test_summarize_base_propagates_stream_errors():
    model = RecordingModel(error=RuntimeError("images unsupported"))

    with pytest.raises(RuntimeError, match="images unsupported"):
        await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])
    assert len(model.calls) == 1


def test_heuristic_counts_summary_text():
    summary = _estimate_tokens_with_heuristic([{"role": "assistant", "content": [{"summary": {"text": "x" * 400}}]}])
    assert summary == _estimate_tokens_with_heuristic([{"role": "assistant", "content": [{"text": "x" * 400}]}])


@pytest.mark.parametrize("in_tool_result", [False, True], ids=["message", "tool_result"])
def test_heuristic_counts_search_result_text(in_tool_result):
    def user_message(blocks):
        content = (
            [{"toolResult": {"toolUseId": "t1", "status": "success", "content": blocks}}] if in_tool_result else blocks
        )
        return [{"role": "user", "content": content}]

    search_result = {"searchResult": {"source": "s" * 40, "title": "t" * 40, "content": [{"text": "x" * 400}]}}

    tru_tokens = _estimate_tokens_with_heuristic(user_message([search_result]))
    exp_tokens = _estimate_tokens_with_heuristic(
        user_message([{"text": "s" * 40}, {"text": "t" * 40}, {"text": "x" * 400}])
    )
    assert tru_tokens == exp_tokens


@pytest.mark.asyncio
async def test_await_unless_cancelled_returns_the_result_without_a_signal():
    async def value() -> int:
        return 1

    assert await _await_unless_cancelled(value(), None) == 1


@pytest.mark.asyncio
async def test_await_unless_cancelled_does_not_start_a_call_when_the_signal_is_set():
    started = False

    async def work() -> None:
        nonlocal started
        started = True

    signal = threading.Event()
    signal.set()

    assert await _await_unless_cancelled(work(), signal) is _CANCELLED
    assert started is False


@pytest.mark.asyncio
async def test_await_unless_cancelled_cancels_a_pending_call():
    started = asyncio.Event()
    finished = False

    async def work() -> None:
        nonlocal finished
        started.set()
        await asyncio.Event().wait()
        finished = True

    signal = threading.Event()
    pending = asyncio.create_task(_await_unless_cancelled(work(), signal))
    await started.wait()
    signal.set()

    assert await asyncio.wait_for(pending, 1) is _CANCELLED
    assert finished is False


@pytest.mark.asyncio
async def test_read_unless_cancelled_returns_exhausted_when_the_iterator_ends():
    async def items():
        yield 1

    iterator = items()

    assert await _read_unless_cancelled(iterator, None) == 1
    assert await _read_unless_cancelled(iterator, None) is _EXHAUSTED
