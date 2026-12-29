"""Unit tests for BidiAgent."""

import asyncio
import dataclasses
import gc
import sys
import unittest.mock
import weakref
from contextlib import nullcontext
from uuid import uuid4

import pytest

from strands import LocalAgent, ToolContext, tool
from strands.bidi.agent import BidiAgent
from strands.bidi.hooks import BidiAgentStopEvent
from strands.bidi.models import BidiModel
from strands.bidi.types import (
    AudioDelta,
    BidiAudioDeltaEvent,
    BidiConnectionStartEvent,
    BidiConnectionStopEvent,
    BidiMessage,
    BidiToolUseBlocksEvent,
    BidiTranscriptDeltaEvent,
    BidiTranscriptStartEvent,
    InputStream,
    OutputStream,
)
from strands.hooks import (
    AfterToolCallEvent,
    AgentInitializedEvent,
    BeforeToolCallEvent,
    MessageAddedEvent,
    MessageUpdatedEvent,
)
from strands.sandbox.not_a_sandbox_local_environment import NotASandboxLocalEnvironment
from strands.tools.mcp import MCPClient
from strands.types.content import SystemContentBlock, TextBlock
from strands.types.exceptions import ConcurrencyException
from strands.types.media import AudioBlock, ImageBlock
from tests.fixtures.mock_hook_provider import MockHookProvider


class MockBidiModel(BidiModel):
    """Mock bidirectional model for testing."""

    def __init__(self, config=None, model_id="mock-model"):
        self._config = config or {"audio": {"input_rate": 16000, "output_rate": 24000, "channels": 1}}
        self._config["model_id"] = model_id
        self._connection_id = None
        self._started = False
        self._events_to_yield = []

    def update_config(self, **model_config):
        self._config.update(model_config)

    def get_config(self):
        return self._config.copy()

    async def start(self, system_prompt=None, tools=None, messages=None, **kwargs):
        if self._started:
            raise RuntimeError("model already started | call stop before starting again")
        self._connection_id = str(uuid4())
        self._started = True

    async def stop(self):
        if self._started:
            self._started = False
            self._connection_id = None

    async def restart(self, system_prompt=None, tools=None, messages=None, **restart_kwargs):
        await self.stop()
        await self.start(system_prompt, tools, messages, **restart_kwargs)

    async def send(self, content):
        if not self._started:
            raise RuntimeError("model not started | call start before sending")
        # Mock implementation - in real tests, this would trigger events

    async def receive(self):
        """Async generator yielding mock events."""
        if not self._started:
            raise RuntimeError("model not started | call start before receiving")

        # Yield connection start event
        yield BidiConnectionStartEvent(connection_id=self._connection_id, model=self.model_id)

        # Yield any configured events
        for event in self._events_to_yield:
            yield event

        # Yield connection end event
        yield BidiConnectionStopEvent(connection_id=self._connection_id, reason="user_request")

    def set_events(self, events):
        """Helper to set events this mock model will yield."""
        self._events_to_yield = events


@pytest.fixture
def mock_model():
    """Create a mock BidiModel instance."""
    return MockBidiModel()


@pytest.fixture
def mock_tool_registry():
    """Mock tool registry with some basic tools."""
    registry = unittest.mock.Mock()
    registry.get_all_tool_specs.return_value = [
        {
            "name": "calculator",
            "description": "Perform calculations",
            "inputSchema": {"json": {"type": "object", "properties": {}}},
        }
    ]
    registry.get_all_tools_config.return_value = {"calculator": {}}
    return registry


@pytest.fixture
def mock_tool_caller():
    """Mock tool caller for testing tool execution."""
    caller = unittest.mock.AsyncMock()
    caller.call_tool = unittest.mock.AsyncMock()
    return caller


@pytest.fixture
def agent(mock_model, mock_tool_registry, mock_tool_caller):
    """Create a BidiAgent instance for testing."""
    with unittest.mock.patch("strands.bidi.agent.agent.ToolRegistry") as mock_registry_class:
        mock_registry_class.return_value = mock_tool_registry

        with unittest.mock.patch("strands.bidi.agent.agent._ToolCaller") as mock_caller_class:
            mock_caller_class.return_value = mock_tool_caller

            # Don't pass tools to avoid real tool loading
            agent = BidiAgent(model=mock_model)
            return agent


