"""Unit tests for ToolRegistry ToolProvider functionality."""

import threading
import time
from unittest.mock import ANY, AsyncMock, MagicMock, patch

import pytest

from strands import Agent, tool
from strands.hooks import BeforeModelCallEvent
from strands.tools import ToolProvider
from strands.tools.mcp import MCPClient
from strands.tools.registry import ToolRegistry
from tests.fixtures.mock_agent_tool import MockAgentTool
from tests.fixtures.mocked_model_provider import MockedModelProvider


class MockToolProvider(ToolProvider):
    """Mock ToolProvider for testing."""

    def __init__(self, tools=None, cleanup_error=None):
        self._tools = tools or []
        self._cleanup_error = cleanup_error
        self.cleanup_called = False
        self.remove_consumer_called = False
        self.remove_consumer_id = None
        self.add_consumer_called = False
        self.add_consumer_id = None

    async def load_tools(self):
        return self._tools

    def cleanup(self):
        self.cleanup_called = True
        if self._cleanup_error:
            raise self._cleanup_error

    def add_consumer(self, consumer_id):
        self.add_consumer_called = True
        self.add_consumer_id = consumer_id

    def remove_consumer(self, consumer_id):
        self.remove_consumer_called = True
        self.remove_consumer_id = consumer_id
        if self._cleanup_error:
            raise self._cleanup_error


@pytest.fixture
def mock_run_async():
    """Fixture for mocking strands.tools.registry.run_async."""
    with patch("strands.tools.registry.run_async") as mock:
        yield mock


@pytest.fixture
def mock_agent_tool():
    """Fixture factory for creating MockAgentTool instances."""
    return MockAgentTool


