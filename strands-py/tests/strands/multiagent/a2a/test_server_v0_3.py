"""Tests for the A2AServer class."""

import asyncio
import json
import sys
from collections import OrderedDict
from unittest.mock import MagicMock, patch
from uuid import uuid4

import httpx
import pytest
from a2a.client import ClientConfig
from a2a.server.request_handlers import DefaultRequestHandler
from a2a.server.tasks import BasePushNotificationSender, InMemoryPushNotificationConfigStore
from a2a.types import (
    AgentCapabilities,
    AgentCard,
    AgentSkill,
    DataPart,
    Message,
    MessageSendParams,
    Part,
    Role,
    Task,
    TaskIdParams,
    TaskNotFoundError,
    TaskState,
    TextPart,
)
from a2a.utils.errors import ServerError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.applications import Starlette

from strands import Agent, ToolContext, tool
from strands.agent.a2a_agent import A2AAgent
from strands.multiagent.a2a.server import A2AServer
from tests.fixtures.mocked_model_provider import MockedModelProvider

# Tests here intentionally exercise the deprecated single-agent path.
pytestmark = pytest.mark.filterwarnings("ignore:Passing a single 'agent'.*:DeprecationWarning")


def test_a2a_agent_initialization(mock_strands_agent):
    """Test that A2AServer initializes correctly with default values."""
    # Mock tool registry for default skills
    mock_tool_config = {"test_tool": {"name": "test_tool", "description": "A test tool"}}
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)

    assert a2a_agent.strands_agent == mock_strands_agent
    assert a2a_agent.name == "Test Agent"
    assert a2a_agent.description == "A test agent for unit testing"
    assert a2a_agent.host == "127.0.0.1"
    assert a2a_agent.port == 9000
    assert a2a_agent.http_url == "http://127.0.0.1:9000/"
    assert a2a_agent.version == "0.0.1"
    assert isinstance(a2a_agent.capabilities, AgentCapabilities)
    assert len(a2a_agent.agent_skills) == 1
    assert a2a_agent.agent_skills[0].name == "test_tool"


def test_a2a_agent_initialization_with_custom_values(mock_strands_agent):
    """Test that A2AServer initializes correctly with custom values."""
    a2a_agent = A2AServer(
        mock_strands_agent,
        host="127.0.0.1",
        port=8080,
        version="1.0.0",
    )

    assert a2a_agent.host == "127.0.0.1"
    assert a2a_agent.port == 8080
    assert a2a_agent.http_url == "http://127.0.0.1:8080/"
    assert a2a_agent.version == "1.0.0"
    assert a2a_agent.capabilities.streaming is True


def test_a2a_agent_initialization_with_streaming_always_enabled(mock_strands_agent):
    """Test that A2AServer always initializes with streaming enabled."""
    a2a_agent = A2AServer(mock_strands_agent)

    assert a2a_agent.capabilities.streaming is True


def test_a2a_agent_initialization_with_custom_skills(mock_strands_agent):
    """Test that A2AServer initializes correctly with custom skills."""

    custom_skills = [
        AgentSkill(name="custom_skill", id="custom_skill", description="A custom skill", tags=["test"]),
        AgentSkill(name="another_skill", id="another_skill", description="Another custom skill", tags=[]),
    ]

    a2a_agent = A2AServer(
        mock_strands_agent,
        skills=custom_skills,
    )

    assert a2a_agent.agent_skills == custom_skills
    assert len(a2a_agent.agent_skills) == 2
    assert a2a_agent.agent_skills[0].name == "custom_skill"
    assert a2a_agent.agent_skills[1].name == "another_skill"


def test_public_agent_card(mock_strands_agent):
    """Test that public_agent_card returns a valid AgentCard."""
    # Mock empty tool registry for this test
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    card = a2a_agent.public_agent_card

    assert isinstance(card, AgentCard)
    assert card.name == "Test Agent"
    assert card.description == "A test agent for unit testing"
    assert card.url == "http://127.0.0.1:9000/"
    assert card.version == "0.0.1"
    assert card.default_input_modes == ["text/plain"]
    assert card.default_output_modes == ["text/plain"]
    assert card.skills == []
    assert card.capabilities == a2a_agent.capabilities


def test_public_agent_card_with_missing_name(mock_strands_agent):
    """Test that public_agent_card raises ValueError when name is missing."""
    mock_strands_agent.name = ""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    with pytest.raises(ValueError, match="A2A agent name cannot be None or empty"):
        _ = a2a_agent.public_agent_card


def test_public_agent_card_with_missing_description(mock_strands_agent):
    """Test that public_agent_card raises ValueError when description is missing."""
    mock_strands_agent.description = ""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    with pytest.raises(ValueError, match="A2A agent description cannot be None or empty"):
        _ = a2a_agent.public_agent_card