def test_bidi_agent_init_with_various_configurations():
    """Test agent initialization with various configurations."""
    # Test default initialization
    mock_model = MockBidiModel()
    agent = BidiAgent(model=mock_model)

    assert agent.model == mock_model
    assert agent.system_prompt is None
    assert agent.system_prompt_content is None
    assert agent._session_manager is None
    assert not agent._started
    assert agent.model._connection_id is None

    # Test with configuration
    system_prompt = "You are a helpful assistant."
    agent_with_config = BidiAgent(model=mock_model, system_prompt=system_prompt, agent_id="test_agent")

    assert agent_with_config.system_prompt == system_prompt
    assert agent_with_config.system_prompt_content == [{"text": system_prompt}]
    assert agent_with_config.agent_id == "test_agent"

    # Test model config access
    config = agent.model.get_config()
    assert config["audio"]["input_rate"] == 16000
    assert config["audio"]["output_rate"] == 24000
    assert config["audio"]["channels"] == 1


def test_bidi_agent_system_prompt_setter(mock_model):
    """Test setting the system prompt updates its content blocks."""
    agent = BidiAgent(model=mock_model, system_prompt="initial prompt")
    content_blocks: list[SystemContentBlock] = [
        {"text": "updated prompt"},
        {"cachePoint": {"type": "default"}},
        {"text": "additional instructions"},
    ]

    agent.system_prompt = content_blocks

    assert agent.system_prompt == "updated prompt\nadditional instructions"
    assert agent.system_prompt_content == content_blocks


@pytest.mark.parametrize("use_setter", [False, True])
def test_system_prompt_tracks_content_changes(mock_model, use_setter):
    """The string prompt reflects edits to shared content blocks."""
    content_blocks = [{"text": "initial prompt"}, {"cachePoint": {"type": "default"}}]
    agent = BidiAgent(model=mock_model, system_prompt=None if use_setter else content_blocks)
    if use_setter:
        agent.system_prompt = content_blocks

    content_blocks[0]["text"] = "updated prompt"
    assert agent.system_prompt == "updated prompt"

    agent.system_prompt_content[0]["text"] = "another update"
    assert agent.system_prompt == "another update"

    content_blocks.pop(0)
    assert agent.system_prompt is None


@pytest.mark.asyncio
@pytest.mark.parametrize("messages", [[], [{"role": "user", "content": [{"text": "Earlier message"}]}]])
async def test_messages_preserve_caller_list(mock_model, messages):
    """Messages sent by the agent are appended to the caller's history list."""
    agent = BidiAgent(model=mock_model, messages=messages)
    await agent.start()
    try:
        await agent.send("New message")
    finally:
        await agent.stop()

    assert agent.messages is messages
    tru_message = messages[-1]
    exp_message = {
        "role": "user",
        "content": [{"text": "New message"}],
        "tracking_id": unittest.mock.ANY,
    }
    assert tru_message == exp_message


def test_bidi_agent_hooks_param_accepts_callable(mock_model):
    """Test a plain callable passed via hooks is registered and fires."""
    events = []

    def on_initialized(event: AgentInitializedEvent[LocalAgent]) -> None:
        events.append(event)

    agent = BidiAgent(model=mock_model, hooks=[on_initialized])

    assert events == [AgentInitializedEvent[LocalAgent](agent=agent)]


def test_bidi_agent_hooks_param_invalid_hook_raises_error(mock_model):
    """Test a hook that is neither a HookProvider nor callable raises ValueError."""
    with pytest.raises(ValueError, match="Invalid hook"):
        BidiAgent(model=mock_model, hooks=["not_a_hook"])  # type: ignore[list-item]


def test_bidi_agent_tool_emits_shared_hook_events_and_retries(mock_model):
    """Test BidiAgent emits shared tool hook events and honors retry requests."""
    call_count = 0
    hook_events: list[BeforeToolCallEvent[LocalAgent] | AfterToolCallEvent[LocalAgent]] = []

    @tool
    def counting_tool() -> str:
        nonlocal call_count
        call_count += 1
        return f"attempt_{call_count}"

    agent = BidiAgent(model=mock_model, tools=[counting_tool])

    def record_before(event: BeforeToolCallEvent[LocalAgent]) -> None:
        hook_events.append(event)

    def retry_once(event: AfterToolCallEvent[LocalAgent]) -> None:
        hook_events.append(event)
        event.retry = call_count == 1

    agent.add_hook(record_before)
    agent.add_hook(retry_once)

    result = agent.tool.counting_tool(record_direct_tool_call=False)

    assert call_count == 2
    assert [type(event) for event in hook_events] == [
        BeforeToolCallEvent,
        AfterToolCallEvent,
        BeforeToolCallEvent,
        AfterToolCallEvent,
    ]
    assert all(event.agent is agent for event in hook_events)
    assert result["content"] == [{"text": "attempt_2"}]


