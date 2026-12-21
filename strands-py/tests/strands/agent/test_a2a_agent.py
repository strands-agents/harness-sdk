"""Tests for A2AAgent class."""

import json
import warnings
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import httpx
import pytest
from a2a.client import ClientConfig
from a2a.types import (
    AgentCapabilities,
    AgentCard,
    AgentInterface,
    Artifact,
    Part,
    Role,
    StreamResponse,
    Task,
    TaskArtifactUpdateEvent,
    TaskState,
    TaskStatus,
    TaskStatusUpdateEvent,
)
from a2a.types import Message as A2AMessage

from strands.agent.a2a_agent import A2AAgent
from strands.agent.agent_result import AgentResult
from strands.multiagent.a2a import _compat


@pytest.fixture
def mock_agent_card():
    """Mock AgentCard for testing."""
    return AgentCard(
        name="test-agent",
        description="Test agent",
        supported_interfaces=[AgentInterface(protocol_binding="JSONRPC", url="http://localhost:8000")],
        version="1.0.0",
        capabilities=AgentCapabilities(),
        default_input_modes=["text/plain"],
        default_output_modes=["text/plain"],
        skills=[],
    )


@pytest.fixture
def a2a_agent():
    """Create A2AAgent instance for testing."""
    return A2AAgent(endpoint="http://localhost:8000")


@pytest.fixture
def mock_httpx_client():
    """Create a mock httpx.AsyncClient that works as async context manager."""
    mock_client = AsyncMock()
    mock_client.__aenter__.return_value = mock_client
    mock_client.__aexit__.return_value = None
    return mock_client


@asynccontextmanager
async def mock_a2a_client_context(send_message_func):
    """Helper to create mock A2A client setup for _send_message tests."""
    mock_client = MagicMock()
    mock_client.send_message = send_message_func
    with patch("strands.agent.a2a_agent.httpx.AsyncClient") as mock_httpx_class:
        mock_httpx = AsyncMock()
        mock_httpx.__aenter__.return_value = mock_httpx
        mock_httpx.__aexit__.return_value = None
        mock_httpx_class.return_value = mock_httpx
        with patch("strands.agent.a2a_agent.ClientFactory") as mock_factory_class:
            mock_factory = MagicMock()
            mock_factory.create.return_value = mock_client
            mock_factory_class.return_value = mock_factory
            yield mock_httpx_class, mock_factory_class


# === Init Tests ===


def test_init_with_defaults():
    """Test initialization with default parameters."""
    agent = A2AAgent(endpoint="http://localhost:8000")
    assert agent.endpoint == "http://localhost:8000"
    assert agent.timeout == 300
    assert agent._agent_card is None
    assert agent.name is None
    assert agent.description is None


def test_init_with_name_and_description():
    """Test initialization with custom name and description."""
    agent = A2AAgent(endpoint="http://localhost:8000", name="my-agent", description="My custom agent")
    assert agent.name == "my-agent"
    assert agent.description == "My custom agent"


def test_init_with_custom_timeout():
    """Test initialization with custom timeout."""
    agent = A2AAgent(endpoint="http://localhost:8000", timeout=600)
    assert agent.timeout == 600


def test_init_with_client_config():
    """Test initialization with client_config."""
    config = ClientConfig()
    agent = A2AAgent(endpoint="http://localhost:8000", client_config=config)
    assert agent._client_config is config


def test_init_with_external_a2a_client_factory():
    """Test initialization with external A2A client factory emits deprecation warning."""
    external_factory = MagicMock()
    with warnings.catch_warnings(record=True) as w:
        warnings.simplefilter("always")
        agent = A2AAgent(endpoint="http://localhost:8000", a2a_client_factory=external_factory)
        assert agent._a2a_client_factory is external_factory
        assert len(w) == 1
        assert issubclass(w[0].category, DeprecationWarning)
        assert "a2a_client_factory is deprecated" in str(w[0].message)
        assert "client_config" in str(w[0].message)