def test_agent_skills_empty_registry(mock_strands_agent):
    """An agent without tools is one skill named after the agent, since A2A requires a skill."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent)

    assert a2a_agent.agent_skills == [
        AgentSkill(id="Test Agent", name="Test Agent", description="A test agent for unit testing", tags=["Test Agent"])
    ]


def test_agent_skills_with_single_tool(mock_strands_agent):
    """Test that agent_skills returns correct skills for a single tool."""
    # Mock tool registry with one tool
    mock_tool_config = {"calculator": {"name": "calculator", "description": "Performs basic mathematical calculations"}}
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)
    skills = a2a_agent.agent_skills

    assert isinstance(skills, list)
    assert len(skills) == 1

    skill = skills[0]
    assert skill.name == "calculator"
    assert skill.id == "calculator"
    assert skill.description == "Performs basic mathematical calculations"
    assert skill.tags == ["calculator"]


def test_agent_skills_with_multiple_tools(mock_strands_agent):
    """Test that agent_skills returns correct skills for multiple tools."""
    # Mock tool registry with multiple tools
    mock_tool_config = {
        "calculator": {"name": "calculator", "description": "Performs basic mathematical calculations"},
        "weather": {"name": "weather", "description": "Gets current weather information"},
        "file_reader": {"name": "file_reader", "description": "Reads and processes files"},
    }
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)
    skills = a2a_agent.agent_skills

    assert isinstance(skills, list)
    assert len(skills) == 3

    # Check that all tools are converted to skills
    skill_names = [skill.name for skill in skills]
    assert "calculator" in skill_names
    assert "weather" in skill_names
    assert "file_reader" in skill_names

    # Check specific skill properties
    for skill in skills:
        assert skill.name == skill.id  # id should match name
        assert isinstance(skill.description, str)
        assert len(skill.description) > 0
        assert skill.tags == [skill.name]


def test_agent_skills_with_complex_tool_config(mock_strands_agent):
    """Test that agent_skills handles complex tool configurations correctly."""
    # Mock tool registry with complex tool configuration
    mock_tool_config = {
        "advanced_calculator": {
            "name": "advanced_calculator",
            "description": "Advanced mathematical operations including trigonometry and statistics",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {
                        "operation": {"type": "string", "description": "The operation to perform"},
                        "values": {"type": "array", "description": "Array of numbers"},
                    },
                }
            },
        }
    }
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)
    skills = a2a_agent.agent_skills

    assert isinstance(skills, list)
    assert len(skills) == 1

    skill = skills[0]
    assert skill.name == "advanced_calculator"
    assert skill.id == "advanced_calculator"
    assert skill.description == "Advanced mathematical operations including trigonometry and statistics"
    assert skill.tags == ["advanced_calculator"]


def test_agent_skills_preserves_tool_order(mock_strands_agent):
    """Test that agent_skills preserves the order of tools from the registry."""
    # Mock tool registry with ordered tools

    mock_tool_config = OrderedDict(
        [
            ("tool_a", {"name": "tool_a", "description": "First tool"}),
            ("tool_b", {"name": "tool_b", "description": "Second tool"}),
            ("tool_c", {"name": "tool_c", "description": "Third tool"}),
        ]
    )
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)
    skills = a2a_agent.agent_skills

    assert len(skills) == 3
    assert skills[0].name == "tool_a"
    assert skills[1].name == "tool_b"
    assert skills[2].name == "tool_c"


def test_agent_skills_handles_missing_description(mock_strands_agent):
    """Test that agent_skills handles tools with missing description gracefully."""
    # Mock tool registry with tool missing description
    mock_tool_config = {
        "incomplete_tool": {
            "name": "incomplete_tool"
            # Missing description
        }
    }
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)

    # This should raise a KeyError when accessing agent_skills due to missing description
    with pytest.raises(KeyError):
        _ = a2a_agent.agent_skills


def test_agent_skills_handles_missing_name(mock_strands_agent):
    """Test that agent_skills handles tools with missing name gracefully."""
    # Mock tool registry with tool missing name
    mock_tool_config = {
        "incomplete_tool": {
            "description": "A tool without a name"
            # Missing name
        }
    }
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)

    # This should raise a KeyError when accessing agent_skills due to missing name
    with pytest.raises(KeyError):
        _ = a2a_agent.agent_skills


def test_agent_skills_setter(mock_strands_agent):
    """Test that agent_skills setter works correctly."""

    # Mock tool registry for initial setup
    mock_tool_config = {"test_tool": {"name": "test_tool", "description": "A test tool"}}
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)

    # Initially should get skills from tools (lazy loaded)
    initial_skills = a2a_agent.agent_skills
    assert len(initial_skills) == 1
    assert initial_skills[0].name == "test_tool"

    # Set new skills using setter
    new_skills = [
        AgentSkill(name="new_skill", id="new_skill", description="A new skill", tags=["new"]),
        AgentSkill(name="another_new_skill", id="another_new_skill", description="Another new skill", tags=[]),
    ]

    a2a_agent.agent_skills = new_skills

    # Verify skills were updated
    assert a2a_agent.agent_skills == new_skills
    assert len(a2a_agent.agent_skills) == 2
    assert a2a_agent.agent_skills[0].name == "new_skill"
    assert a2a_agent.agent_skills[1].name == "another_new_skill"


def test_get_skills_from_tools_method(mock_strands_agent):
    """Test the _get_skills_from_tools method directly."""
    # Mock tool registry with multiple tools
    mock_tool_config = {
        "calculator": {"name": "calculator", "description": "Performs basic mathematical calculations"},
        "weather": {"name": "weather", "description": "Gets current weather information"},
    }
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)
    skills = a2a_agent._get_skills_from_tools()

    assert isinstance(skills, list)
    assert len(skills) == 2

    skill_names = [skill.name for skill in skills]
    assert "calculator" in skill_names
    assert "weather" in skill_names

    for skill in skills:
        assert skill.name == skill.id
        assert isinstance(skill.description, str)
        assert len(skill.description) > 0
        assert skill.tags == [skill.name]


def test_initialization_with_none_skills_uses_tools(mock_strands_agent):
    """Test that passing skills=None uses tools from the agent."""
    mock_tool_config = {"test_tool": {"name": "test_tool", "description": "A test tool"}}
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent, skills=None)

    # Should get skills from tools (lazy loaded)
    skills = a2a_agent.agent_skills
    assert len(skills) == 1
    assert skills[0].name == "test_tool"
    assert skills[0].description == "A test tool"


def test_initialization_with_empty_skills_list(mock_strands_agent):
    """Test that passing an empty skills list works correctly."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    # Should have empty skills list
    skills = a2a_agent.agent_skills
    assert isinstance(skills, list)
    assert len(skills) == 0


def test_lazy_loading_behavior(mock_strands_agent):
    """Test that skills are only loaded from tools when accessed and no explicit skills are provided."""
    mock_tool_config = {"test_tool": {"name": "test_tool", "description": "A test tool"}}
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    # Create agent without explicit skills
    a2a_agent = A2AServer(mock_strands_agent)

    # Verify that _agent_skills is None initially (not loaded yet)
    assert a2a_agent._agent_skills is None

    # Access agent_skills property - this should trigger lazy loading
    skills = a2a_agent.agent_skills

    # Verify skills were loaded from tools
    assert len(skills) == 1
    assert skills[0].name == "test_tool"

    # Verify that _agent_skills is still None (lazy loading doesn't cache)
    assert a2a_agent._agent_skills is None


def test_explicit_skills_override_tools(mock_strands_agent):
    """Test that explicitly provided skills override tool-based skills."""

    # Mock tool registry with tools
    mock_tool_config = {"test_tool": {"name": "test_tool", "description": "A test tool"}}
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    # Provide explicit skills
    explicit_skills = [AgentSkill(name="explicit_skill", id="explicit_skill", description="An explicit skill", tags=[])]

    a2a_agent = A2AServer(mock_strands_agent, skills=explicit_skills)

    # Should use explicit skills, not tools
    skills = a2a_agent.agent_skills
    assert len(skills) == 1
    assert skills[0].name == "explicit_skill"
    assert skills[0].description == "An explicit skill"


def test_skills_not_loaded_during_initialization(mock_strands_agent):
    """Test that skills are not loaded from tools during initialization."""
    # Create a mock that would raise an exception if called
    mock_strands_agent.tool_registry.get_all_tools_config.side_effect = Exception("Should not be called during init")

    # This should not raise an exception because tools are not accessed during initialization
    a2a_agent = A2AServer(mock_strands_agent)

    # Verify that _agent_skills is None
    assert a2a_agent._agent_skills is None

    # Reset the mock to return proper data for when skills are actually accessed
    mock_tool_config = {"test_tool": {"name": "test_tool", "description": "A test tool"}}
    mock_strands_agent.tool_registry.get_all_tools_config.side_effect = None
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    # Now accessing skills should work
    skills = a2a_agent.agent_skills
    assert len(skills) == 1
    assert skills[0].name == "test_tool"