class TestToolRegistryToolProvider:
    """Test ToolRegistry integration with ToolProvider."""

    def test_process_tools_with_tool_provider(self, mock_run_async, mock_agent_tool):
        """Test that process_tools handles ToolProvider correctly."""
        # Create mock tools
        mock_tool1 = mock_agent_tool("provider_tool_1")
        mock_tool2 = mock_agent_tool("provider_tool_2")

        # Create mock provider
        provider = MockToolProvider([mock_tool1, mock_tool2])

        registry = ToolRegistry()

        # Mock run_async to return the tools directly
        mock_run_async.return_value = [mock_tool1, mock_tool2]

        tool_names = registry.process_tools([provider])

        # Verify run_async was called with the provider's load_tools method
        mock_run_async.assert_called_once()

        # Verify tools were registered
        assert "provider_tool_1" in tool_names
        assert "provider_tool_2" in tool_names
        assert len(tool_names) == 2

        # Verify provider was tracked
        assert provider in registry._tool_providers

        # Verify tools are in registry
        assert registry.registry["provider_tool_1"] is mock_tool1
        assert registry.registry["provider_tool_2"] is mock_tool2

    def test_process_tools_with_multiple_providers(self, mock_run_async, mock_agent_tool):
        """Test that process_tools handles multiple ToolProviders."""
        # Create mock tools for first provider
        mock_tool1 = mock_agent_tool("provider1_tool")
        provider1 = MockToolProvider([mock_tool1])

        # Create mock tools for second provider
        mock_tool2 = mock_agent_tool("provider2_tool")
        provider2 = MockToolProvider([mock_tool2])

        registry = ToolRegistry()

        # Mock run_async to return appropriate tools for each call
        mock_run_async.side_effect = [[mock_tool1], [mock_tool2]]

        tool_names = registry.process_tools([provider1, provider2])

        # Verify run_async was called twice
        assert mock_run_async.call_count == 2

        # Verify all tools were registered
        assert "provider1_tool" in tool_names
        assert "provider2_tool" in tool_names
        assert len(tool_names) == 2

        # Verify both providers were tracked
        assert provider1 in registry._tool_providers
        assert provider2 in registry._tool_providers
        assert len(registry._tool_providers) == 2

    def test_process_tools_with_mixed_tools_and_providers(self, mock_run_async, mock_agent_tool):
        """Test that process_tools handles mix of regular tools and providers."""
        # Create regular tool
        regular_tool = mock_agent_tool("regular_tool")

        # Create provider tool
        provider_tool = mock_agent_tool("provider_tool")
        provider = MockToolProvider([provider_tool])

        registry = ToolRegistry()

        mock_run_async.return_value = [provider_tool]

        tool_names = registry.process_tools([regular_tool, provider])

        # Verify both tools were registered
        assert "regular_tool" in tool_names
        assert "provider_tool" in tool_names
        assert len(tool_names) == 2

        # Verify only provider was tracked
        assert provider in registry._tool_providers
        assert len(registry._tool_providers) == 1

    def test_process_tools_with_empty_provider(self, mock_run_async):
        """Test that process_tools handles provider with no tools."""
        provider = MockToolProvider([])  # Empty tools list

        registry = ToolRegistry()

        mock_run_async.return_value = []

        tool_names = registry.process_tools([provider])

        # Verify no tools were registered
        assert not tool_names

        # Verify provider was still tracked
        assert provider in registry._tool_providers

    def test_tool_providers_public_access(self):
        """Test that tool_providers can be accessed directly."""
        provider1 = MockToolProvider()
        provider2 = MockToolProvider()

        registry = ToolRegistry()
        registry._tool_providers = [provider1, provider2]

        # Verify direct access works
        assert len(registry._tool_providers) == 2
        assert provider1 in registry._tool_providers
        assert provider2 in registry._tool_providers

    def test_tool_providers_empty_by_default(self):
        """Test that tool_providers is empty by default."""
        registry = ToolRegistry()

        assert not registry._tool_providers
        assert isinstance(registry._tool_providers, list)

    def test_process_tools_provider_load_exception(self, mock_run_async):
        """Test that process_tools handles exceptions from provider.load_tools()."""
        provider = MockToolProvider()

        registry = ToolRegistry()

        # Make load_tools raise an exception
        mock_run_async.side_effect = Exception("Load tools failed")

        # Should raise the exception from load_tools
        with pytest.raises(Exception, match="Load tools failed"):
            registry.process_tools([provider])

        # Provider should still be tracked even if load_tools failed
        assert provider in registry._tool_providers

    def test_tool_provider_tracking_persistence(self, mock_run_async, mock_agent_tool):
        """Test that tool providers are tracked across multiple process_tools calls."""
        provider1 = MockToolProvider([mock_agent_tool("tool1")])
        provider2 = MockToolProvider([mock_agent_tool("tool2")])

        registry = ToolRegistry()

        mock_run_async.side_effect = [
            [mock_agent_tool("tool1")],
            [mock_agent_tool("tool2")],
        ]

        # Process first provider
        registry.process_tools([provider1])
        assert len(registry._tool_providers) == 1
        assert provider1 in registry._tool_providers

        # Process second provider
        registry.process_tools([provider2])
        assert len(registry._tool_providers) == 2
        assert provider1 in registry._tool_providers
        assert provider2 in registry._tool_providers

    def test_process_tools_provider_async_optimization(self, mock_agent_tool):
        """Test that load_tools and add_consumer are called in same async context."""
        mock_tool = mock_agent_tool("test_tool")

        class TestProvider(ToolProvider):
            def __init__(self):
                self.load_tools_called = False
                self.add_consumer_called = False
                self.add_consumer_id = None

            async def load_tools(self):
                self.load_tools_called = True
                return [mock_tool]

            def add_consumer(self, consumer_id):
                self.add_consumer_called = True
                self.add_consumer_id = consumer_id

            def remove_consumer(self, consumer_id):
                pass

        provider = TestProvider()
        registry = ToolRegistry()

        # Process the provider - this should call both methods
        tool_names = registry.process_tools([provider])

        # Verify both methods were called
        assert provider.load_tools_called
        assert provider.add_consumer_called
        assert provider.add_consumer_id == registry._registry_id

        # Verify tool was registered
        assert "test_tool" in tool_names
        assert provider in registry._tool_providers

    def test_registry_cleanup(self):
        """Test that registry cleanup calls remove_consumer on all providers."""
        provider1 = MockToolProvider()
        provider2 = MockToolProvider()

        registry = ToolRegistry()
        registry._tool_providers = [provider1, provider2]

        registry.cleanup()

        # Verify both providers had remove_consumer called
        assert provider1.remove_consumer_called
        assert provider2.remove_consumer_called

    def test_registry_cleanup_with_provider_consumer_removal(self):
        """Test that cleanup removes provider consumers correctly."""

        class TestProvider(ToolProvider):
            def __init__(self):
                self.remove_consumer_called = False
                self.remove_consumer_id = None

            async def load_tools(self):
                return []

            def add_consumer(self, consumer_id):
                pass

            def remove_consumer(self, consumer_id):
                self.remove_consumer_called = True
                self.remove_consumer_id = consumer_id

        provider = TestProvider()
        registry = ToolRegistry()
        registry._tool_providers = [provider]

        # Call cleanup
        registry.cleanup()

        # Verify remove_consumer was called with correct ID
        assert provider.remove_consumer_called
        assert provider.remove_consumer_id == registry._registry_id

    def test_registry_cleanup_raises_exception_on_provider_error(self):
        """Test that cleanup raises exception when provider removal fails."""
        provider1 = MockToolProvider(cleanup_error=RuntimeError("Provider cleanup failed"))
        provider2 = MockToolProvider()

        registry = ToolRegistry()
        registry._tool_providers = [provider1, provider2]

        # Cleanup should raise the exception from first provider but still attempt cleanup of all
        with pytest.raises(RuntimeError, match="Provider cleanup failed"):
            registry.cleanup()

        # Both providers should have had remove_consumer called
        assert provider1.remove_consumer_called
        assert provider2.remove_consumer_called

    def test_registry_cleanup_raises_first_exception_on_multiple_provider_errors(self):
        """Test that cleanup raises first exception when multiple providers fail but attempts all."""
        provider1 = MockToolProvider(cleanup_error=RuntimeError("Provider 1 failed"))
        provider2 = MockToolProvider(cleanup_error=ValueError("Provider 2 failed"))

        registry = ToolRegistry()
        registry._tool_providers = [provider1, provider2]

        # Cleanup should raise first exception but still attempt cleanup of all
        with pytest.raises(RuntimeError, match="Provider 1 failed"):
            registry.cleanup()

        # Both providers should have had remove_consumer called
        assert provider1.remove_consumer_called
        assert provider2.remove_consumer_called