def test_init_with_both_client_config_and_factory_raises():
    """Test that providing both client_config and factory raises ValueError."""
    config = ClientConfig()
    factory = MagicMock()
    with pytest.raises(ValueError, match="Cannot provide both client_config and a2a_client_factory"):
        A2AAgent(endpoint="http://localhost:8000", client_config=config, a2a_client_factory=factory)


def test_init_no_asyncio_lock():
    """Test that A2AAgent does not create an asyncio.Lock in __init__."""
    agent = A2AAgent(endpoint="http://localhost:8000")
    assert not hasattr(agent, "_card_lock")


# === Card Resolution Tests ===


@pytest.mark.asyncio
async def test_get_agent_card(a2a_agent, mock_agent_card, mock_httpx_client):
    """Test agent card discovery."""
    with patch("strands.agent.a2a_agent.httpx.AsyncClient", return_value=mock_httpx_client):
        with patch("strands.agent.a2a_agent.A2ACardResolver") as mock_resolver_class:
            mock_resolver = AsyncMock()
            mock_resolver.get_agent_card = AsyncMock(return_value=mock_agent_card)
            mock_resolver_class.return_value = mock_resolver

            card = await a2a_agent.get_agent_card()

            assert card == mock_agent_card
            assert a2a_agent._agent_card == mock_agent_card


@pytest.mark.asyncio
async def test_get_agent_card_cached(a2a_agent, mock_agent_card):
    """Test that agent card is cached after first discovery."""
    a2a_agent._agent_card = mock_agent_card

    card = await a2a_agent.get_agent_card()

    assert card == mock_agent_card


@pytest.mark.asyncio
async def test_get_agent_card_populates_name_and_description(mock_agent_card, mock_httpx_client):
    """Test that agent card populates name and description if not set."""
    agent = A2AAgent(endpoint="http://localhost:8000")

    with patch("strands.agent.a2a_agent.httpx.AsyncClient", return_value=mock_httpx_client):
        with patch("strands.agent.a2a_agent.A2ACardResolver") as mock_resolver_class:
            mock_resolver = AsyncMock()
            mock_resolver.get_agent_card = AsyncMock(return_value=mock_agent_card)
            mock_resolver_class.return_value = mock_resolver

            await agent.get_agent_card()

            assert agent.name == mock_agent_card.name
            assert agent.description == mock_agent_card.description


@pytest.mark.asyncio
async def test_get_agent_card_preserves_custom_name_and_description(mock_agent_card, mock_httpx_client):
    """Test that custom name and description are not overridden by agent card."""
    agent = A2AAgent(endpoint="http://localhost:8000", name="custom-name", description="Custom description")

    with patch("strands.agent.a2a_agent.httpx.AsyncClient", return_value=mock_httpx_client):
        with patch("strands.agent.a2a_agent.A2ACardResolver") as mock_resolver_class:
            mock_resolver = AsyncMock()
            mock_resolver.get_agent_card = AsyncMock(return_value=mock_agent_card)
            mock_resolver_class.return_value = mock_resolver

            await agent.get_agent_card()

            assert agent.name == "custom-name"
            assert agent.description == "Custom description"


@pytest.mark.asyncio
async def test_get_agent_card_handles_empty_string_name_and_description(mock_httpx_client):
    """Test that an AgentCard with unset (empty-string) name/description leaves the agent's unset.

    Protobuf string fields have no None: an unset ``name``/``description`` reads back as ``""``,
    indistinguishable from an explicit empty value. Treating it as "unset" (rather than adopting the
    empty string) is the safer default for a real AgentCard, where these fields are mandatory.
    """
    card = AgentCard(
        name="",
        description="",
        supported_interfaces=[AgentInterface(protocol_binding="JSONRPC", url="http://localhost:8000")],
        version="1.0.0",
        capabilities=AgentCapabilities(),
    )

    agent = A2AAgent(endpoint="http://localhost:8000")

    with patch("strands.agent.a2a_agent.httpx.AsyncClient", return_value=mock_httpx_client):
        with patch("strands.agent.a2a_agent.A2ACardResolver") as mock_resolver_class:
            mock_resolver = AsyncMock()
            mock_resolver.get_agent_card = AsyncMock(return_value=card)
            mock_resolver_class.return_value = mock_resolver

            await agent.get_agent_card()

            assert agent.name is None
            assert agent.description is None