def test_bidi_agent_tool_injects_local_agent(mock_model):
    """Test context-aware tools receive BidiAgent through LocalAgent."""

    @tool(context=True)
    def context_tool(tool_context: ToolContext[LocalAgent]) -> str:
        assert tool_context.agent is agent
        return tool_context.agent.name

    agent = BidiAgent(model=mock_model, tools=[context_tool], name="test_agent")

    result = agent.tool.context_tool(record_direct_tool_call=False)

    assert result["content"] == [{"text": "test_agent"}]


def test_bidi_agent_init_with_unsupported_model():
    """Test agent initialization rejects unsupported model types."""
    with pytest.raises(TypeError, match="model must be a BidiModel, string, or None"):
        BidiAgent(model=object())


@pytest.mark.parametrize("argument", ["tool_executor", "unknown_option"])
def test_bidi_agent_init_rejects_unknown_arguments(mock_model, argument):
    with pytest.raises(TypeError, match=f"unexpected keyword argument '{argument}'"):
        BidiAgent(model=mock_model, **{argument: object()})


def test_bidi_agent_session_id_without_session_manager(mock_model):
    """Test the generated session identifier remains stable."""
    agent = BidiAgent(model=mock_model)

    first = agent.session_id
    second = agent.session_id

    assert first == second
    assert len(first) == 8


def test_bidi_agent_session_id_delegates_to_session_manager(mock_model):
    """Test the session manager's persistent identifier is exposed."""
    session_manager = unittest.mock.Mock()
    session_manager.session_id = "test-session"

    agent = BidiAgent(model=mock_model, session_manager=session_manager)

    assert agent.session_id == "test-session"


def test_bidi_agent_storage_defaults_to_none(mock_model):
    agent = BidiAgent(model=mock_model)

    assert agent.storage is None


def test_bidi_agent_storage_returns_configured_value(mock_model):
    storage = unittest.mock.Mock()

    agent = BidiAgent(model=mock_model, storage=storage)

    assert agent.storage is storage


def test_bidi_agent_context_manager_is_none(mock_model):
    agent = BidiAgent(model=mock_model)

    assert agent.context_manager is None


def test_bidi_agent_sandbox_defaults_to_host_environment(mock_model):
    agent = BidiAgent(model=mock_model)

    assert isinstance(agent.sandbox, NotASandboxLocalEnvironment)
    assert agent.sandbox is agent.sandbox


def test_cancel_sets_signal(mock_model):
    agent = BidiAgent(model=mock_model)
    signal = agent.cancel_signal

    assert not signal.is_set()

    agent.cancel()
    agent.cancel()

    assert signal.is_set()


def test_cancel_stores_message_last_write_wins(mock_model):
    """cancel(message=...) sets _cancel_message; a later message overwrites, a no-arg call leaves it alone."""
    agent = BidiAgent(model=mock_model)

    agent.cancel(message="first")
    assert agent._cancel_message == "first"

    agent.cancel(message="second")
    assert agent._cancel_message == "second"

    agent.cancel()
    assert agent._cancel_message == "second"


@pytest.mark.asyncio
async def test_run_cancel_cleans_up_and_allows_reuse(mock_model):
    @tool(context=True)
    def end_conversation(tool_context: ToolContext[LocalAgent]) -> str:
        """End the conversation."""
        tool_context.agent.cancel()
        return "Ending conversation"

    mock_model.set_events(
        [BidiToolUseBlocksEvent([{"toolUseId": "end", "name": end_conversation.tool_name, "input": {}}])]
    )
    agent = BidiAgent(model=mock_model, tools=[end_conversation])

    for _ in range(2):
        input_ = unittest.mock.AsyncMock(spec=InputStream, side_effect=asyncio.Queue().get)
        output = unittest.mock.AsyncMock(spec=OutputStream)
        await asyncio.wait_for(agent.run(inputs=[input_], outputs=[output]), 2)

        input_.stop.assert_awaited_once()
        output.stop.assert_awaited_once()
        assert not agent.cancel_signal.is_set()
        assert not mock_model._started


def test_bidi_agent_tool_context_receives_cancel_signal(mock_model):
    @tool(context=True)
    def context_tool(tool_context: ToolContext[LocalAgent]) -> str:
        assert tool_context.cancel_signal is agent.cancel_signal
        return "ok"

    agent = BidiAgent(model=mock_model, tools=[context_tool])

    assert agent.tool.context_tool(record_direct_tool_call=False)["content"] == [{"text": "ok"}]


def test_bidi_agent_event_loop_metrics_raises(mock_model):
    agent = BidiAgent(model=mock_model)

    with pytest.raises(NotImplementedError, match="event_loop_metrics is not supported by bidirectional agents yet"):
        _ = agent.event_loop_metrics


