"""Unit tests for LLM steering handler."""

import json
from unittest.mock import Mock, patch

import pytest

from strands.agent.invocation_context import _create_invocation_context, _reached_limit
from strands.hooks.events import BeforeToolCallEvent
from strands.models import BedrockModel, CacheConfig
from strands.tools.structured_output.structured_output_utils import convert_pydantic_to_tool_spec
from strands.vended_plugins.steering.core.action import Guide, Interrupt, Proceed
from strands.vended_plugins.steering.handlers.llm.llm_handler import LLMSteering, LLMSteeringHandler
from strands.vended_plugins.steering.handlers.llm.mappers import DefaultPromptMapper
from tests.fixtures.mocked_model_provider import MockedModelProvider


def test_llm_steering_handler_initialization():
    """Test LLMSteeringHandler initialization."""
    system_prompt = "You are a security evaluator"
    handler = LLMSteeringHandler(system_prompt)

    assert handler.system_prompt == system_prompt
    assert isinstance(handler.prompt_mapper, DefaultPromptMapper)
    assert handler.model is None


def test_llm_steering_handler_with_custom_mapper():
    """Test LLMSteeringHandler with custom prompt mapper."""
    system_prompt = "Test prompt"
    custom_mapper = Mock()
    handler = LLMSteeringHandler(system_prompt, prompt_mapper=custom_mapper)

    assert handler.prompt_mapper == custom_mapper


def test_llm_steering_handler_with_custom_context_providers():
    """Test LLMSteeringHandler with custom context providers."""
    system_prompt = "Test prompt"
    custom_provider = Mock()
    custom_provider.context_providers.return_value = [Mock(), Mock()]

    handler = LLMSteeringHandler(system_prompt, context_providers=[custom_provider])

    # Verify the provider's context_providers method was called
    custom_provider.context_providers.assert_called_once()
    # Verify the callbacks were stored
    assert len(handler._context_callbacks) == 2


@pytest.mark.asyncio
async def test_steer_accepts_provider_tool_name_without_leading_underscore():
    """The structured-output tool name works when a provider normalizes leading underscores."""
    spec = convert_pydantic_to_tool_spec(LLMSteering)
    assert not spec["name"].startswith("_")

    model = MockedModelProvider(
        [
            {
                "role": "assistant",
                "content": [
                    {
                        "toolUse": {
                            "name": "LLMSteering",
                            "toolUseId": "steering-1",
                            "input": {"decision": "proceed", "reason": "Tool call is safe"},
                        }
                    }
                ],
            }
        ]
    )
    handler = LLMSteeringHandler("Test prompt", model=model, context_providers=[])

    result = await handler.steer_before_tool(agent=Mock(), tool_use={"name": "test_tool", "input": {"param": "value"}})

    assert isinstance(result, Proceed)
    assert result.reason == "Tool call is safe"
    assert model.index == 1


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steer_proceed_decision(mock_agent_class):
    """Test steer method with proceed decision."""
    system_prompt = "Test prompt"
    handler = LLMSteeringHandler(system_prompt)

    mock_steering_agent = Mock()
    mock_agent_class.return_value = mock_steering_agent

    mock_result = Mock()
    mock_result.structured_output = LLMSteering(decision="proceed", reason="Tool call is safe")
    mock_steering_agent.return_value = mock_result

    agent = Mock()
    tool_use = {"name": "test_tool", "input": {"param": "value"}}

    result = await handler.steer_before_tool(agent=agent, tool_use=tool_use)

    assert isinstance(result, Proceed)
    assert result.reason == "Tool call is safe"


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steer_guide_decision(mock_agent_class):
    """Test steer method with guide decision."""
    system_prompt = "Test prompt"
    handler = LLMSteeringHandler(system_prompt)

    mock_steering_agent = Mock()
    mock_agent_class.return_value = mock_steering_agent

    mock_result = Mock()
    mock_result.structured_output = LLMSteering(decision="guide", reason="Consider security implications")
    mock_steering_agent.return_value = mock_result

    agent = Mock()
    tool_use = {"name": "test_tool", "input": {"param": "value"}}

    result = await handler.steer_before_tool(agent=agent, tool_use=tool_use)

    assert isinstance(result, Guide)
    assert result.reason == "Consider security implications"


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steer_interrupt_decision(mock_agent_class):
    """Test steer method with interrupt decision."""
    system_prompt = "Test prompt"
    handler = LLMSteeringHandler(system_prompt)

    mock_steering_agent = Mock()
    mock_agent_class.return_value = mock_steering_agent

    mock_result = Mock()
    mock_result.structured_output = LLMSteering(decision="interrupt", reason="Human approval required")
    mock_steering_agent.return_value = mock_result

    agent = Mock()
    tool_use = {"name": "test_tool", "input": {"param": "value"}}

    result = await handler.steer_before_tool(agent=agent, tool_use=tool_use)

    assert isinstance(result, Interrupt)
    assert result.reason == "Human approval required"


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steer_unknown_decision_raises(mock_agent_class):
    """An unrecognized decision is an error, so the handler's on_error applies."""
    handler = LLMSteeringHandler("Test prompt")
    mock_steering_decision = Mock(decision="unknown", reason="Invalid decision")
    mock_agent_class.return_value = Mock(return_value=Mock(structured_output=mock_steering_decision))

    with pytest.raises(ValueError, match="Unknown LLM steering decision: unknown"):
        await handler.steer_before_tool(agent=Mock(), tool_use={"name": "test_tool", "input": {}})