@pytest.mark.asyncio
async def test_get_agent_card_with_client_config_uses_auth_client():
    """Test that client_config's httpx_client is used for card resolution (fixes auth bug)."""
    mock_auth_client = MagicMock()
    config = ClientConfig(httpx_client=mock_auth_client)

    mock_card = MagicMock(spec=AgentCard)
    mock_card.name = "test"
    mock_card.description = "test"

    agent = A2AAgent(endpoint="http://localhost:8000", client_config=config)

    resolver_httpx_client = None

    def track_resolver_init(*, httpx_client, base_url):
        nonlocal resolver_httpx_client
        resolver_httpx_client = httpx_client
        mock_resolver = AsyncMock()
        mock_resolver.get_agent_card = AsyncMock(return_value=mock_card)
        return mock_resolver

    with patch("strands.agent.a2a_agent.A2ACardResolver", side_effect=track_resolver_init):
        await agent.get_agent_card()

    # CRITICAL: Verify the authenticated client was used for card resolution
    assert resolver_httpx_client is mock_auth_client, (
        "Bug not fixed: authenticated httpx client was not used for card resolution"
    )


@pytest.mark.asyncio
async def test_get_agent_card_without_client_config_uses_default_httpx(mock_httpx_client):
    """Test that card resolution uses bare httpx when no client_config is provided."""
    mock_card = MagicMock(spec=AgentCard)
    mock_card.name = "test"
    mock_card.description = "test"

    agent = A2AAgent(endpoint="http://localhost:8000")

    with patch("strands.agent.a2a_agent.httpx.AsyncClient", return_value=mock_httpx_client) as mock_httpx_class:
        with patch("strands.agent.a2a_agent.A2ACardResolver") as mock_resolver_class:
            mock_resolver = AsyncMock()
            mock_resolver.get_agent_card = AsyncMock(return_value=mock_card)
            mock_resolver_class.return_value = mock_resolver

            await agent.get_agent_card()

            # Should use bare httpx with timeout
            mock_httpx_class.assert_called_once_with(timeout=300)


@pytest.mark.asyncio
async def test_get_agent_card_factory_only_uses_default_httpx(mock_httpx_client):
    """Test that deprecated factory without client_config still uses bare httpx for card resolution."""
    mock_card = MagicMock(spec=AgentCard)
    mock_card.name = "test"
    mock_card.description = "test"

    mock_factory = MagicMock()

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        agent = A2AAgent(endpoint="http://localhost:8000", a2a_client_factory=mock_factory)

    with patch("strands.agent.a2a_agent.httpx.AsyncClient", return_value=mock_httpx_client) as mock_httpx_class:
        with patch("strands.agent.a2a_agent.A2ACardResolver") as mock_resolver_class:
            mock_resolver = AsyncMock()
            mock_resolver.get_agent_card = AsyncMock(return_value=mock_card)
            mock_resolver_class.return_value = mock_resolver

            await agent.get_agent_card()

            # Factory alone does NOT provide auth for card resolution — uses bare httpx
            mock_httpx_class.assert_called_once_with(timeout=300)