def _mcp_client_with_tools(tools):
    client = MCPClient(MagicMock())
    client.load_tools = AsyncMock(return_value=tools)
    return client


def test_mcp_refresh_held_during_an_invocation_keeps_the_client_position():
    """Test that a held MCP refresh lands only when applied, in the client's slot, skipping names other sources hold."""
    before, after = MockAgentTool("before"), MockAgentTool("after")
    client = _mcp_client_with_tools([MockAgentTool("mcp_a"), MockAgentTool("mcp_b")])
    registry = ToolRegistry()
    registry.process_tools([before, client, after])
    registry._hold_provider_refreshes()

    listener = client._tools_changed_listeners[registry._registry_id]
    refreshed_c, refreshed_a = MockAgentTool("mcp_c"), MockAgentTool("mcp_a")
    listener(["mcp_a", "mcp_b"], [refreshed_c, MockAgentTool("after"), refreshed_a])
    assert list(registry.registry) == ["before", "mcp_a", "mcp_b", "after"]

    registry._apply_provider_refreshes()

    assert list(registry.registry) == ["before", "mcp_c", "mcp_a", "after"]
    assert registry.registry["mcp_a"] is refreshed_a
    assert registry.registry["after"] is after

    listener([], [])
    assert list(registry.registry) == ["before", "mcp_c", "mcp_a", "after"]
    registry._release_provider_refreshes()
    assert list(registry.registry) == ["before", "after"]