def test_public_agent_card_with_custom_skills(mock_strands_agent):
    """Test that public_agent_card includes custom skills."""

    custom_skills = [
        AgentSkill(name="custom_skill", id="custom_skill", description="A custom skill", tags=["test"]),
    ]

    a2a_agent = A2AServer(mock_strands_agent, skills=custom_skills)
    card = a2a_agent.public_agent_card

    assert card.skills == custom_skills
    assert len(card.skills) == 1
    assert card.skills[0].name == "custom_skill"


def test_to_starlette_app(mock_strands_agent):
    """Test that to_starlette_app returns a Starlette application."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    app = a2a_agent.to_starlette_app()

    assert isinstance(app, Starlette)


def test_to_fastapi_app(mock_strands_agent):
    """Test that to_fastapi_app returns a FastAPI application."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    app = a2a_agent.to_fastapi_app()

    assert isinstance(app, FastAPI)


@patch("uvicorn.run")
def test_serve_with_starlette(mock_run, mock_strands_agent):
    """Test that serve starts a Starlette server by default."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    a2a_agent.serve()

    mock_run.assert_called_once()
    args, kwargs = mock_run.call_args
    assert isinstance(args[0], Starlette)
    assert kwargs["host"] == "127.0.0.1"
    assert kwargs["port"] == 9000


@patch("uvicorn.run")
def test_serve_with_fastapi(mock_run, mock_strands_agent):
    """Test that serve starts a FastAPI server when specified."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    a2a_agent.serve(app_type="fastapi")

    mock_run.assert_called_once()
    args, kwargs = mock_run.call_args
    assert isinstance(args[0], FastAPI)
    assert kwargs["host"] == "127.0.0.1"
    assert kwargs["port"] == 9000


@patch("uvicorn.run")
def test_serve_with_custom_kwargs(mock_run, mock_strands_agent):
    """Test that serve passes additional kwargs to uvicorn.run."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    a2a_agent.serve(log_level="debug", reload=True)

    mock_run.assert_called_once()
    _, kwargs = mock_run.call_args
    assert kwargs["log_level"] == "debug"
    assert kwargs["reload"] is True


def test_executor_created_correctly(mock_strands_agent):
    """Test that the executor is created correctly."""
    from strands.multiagent.a2a.executor import StrandsA2AExecutor

    a2a_agent = A2AServer(mock_strands_agent)

    assert isinstance(a2a_agent.request_handler.agent_executor, StrandsA2AExecutor)
    assert a2a_agent.request_handler.agent_executor.agent == mock_strands_agent


def test_server_forwards_max_contexts_to_executor(mock_strands_agent):
    """max_contexts passed to A2AServer is forwarded to the executor."""
    a2a_agent = A2AServer(mock_strands_agent, max_contexts=42)

    assert a2a_agent.request_handler.agent_executor._max_contexts == 42


def test_server_factory_mode_derives_card_and_isolates(mock_strands_agent):
    """A2AServer(agent_factory=...) derives card metadata and runs the executor in factory mode."""
    from strands.multiagent.a2a.executor import StrandsA2AExecutor

    a2a_agent = A2AServer(agent_factory=lambda context_id: mock_strands_agent)

    assert a2a_agent.name == mock_strands_agent.name
    assert a2a_agent.description == mock_strands_agent.description
    executor = a2a_agent.request_handler.agent_executor
    assert isinstance(executor, StrandsA2AExecutor)
    assert executor.agent is None  # factory mode keeps no shared agent


@patch("uvicorn.run", side_effect=KeyboardInterrupt)
def test_serve_handles_keyboard_interrupt(mock_run, mock_strands_agent, caplog):
    """Test that serve handles KeyboardInterrupt gracefully."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    a2a_agent.serve()

    assert "Strands A2A server shutdown requested (KeyboardInterrupt)" in caplog.text
    assert "Strands A2A server has shutdown" in caplog.text


@patch("uvicorn.run", side_effect=Exception("Test exception"))
def test_serve_handles_general_exception(mock_run, mock_strands_agent, caplog):
    """Test that serve handles general exceptions gracefully."""
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    a2a_agent.serve()

    assert "Strands A2A server encountered exception" in caplog.text
    assert "Strands A2A server has shutdown" in caplog.text


def test_initialization_with_http_url_no_path(mock_strands_agent):
    """Test initialization with http_url containing no path."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(
        mock_strands_agent, host="0.0.0.0", port=8080, http_url="http://my-alb.amazonaws.com", skills=[]
    )

    assert a2a_agent.host == "0.0.0.0"
    assert a2a_agent.port == 8080
    assert a2a_agent.http_url == "http://my-alb.amazonaws.com/"
    assert a2a_agent.public_base_url == "http://my-alb.amazonaws.com"
    assert a2a_agent.mount_path == ""


def test_initialization_with_http_url_with_path(mock_strands_agent):
    """Test initialization with http_url containing a path for mounting."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(
        mock_strands_agent, host="0.0.0.0", port=8080, http_url="http://my-alb.amazonaws.com/agent1", skills=[]
    )

    assert a2a_agent.host == "0.0.0.0"
    assert a2a_agent.port == 8080
    assert a2a_agent.http_url == "http://my-alb.amazonaws.com/agent1/"
    assert a2a_agent.public_base_url == "http://my-alb.amazonaws.com"
    assert a2a_agent.mount_path == "/agent1"


def test_initialization_with_https_url(mock_strands_agent):
    """Test initialization with HTTPS URL."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="https://my-alb.amazonaws.com/secure-agent", skills=[])

    assert a2a_agent.http_url == "https://my-alb.amazonaws.com/secure-agent/"
    assert a2a_agent.public_base_url == "https://my-alb.amazonaws.com"
    assert a2a_agent.mount_path == "/secure-agent"


def test_initialization_with_http_url_with_port(mock_strands_agent):
    """Test initialization with http_url containing explicit port."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="http://my-server.com:8080/api/agent", skills=[])

    assert a2a_agent.http_url == "http://my-server.com:8080/api/agent/"
    assert a2a_agent.public_base_url == "http://my-server.com:8080"
    assert a2a_agent.mount_path == "/api/agent"