@pytest.mark.asyncio
async def test_get_agent_card_client_config_without_httpx_uses_default(mock_httpx_client):
    """Test that client_config without httpx_client falls through to managed httpx (same as no config)."""
    mock_card = MagicMock(spec=AgentCard)
    mock_card.name = "test"
    mock_card.description = "test"

    config = ClientConfig(polling=True)  # No httpx_client
    agent = A2AAgent(endpoint="http://localhost:8000", client_config=config)

    with patch("strands.agent.a2a_agent.httpx.AsyncClient", return_value=mock_httpx_client) as mock_httpx_class:
        with patch("strands.agent.a2a_agent.A2ACardResolver") as mock_resolver_class:
            mock_resolver = AsyncMock()
            mock_resolver.get_agent_card = AsyncMock(return_value=mock_card)
            mock_resolver_class.return_value = mock_resolver

            await agent.get_agent_card()

            # Should use managed httpx with timeout (same as no config path)
            mock_httpx_class.assert_called_once_with(timeout=300)


# === Client Creation Tests ===


@pytest.mark.asyncio
async def test_get_a2a_client_with_client_config_preserves_user_settings(mock_agent_card):
    """Test that _get_a2a_client preserves all user ClientConfig settings via dataclasses.replace."""
    mock_auth_client = MagicMock()
    config = ClientConfig(
        httpx_client=mock_auth_client,
        streaming=False,  # user set this to False
        polling=True,
        supported_protocol_bindings=["JSONRPC"],
    )

    agent = A2AAgent(endpoint="http://localhost:8000", client_config=config)

    with patch.object(agent, "get_agent_card", return_value=mock_agent_card):
        with patch("strands.agent.a2a_agent.ClientFactory") as mock_factory_class:
            mock_factory = MagicMock()
            mock_factory.create.return_value = MagicMock()
            mock_factory_class.return_value = mock_factory

            async with agent._get_a2a_client():
                pass

            # Verify factory was created with a config that preserves user settings
            mock_factory_class.assert_called_once()
            created_config = mock_factory_class.call_args[0][0]
            assert created_config.httpx_client is mock_auth_client
            assert created_config.streaming is True  # overridden to True
            assert created_config.polling is True  # preserved
            assert created_config.supported_protocol_bindings == ["JSONRPC"]  # preserved


@pytest.mark.asyncio
async def test_get_a2a_client_with_client_config_does_not_mutate_original(mock_agent_card):
    """Test that _get_a2a_client does not mutate the original client_config."""
    config = ClientConfig(streaming=False)
    agent = A2AAgent(endpoint="http://localhost:8000", client_config=config)

    with patch.object(agent, "get_agent_card", return_value=mock_agent_card):
        with patch("strands.agent.a2a_agent.ClientFactory") as mock_factory_class:
            mock_factory = MagicMock()
            mock_factory.create.return_value = MagicMock()
            mock_factory_class.return_value = mock_factory

            async with agent._get_a2a_client():
                pass

    # Original config should NOT be mutated
    assert config.streaming is False


@pytest.mark.asyncio
async def test_get_a2a_client_config_without_httpx_delegates_to_factory(mock_agent_card):
    """Test that _get_a2a_client delegates to ClientFactory when config has no httpx_client.

    ClientFactory handles creating a default httpx client internally. We just pass
    the config with streaming=True and let the factory do its job.
    """
    config = ClientConfig(polling=True, supported_protocol_bindings=["JSONRPC"])
    agent = A2AAgent(endpoint="http://localhost:8000", client_config=config, timeout=600)

    with patch.object(agent, "get_agent_card", return_value=mock_agent_card):
        with patch("strands.agent.a2a_agent.ClientFactory") as mock_factory_class:
            mock_factory = MagicMock()
            mock_factory.create.return_value = MagicMock()
            mock_factory_class.return_value = mock_factory

            async with agent._get_a2a_client():
                pass

            # Should pass config directly to ClientFactory — factory handles httpx defaults
            created_config = mock_factory_class.call_args[0][0]
            assert created_config.streaming is True
            assert created_config.polling is True
            assert created_config.supported_protocol_bindings == ["JSONRPC"]
            assert created_config.httpx_client is None  # factory handles default