def test_bidi_agent_event_loop_metrics_setter_raises(mock_model):
    agent = BidiAgent(model=mock_model)

    with pytest.raises(NotImplementedError, match="event_loop_metrics is not supported by bidirectional agents yet"):
        agent.event_loop_metrics = unittest.mock.Mock()


@pytest.mark.skipif(sys.version_info < (3, 12), reason="BedrockNovaSonicModel is only supported for Python 3.12+")
@pytest.mark.parametrize("options", [{}, {"model": None}])
def test_bidi_agent_init_with_default_model(options):
    from strands.bidi.models import BedrockNovaSonicModel

    agent = BidiAgent(**options)

    assert isinstance(agent.model, BedrockNovaSonicModel)
    assert agent.model.model_id == "amazon.nova-2-5-sonic"


@pytest.mark.skipif(sys.version_info < (3, 12), reason="BedrockNovaSonicModel is only supported for Python 3.12+")
def test_bidi_agent_init_with_model_id():
    from strands.bidi.models import BedrockNovaSonicModel

    model_id = "custom-model"
    agent = BidiAgent(model=model_id)

    assert isinstance(agent.model, BedrockNovaSonicModel)
    assert agent.model.model_id == model_id


@pytest.mark.asyncio
async def test_bidi_agent_start_stop_lifecycle(agent):
    """Test agent start/stop lifecycle and state management."""
    # Initial state
    assert not agent._started
    assert agent.model._connection_id is None

    # Start agent
    await agent.start()
    assert agent._started
    assert agent.model._connection_id is not None
    connection_id = agent.model._connection_id

    # Double start should error
    with pytest.raises(RuntimeError, match="agent already started"):
        await agent.start()

    with pytest.raises(RuntimeError, match="agent already started"):
        async with agent:
            pytest.fail("Already-started agent should reject context entry")
    assert agent._started
    assert agent.model._connection_id == connection_id

    # Stop agent
    await agent.stop()
    assert not agent._started
    assert agent.model._connection_id is None

    # Multiple stops should be safe
    await agent.stop()
    await agent.stop()

    # Restart should work with new connection ID
    await agent.start()
    assert agent._started
    assert agent.model._connection_id != connection_id


@pytest.mark.asyncio
async def test_start_rejects_an_overlapping_start(agent):
    starting = asyncio.Event()
    start_model = agent.model.start

    async def slow_start(**kwargs):
        await starting.wait()
        await start_model(**kwargs)

    with unittest.mock.patch.object(agent.model, "start", side_effect=slow_start):
        first = asyncio.create_task(agent.start())
        await asyncio.sleep(0)
        with pytest.raises(RuntimeError, match="agent already started"):
            await asyncio.wait_for(agent.start(), 1)
        starting.set()
        await first

    assert agent.model._started
    await agent.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("error_type", [RuntimeError, asyncio.CancelledError], ids=["error", "cancellation"])
async def test_start_failure_cleans_up_without_stop_hooks(agent, error_type):
    error = error_type("startup failed")
    start_model = agent.model.start
    on_stop = unittest.mock.Mock()
    agent.hooks.add_callback(BidiAgentStopEvent, on_stop)

    async def failing_start(**kwargs):
        await start_model(**kwargs)
        agent.cancel()
        raise error

    with unittest.mock.patch.object(agent.model, "start", side_effect=failing_start):
        with pytest.raises(error_type) as exc_info:
            await agent.start()

    assert exc_info.value is error
    assert not agent.model._started
    assert not agent.cancel_signal.is_set()
    on_stop.assert_not_called()

    await agent.start()
    await agent.stop()
    await agent.stop()
    on_stop.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("as_list", [False, True], ids=["single", "list"])