def test_mcp_refresh_puts_tools_from_an_empty_client_back_in_its_slot():
    """Test that a client owning no tools gets its refreshed tools in its configured slot, not at the end."""
    client_a, client_b = _mcp_client_with_tools([]), _mcp_client_with_tools([MockAgentTool("b_tool")])
    registry = ToolRegistry()
    registry.process_tools([MockAgentTool("before"), client_a, client_b, MockAgentTool("after")])
    registry.register_tool(MockAgentTool("late"))
    refresh_a = client_a._tools_changed_listeners[registry._registry_id]
    refresh_b = client_b._tools_changed_listeners[registry._registry_id]

    refresh_b(["b_tool"], [])
    registry._apply_provider_refreshes()
    refresh_b([], [MockAgentTool("b_next")])
    registry._apply_provider_refreshes()
    assert list(registry.registry) == ["before", "b_next", "after", "late"]

    refresh_b(["b_next"], [])
    refresh_a([], [MockAgentTool("a_tool")])
    registry._apply_provider_refreshes()
    refresh_b([], [MockAgentTool("b_tool")])
    registry._apply_provider_refreshes()
    assert list(registry.registry) == ["before", "a_tool", "b_tool", "after", "late"]


def test_mcp_refresh_keeps_the_first_slot_of_a_client_registered_again():
    """Test that registering an empty client a second time does not move its slot."""
    client = _mcp_client_with_tools([])
    registry = ToolRegistry()
    registry.process_tools([client, MockAgentTool("after")])
    registry.process_tools([client])

    client._tools_changed_listeners[registry._registry_id]([], [MockAgentTool("mcp_a")])
    registry._apply_provider_refreshes()

    assert list(registry.registry) == ["mcp_a", "after"]


def test_mcp_refresh_during_the_first_listing_applies_once_the_tools_are_recorded():
    """Test that a refresh arriving while process_tools still loads the client neither fails nor goes untracked."""
    client = MCPClient(MagicMock())
    registry = ToolRegistry()
    refreshed = [MockAgentTool("a"), MockAgentTool("b")]

    async def load_tools():
        client._tools_changed_listeners[registry._registry_id](["a"], refreshed)
        return [MockAgentTool("a")]

    client.load_tools = load_tools
    registry.process_tools([client])
    assert [registry.registry[name] for name in registry.registry] == refreshed

    client._tools_changed_listeners[registry._registry_id](["a", "b"], [])
    assert list(registry.registry) == []


def test_mcp_refresh_from_the_client_thread_is_applied_on_the_reader_thread():
    """Test that an idle refresh never writes the registry from the MCP thread, so a direct registry write sticks."""
    client = _mcp_client_with_tools([MockAgentTool("mcp_a")])
    registry = ToolRegistry()
    registry.process_tools([client, MockAgentTool("sandbox_bash")])
    applied_on = []
    apply = registry._apply_provider_refreshes

    def recording_apply():
        applied_on.append(threading.current_thread())
        apply()

    registry._apply_provider_refreshes = recording_apply
    listener = client._tools_changed_listeners[registry._registry_id]
    worker = threading.Thread(target=listener, args=(["mcp_a"], [MockAgentTool("mcp_b")]))
    worker.start()
    worker.join()

    registry.registry.pop("sandbox_bash", None)

    assert list(registry.registry) == ["mcp_b"]
    assert applied_on == [threading.current_thread()]