def test_parse_public_url_method(mock_strands_agent):
    """Test the _parse_public_url method directly."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}
    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    # Test various URL formats
    base_url, mount_path = a2a_agent._parse_public_url("http://example.com/path")
    assert base_url == "http://example.com"
    assert mount_path == "/path"

    base_url, mount_path = a2a_agent._parse_public_url("https://example.com:443/deep/path")
    assert base_url == "https://example.com:443"
    assert mount_path == "/deep/path"

    base_url, mount_path = a2a_agent._parse_public_url("http://example.com/")
    assert base_url == "http://example.com"
    assert mount_path == ""

    base_url, mount_path = a2a_agent._parse_public_url("http://example.com")
    assert base_url == "http://example.com"
    assert mount_path == ""


def test_public_agent_card_with_http_url(mock_strands_agent):
    """Test that public_agent_card uses the http_url when provided."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="https://my-alb.amazonaws.com/agent1", skills=[])

    card = a2a_agent.public_agent_card

    assert isinstance(card, AgentCard)
    assert card.url == "https://my-alb.amazonaws.com/agent1/"
    assert card.name == "Test Agent"
    assert card.description == "A test agent for unit testing"


def test_agent_card_url_defaults_to_http_url(mock_strands_agent):
    """Test that agent_card_url defaults to http_url."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="https://my-alb.amazonaws.com/agent1", skills=[])
    assert a2a_agent.agent_card_url == "https://my-alb.amazonaws.com/agent1/"  # Adds trailing slash at the end


def test_agent_card_url_override(mock_strands_agent):
    """Test that agent_card_url can be overridden to a custom value."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="https://my-alb.amazonaws.com/agent1", skills=[])
    a2a_agent.agent_card_url = "https://my-alb.amazonaws.com/agent1"  # Override to URL without trailing slash

    assert a2a_agent.agent_card_url == "https://my-alb.amazonaws.com/agent1"
    card = a2a_agent.public_agent_card
    assert card.url == "https://my-alb.amazonaws.com/agent1"


def test_to_starlette_app_with_mounting(mock_strands_agent):
    """Test that to_starlette_app creates mounted app when mount_path exists."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="http://example.com/agent1", skills=[])

    app = a2a_agent.to_starlette_app()

    assert isinstance(app, Starlette)


def test_to_starlette_app_without_mounting(mock_strands_agent):
    """Test that to_starlette_app creates regular app when no mount_path."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="http://example.com", skills=[])

    app = a2a_agent.to_starlette_app()

    assert isinstance(app, Starlette)


def test_to_fastapi_app_with_mounting(mock_strands_agent):
    """Test that to_fastapi_app creates mounted app when mount_path exists."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="http://example.com/agent1", skills=[])

    app = a2a_agent.to_fastapi_app()

    assert isinstance(app, FastAPI)


def test_to_fastapi_app_without_mounting(mock_strands_agent):
    """Test that to_fastapi_app creates regular app when no mount_path."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="http://example.com", skills=[])

    app = a2a_agent.to_fastapi_app()

    assert isinstance(app, FastAPI)


def test_backwards_compatibility_without_http_url(mock_strands_agent):
    """Test that the old behavior is preserved when http_url is not provided."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, host="localhost", port=9000, skills=[])

    # Should behave exactly like before
    assert a2a_agent.host == "localhost"
    assert a2a_agent.port == 9000
    assert a2a_agent.http_url == "http://localhost:9000/"
    assert a2a_agent.public_base_url == "http://localhost:9000"
    assert a2a_agent.mount_path == ""

    # Agent card should use the traditional URL
    card = a2a_agent.public_agent_card
    assert card.url == "http://localhost:9000/"


def test_mount_path_logging(mock_strands_agent, caplog):
    """Test that mounting logs the correct message."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, http_url="http://example.com/test-agent", skills=[])

    # Test Starlette app mounting logs
    caplog.clear()
    a2a_agent.to_starlette_app()
    assert "Mounting A2A server at path: /test-agent" in caplog.text

    # Test FastAPI app mounting logs
    caplog.clear()
    a2a_agent.to_fastapi_app()
    assert "Mounting A2A server at path: /test-agent" in caplog.text


def test_http_url_trailing_slash_handling(mock_strands_agent):
    """Test that trailing slashes in http_url are handled correctly."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # Test with trailing slash
    a2a_agent1 = A2AServer(mock_strands_agent, http_url="http://example.com/agent1/", skills=[])

    # Test without trailing slash
    a2a_agent2 = A2AServer(mock_strands_agent, http_url="http://example.com/agent1", skills=[])

    # Both should result in the same normalized URL
    assert a2a_agent1.http_url == "http://example.com/agent1/"
    assert a2a_agent2.http_url == "http://example.com/agent1/"
    assert a2a_agent1.mount_path == "/agent1"
    assert a2a_agent2.mount_path == "/agent1"


def test_serve_at_root_default_behavior(mock_strands_agent):
    """Test default behavior extracts mount path from http_url."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    server = A2AServer(mock_strands_agent, http_url="http://my-alb.com/agent1", skills=[])

    assert server.mount_path == "/agent1"
    assert server.http_url == "http://my-alb.com/agent1/"


def test_serve_at_root_overrides_mounting(mock_strands_agent):
    """Test serve_at_root=True overrides automatic path mounting."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    server = A2AServer(mock_strands_agent, http_url="http://my-alb.com/agent1", serve_at_root=True, skills=[])

    assert server.mount_path == ""  # Should be empty despite path in URL
    assert server.http_url == "http://my-alb.com/agent1/"  # Public URL unchanged


def test_serve_at_root_with_no_path(mock_strands_agent):
    """Test serve_at_root=True when no path in URL (redundant but valid)."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    server = A2AServer(mock_strands_agent, host="localhost", port=8080, serve_at_root=True, skills=[])

    assert server.mount_path == ""
    assert server.http_url == "http://localhost:8080/"