@pytest.mark.parametrize("input_data", ["Hello", {"text": "Hello"}], ids=["string", "dictionary"])
async def test_send_normalizes_text(agent, input_data, as_list):
    """Text inputs become text blocks and user messages."""
    await agent.start()
    agent.model.send = unittest.mock.AsyncMock()

    await agent.send([input_data] if as_list else input_data)

    agent.model.send.assert_awaited_once_with(BidiMessage(content=[TextBlock("Hello")]))
    tru_messages = agent.messages
    exp_messages = [{"role": "user", "content": [{"text": "Hello"}], "tracking_id": unittest.mock.ANY}]
    assert tru_messages == exp_messages


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content_key", "content_type", "media_format", "options"),
    [
        ("audio_delta", AudioDelta, "pcm", {}),
        ("image", ImageBlock, "jpeg", {}),
        ("image", ImageBlock, "jpeg", {"detail": "low"}),
    ],
    ids=["audio", "image", "image_detail"],
)
async def test_send_normalizes_media(agent, content_key, content_type, media_format, options):
    """Media dictionaries retain their source, and complete blocks enter history."""
    await agent.start()
    agent.model.send = unittest.mock.AsyncMock()
    source = {"bytes": b"\x00\xff"}

    content_data = {content_key: {"format": media_format, "source": source, **options}}
    exp_content = content_type(format=media_format, source=source, **options)
    assert exp_content.to_dict() == content_data

    await agent.send(content_data)

    agent.model.send.assert_awaited_once_with(
        BidiMessage(content=[exp_content]) if content_key == "image" else exp_content
    )
    sent_content = agent.model.send.await_args.args[0]
    assert (sent_content.content[0] if content_key == "image" else sent_content).source is source
    exp_messages = (
        [{"role": "user", "content": [content_data], "tracking_id": unittest.mock.ANY}]
        if content_key == "image"
        else []
    )
    assert agent.messages == exp_messages


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    [
        TextBlock("Hello"),
        AudioDelta(format="pcm", source={"bytes": b"audio"}),
        ImageBlock(format="jpeg", source={"bytes": b"image"}),
    ],
    ids=["text", "audio", "image"],
)
async def test_send_passes_input_data_by_reference(agent, content):
    """The model gets the input's data by reference, also when a block is rebuilt from history."""
    await agent.start()
    agent.model.send = unittest.mock.AsyncMock()

    await agent.send(content)

    agent.model.send.assert_awaited_once_with(
        content if isinstance(content, AudioDelta) else BidiMessage(content=[content])
    )
    sent_content = agent.model.send.await_args.args[0]
    sent_block = sent_content if isinstance(content, AudioDelta) else sent_content.content[0]
    assert all(getattr(sent_block, field.name) is getattr(content, field.name) for field in dataclasses.fields(content))


@pytest.mark.asyncio
async def test_send_sends_message_as_message_added_hooks_leave_it(agent):
    """The model gets the user message as MessageAddedEvent hooks left it in history."""
    image = ImageBlock(format="jpeg", source={"bytes": b"image"})

    def redact(event: MessageAddedEvent) -> None:
        event.message["content"][1]["text"] = "[REDACTED]"

    agent.add_hook(redact, MessageAddedEvent)
    agent.model.send = unittest.mock.AsyncMock()

    async with agent:
        await agent.send([image, "card 4111"])

    agent.model.send.assert_awaited_once_with(BidiMessage(content=[image, TextBlock("[REDACTED]")]))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "hooked_content",
    [
        [{"text": "hi"}, {"document": {"format": "txt", "source": {"bytes": b"doc"}}}],
        [{"text": "hi"}, {"toolResult": {"toolUseId": "t1", "status": "success", "content": [{"text": "ok"}]}}],
        [],
    ],
    ids=["unsupported", "tool_result", "empty"],
)
async def test_send_rejects_message_hooks_leave_unsendable(agent, hooked_content):
    """A message MessageAddedEvent hooks leave empty or with blocks other than text and image raises."""

    def replace(event: MessageAddedEvent) -> None:
        event.message["content"] = hooked_content

    agent.add_hook(replace, MessageAddedEvent)
    agent.model.send = unittest.mock.AsyncMock()

    async with agent:
        with pytest.raises(ValueError, match="a user message"):
            await agent.send("hi")

    agent.model.send.assert_not_awaited()


@pytest.mark.asyncio
async def test_send_concurrent_text(agent):
    """Concurrent sends each reach the model and add one user message."""
    await agent.start()
    agent.model.send = unittest.mock.AsyncMock()
    texts = ["Hello", "World", "Again"]

    await asyncio.gather(*(agent.send({"text": text}) for text in texts))

    tru_calls = agent.model.send.await_args_list
    exp_calls = [unittest.mock.call(BidiMessage(content=[TextBlock(text)])) for text in texts]
    assert tru_calls == exp_calls
    tru_messages = agent.messages
    exp_messages = [{"role": "user", "content": [{"text": text}], "tracking_id": unittest.mock.ANY} for text in texts]
    assert tru_messages == exp_messages