@pytest.mark.asyncio
async def test_send_message_uses_provided_factory(mock_agent_card):
    """Test _send_message uses provided factory instead of creating per-call client."""
    external_factory = MagicMock()
    mock_a2a_client = MagicMock()

    async def mock_send_message(*args, **kwargs):
        yield StreamResponse(message=A2AMessage(message_id=uuid4().hex, role=Role.ROLE_AGENT))

    mock_a2a_client.send_message = mock_send_message
    external_factory.create.return_value = mock_a2a_client

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        agent = A2AAgent(endpoint="http://localhost:8000", a2a_client_factory=external_factory)

    with patch.object(agent, "get_agent_card", return_value=mock_agent_card):
        # Consume the async iterator
        async for _ in agent._send_message("Hello"):
            pass

        external_factory.create.assert_called_once_with(mock_agent_card)


@pytest.mark.asyncio
async def test_send_message_uses_client_config_httpx_client(mock_agent_card):
    """Test _send_message uses client_config's httpx_client for client creation."""
    mock_auth_client = MagicMock()
    config = ClientConfig(httpx_client=mock_auth_client)

    agent = A2AAgent(endpoint="http://localhost:8000", client_config=config)

    mock_a2a_client = MagicMock()

    async def mock_send(*args, **kwargs):
        yield StreamResponse(message=A2AMessage(message_id=uuid4().hex, role=Role.ROLE_AGENT))

    mock_a2a_client.send_message = mock_send

    with patch.object(agent, "get_agent_card", return_value=mock_agent_card):
        with patch("strands.agent.a2a_agent.ClientFactory") as mock_factory_class:
            mock_factory = MagicMock()
            mock_factory.create.return_value = mock_a2a_client
            mock_factory_class.return_value = mock_factory

            async for _ in agent._send_message("Hello"):
                pass

            # Verify ClientFactory was created with config containing the auth client
            mock_factory_class.assert_called_once()
            call_args = mock_factory_class.call_args
            created_config = call_args[0][0]
            assert created_config.httpx_client is mock_auth_client


@pytest.mark.asyncio
async def test_send_message_creates_per_call_client(a2a_agent, mock_agent_card):
    """Test _send_message creates a fresh httpx client for each call when no factory provided."""
    mock_response = StreamResponse(
        message=A2AMessage(message_id=uuid4().hex, role=Role.ROLE_AGENT, parts=[Part(text="Response")])
    )

    async def mock_send_message(*args, **kwargs):
        yield mock_response

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message) as (mock_httpx_class, _):
            # Consume the async iterator
            async for _ in a2a_agent._send_message("Hello"):
                pass

            # Verify httpx client was created with timeout
            mock_httpx_class.assert_called_once_with(timeout=300)


@pytest.mark.asyncio
async def test_get_a2a_client_no_config_creates_managed_httpx(mock_agent_card):
    """Test that _get_a2a_client creates a managed httpx client when no config provided."""
    agent = A2AAgent(endpoint="http://localhost:8000", timeout=600)

    with patch.object(agent, "get_agent_card", return_value=mock_agent_card):
        with patch("strands.agent.a2a_agent.httpx.AsyncClient") as mock_httpx_class:
            mock_httpx = AsyncMock()
            mock_httpx.__aenter__.return_value = mock_httpx
            mock_httpx.__aexit__.return_value = None
            mock_httpx_class.return_value = mock_httpx

            with patch("strands.agent.a2a_agent.ClientFactory") as mock_factory_class:
                mock_factory = MagicMock()
                mock_factory.create.return_value = MagicMock()
                mock_factory_class.return_value = mock_factory

                async with agent._get_a2a_client():
                    pass

                # Verify httpx client was created with agent timeout
                mock_httpx_class.assert_called_once_with(timeout=600)
                # Verify ClientFactory was called with streaming=True
                created_config = mock_factory_class.call_args[0][0]
                assert created_config.streaming is True


# === Invoke/Stream Tests ===