def test_a_write_from_another_thread_waits_for_a_refresh_being_applied():
    """Test that a write from another thread, like the tool watcher's, is not lost to a refresh applied meanwhile."""
    in_apply, release = threading.Event(), threading.Event()

    class SlowTool(MockAgentTool):
        @property
        def tool_name(self):
            in_apply.set()
            release.wait(5)
            return "mcp_b"

    client = _mcp_client_with_tools([MockAgentTool("mcp_a")])
    registry = ToolRegistry()
    registry.process_tools([client, MockAgentTool("local")])
    client._tools_changed_listeners[registry._registry_id](["mcp_a"], [SlowTool("mcp_b")])
    reloaded = MockAgentTool("local")

    reader = threading.Thread(target=lambda: registry.registry)
    reader.start()
    assert in_apply.wait(5)
    writer = threading.Thread(target=registry.replace, args=(reloaded,))
    writer.start()
    writer.join(0.2)
    writer_blocked = writer.is_alive()
    release.set()
    reader.join()
    writer.join()

    assert writer_blocked
    assert registry.registry["local"] is reloaded


def test_direct_tool_call_keeps_the_tool_it_resolved_when_a_refresh_lands_mid_call():
    """Test that a refresh arriving after a direct call resolves its tool doesn't make the call lose it."""

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a-ran"

    client = _mcp_client_with_tools([mcp_a])
    agent = Agent(model=MockedModelProvider([]), tools=[client], callback_handler=None)
    resolve = agent.tool._find_normalized_tool_name

    def resolve_then_refresh(name):
        resolved = resolve(name)
        client._tools_changed_listeners[agent.tool_registry._registry_id](["mcp_a"], [])
        return resolved

    agent.tool._find_normalized_tool_name = resolve_then_refresh
    result = agent.tool.mcp_a(record_direct_tool_call=False)

    assert result == {"toolUseId": ANY, "status": "success", "content": [{"text": "a-ran"}]}
    assert agent.tool_names == []


def test_model_call_does_not_apply_a_refresh_under_a_direct_tool_call_on_another_thread():
    """Test that an invocation reaching its next model call leaves a refresh held by a direct call on another thread."""
    resolved = threading.Event()
    reached_next_model_call = threading.Event()
    direct_results = []

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a-ran"

    client = _mcp_client_with_tools([mcp_a])

    @tool
    def gate() -> str:
        """Start a direct call to mcp_a on another thread, then let the server drop mcp_a."""
        worker = threading.Thread(target=lambda: direct_results.append(agent.tool.mcp_a(record_direct_tool_call=False)))
        worker.start()
        assert resolved.wait(timeout=10)
        client._tools_changed_listeners[agent.tool_registry._registry_id](["mcp_a"], [])
        return "gated"

    model = MockedModelProvider(
        [
            {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "gate", "input": {}}}]},
            {"role": "assistant", "content": [{"text": "done"}]},
        ]
    )
    agent = Agent(model=model, tools=[client, gate], callback_handler=None)
    resolve = agent.tool._find_normalized_tool_name

    def resolve_then_wait(name):
        resolved_name = resolve(name)
        resolved.set()
        assert reached_next_model_call.wait(timeout=10)
        return resolved_name

    agent.tool._find_normalized_tool_name = resolve_then_wait
    calls = []

    def before_model_call(event):
        calls.append(event)
        if len(calls) == 2:
            reached_next_model_call.set()
            # The direct call now looks its tool up; wait for it so the refresh apply below cannot race the assert.
            deadline = time.monotonic() + 10
            while not direct_results:
                assert time.monotonic() < deadline, "the direct call never returned"
                threading.Event().wait(0.01)

    agent.hooks.add_callback(BeforeModelCallEvent, before_model_call)

    agent("go")

    assert direct_results == [{"toolUseId": ANY, "status": "success", "content": [{"text": "a-ran"}]}]
    assert agent.tool_names == ["gate"]


