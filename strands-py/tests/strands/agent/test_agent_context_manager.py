"""Tests for the context_manager parameter on Agent."""

import warnings
from unittest.mock import MagicMock

import pytest

from strands import Agent, Plugin, tool
from strands._context_manager.context_manager import ContextManager
from strands._context_manager.strategies.offload import Offload
from strands.agent.conversation_manager import (
    NullConversationManager,
    SlidingWindowConversationManager,
)
from strands.models import ModelCapabilities, ModelInfo
from strands.session.file_session_manager import FileSessionManager
from strands.session.repository_session_manager import RepositorySessionManager
from strands.session.snapshot_session_manager import SnapshotSessionManager
from strands.storage.in_memory_storage import InMemoryStorage
from tests.fixtures.mock_session_repository import MockedSessionRepository
from tests.fixtures.mocked_model_provider import ConfiguredModelProvider


@pytest.fixture
def mock_model():
    model = MagicMock()
    model.stateful = False
    model.context_window_limit = 200_000
    return model


class TestContextManagerNone:
    def test_default_preserves_sliding_window(self, mock_model):
        agent = Agent(model=mock_model)
        assert isinstance(agent.conversation_manager, SlidingWindowConversationManager)

    def test_explicit_none_preserves_sliding_window(self, mock_model):
        agent = Agent(model=mock_model, context_manager=None)
        assert isinstance(agent.conversation_manager, SlidingWindowConversationManager)

    def test_no_context_manager_plugin_by_default(self, mock_model):
        agent = Agent(model=mock_model)
        assert "strands:context-manager" not in agent._plugin_registry._plugins


class TestContextManagerAuto:
    def test_uses_null_conversation_manager(self, mock_model):
        agent = Agent(model=mock_model, context_manager="auto")
        assert isinstance(agent.conversation_manager, NullConversationManager)

    def test_registers_context_manager_plugin(self, mock_model):
        agent = Agent(model=mock_model, context_manager="auto")
        assert "strands:context-manager" in agent._plugin_registry._plugins

    def test_context_manager_instance_created(self, mock_model):
        agent = Agent(model=mock_model, context_manager="auto")
        assert agent._context_manager_instance is not None
        assert isinstance(agent._context_manager_instance, ContextManager)


class TestContextManagerCoexistence:
    def test_user_conversation_manager_ignored_with_warning(self, mock_model):
        user_conversation_manager = SlidingWindowConversationManager(window_size=20)
        with pytest.warns(UserWarning, match="context_manager is set, ignoring co-provided conversation_manager"):
            agent = Agent(model=mock_model, context_manager="auto", conversation_manager=user_conversation_manager)
        assert isinstance(agent.conversation_manager, NullConversationManager)

    def test_user_plugins_preserved(self, mock_model):
        class MyPlugin(Plugin):
            name = "my_plugin"

        plugin = MyPlugin()
        agent = Agent(model=mock_model, context_manager="auto", plugins=[plugin])
        assert "my_plugin" in agent._plugin_registry._plugins
        assert "strands:context-manager" in agent._plugin_registry._plugins


class TestContextManagerFalse:
    def test_false_disables_context_management(self, mock_model):
        agent = Agent(model=mock_model, context_manager=False)
        assert isinstance(agent.conversation_manager, NullConversationManager)
        assert "strands:context-manager" not in agent._plugin_registry._plugins

    def test_false_with_user_conversation_manager(self, mock_model):
        user_cm = SlidingWindowConversationManager(window_size=20)
        agent = Agent(model=mock_model, context_manager=False, conversation_manager=user_cm)
        assert agent.conversation_manager is user_cm


class TestContextManagerErrors:
    def test_raises_with_stateful_model(self):
        stateful_model = MagicMock()
        stateful_model.stateful = True
        with pytest.raises(ValueError, match="stateful model"):
            Agent(model=stateful_model, context_manager="auto")

    def test_raises_with_unsupported_value(self, mock_model):
        with pytest.raises(ValueError, match="Unknown context_manager preset"):
            Agent(model=mock_model, context_manager="manual")


class TestContextManagerSessionManagerCompatibility:
    @pytest.fixture
    def repository_session_manager(self):
        return RepositorySessionManager(session_id="s1", session_repository=MockedSessionRepository())

    @pytest.mark.parametrize("context_manager", ["auto", ContextManager()])
    def test_raises_with_repository_session_manager(self, mock_model, repository_session_manager, context_manager):
        with pytest.raises(ValueError, match="cannot be used with a RepositorySessionManager"):
            Agent(model=mock_model, session_manager=repository_session_manager, context_manager=context_manager)

    def test_raises_with_repository_session_manager_subclass(self, mock_model, tmp_path):
        session_manager = FileSessionManager(session_id="s1", storage_dir=str(tmp_path))
        with pytest.raises(ValueError, match="cannot be used with a RepositorySessionManager"):
            Agent(model=mock_model, session_manager=session_manager, context_manager="auto")

    @pytest.mark.parametrize("context_manager", [None, False])
    def test_allows_repository_session_manager_without_context_manager(
        self, mock_model, repository_session_manager, context_manager
    ):
        agent = Agent(model=mock_model, session_manager=repository_session_manager, context_manager=context_manager)
        assert agent.context_manager is None

    def test_allows_snapshot_session_manager(self, mock_model):
        session_manager = SnapshotSessionManager("s1", storage=InMemoryStorage())
        agent = Agent(model=mock_model, session_manager=session_manager, context_manager="auto")
        assert isinstance(agent.context_manager, ContextManager)