def _tool_event():
    return BeforeToolCallEvent(
        agent=Mock(), selected_tool=None, tool_use={"name": "test_tool", "input": {}}, invocation_state={}
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("on_error", "expected_cancel"),
    [("deny", "DENIED: Handler threw: Unknown LLM steering decision: unknown"), ("proceed", False)],
)
@patch("strands.agent.Agent")
async def test_unknown_decision_follows_on_error(mock_agent_class, on_error, expected_cancel):
    handler = LLMSteeringHandler("Test prompt")
    handler.on_error = on_error
    mock_steering_decision = Mock(decision="unknown", reason="Invalid decision")
    mock_agent_class.return_value = Mock(return_value=Mock(structured_output=mock_steering_decision))
    event = _tool_event()

    await handler.provide_tool_steering_guidance(event)

    assert event.cancel_tool == expected_cancel


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steering_model_failure_raises_by_default(mock_agent_class):
    handler = LLMSteeringHandler("Test prompt")
    mock_agent_class.return_value = Mock(side_effect=RuntimeError("steering model throttled"))

    with pytest.raises(RuntimeError, match="steering model throttled"):
        await handler.provide_tool_steering_guidance(_tool_event())


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steer_uses_custom_model(mock_agent_class):
    """Test steer method uses custom model when provided."""
    system_prompt = "Test prompt"
    custom_model = Mock()
    handler = LLMSteeringHandler(system_prompt, model=custom_model)

    mock_steering_agent = Mock()
    mock_agent_class.return_value = mock_steering_agent

    mock_result = Mock()
    mock_result.structured_output = LLMSteering(decision="proceed", reason="OK")
    mock_steering_agent.return_value = mock_result

    agent = Mock()
    agent.model = Mock()
    tool_use = {"name": "test_tool", "input": {"param": "value"}}

    await handler.steer_before_tool(agent=agent, tool_use=tool_use)

    mock_agent_class.assert_called_once_with(system_prompt=system_prompt, model=custom_model, callback_handler=None)


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steer_uses_agent_aux_model_when_no_custom_model(mock_agent_class):
    """Test steer method uses the agent's aux model when no custom model provided."""
    system_prompt = "Test prompt"
    handler = LLMSteeringHandler(system_prompt)

    mock_steering_agent = Mock()
    mock_agent_class.return_value = mock_steering_agent

    mock_result = Mock()
    mock_result.structured_output = LLMSteering(decision="proceed", reason="OK")
    mock_steering_agent.return_value = mock_result

    agent = Mock()
    agent.model = Mock()
    agent.aux_model = Mock()
    tool_use = {"name": "test_tool", "input": {"param": "value"}}

    await handler.steer_before_tool(agent=agent, tool_use=tool_use)

    mock_agent_class.assert_called_once_with(system_prompt=system_prompt, model=agent.aux_model, callback_handler=None)


def _proceed_reply(request, decision="proceed"):
    """A Converse stream that answers through the request's structured output tool."""
    name = request["toolConfig"]["tools"][0]["toolSpec"]["name"]
    return {
        "stream": [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "s1", "name": name}}}},
            {
                "contentBlockDelta": {
                    "delta": {"toolUse": {"input": json.dumps({"decision": decision, "reason": "ok"})}}
                }
            },
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "tool_use"}},
            {
                "metadata": {
                    "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
                    "metrics": {"latencyMs": 1},
                }
            },
        ]
    }


@pytest.mark.parametrize(
    ("model_id", "cache_config", "exp_blocks"),
    [
        ("us.anthropic.claude-sonnet-4-5-20250929-v1:0", CacheConfig(strategy="auto"), ["text", "cachePoint", "text"]),
        ("us.anthropic.claude-sonnet-4-5-20250929-v1:0", None, ["text", "text"]),
        ("mistral.ministral-3-3b-instruct", CacheConfig(strategy="auto"), ["text", "text"]),
    ],
)
@pytest.mark.asyncio
async def test_steer_before_tool_caches_only_the_instructions(model_id, cache_config, exp_blocks):
    # guards against caching the per-call ledger with the instructions (#6356), and against a cache point
    # reaching a model that takes none (#6342)
    requests = []
    model = BedrockModel(model_id=model_id, region_name="us-west-2", cache_config=cache_config)
    model.client.converse_stream = lambda **request: requests.append(request) or _proceed_reply(request)
    handler = LLMSteeringHandler("Test prompt", model=model)

    for query in ("a", "b"):
        await handler.steer_before_tool(agent=Mock(), tool_use={"name": "search", "input": {"q": query}})

    first, second = (request["messages"][0]["content"] for request in requests)
    tru_blocks = [next(iter(block)) for block in first]
    assert tru_blocks == exp_blocks
    assert second[0] == first[0]