def test_serve_at_root_complex_path(mock_strands_agent):
    """Test serve_at_root=True with complex nested paths."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    server = A2AServer(
        mock_strands_agent, http_url="http://api.example.com/v1/agents/my-agent", serve_at_root=True, skills=[]
    )

    assert server.mount_path == ""
    assert server.http_url == "http://api.example.com/v1/agents/my-agent/"


def test_serve_at_root_fastapi_mounting_behavior(mock_strands_agent):
    """Test FastAPI mounting behavior with serve_at_root."""
    from fastapi.testclient import TestClient

    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # Normal mounting
    server_mounted = A2AServer(mock_strands_agent, http_url="http://my-alb.com/agent1", skills=[])
    app_mounted = server_mounted.to_fastapi_app()
    client_mounted = TestClient(app_mounted)

    # Should work at mounted path
    response = client_mounted.get("/agent1/.well-known/agent.json")
    assert response.status_code == 200

    # Should not work at root
    response = client_mounted.get("/.well-known/agent.json")
    assert response.status_code == 404


def test_serve_at_root_fastapi_root_behavior(mock_strands_agent):
    """Test FastAPI serve_at_root behavior."""
    from fastapi.testclient import TestClient

    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # Serve at root
    server_root = A2AServer(mock_strands_agent, http_url="http://my-alb.com/agent1", serve_at_root=True, skills=[])
    app_root = server_root.to_fastapi_app()
    client_root = TestClient(app_root)

    # Should work at root
    response = client_root.get("/.well-known/agent.json")
    assert response.status_code == 200

    # Should not work at mounted path (since we're serving at root)
    response = client_root.get("/agent1/.well-known/agent.json")
    assert response.status_code == 404


def test_serve_at_root_starlette_behavior(mock_strands_agent):
    """Test Starlette serve_at_root behavior."""
    from starlette.testclient import TestClient

    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # Normal mounting
    server_mounted = A2AServer(mock_strands_agent, http_url="http://my-alb.com/agent1", skills=[])
    app_mounted = server_mounted.to_starlette_app()
    client_mounted = TestClient(app_mounted)

    # Should work at mounted path
    response = client_mounted.get("/agent1/.well-known/agent.json")
    assert response.status_code == 200

    # Serve at root
    server_root = A2AServer(mock_strands_agent, http_url="http://my-alb.com/agent1", serve_at_root=True, skills=[])
    app_root = server_root.to_starlette_app()
    client_root = TestClient(app_root)

    # Should work at root
    response = client_root.get("/.well-known/agent.json")
    assert response.status_code == 200


def test_serve_at_root_alb_scenarios(mock_strands_agent):
    """Test common ALB deployment scenarios."""
    from fastapi.testclient import TestClient

    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # ALB with path preservation
    server_preserved = A2AServer(mock_strands_agent, http_url="http://my-alb.amazonaws.com/agent1", skills=[])
    app_preserved = server_preserved.to_fastapi_app()
    client_preserved = TestClient(app_preserved)

    # Container receives /agent1/.well-known/agent.json
    response = client_preserved.get("/agent1/.well-known/agent.json")
    assert response.status_code == 200
    agent_data = response.json()
    assert agent_data["url"] == "http://my-alb.amazonaws.com/agent1/"

    # ALB with path stripping
    server_stripped = A2AServer(
        mock_strands_agent, http_url="http://my-alb.amazonaws.com/agent1", serve_at_root=True, skills=[]
    )
    app_stripped = server_stripped.to_fastapi_app()
    client_stripped = TestClient(app_stripped)

    # Container receives /.well-known/agent.json (path stripped by ALB)
    response = client_stripped.get("/.well-known/agent.json")
    assert response.status_code == 200
    agent_data = response.json()
    assert agent_data["url"] == "http://my-alb.amazonaws.com/agent1/"


def test_serve_at_root_edge_cases(mock_strands_agent):
    """Test edge cases for serve_at_root parameter."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # Root path in URL
    server1 = A2AServer(mock_strands_agent, http_url="http://example.com/", skills=[])
    assert server1.mount_path == ""

    # serve_at_root should be redundant but not cause issues
    server2 = A2AServer(mock_strands_agent, http_url="http://example.com/", serve_at_root=True, skills=[])
    assert server2.mount_path == ""

    # Multiple nested paths
    server3 = A2AServer(
        mock_strands_agent, http_url="http://api.example.com/v1/agents/team1/agent1", serve_at_root=True, skills=[]
    )
    assert server3.mount_path == ""
    assert server3.http_url == "http://api.example.com/v1/agents/team1/agent1/"


def test_to_starlette_app_with_app_kwargs(mock_strands_agent):
    """Test that to_starlette_app passes app_kwargs to the Starlette constructor."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    app = a2a_agent.to_starlette_app(app_kwargs={"debug": True})

    assert isinstance(app, Starlette)
    assert app.debug is True


def test_to_fastapi_app_with_app_kwargs(mock_strands_agent):
    """Test that to_fastapi_app passes app_kwargs to the FastAPI constructor."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    app = a2a_agent.to_fastapi_app(app_kwargs={"title": "Custom Agent Title"})

    assert isinstance(app, FastAPI)
    assert app.title == "Custom Agent Title"


@patch("uvicorn.run")
def test_serve_with_overridden_host_port_updates_agent_card_url(mock_run, mock_strands_agent):
    """Test that serve() with host/port overrides updates the agent card URL.

    This test verifies the fix for issue #1258 where specifying host/port in serve()
    did not update the agent card URL, causing clients to fail when trying to connect.
    """
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    # Verify initial URL from constructor defaults
    assert a2a_agent.http_url == "http://127.0.0.1:9000/"
    assert a2a_agent.public_base_url == "http://127.0.0.1:9000"

    # Call serve with different host and port
    a2a_agent.serve(host="localhost", port=9210)

    # Verify URL was updated to match the actual serve parameters
    assert a2a_agent.http_url == "http://localhost:9210/"
    assert a2a_agent.public_base_url == "http://localhost:9210"
    assert a2a_agent.host == "localhost"
    assert a2a_agent.port == 9210

    # Verify the agent card reflects the updated URL
    card = a2a_agent.public_agent_card
    assert card.url == "http://localhost:9210/"

    # Verify uvicorn was called with the overridden parameters
    mock_run.assert_called_once()
    _, kwargs = mock_run.call_args
    assert kwargs["host"] == "localhost"
    assert kwargs["port"] == 9210


@patch("uvicorn.run")
def test_serve_with_overridden_port_only_updates_url(mock_run, mock_strands_agent):
    """Test that serve() with only port override updates the agent card URL."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    # Call serve with different port only
    a2a_agent.serve(port=8080)

    # Verify URL was updated with the new port
    assert a2a_agent.http_url == "http://127.0.0.1:8080/"
    assert a2a_agent.port == 8080

    # Verify uvicorn was called with the correct parameters
    mock_run.assert_called_once()
    _, kwargs = mock_run.call_args
    assert kwargs["host"] == "127.0.0.1"
    assert kwargs["port"] == 8080


@patch("uvicorn.run")
def test_serve_with_overridden_host_only_updates_url(mock_run, mock_strands_agent):
    """Test that serve() with only host override updates the agent card URL."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    # Call serve with different host only
    a2a_agent.serve(host="0.0.0.0")

    # Verify URL was updated with the new host
    assert a2a_agent.http_url == "http://0.0.0.0:9000/"
    assert a2a_agent.host == "0.0.0.0"

    # Verify uvicorn was called with the correct parameters
    mock_run.assert_called_once()
    _, kwargs = mock_run.call_args
    assert kwargs["host"] == "0.0.0.0"
    assert kwargs["port"] == 9000