@pytest.mark.asyncio
async def test_invoke_async_success(a2a_agent, mock_agent_card):
    """Test successful async invocation."""
    mock_response = StreamResponse(
        message=A2AMessage(message_id=uuid4().hex, role=Role.ROLE_AGENT, parts=[Part(text="Response")])
    )

    async def mock_send_message(*args, **kwargs):
        yield mock_response

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message):
            result = await a2a_agent.invoke_async("Hello")

            assert isinstance(result, AgentResult)
            assert result.message["content"][0]["text"] == "Response"


@pytest.mark.asyncio
async def test_invoke_async_no_prompt(a2a_agent):
    """Test that invoke_async raises ValueError when prompt is None."""
    with pytest.raises(ValueError, match="prompt is required"):
        await a2a_agent.invoke_async(None)


@pytest.mark.asyncio
async def test_invoke_async_no_response(a2a_agent, mock_agent_card):
    """Test that invoke_async raises RuntimeError when no response received."""

    async def mock_send_message(*args, **kwargs):
        return
        yield  # Make it an async generator

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message):
            with pytest.raises(RuntimeError, match="No response received"):
                await a2a_agent.invoke_async("Hello")


def test_call_sync(a2a_agent):
    """Test synchronous call method."""
    mock_result = AgentResult(
        stop_reason="end_turn",
        message={"role": "assistant", "content": [{"text": "Response"}]},
        metrics=MagicMock(),
        state={},
    )

    with patch("strands.agent.a2a_agent.run_async") as mock_run_async:
        mock_run_async.return_value = mock_result

        result = a2a_agent("Hello")

        assert result == mock_result
        mock_run_async.assert_called_once()


@pytest.mark.asyncio
async def test_stream_async_success(a2a_agent, mock_agent_card):
    """Test successful async streaming."""
    mock_response = StreamResponse(
        message=A2AMessage(message_id=uuid4().hex, role=Role.ROLE_AGENT, parts=[Part(text="Response")])
    )

    async def mock_send_message(*args, **kwargs):
        yield mock_response

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message):
            events = []
            async for event in a2a_agent.stream_async("Hello"):
                events.append(event)

            assert len(events) == 2
            # First event is A2A stream event
            assert events[0]["type"] == "a2a_stream"
            assert events[0]["event"] == mock_response
            # Final event is AgentResult
            assert "result" in events[1]
            assert isinstance(events[1]["result"], AgentResult)
            assert events[1]["result"].message["content"][0]["text"] == "Response"


@pytest.mark.asyncio
async def test_stream_async_no_prompt(a2a_agent):
    """Test that stream_async raises ValueError when prompt is None."""
    with pytest.raises(ValueError, match="prompt is required"):
        async for _ in a2a_agent.stream_async(None):
            pass


@pytest.mark.asyncio
async def test_stream_async_no_responses_emits_no_result(a2a_agent, mock_agent_card):
    """Test that stream_async emits no AgentResultEvent when the server sends nothing at all."""

    async def mock_send_message(*args, **kwargs):
        return
        yield  # Make it an async generator

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message):
            events = [event async for event in a2a_agent.stream_async("Hello")]

            assert events == []


@pytest.mark.asyncio
async def test_stream_async_accumulates_task_lifecycle_events(a2a_agent, mock_agent_card):
    """Test stream_async accumulates content across a full task, artifact_update, status_update stream."""
    task = Task(id="t1", context_id="c1", status=TaskStatus(state=TaskState.TASK_STATE_SUBMITTED))
    artifact_event = StreamResponse(
        artifact_update=TaskArtifactUpdateEvent(
            task_id="t1", context_id="c1", artifact=Artifact(artifact_id="a1", parts=[Part(text="final answer")])
        )
    )
    status_event = StreamResponse(
        status_update=TaskStatusUpdateEvent(
            task_id="t1", context_id="c1", status=TaskStatus(state=TaskState.TASK_STATE_COMPLETED)
        )
    )

    async def mock_send_message(*args, **kwargs):
        yield StreamResponse(task=task)
        yield artifact_event
        yield status_event

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message):
            events = [event async for event in a2a_agent.stream_async("Hello")]

            # 3 stream events + 1 final result event
            assert len(events) == 4
            assert all(event.get("type") == "a2a_stream" for event in events[:3])
            assert "result" in events[3]
            result = events[3]["result"]
            assert result.stop_reason == "end_turn"
            assert result.message["content"] == [{"text": "final answer"}]
            assert result.state.get("a2a_task_state") == "completed"