@pytest.mark.asyncio
async def test_steer_before_tool_keeps_a_string_prompt_whole():
    requests = []
    model = BedrockModel(
        model_id="us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        region_name="us-west-2",
        cache_config=CacheConfig(strategy="auto"),
    )
    model.client.converse_stream = lambda **request: requests.append(request) or _proceed_reply(request)
    mapper = Mock()
    mapper.create_steering_prompt.return_value = "custom prompt"
    handler = LLMSteeringHandler("Test prompt", model=model, prompt_mapper=mapper)

    await handler.steer_before_tool(agent=Mock(), tool_use={"name": "search", "input": {}})

    assert requests[0]["messages"][0]["content"] == [{"text": "custom prompt"}, {"cachePoint": {"type": "default"}}]


@pytest.mark.asyncio
async def test_steer_before_tool_caches_the_instructions_of_a_mapper_that_extends_the_default():
    class ExtraRules(DefaultPromptMapper):
        def create_steering_prompt(self, steering_context, tool_use=None, **kwargs):
            return super().create_steering_prompt(steering_context, tool_use=tool_use, **kwargs) + "\nextra rules"

    requests = []
    model = BedrockModel(
        model_id="us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        region_name="us-west-2",
        cache_config=CacheConfig(strategy="auto"),
    )
    model.client.converse_stream = lambda **request: requests.append(request) or _proceed_reply(request)
    handler = LLMSteeringHandler("Test prompt", model=model, prompt_mapper=ExtraRules())

    result = await handler.steer_before_tool(agent=Mock(), tool_use={"name": "search", "input": {}})

    content = requests[0]["messages"][0]["content"]
    assert isinstance(result, Proceed)
    assert [next(iter(block)) for block in content] == ["text", "cachePoint", "text"]
    assert content[2]["text"].endswith("\nextra rules")


def _text_reply(request):
    """A Converse stream that answers in text instead of calling the structured output tool."""
    return {
        "stream": [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockDelta": {"delta": {"text": "proceed"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    }


@pytest.mark.parametrize(
    ("first_reply", "exp_retry_blocks"),
    [
        (_text_reply, ["text", "cachePoint"]),
        (lambda request: _proceed_reply(request, decision="maybe"), ["toolResult", "cachePoint"]),
    ],
)
@pytest.mark.asyncio
async def test_steer_before_tool_retry_keeps_its_cache_point(first_reply, exp_retry_blocks):
    replies = iter([first_reply, _proceed_reply])
    requests = []
    model = BedrockModel(
        model_id="us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        region_name="us-west-2",
        cache_config=CacheConfig(strategy="auto"),
    )
    model.client.converse_stream = lambda **request: requests.append(request) or next(replies)(request)
    handler = LLMSteeringHandler("Test prompt", model=model)

    await handler.steer_before_tool(agent=Mock(), tool_use={"name": "search", "input": {}})

    first, retry = (request["messages"] for request in requests)
    assert [next(iter(block)) for block in first[0]["content"]] == ["text", "cachePoint", "text"]
    assert [next(iter(block)) for block in retry[-1]["content"]] == exp_retry_blocks


def test_llm_steering_model():
    """Test LLMSteering pydantic model."""
    steering = LLMSteering(decision="proceed", reason="Test reason")

    assert steering.decision == "proceed"
    assert steering.reason == "Test reason"


def test_llm_steering_invalid_decision():
    """Test LLMSteering with invalid decision raises validation error."""
    with pytest.raises(ValueError):
        LLMSteering(decision="invalid", reason="Test reason")


@pytest.mark.asyncio
@patch("strands.agent.Agent")
async def test_steering_call_joins_the_request_the_tool_call_belongs_to(mock_agent_class):
    """The steering agent's usage adds to the request, which does not limit it."""
    handler = LLMSteeringHandler("Test prompt")

    mock_steering_agent = Mock()
    mock_agent_class.return_value = mock_steering_agent
    mock_result = Mock()
    mock_result.structured_output = LLMSteering(decision="proceed", reason="safe")
    mock_steering_agent.return_value = mock_result

    request = _create_invocation_context({"turns": 1})
    request._usage["turns_taken"] = 1

    await handler.steer_before_tool(
        agent=Mock(), tool_use={"name": "test_tool", "input": {}}, invocation_context=request
    )

    handed = mock_steering_agent.call_args.kwargs["invocation_context"]
    handed._record_usage({"inputTokens": 1, "outputTokens": 2, "totalTokens": 3})
    assert _reached_limit(handed) is None
    assert request.usage == {"turns_taken": 1, "inputTokens": 1, "outputTokens": 2, "totalTokens": 3}