def _fail_the_next_apply(registry):
    real = registry._apply_provider_refreshes
    failures = [RuntimeError("apply failed")]

    def apply():
        if failures:
            raise failures.pop()
        real()

    registry._apply_provider_refreshes = apply


@pytest.mark.parametrize("call", ["direct", "invoke"])
def test_a_failed_apply_when_taking_a_hold_leaves_the_agent_usable(call):
    """Test that a refresh apply raising as a hold is taken still releases the hold and the agent's locks."""

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a-ran"

    client = _mcp_client_with_tools([mcp_a])
    model = MockedModelProvider([{"role": "assistant", "content": [{"text": "done"}]}] * 2)
    agent = Agent(model=model, tools=[client], callback_handler=None)
    run = (lambda: agent.tool.mcp_a()) if call == "direct" else (lambda: agent("go"))
    agent.tool_registry._pending_provider_tools[id(client)] = [mcp_a]
    _fail_the_next_apply(agent.tool_registry)

    with pytest.raises(RuntimeError, match="apply failed"):
        run()

    assert agent.tool_registry._refresh_holds == 0
    run()


@pytest.mark.parametrize("call", ["direct", "invoke"])
def test_a_failed_apply_when_releasing_a_hold_leaves_the_agent_usable(call, caplog):
    """Test that a held refresh failing to apply when the hold ends is logged, not raised from cleanup."""

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a-ran"

    client = _mcp_client_with_tools([mcp_a])
    model = MockedModelProvider([{"role": "assistant", "content": [{"text": "done"}]}] * 2)
    agent = Agent(model=model, tools=[client], callback_handler=None)

    def refresh_that_fails_on_release():
        agent.tool_registry._pending_provider_tools[id(client)] = [mcp_a]
        _fail_the_next_apply(agent.tool_registry)

    if call == "direct":
        original_stream = mcp_a.stream

        async def refreshing_stream(*args, **kwargs):
            refresh_that_fails_on_release()
            async for event in original_stream(*args, **kwargs):
                yield event

        mcp_a.stream = refreshing_stream
        run = lambda: agent.tool.mcp_a()  # noqa: E731
    else:
        original_model_stream = model.stream

        def refreshing_model_stream(*args, **kwargs):
            refresh_that_fails_on_release()
            return original_model_stream(*args, **kwargs)

        model.stream = refreshing_model_stream
        run = lambda: agent("go")  # noqa: E731

    run()

    assert agent.tool_registry._refresh_holds == 0
    assert "failed to apply provider tool refreshes" in caplog.text
    run()


def test_mcp_refresh_listener_removed_on_cleanup():
    """Test that registry cleanup stops the client from notifying it."""
    client = _mcp_client_with_tools([MockAgentTool("mcp_a")])
    registry = ToolRegistry()
    registry.process_tools([client])

    registry.cleanup()

    assert registry._registry_id not in client._tools_changed_listeners


def test_agent_sends_refreshed_mcp_tools_on_the_next_model_call():
    """Test that the agent applies a pending MCP refresh before calling the model."""

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a"

    @tool
    def mcp_b() -> str:
        """Tool B."""
        return "b"

    client = _mcp_client_with_tools([mcp_a])
    model = MockedModelProvider(
        [{"role": "assistant", "content": [{"text": "one"}]}, {"role": "assistant", "content": [{"text": "two"}]}]
    )
    sent_tool_names = []
    original_stream = model.stream

    def recording_stream(messages, tool_specs=None, *args, **kwargs):
        sent_tool_names.append([spec["name"] for spec in tool_specs or []])
        return original_stream(messages, tool_specs, *args, **kwargs)

    model.stream = recording_stream
    agent = Agent(model=model, tools=[client], callback_handler=None)
    agent("first")
    client._tools_changed_listeners[agent.tool_registry._registry_id](["mcp_a"], [mcp_b])
    agent("second")

    assert sent_tool_names == [["mcp_a"], ["mcp_b"]]