@patch("uvicorn.run")
def test_serve_with_explicit_http_url_does_not_override_url(mock_run, mock_strands_agent):
    """Test that serve() with host/port does not override explicitly set http_url.

    When a user explicitly sets http_url in the constructor (e.g., for load balancer scenarios),
    the serve() method should NOT override the URL even if host/port are provided.
    """
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # Create server with explicit http_url (simulating load balancer scenario)
    a2a_agent = A2AServer(
        mock_strands_agent,
        host="0.0.0.0",
        port=8080,
        http_url="https://my-alb.amazonaws.com/agent1",
        skills=[],
    )

    # Verify initial URL is the explicit one
    assert a2a_agent.http_url == "https://my-alb.amazonaws.com/agent1/"
    assert a2a_agent._http_url_explicit is True

    # Call serve with different host/port (the local binding)
    a2a_agent.serve(host="0.0.0.0", port=9000)

    # Verify URL was NOT changed (explicit http_url should be preserved)
    assert a2a_agent.http_url == "https://my-alb.amazonaws.com/agent1/"
    assert a2a_agent.public_base_url == "https://my-alb.amazonaws.com"

    # But host/port should still be updated for the actual binding
    assert a2a_agent.host == "0.0.0.0"
    assert a2a_agent.port == 9000

    # Verify the agent card still shows the public URL
    card = a2a_agent.public_agent_card
    assert card.url == "https://my-alb.amazonaws.com/agent1/"


@patch("uvicorn.run")
def test_serve_without_overrides_does_not_change_url(mock_run, mock_strands_agent):
    """Test that serve() without host/port parameters does not modify the URL."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, host="localhost", port=8000, skills=[])

    # Verify initial URL
    assert a2a_agent.http_url == "http://localhost:8000/"

    # Call serve without overrides
    a2a_agent.serve()

    # Verify URL was NOT changed
    assert a2a_agent.http_url == "http://localhost:8000/"
    assert a2a_agent.host == "localhost"
    assert a2a_agent.port == 8000


def test_http_url_explicit_flag_set_correctly(mock_strands_agent):
    """Test that _http_url_explicit flag is set correctly during initialization."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # Without explicit http_url
    server1 = A2AServer(mock_strands_agent, skills=[])
    assert server1._http_url_explicit is False

    # With explicit http_url
    server2 = A2AServer(mock_strands_agent, http_url="http://example.com/agent", skills=[])
    assert server2._http_url_explicit is True


@tool(context=True)
def approve_deletion(tool_context: ToolContext) -> str:
    """Pause until a human approves the deletion."""
    return tool_context.interrupt("approval", reason="Delete report.txt?")


def _interrupting_model() -> MockedModelProvider:
    tool_use = {"toolUse": {"toolUseId": "t1", "name": "approve_deletion", "input": {}}}
    return MockedModelProvider([{"role": "assistant", "content": [tool_use]}])


def _failing_model() -> MockedModelProvider:
    model = MockedModelProvider([])
    model.stream = MagicMock(side_effect=RuntimeError("model unavailable"))
    return model


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("build_model", "exp_stop_reason", "exp_task_state"),
    [
        (_interrupting_model, "interrupt", "input-required"),
        (_failing_model, "end_turn", "failed"),
    ],
)
async def test_a2a_agent_reads_task_state_from_non_streaming_server(build_model, exp_stop_reason, exp_task_state):
    """An A2AAgent calling a real A2AServer that does not stream still sees the task state.

    With streaming off in the card, the client sends message/send and receives a bare (Task, None),
    so the state is only on the task itself.
    """
    server = A2AServer(
        agent_factory=lambda _context_id: Agent(
            name="File agent",
            description="Deletes files once a human approves",
            model=build_model(),
            tools=[approve_deletion],
            callback_handler=None,
        ),
        http_url="http://a2a.test",
        skills=[],
        enable_a2a_compliant_streaming=True,
    )
    # A2AServer always advertises streaming, so switch it off on the card.
    server.capabilities = AgentCapabilities(streaming=False)
    transport = httpx.ASGITransport(app=server.to_starlette_app())

    async with httpx.AsyncClient(transport=transport) as httpx_client:
        a2a_agent = A2AAgent(endpoint="http://a2a.test", client_config=ClientConfig(httpx_client=httpx_client))
        result = await a2a_agent.invoke_async("Delete report.txt")

    assert result.stop_reason == exp_stop_reason
    assert result.state == {"a2a_task_state": exp_task_state}


def _push_server(*, store: bool, sender: bool, webhook: list[dict] | None = None) -> A2AServer:
    """The greeting server with a push config store and a sender that posts to a recording webhook."""
    config_store = InMemoryPushNotificationConfigStore()

    def record(request: httpx.Request) -> httpx.Response:
        if webhook is not None:
            webhook.append(json.loads(request.content))
        return httpx.Response(200)

    push_sender = BasePushNotificationSender(httpx.AsyncClient(transport=httpx.MockTransport(record)), config_store)
    return A2AServer(
        agent_factory=lambda _context_id: Agent(
            name="Greeter",
            description="Says hello",
            model=MockedModelProvider([{"role": "assistant", "content": [{"text": "Hello"}]}]),
            callback_handler=None,
        ),
        skills=[],
        push_config_store=config_store if store else None,
        push_sender=push_sender if sender else None,
        enable_a2a_compliant_streaming=True,
    )


def _rpc(client: TestClient, method: str, params: dict) -> dict:
    """Call one A2A 0.3 JSON-RPC method."""
    return client.post("/", json={"jsonrpc": "2.0", "id": method, "method": method, "params": params}).json()


def _message_send(message_id: str) -> dict:
    """The params of an A2A 0.3 `message/send` request."""
    return {
        "message": {
            "kind": "message",
            "messageId": message_id,
            "role": "user",
            "parts": [{"kind": "text", "text": "Hi"}],
        }
    }


def test_server_rejects_a_push_config_store_without_a_sender():
    """A store alone would accept push configs and never deliver one, so the server refuses to start."""
    with pytest.raises(ValueError, match="'push_config_store' needs a 'push_sender'"):
        _push_server(store=True, sender=False)


@pytest.mark.parametrize("sender", [False, True], ids=["neither", "sender_only"])
def test_server_without_a_push_config_store_neither_advertises_nor_serves_push(sender):
    """Without a store the card keeps push off and every push config method is refused."""
    client = TestClient(_push_server(store=False, sender=sender).to_starlette_app())
    assert "pushNotifications" not in client.get("/.well-known/agent-card.json").json()["capabilities"]
    task_id = _rpc(client, "message/send", _message_send("m1"))["result"]["id"]

    tru_set = _rpc(
        client,
        "tasks/pushNotificationConfig/set",
        {"taskId": task_id, "pushNotificationConfig": {"url": "https://h.test"}},
    )
    tru_others = [
        _rpc(client, "tasks/pushNotificationConfig/get", {"id": task_id, "pushNotificationConfigId": "c1"}),
        _rpc(client, "tasks/pushNotificationConfig/list", {"id": task_id}),
        _rpc(client, "tasks/pushNotificationConfig/delete", {"id": task_id, "pushNotificationConfigId": "c1"}),
    ]

    assert "Push notifications are not supported by the agent" in tru_set["error"]["message"]
    assert [response["error"]["code"] for response in tru_others] == [-32004] * 3