class TestContextManagerProperty:
    """Tests for the Agent.context_manager property."""

    def test_returns_none_when_no_context_manager(self, mock_model):
        agent = Agent(model=mock_model)
        assert agent.context_manager is None

    def test_returns_context_manager_instance(self, mock_model):
        from strands._context_manager.context_manager import ContextManager

        context_manager = ContextManager()
        agent = Agent(model=mock_model, context_manager=context_manager)
        assert agent.context_manager is context_manager

    def test_returns_instance_for_auto_mode(self, mock_model):
        from strands._context_manager.context_manager import ContextManager

        agent = Agent(model=mock_model, context_manager="auto")
        assert isinstance(agent.context_manager, ContextManager)

    def test_rejects_context_manager_passed_via_plugins(self, mock_model):
        from strands._context_manager.context_manager import ContextManager

        context_manager = ContextManager()
        with pytest.raises(ValueError, match="passed via plugins"):
            Agent(model=mock_model, plugins=[context_manager])


class TestContextManagerToolLoading:
    def test_registers_the_loader_of_an_offload_defer_strategy_as_a_context_manager_tool(self, mock_model):
        agent = Agent(model=mock_model, context_manager={"strategies": [Offload.defer("tool_specs")]})

        retrieval = agent.tool_registry.registry.get("retrieve_context")
        loader = agent.tool_registry.registry.get("load_tools")
        assert retrieval is not None
        assert loader is not None
        assert agent.context_manager._tools_for(agent) == [retrieval, loader]

    @pytest.mark.parametrize(
        ("name", "strategy"),
        [("load_tools", Offload.defer("tool_specs")), ("search_tools", "deferred_tool_loading")],
        ids=["the loader of Offload.defer without search", "the loader of the deferred_tool_loading preset"],
    )
    def test_rejects_an_agent_tool_named_after_the_loader(self, mock_model, name, strategy):
        @tool(name=name)
        def agent_tool() -> str:
            """Load data."""
            return "done"

        with pytest.raises(ValueError) as error:
            Agent(model=mock_model, tools=[agent_tool], context_manager={"strategies": [strategy]})

        assert str(error.value) == (
            f"context_manager adds a tool named '{name}' for Offload.defer and the 'deferred_tool_loading' preset, "
            "and the agent already has one; rename the agent's tool"
        )

    @pytest.mark.parametrize(
        ("name", "search"),
        [("search_tools", None), ("load_tools", "client")],
        ids=["search_tools without search", "load_tools with search"],
    )
    def test_runs_an_agent_tool_named_after_the_loader_the_strategy_does_not_use(self, name, search):
        calls = []

        def look_up(key: str) -> str:
            calls.append(key)
            return "done"

        agent_tool = tool(name=name, description="Look up data.")(look_up)
        other = tool(name="other", description="Other.")(look_up)
        model = ConfiguredModelProvider(
            [
                {
                    "role": "assistant",
                    "content": [{"toolUse": {"name": name, "toolUseId": "call-1", "input": {"key": "a"}}}],
                },
                {"role": "assistant", "content": [{"text": "done"}]},
            ],
            model_info=ModelInfo(capabilities=ModelCapabilities(deferred_tool_loading="stubs")),
        )
        agent = Agent(
            model=model,
            tools=[agent_tool, other],
            context_manager={"strategies": [Offload.defer([f"!{name}"], {"search": search})]},
            callback_handler=None,
        )

        agent("Look it up.")

        assert model.calls[0]["deferred_tools"] == frozenset({"other"})
        assert next(spec for spec in model.calls[0]["tool_specs"] if spec["name"] == name) == agent_tool.tool_spec
        assert calls == ["a"]


class TestDeprecatedStashKey:
    """Tests for the pre-rename ``stash`` config key kept until v1.68.0."""

    def test_stash_key_configures_the_archive(self, mock_model):
        with pytest.warns(DeprecationWarning, match='"stash" key'):
            agent = Agent(model=mock_model, context_manager={"stash": False})

        assert agent.context_manager.archive is None

    def test_warning_is_attributed_to_the_caller(self, mock_model):
        with pytest.warns(DeprecationWarning, match='"stash" key') as caught:
            Agent(model=mock_model, context_manager={"stash": False})

        assert caught[0].filename == __file__

    def test_archive_key_is_warning_free(self, mock_model):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            Agent(model=mock_model, context_manager={"archive": False})

        assert [str(warning.message) for warning in caught if "stash" in str(warning.message)] == []