@pytest.mark.asyncio
async def test_send_from_message_added_hook_raises(agent):
    """A send from a MessageAddedEvent hook raises instead of deadlocking."""

    async def send_note(event: MessageAddedEvent) -> None:
        await agent.send("note")

    agent.add_hook(send_note, MessageAddedEvent)

    async with agent:
        with pytest.raises(ConcurrencyException):
            await agent.send("hi")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "image",
    [
        ImageBlock(format="jpeg", source={"bytes": b"image"}),
        {"image": {"format": "jpeg", "source": {"bytes": b"image"}}},
    ],
    ids=["block", "dictionary"],
)
async def test_send_list_preserves_order_and_history(agent, image):
    """Grouped blocks form one model call, history entry, and message hook."""
    inputs = [image, {"text": "Describe this image"}, "Thanks"]
    hooks = MockHookProvider([MessageAddedEvent])
    agent.hooks.add_hook(hooks)

    agent.model.send = unittest.mock.AsyncMock()
    async with agent:
        await agent.send(inputs)

    exp_contents = [
        ImageBlock(format="jpeg", source={"bytes": b"image"}),
        TextBlock("Describe this image"),
        TextBlock("Thanks"),
    ]
    agent.model.send.assert_awaited_once_with(BidiMessage(content=exp_contents))
    tru_messages = agent.messages
    exp_messages = [
        {"role": "user", "content": [content.to_dict() for content in exp_contents], "tracking_id": unittest.mock.ANY}
    ]
    assert tru_messages == exp_messages
    assert [event.message for event in hooks.events_received] == exp_messages
    assert inputs == [image, {"text": "Describe this image"}, "Thanks"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("input_data", "error_type"),
    [
        (None, TypeError),
        (123, TypeError),
        ([], ValueError),
        (BidiMessage(content=[TextBlock("Hello")]), TypeError),
        ([TextBlock("Hello"), BidiMessage(content=[TextBlock("Hello")])], TypeError),
        ([TextBlock("Hello"), [TextBlock("Nested")]], TypeError),
        ([TextBlock("Hello"), AudioDelta(format="pcm", source={"bytes": b"audio"})], TypeError),
        ([TextBlock("Hello"), {"audio_delta": {"format": "pcm", "source": {"bytes": b"audio"}}}], ValueError),
        (AudioBlock(format="pcm", source={"bytes": b"audio"}), TypeError),
        ({"audio": {"format": "pcm", "source": {"bytes": b"audio"}}}, ValueError),
        ({"format": "pcm", "source": {"bytes": b"audio"}}, ValueError),
        ({"format": "jpeg", "source": {"bytes": b"image"}}, ValueError),
        ({"audio_delta": None}, TypeError),
        ({"image": b"image"}, TypeError),
        ({}, ValueError),
        ({"document": {"format": "txt", "name": "test", "source": {"bytes": b"test"}}}, ValueError),
        ({"text": "Hello", "image": {"format": "jpeg", "source": {"bytes": b"image"}}}, ValueError),
        ({"audio_delta": {"format": "pcm"}}, TypeError),
        ({"audio_delta": {"format": "pcm", "source": {"bytes": b"audio"}, "extra": True}}, TypeError),
        ({"image": {"format": "jpeg"}}, TypeError),
        ({"image": {"format": "jpeg", "source": {"bytes": b"image"}, "extra": True}}, TypeError),
    ],
)
async def test_send_rejects_invalid_input(agent, input_data, error_type):
    """Invalid input types and malformed content fail before reaching the model."""
    await agent.start()
    agent.model.send = unittest.mock.AsyncMock()

    with pytest.raises(error_type):
        await agent.send(input_data)

    agent.model.send.assert_not_awaited()
    assert agent.messages == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "input_data",
    [
        {"audio_delta": {"format": "pcm", "source": {"bytes": b"audio"}}},
        [TextBlock("First"), TextBlock("Second")],
    ],
    ids=["audio-delta", "block-list"],
)
async def test_send_preserves_model_type_error(agent, input_data):
    """Model errors pass through without being reclassified as invalid input."""
    await agent.start()
    error = TypeError("model failure")
    agent.model.send = unittest.mock.AsyncMock(side_effect=error)

    with pytest.raises(TypeError) as exc_info:
        await agent.send(input_data)

    assert exc_info.value is error


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "events",
    [
        [],
        [
            BidiAudioDeltaEvent(audio="dGVzdA==", format="pcm", sample_rate=24000, channels=1, content_id="audio"),
            BidiTranscriptStartEvent("assistant", content_id="assistant-transcript"),
            BidiTranscriptDeltaEvent(delta="Hello world", role="assistant", content_id="assistant-transcript"),
        ],
    ],
    ids=["empty", "content"],
)
async def test_bidi_agent_receive_events_from_model(agent, events):
    """Test receiving events from model."""
    agent.model.set_events(events)
    exp_events = [
        BidiConnectionStartEvent(connection_id=unittest.mock.ANY, model=unittest.mock.ANY),
        *events,
        BidiConnectionStopEvent(connection_id=unittest.mock.ANY, reason="user_request"),
    ]

    await agent.start()
    reader = agent.receive()
    try:
        tru_events = [await anext(reader) for _ in exp_events]
        assert tru_events == exp_events
    finally:
        await reader.aclose()
        await agent.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_source", ["input", "output"])