def test_server_with_a_push_store_and_sender_serves_the_push_config_lifecycle():
    """With a store and a sender the card turns push on, and the handler serves set, get, list and delete."""
    client = TestClient(_push_server(store=True, sender=True).to_starlette_app())
    assert client.get("/.well-known/agent-card.json").json()["capabilities"]["pushNotifications"] is True
    task_id = _rpc(client, "message/send", _message_send("m1"))["result"]["id"]
    config = {"id": "c1", "url": "https://hook.test/a2a"}

    set_result = _rpc(client, "tasks/pushNotificationConfig/set", {"taskId": task_id, "pushNotificationConfig": config})
    get_result = _rpc(client, "tasks/pushNotificationConfig/get", {"id": task_id, "pushNotificationConfigId": "c1"})
    listed = _rpc(client, "tasks/pushNotificationConfig/list", {"id": task_id})
    deleted = _rpc(client, "tasks/pushNotificationConfig/delete", {"id": task_id, "pushNotificationConfigId": "c1"})
    get_deleted = _rpc(client, "tasks/pushNotificationConfig/get", {"id": task_id, "pushNotificationConfigId": "c1"})

    expected = {"taskId": task_id, "pushNotificationConfig": config}
    assert set_result["result"] == expected
    assert get_result["result"] == expected
    assert listed["result"] == [expected]
    assert "error" not in deleted
    assert get_deleted["error"]["message"] == "Push notification config not found"


def test_server_with_push_posts_the_task_to_the_webhook():
    """A push config sent with the message makes the sender post the finished 0.3 `Task`."""
    webhook: list[dict] = []
    client = TestClient(_push_server(store=True, sender=True, webhook=webhook).to_starlette_app())
    params = _message_send("m1")
    params["configuration"] = {"pushNotificationConfig": {"url": "https://hook.test/a2a"}, "blocking": True}

    task = _rpc(client, "message/send", params)["result"]

    assert [(body["id"], body["status"]["state"]) for body in webhook] == [(task["id"], "completed")]


@pytest.mark.parametrize(
    ("store", "capabilities"),
    [(False, AgentCapabilities(streaming=True, push_notifications=True)), (True, AgentCapabilities(streaming=True))],
    ids=["push_claimed_without_store", "push_dropped_with_store"],
)
@pytest.mark.parametrize("build", ["to_starlette_app", "to_fastapi_app"])
def test_server_refuses_a_card_whose_push_flag_disagrees_with_the_handler(store, capabilities, build):
    """Changing `capabilities` cannot make the card claim or deny push against what the handler serves."""
    server = _push_server(store=store, sender=store)
    server.capabilities = capabilities

    with pytest.raises(ValueError, match="capabilities.push_notifications must be"):
        getattr(server, build)()


def test_server_with_push_keeps_an_explicit_push_flag():
    """Restating push on a server that has a store and a sender serves the same card."""
    server = _push_server(store=True, sender=True)
    server.capabilities = AgentCapabilities(streaming=True, push_notifications=True)

    client = TestClient(server.to_starlette_app())

    assert client.get("/.well-known/agent-card.json").json()["capabilities"]["pushNotifications"] is True


# A request that never finishes would otherwise wait for the 90 s pytest timeout; each one gets this long.
_LIFECYCLE_TIMEOUT = 10


def _gated_server(gate: asyncio.Event, cycles: int = 1) -> A2AServer:
    """A server whose agent parks a contract interrupt once ``gate`` opens, and ends its turn after the answer.

    Each context gets its own agent, scripted for ``cycles`` park-and-answer rounds.
    """

    @tool(context=True)
    async def sign_contract(tool_context: ToolContext) -> str:
        """Wait for the contract board, then ask the client to sign."""
        # Bounded, so a gate a broken test never opens fails the tool instead of blocking the run.
        await asyncio.wait_for(gate.wait(), _LIFECYCLE_TIMEOUT)
        return str(tool_context.interrupt("signature", reason="Sign the kraken contract?"))

    def script() -> list:
        turns: list = []
        for cycle in range(cycles):
            tool_use = {"toolUse": {"toolUseId": f"t{cycle}", "name": "sign_contract", "input": {}}}
            turns += [
                {"role": "assistant", "content": [tool_use]},
                {"role": "assistant", "content": [{"text": "Done"}]},
            ]
        return turns

    return A2AServer(
        agent_factory=lambda _context_id: Agent(
            name="Contract board",
            description="Parks a contract until it is signed",
            model=MockedModelProvider(script()),
            tools=[sign_contract],
            callback_handler=None,
        ),
        skills=[],
        enable_a2a_compliant_streaming=True,
    )


def _send_params(text_or_data: str | dict, *, context_id: str, task_id: str | None = None) -> MessageSendParams:
    """The params of a 0.3 send carrying one text or data part."""
    part = (
        Part(root=TextPart(text=text_or_data))
        if isinstance(text_or_data, str)
        else Part(root=DataPart(data=text_or_data))
    )
    return MessageSendParams(
        message=Message(role=Role.user, parts=[part], message_id=str(uuid4()), context_id=context_id, task_id=task_id)
    )


def _answer(task: Task, interrupt_id: str | None = None) -> dict:
    """The interrupt response for the interrupt ``task`` is parked on, or for ``interrupt_id``."""
    parked = next(part.root.data for part in task.status.message.parts if isinstance(part.root, DataPart))
    return {
        "interruptResponse": {
            "interruptId": interrupt_id or parked["interrupts"][0]["interruptId"],
            "response": "signed",
        }
    }


async def _assert_released(handler, task_id: str) -> None:
    """The request handler keeps no queue and no producer for a task once its request is over."""
    async with asyncio.timeout(_LIFECYCLE_TIMEOUT):
        while task_id in handler._running_agents:
            await asyncio.sleep(0.01)
    assert await handler._queue_manager.get(task_id) is None


async def _stream(handler, params: MessageSendParams) -> list:
    """Collect every event of one 0.3 ``message/stream`` request."""
    async with asyncio.timeout(_LIFECYCLE_TIMEOUT):
        return [event async for event in handler.on_message_send_stream(params)]