def _input_required_events(streaming: bool) -> list[StreamResponse]:
    """Build the client events for a remote task that pauses for input."""
    status = TaskStatus(
        state=TaskState.TASK_STATE_INPUT_REQUIRED,
        message=A2AMessage(message_id="m1", role=Role.ROLE_AGENT, parts=[Part(text="need approval")]),
    )
    if not streaming:
        return [StreamResponse(task=Task(id="t1", context_id="c1", status=status))]

    working_task = Task(id="t1", context_id="c1", status=TaskStatus(state=TaskState.TASK_STATE_WORKING))
    update_event = TaskStatusUpdateEvent(task_id="t1", context_id="c1", status=status)
    return [StreamResponse(task=working_task), StreamResponse(status_update=update_event)]


@pytest.mark.asyncio
@pytest.mark.parametrize("streaming", [True, False])
async def test_invoke_async_input_required_maps_to_interrupt(a2a_agent, mock_agent_card, streaming):
    """Streaming and non-streaming remote agents report a paused task the same way."""
    events = _input_required_events(streaming)

    async def mock_send_message(*args, **kwargs):
        for event in events:
            yield event

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message):
            tru_result = await a2a_agent.invoke_async("Hello")

    assert tru_result.stop_reason == "interrupt"
    assert tru_result.state == {"a2a_task_state": "input-required"}
    assert tru_result.message == {"role": "assistant", "content": [{"text": "need approval"}]}


@pytest.mark.asyncio
@pytest.mark.parametrize("setup", ["default", "client_config", "factory"])
async def test_get_a2a_client_closes_the_client_after_use(setup, mock_agent_card):
    """The client of a message is closed once the message is done, so its own HTTP client does not leak."""
    a2a_client = MagicMock()
    factory = MagicMock()
    factory.create.return_value = a2a_client
    if setup == "factory":
        with pytest.warns(DeprecationWarning):
            agent = A2AAgent(endpoint="http://localhost:8000", a2a_client_factory=factory)
    elif setup == "client_config":
        agent = A2AAgent(endpoint="http://localhost:8000", client_config=ClientConfig())
    else:
        agent = A2AAgent(endpoint="http://localhost:8000")

    with patch.object(agent, "get_agent_card", return_value=mock_agent_card):
        with patch("strands.agent.a2a_agent.ClientFactory", return_value=factory):
            async with agent._get_a2a_client() as tru_client:
                a2a_client.__aexit__.assert_not_called()

    assert tru_client is a2a_client
    a2a_client.__aexit__.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["invoke_async", "stream_async"])
async def test_chunked_artifact_stream_reads_reply_once(a2a_agent, mock_agent_card, method):
    """A reply streamed as one artifact in appended chunks, closed by an empty last chunk, reads once."""
    chunks = ["I'm Claude,", " an AI assistant", " made by Anthropic.", ""]
    responses = [
        StreamResponse(
            artifact_update=TaskArtifactUpdateEvent(
                task_id="t1",
                context_id="c1",
                artifact=Artifact(artifact_id="a1", parts=[Part(text=chunk)]),
                append=index > 0,
                last_chunk=index == len(chunks) - 1,
            )
        )
        for index, chunk in enumerate(chunks)
    ]
    responses.append(
        StreamResponse(
            status_update=TaskStatusUpdateEvent(
                task_id="t1", context_id="c1", status=TaskStatus(state=TaskState.TASK_STATE_COMPLETED)
            )
        )
    )

    async def mock_send_message(*args, **kwargs):
        for response in responses:
            yield response

    with patch.object(a2a_agent, "get_agent_card", return_value=mock_agent_card):
        async with mock_a2a_client_context(mock_send_message):
            if method == "invoke_async":
                tru_result = await a2a_agent.invoke_async("Hello")
            else:
                events = [event async for event in a2a_agent.stream_async("Hello")]
                tru_result = events[-1]["result"]

    assert tru_result.stop_reason == "end_turn"
    assert "".join(block["text"] for block in tru_result.message["content"]) == (
        "I'm Claude, an AI assistant made by Anthropic."
    )