async def test_run_failure_cancels_io_before_stop(agent, failure_source):
    """I/O failures cancel active calls before stopping their streams."""
    input_started = asyncio.Event()
    output_started = asyncio.Event()
    input_cancelled = asyncio.Event()
    output_future = asyncio.get_running_loop().create_future()
    error = RuntimeError("stream failed")

    async def wait_input():
        input_started.set()
        try:
            await asyncio.Event().wait()
        finally:
            input_cancelled.set()

    def wait_output(event):
        output_started.set()
        return output_future

    async def stop_stream():
        assert input_cancelled.is_set()
        assert output_future.cancelled()

    async def trigger_failure(*args):
        await input_started.wait()
        await output_started.wait()
        raise error

    input_stream = unittest.mock.AsyncMock(spec=InputStream, side_effect=wait_input)
    output_stream = unittest.mock.Mock(spec=OutputStream, side_effect=wait_output)
    for stream in [input_stream, output_stream]:
        stream.stop.side_effect = stop_stream

    inputs = [input_stream]
    outputs = [output_stream]
    if failure_source == "output":
        outputs.append(trigger_failure)
    else:
        inputs.append(trigger_failure)

    with pytest.raises(RuntimeError) as exc_info:
        await asyncio.wait_for(agent.run(inputs=inputs, outputs=outputs), timeout=2)

    assert exc_info.value is error
    for stream in [input_stream, output_stream]:
        stream.stop.assert_awaited_once()
    assert not agent._started
    assert not agent.model._started


def test_bidi_agent_tool_integration(agent, mock_tool_registry):
    """Test agent tool integration and properties."""
    # Test tool property access
    assert hasattr(agent, "tool")
    assert agent.tool is not None
    assert agent.tool == agent._tool_caller

    # Test tool names property
    mock_tool_registry.get_all_tools_config.return_value = {"calculator": {}, "weather": {}}

    tool_names = agent.tool_names
    assert isinstance(tool_names, list)
    assert len(tool_names) == 2
    assert "calculator" in tool_names
    assert "weather" in tool_names


@pytest.mark.asyncio
async def test_bidi_agent_send_receive_error_before_start(agent):
    """Test error handling in various scenarios."""
    # Test send before start
    with pytest.raises(RuntimeError, match="call start before"):
        await agent.send({"text": "Hello"})

    # Test receive before start
    with pytest.raises(RuntimeError, match="call start before"):
        async for _ in agent.receive():
            pass

    # Test send after stop
    await agent.start()
    await agent.stop()
    with pytest.raises(RuntimeError, match="call start before"):
        await agent.send({"text": "Hello"})

    # Test receive after stop
    with pytest.raises(RuntimeError, match="call start before"):
        async for _ in agent.receive():
            pass


@pytest.mark.asyncio
async def test_bidi_agent_start_receive_propagates_model_errors():
    """Test that model errors are properly propagated."""
    # Test model start error
    mock_model = MockBidiModel()
    mock_model.start = unittest.mock.AsyncMock(side_effect=Exception("Connection failed"))
    error_agent = BidiAgent(model=mock_model)

    with pytest.raises(Exception, match="Connection failed"):
        await error_agent.start()

    # Test model receive error
    mock_model2 = MockBidiModel()
    agent2 = BidiAgent(model=mock_model2)
    await agent2.start()

    async def failing_receive():
        yield BidiConnectionStartEvent(connection_id="test", model="test-model")
        raise Exception("Receive failed")

    agent2.model.receive = failing_receive
    with pytest.raises(Exception, match="Receive failed"):
        async for _ in agent2.receive():
            pass


@pytest.mark.asyncio
async def test_bidi_agent_state_consistency(agent):
    """Test that agent state remains consistent across operations."""
    # Initial state
    assert not agent._started
    assert agent.model._connection_id is None

    # Start
    await agent.start()
    assert agent._started
    assert agent.model._connection_id is not None
    connection_id = agent.model._connection_id

    # Send operations shouldn't change connection state
    await agent.send({"text": "Hello"})
    assert agent._started
    assert agent.model._connection_id == connection_id

    # Stop
    await agent.stop()
    assert not agent._started
    assert agent.model._connection_id is None