@pytest.mark.asyncio
async def test_blocking_send_parks_refuses_and_resumes_in_one_context():
    """Every round parks, refuses a wrong answer without losing the interrupt, and completes.

    The parking send is the one a2a-sdk 0.3.0 and 0.3.1 failed with ``Queue is closed.`` on Python 3.13+.
    """
    board_context = str(uuid4())
    gate = asyncio.Event()
    gate.set()
    handler = _gated_server(gate, cycles=4).request_handler

    for _ in range(4):
        async with asyncio.timeout(_LIFECYCLE_TIMEOUT):
            parked = await handler.on_message_send(_send_params("Post the contract", context_id=board_context))
            await _assert_released(handler, parked.id)
            assert parked.status.state == TaskState.input_required
            # A refused message moves the 0.3 status message into history, so read the interrupt id now.
            answer = _answer(parked)

            with pytest.raises(ServerError) as refused:
                await handler.on_message_send(
                    _send_params(_answer(parked, "no-such-id"), context_id=board_context, task_id=parked.id)
                )
            # No release check here: on a refused message the 0.3 handler re-raises from its own cleanup
            # and keeps the producer entry until the next request on the task finishes.
            assert refused.value.error.code == -32602
            assert (await handler.task_store.get(parked.id)).status.state == TaskState.input_required

            done = await handler.on_message_send(_send_params(answer, context_id=board_context, task_id=parked.id))
            await _assert_released(handler, parked.id)
            assert done.status.state == TaskState.completed


@pytest.mark.asyncio
async def test_streaming_send_ends_on_a_final_input_required_update():
    """A 0.3 stream ends with ``final: true`` at input-required, as the spec says, and a streamed answer completes."""
    stream_context = str(uuid4())
    gate = asyncio.Event()
    gate.set()
    handler = _gated_server(gate).request_handler

    parked_events = await _stream(handler, _send_params("Post the contract", context_id=stream_context))
    parked = await handler.task_store.get(parked_events[0].id)
    await _assert_released(handler, parked.id)
    done_events = await _stream(handler, _send_params(_answer(parked), context_id=stream_context, task_id=parked.id))
    await _assert_released(handler, parked.id)

    tru_ends = [(events[-1].status.state, events[-1].final) for events in (parked_events, done_events)]
    assert tru_ends == [(TaskState.input_required, True), (TaskState.completed, True)]
    assert all(not getattr(event, "final", False) for event in parked_events[:-1] + done_events[:-1])


def test_streaming_send_marks_input_required_final_on_the_wire():
    """The SSE a 0.3 client reads carries the ``final`` flag on the input-required update."""
    gate = asyncio.Event()
    gate.set()
    client = TestClient(_gated_server(gate).to_starlette_app())
    body = {
        "jsonrpc": "2.0",
        "id": "stream",
        "method": "message/stream",
        "params": {
            "message": {
                "kind": "message",
                "messageId": "m1",
                "role": "user",
                "parts": [{"kind": "text", "text": "Post the contract"}],
            }
        },
    }

    lines = client.post("/", json=body).text.splitlines()

    events = [json.loads(line.removeprefix("data:")) for line in lines if line.startswith("data:")]
    assert all("error" not in event for event in events)
    last = events[-1]["result"]
    assert (last["kind"], last["status"]["state"], last["final"]) == ("status-update", "input-required", True)


@pytest.mark.asyncio
async def test_sender_and_resubscribers_all_see_the_task_park():
    """Two resubscribers that join a running task end with the sender at input-required; then the queue is gone."""
    watch_context = str(uuid4())
    gate = asyncio.Event()
    handler = _gated_server(gate).request_handler

    sender = asyncio.create_task(_stream(handler, _send_params("Post the contract", context_id=watch_context)))
    async with asyncio.timeout(_LIFECYCLE_TIMEOUT):
        while not handler._running_agents:
            await asyncio.sleep(0.01)
        (task_id,) = handler._running_agents
        while await handler._queue_manager.get(task_id) is None:
            await asyncio.sleep(0.01)

    async def resubscribe() -> list:
        async with asyncio.timeout(_LIFECYCLE_TIMEOUT):
            return [event async for event in handler.on_resubscribe_to_task(TaskIdParams(id=task_id))]

    watchers = [asyncio.create_task(resubscribe()) for _ in range(2)]
    try:
        await asyncio.sleep(0.05)
        gate.set()
        streams = await asyncio.gather(sender, *watchers)
    finally:
        # A failed wait must not leave the agent blocked on the gate once this test's loop is gone.
        gate.set()
        await asyncio.gather(sender, *watchers, return_exceptions=True)
    await _assert_released(handler, task_id)

    assert [(events[-1].status.state, events[-1].final) for events in streams] == [(TaskState.input_required, True)] * 3
    with pytest.raises(ServerError) as late:
        await resubscribe()
    assert isinstance(late.value.error, TaskNotFoundError)


@pytest.mark.asyncio
async def test_independent_contexts_park_and_resume_concurrently():
    """Eight contexts park at once and are answered at once, each on its own queue."""
    gate = asyncio.Event()
    gate.set()
    handler = _gated_server(gate).request_handler
    contexts = [str(uuid4()) for _ in range(8)]

    async with asyncio.timeout(_LIFECYCLE_TIMEOUT):
        parked = await asyncio.gather(
            *(handler.on_message_send(_send_params("Post the contract", context_id=context)) for context in contexts)
        )
        # The task store hands out the live task, which the answers below move on, so read the states now.
        parked_states = {task.status.state for task in parked}
        done = await asyncio.gather(
            *(
                handler.on_message_send(_send_params(_answer(task), context_id=task.context_id, task_id=task.id))
                for task in parked
            )
        )
    for task in parked:
        await _assert_released(handler, task.id)

    assert parked_states == {TaskState.input_required}
    assert {task.status.state for task in done} == {TaskState.completed}
    assert len({task.id for task in parked}) == len(contexts)


@pytest.mark.asyncio
@pytest.mark.xfail(
    sys.version_info < (3, 13) and not hasattr(DefaultRequestHandler, "_track_background_task"),
    reason="Before Python 3.13 an early a2a-sdk 0.3 handler stops reading a dropped stream, and its queue close "
    "waits for those events to be read, so the producer never ends",
    raises=TimeoutError,
    strict=True,
)
async def test_disconnected_stream_releases_the_task():
    """A client that drops its stream before the task parks leaves no producer or queue behind."""
    gone_context = str(uuid4())
    gate = asyncio.Event()
    handler = _gated_server(gate).request_handler

    stream = handler.on_message_send_stream(_send_params("Post the contract", context_id=gone_context))
    async with asyncio.timeout(_LIFECYCLE_TIMEOUT):
        first = await anext(stream)
        gate.set()
        await stream.aclose()

    await _assert_released(handler, first.id)