def test_mcp_refresh_during_a_tool_call_lands_on_the_next_model_call():
    """Test that a refresh fired mid-tool-call leaves the running call alone and reaches the next model call."""
    client = MCPClient(MagicMock())

    @tool
    def mcp_b() -> str:
        """Tool B."""
        return "b"

    @tool
    def mcp_a() -> str:
        """Tool A."""
        client._tools_changed_listeners[agent.tool_registry._registry_id](["mcp_a"], [mcp_b])
        return "a-ran"

    client.load_tools = AsyncMock(return_value=[mcp_a])
    model = MockedModelProvider(
        [
            {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "mcp_a", "input": {}}}]},
            {"role": "assistant", "content": [{"text": "done"}]},
        ]
    )
    sent_tool_names = []
    original_stream = model.stream

    def recording_stream(messages, tool_specs=None, *args, **kwargs):
        sent_tool_names.append([spec["name"] for spec in tool_specs or []])
        return original_stream(messages, tool_specs, *args, **kwargs)

    model.stream = recording_stream
    agent = Agent(model=model, tools=[client], callback_handler=None)
    agent("go")

    assert sent_tool_names == [["mcp_a"], ["mcp_b"]]
    assert agent.messages[2]["content"] == [
        {"toolResult": {"toolUseId": "t1", "status": "success", "content": [{"text": "a-ran"}]}}
    ]


def test_mcp_refresh_applies_at_once_while_the_agent_is_idle():
    """Test that a refresh between invocations reaches tool_names and direct tool calls without a model call."""

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a"

    @tool
    def secret() -> str:
        """Secret tool."""
        return "secret-ran"

    client = _mcp_client_with_tools([mcp_a])
    agent = Agent(model=MockedModelProvider([]), tools=[client], callback_handler=None)

    client._tools_changed_listeners[agent.tool_registry._registry_id](["mcp_a"], [secret])

    assert agent.tool_names == ["secret"]
    assert agent.tool.secret(record_direct_tool_call=False) == {
        "toolUseId": ANY,
        "status": "success",
        "content": [{"text": "secret-ran"}],
    }


def test_mcp_refresh_after_the_last_model_call_applies_when_the_invocation_ends():
    """Test that a refresh held by an invocation is applied when it returns, not left for the next one."""

    @tool
    def mcp_a() -> str:
        """Tool A."""
        return "a"

    @tool
    def mcp_b() -> str:
        """Tool B."""
        return "b"

    client = _mcp_client_with_tools([mcp_a])
    model = MockedModelProvider([{"role": "assistant", "content": [{"text": "done"}]}])
    original_stream = model.stream

    def refreshing_stream(messages, tool_specs=None, *args, **kwargs):
        client._tools_changed_listeners[agent.tool_registry._registry_id](["mcp_a"], [mcp_b])
        assert agent.tool_names == ["mcp_a"]
        return original_stream(messages, tool_specs, *args, **kwargs)

    model.stream = refreshing_stream
    agent = Agent(model=model, tools=[client], callback_handler=None)
    agent("go")

    assert agent.tool_names == ["mcp_b"]


def test_mcp_refresh_reaches_every_registry_sharing_the_client():
    """Test that two registries sharing one client each swap in the refreshed tools."""
    client = _mcp_client_with_tools([MockAgentTool("mcp_a")])
    first, second = ToolRegistry(), ToolRegistry()
    first.process_tools([client])
    second.process_tools([MockAgentTool("local"), client])

    refreshed = [MockAgentTool("mcp_b")]
    with patch.object(client, "_list_all_tools_sync", return_value=refreshed):
        client._refresh_loaded_tools()
    first._apply_provider_refreshes()
    second._apply_provider_refreshes()

    assert list(first.registry) == ["mcp_b"]
    assert list(second.registry) == ["local", "mcp_b"]