@pytest.mark.asyncio
async def test_update_message_finds_copied_message_after_history_edit(agent):
    hooks = MockHookProvider([MessageUpdatedEvent])
    agent.hooks.add_hook(hooks)
    first = {"role": "user", "content": [{"text": "Earlier"}]}
    reserved = {"role": "assistant", "content": []}
    await agent._append_messages(first, reserved)
    tracking_id = reserved["tracking_id"]
    replacement = {**reserved, "content": [{"text": "Answer"}]}
    agent.messages[:] = [reserved.copy()]

    await agent._update_message(replacement)

    assert agent.messages == [replacement]
    assert hooks.events_received == [MessageUpdatedEvent(agent, tracking_id, replacement)]


@pytest.mark.asyncio
@pytest.mark.parametrize("strict", [False, True])
async def test_update_message_when_message_removed(agent, caplog, strict):
    hooks = MockHookProvider([MessageUpdatedEvent])
    agent.hooks.add_hook(hooks)
    first = {"role": "user", "content": [{"text": "Earlier"}]}
    reserved = {"role": "assistant", "content": []}
    await agent._append_messages(first, reserved)
    tracking_id = reserved["tracking_id"]
    agent.messages.remove(reserved)

    with pytest.raises(RuntimeError) if strict else nullcontext() as exc_info:
        await agent._update_message({**reserved, "content": [{"text": "Answer"}]}, strict=strict)

    exp_message = f"tracking_id=<{tracking_id}> | message not found in history"
    if strict:
        assert str(exc_info.value) == exp_message
    else:
        assert caplog.messages == [exp_message]
    assert agent.messages == [first]
    assert hooks.events_received == []


@pytest.mark.asyncio
async def test_bidi_agent_holds_mcp_refreshes_for_the_live_session(mock_model):
    """A live session keeps the tools it started with; a refresh applies once it stops."""

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a"

    @tool
    def mcp_b() -> str:
        """Tool B."""
        return "b"

    client = MCPClient(unittest.mock.MagicMock())
    client.load_tools = unittest.mock.AsyncMock(return_value=[mcp_a])
    agent = BidiAgent(model=mock_model, tools=[client])
    refresh = client._tools_changed_listeners[agent.tool_registry._registry_id]

    await agent.start()
    refresh(["mcp_a"], [mcp_b])
    assert agent.tool_names == ["mcp_a"]

    await agent.stop()
    assert agent.tool_names == ["mcp_b"]


def test_a_discarded_bidi_agent_does_not_stay_alive_through_a_shared_mcp_client(mock_model):
    """A long-lived client doesn't keep the tool registry of a BidiAgent nobody cleaned up."""
    client = MCPClient(unittest.mock.MagicMock())
    client.load_tools = unittest.mock.AsyncMock(return_value=[])
    agent = BidiAgent(model=mock_model, tools=[client])
    registry_id = agent.tool_registry._registry_id
    registry = weakref.ref(agent.tool_registry)

    del agent
    gc.collect()

    assert registry() is None
    assert registry_id not in client._tools_changed_listeners


@pytest.mark.asyncio
async def test_bidi_agent_start_releases_the_refresh_hold_when_applying_fails(mock_model):
    """A failed refresh apply as start() takes its hold doesn't leave refreshes held forever."""
    client = MCPClient(unittest.mock.MagicMock())
    client.load_tools = unittest.mock.AsyncMock(return_value=[])
    agent = BidiAgent(model=mock_model, tools=[client])
    registry = agent.tool_registry
    registry._pending_provider_tools[id(client)] = []
    registry._apply_provider_refreshes = unittest.mock.Mock(side_effect=[RuntimeError("apply failed"), None])

    with pytest.raises(RuntimeError, match="apply failed"):
        await agent.start()

    assert registry._refresh_holds == 0
    assert not agent._started


@pytest.mark.asyncio
async def test_bidi_agent_stop_logs_a_refresh_that_fails_to_apply(mock_model, caplog):
    """A held refresh failing to apply at stop() is logged and doesn't raise out of stop()."""
    client = MCPClient(unittest.mock.MagicMock())
    client.load_tools = unittest.mock.AsyncMock(return_value=[])
    agent = BidiAgent(model=mock_model, tools=[client])
    registry = agent.tool_registry
    await agent.start()
    registry._pending_provider_tools[id(client)] = []
    registry._apply_provider_refreshes = unittest.mock.Mock(side_effect=RuntimeError("apply failed"))

    await agent.stop()

    assert registry._refresh_holds == 0
    assert "failed to apply provider tool refreshes" in caplog.text