# === Pre-0.3 agent cards ===


def _v0_2_server(streaming: bool, seen_methods: list[str]) -> httpx.MockTransport:
    """Serve the 0.2.0 card a released @strands-agents/sdk agent serves, and answer its 0.3 JSON-RPC methods."""
    card = {
        "name": "Released TypeScript Agent",
        "description": "Speaks 0.3 JSON-RPC behind a 0.2.0 card",
        "version": "0.0.1",
        "protocolVersion": "0.2.0",
        "url": "http://a2a.test",
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [],
        "capabilities": {"streaming": streaming},
    }
    reply = {
        "kind": "message",
        "messageId": "r1",
        "role": "agent",
        "parts": [{"kind": "text", "text": "Hello, witcher"}],
    }

    def handle(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json=card)
        body = json.loads(request.content)
        seen_methods.append(body["method"])
        result = {"jsonrpc": "2.0", "id": body["id"], "result": reply}
        if body["method"] == "message/stream":
            return httpx.Response(
                200, headers={"content-type": "text/event-stream"}, content=f"data: {json.dumps(result)}\n\n"
            )
        return httpx.Response(200, json=result)

    return httpx.MockTransport(handle)


@pytest.mark.asyncio
@pytest.mark.parametrize(("streaming", "exp_method"), [(True, "message/stream"), (False, "message/send")])
async def test_a2a_agent_reaches_a_server_whose_card_declares_0_2(streaming, exp_method):
    """A 0.2.0 card with a top-level url and no preferredTransport is read as 0.3 and called over 0.3 JSON-RPC."""
    seen_methods: list[str] = []
    async with httpx.AsyncClient(transport=_v0_2_server(streaming, seen_methods)) as httpx_client:
        agent = A2AAgent(endpoint="http://a2a.test", client_config=ClientConfig(httpx_client=httpx_client))
        tru_result = await agent.invoke_async("Who are you?")
        tru_card = await agent.get_agent_card()

    assert seen_methods == [exp_method]
    assert tru_result.message["content"] == [{"text": "Hello, witcher"}]
    assert [interface.protocol_version for interface in tru_card.supported_interfaces] == ["0.2.0"]


@pytest.mark.parametrize("version", ["1.0", "0.3", "0.3.0", "", "next"])
def test_client_card_keeps_cards_from_0_3_up(mock_agent_card, version):
    """A card whose interfaces are 0.3 or newer, unversioned or unparsable is used as it is."""
    mock_agent_card.supported_interfaces[0].protocol_version = version

    assert _compat.client_card(mock_agent_card) is mock_agent_card


def test_client_card_reads_0_2_as_0_3_without_touching_the_callers_card(mock_agent_card):
    """Each interface older than 0.3 is relabeled 0.3 on a copy."""
    mock_agent_card.supported_interfaces[0].protocol_version = "0.2.5"
    mock_agent_card.supported_interfaces.add(protocol_binding="JSONRPC", url="http://x", protocol_version="1.0")

    tru_card = _compat.client_card(mock_agent_card)

    assert [interface.protocol_version for interface in tru_card.supported_interfaces] == ["0.3", "1.0"]
    assert mock_agent_card.supported_interfaces[0].protocol_version == "0.2.5"
