"""Tests for the A2AServer class."""

import json
from collections import OrderedDict
from unittest.mock import MagicMock, patch

import httpx
import pytest
from a2a.client import ClientConfig, ClientFactory
from a2a.helpers import new_data_part
from a2a.server.events import InMemoryQueueManager
from a2a.server.tasks import BasePushNotificationSender, InMemoryPushNotificationConfigStore
from a2a.types import (
    AgentCapabilities,
    AgentCard,
    AgentInterface,
    AgentSkill,
    GetTaskRequest,
    Message,
    Part,
    Role,
    SendMessageRequest,
    TaskState,
)
from a2a.utils.errors import InvalidParamsError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route

from strands import Agent, ToolContext, tool
from strands.agent.a2a_agent import A2AAgent
from strands.multiagent.a2a.server import A2AServer
from tests.fixtures.mocked_model_provider import MockedModelProvider

# Tests here intentionally exercise the deprecated single-agent path.
pytestmark = pytest.mark.filterwarnings("ignore:Passing a single 'agent'.*:DeprecationWarning")


def _jsonrpc_interfaces(url: str) -> list[AgentInterface]:
    """The interfaces a card lists for one endpoint: the same URL for A2A 1.0 and for 0.3."""
    return [
        AgentInterface(protocol_binding="JSONRPC", protocol_version="1.0", url=url),
        AgentInterface(protocol_binding="JSONRPC", protocol_version="0.3", url=url),
    ]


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


def test_public_agent_card_names_the_protocol_version_of_each_interface(mock_strands_agent):
    """The endpoint answers A2A 1.0 and 0.3 requests, and a card must say which versions a URL speaks."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_server = A2AServer(mock_strands_agent, skills=[])

    tru_interfaces = list(a2a_server.public_agent_card.supported_interfaces)
    exp_interfaces = [
        AgentInterface(protocol_binding="JSONRPC", protocol_version="1.0", url="http://127.0.0.1:9000/"),
        AgentInterface(protocol_binding="JSONRPC", protocol_version="0.3", url="http://127.0.0.1:9000/"),
    ]
    assert tru_interfaces == exp_interfaces


def test_served_agent_card_keeps_the_fields_a_v0_3_client_reads(mock_strands_agent):
    """A v0.3 client finds the endpoint in the top-level `url` of the card, not in `supportedInterfaces`."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}
    a2a_server = A2AServer(mock_strands_agent, skills=[])

    response = TestClient(a2a_server.to_starlette_app()).get("/.well-known/agent-card.json")

    tru_card = response.json()
    assert tru_card["url"] == "http://127.0.0.1:9000/"
    assert tru_card["protocolVersion"] == "0.3"
    assert tru_card["supportedInterfaces"] == [
        {"url": "http://127.0.0.1:9000/", "protocolBinding": "JSONRPC", "protocolVersion": "1.0"},
        {"url": "http://127.0.0.1:9000/", "protocolBinding": "JSONRPC", "protocolVersion": "0.3"},
    ]


def _greeting_server(http_url: str | None = None) -> A2AServer:
    """A server whose agents answer every message with one fixed text."""
    return A2AServer(
        agent_factory=lambda _context_id: Agent(
            name="Greeter",
            description="Says hello",
            model=MockedModelProvider([{"role": "assistant", "content": [{"text": "Hello from 1.x"}]}]),
            callback_handler=None,
        ),
        http_url=http_url,
        skills=[],
        enable_a2a_compliant_streaming=True,
    )


def _v0_3_message_send(message_id: str) -> dict:
    """A JSON-RPC request in the A2A 0.3 shape, without the `A2A-Version` header a 1.0 client sends."""
    message = {"kind": "message", "messageId": message_id, "role": "user", "parts": [{"kind": "text", "text": "Hi"}]}
    return {"jsonrpc": "2.0", "id": message_id, "method": "message/send", "params": {"message": message}}


def test_server_answers_a_v0_3_message_send():
    """A 1.x server answers the 0.3 `message/send` method with a 0.3 task, so released 0.3 clients keep working."""
    client = TestClient(_greeting_server().to_starlette_app())

    response = client.post("/", json=_v0_3_message_send("m1"))

    tru_result = response.json()["result"]
    assert tru_result["kind"] == "task"
    assert tru_result["status"]["state"] == "completed"
    tru_parts = [part for artifact in tru_result["artifacts"] for part in artifact["parts"]]
    assert {part["kind"] for part in tru_parts} == {"text"}
    assert "".join(part["text"] for part in tru_parts) == "Hello from 1.x"


def test_v0_3_client_reaches_the_endpoint_its_card_names():
    """A 0.3 client reads `url`, `preferredTransport` and `protocolVersion` from the card and sends there."""
    client = TestClient(_greeting_server(http_url="http://a2a.test/agent").to_starlette_app())

    card = client.get("/agent/.well-known/agent-card.json").json()
    assert (card["url"], card["preferredTransport"], card["protocolVersion"]) == (
        "http://a2a.test/agent/",
        "JSONRPC",
        "0.3",
    )
    response = client.post(card["url"], json=_v0_3_message_send("m2"))

    assert response.json()["result"]["status"]["state"] == "completed"


def test_public_agent_card(mock_strands_agent):
    """Test that public_agent_card returns a valid AgentCard."""
    # Mock empty tool registry for this test
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    a2a_agent = A2AServer(mock_strands_agent, skills=[])

    card = a2a_agent.public_agent_card

    assert isinstance(card, AgentCard)
    assert card.name == "Test Agent"
    assert card.description == "A test agent for unit testing"
    assert list(card.supported_interfaces) == _jsonrpc_interfaces("http://127.0.0.1:9000/")
    assert card.version == "0.0.1"
    assert card.default_input_modes == ["text/plain"]
    assert card.default_output_modes == ["text/plain"]
    assert card.skills == []
    assert card.capabilities == a2a_agent.capabilities


def test_public_agent_card_with_missing_name(mock_strands_agent):
    """Test that public_agent_card raises ValueError when name is missing."""
    mock_strands_agent.name = ""

    with pytest.raises(ValueError, match="A2A agent name cannot be None or empty"):
        A2AServer(mock_strands_agent, skills=[])


def test_public_agent_card_with_missing_description(mock_strands_agent):
    """Test that public_agent_card raises ValueError when description is missing."""
    mock_strands_agent.description = ""

    with pytest.raises(ValueError, match="A2A agent description cannot be None or empty"):
        A2AServer(mock_strands_agent, skills=[])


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


def test_agent_skills_carry_the_tags_of_the_tools():
    """A tool's tags reach its skill; a tool without tags is tagged with its name, since A2A requires a tag."""

    @tool(tags=["math", "fast"])
    def multiply(a: int, b: int) -> int:
        """Multiply two numbers."""
        return a * b

    @tool
    def add(a: int, b: int) -> int:
        """Add two numbers."""
        return a + b

    agent = Agent(name="calc", description="Does math", model=MockedModelProvider([]), tools=[multiply, add])

    card = A2AServer(agent_factory=lambda context_id: agent).public_agent_card

    assert list(card.skills) == [
        AgentSkill(id="multiply", name="multiply", description="Multiply two numbers.", tags=["math", "fast"]),
        AgentSkill(id="add", name="add", description="Add two numbers.", tags=["add"]),
    ]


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

    # A2AServer builds its AgentCard (and thus agent_skills) eagerly during construction,
    # because DefaultRequestHandler requires the AgentCard upfront.
    with pytest.raises(KeyError):
        A2AServer(mock_strands_agent)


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

    with pytest.raises(KeyError):
        A2AServer(mock_strands_agent)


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
    """Test that agent_skills is not cached and is recomputed from tools on each access.

    A2AServer.__init__ builds the AgentCard (and thus agent_skills) once eagerly, because
    DefaultRequestHandler requires the AgentCard upfront. ``agent_skills`` itself is not
    cached, though: ``_agent_skills`` stays None and every access re-derives skills from the
    tool registry.
    """
    mock_tool_config = {"test_tool": {"name": "test_tool", "description": "A test tool"}}
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = mock_tool_config

    a2a_agent = A2AServer(mock_strands_agent)

    assert a2a_agent._agent_skills is None

    skills = a2a_agent.agent_skills

    assert len(skills) == 1
    assert skills[0].name == "test_tool"
    assert a2a_agent._agent_skills is None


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
    assert list(card.supported_interfaces) == _jsonrpc_interfaces("https://my-alb.amazonaws.com/agent1/")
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
    assert list(card.supported_interfaces) == _jsonrpc_interfaces("https://my-alb.amazonaws.com/agent1")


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
    assert list(card.supported_interfaces) == _jsonrpc_interfaces("http://localhost:9000/")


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
    response = client_mounted.get("/agent1/.well-known/agent-card.json")
    assert response.status_code == 200

    # Should not work at root
    response = client_mounted.get("/.well-known/agent-card.json")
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
    response = client_root.get("/.well-known/agent-card.json")
    assert response.status_code == 200

    # Should not work at mounted path (since we're serving at root)
    response = client_root.get("/agent1/.well-known/agent-card.json")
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
    response = client_mounted.get("/agent1/.well-known/agent-card.json")
    assert response.status_code == 200

    # Serve at root
    server_root = A2AServer(mock_strands_agent, http_url="http://my-alb.com/agent1", serve_at_root=True, skills=[])
    app_root = server_root.to_starlette_app()
    client_root = TestClient(app_root)

    # Should work at root
    response = client_root.get("/.well-known/agent-card.json")
    assert response.status_code == 200


def test_serve_at_root_alb_scenarios(mock_strands_agent):
    """Test common ALB deployment scenarios."""
    from fastapi.testclient import TestClient

    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}

    # ALB with path preservation
    server_preserved = A2AServer(mock_strands_agent, http_url="http://my-alb.amazonaws.com/agent1", skills=[])
    app_preserved = server_preserved.to_fastapi_app()
    client_preserved = TestClient(app_preserved)

    # Container receives /agent1/.well-known/agent-card.json
    response = client_preserved.get("/agent1/.well-known/agent-card.json")
    assert response.status_code == 200
    agent_data = response.json()
    assert agent_data["url"] == "http://my-alb.amazonaws.com/agent1/"

    # ALB with path stripping
    server_stripped = A2AServer(
        mock_strands_agent, http_url="http://my-alb.amazonaws.com/agent1", serve_at_root=True, skills=[]
    )
    app_stripped = server_stripped.to_fastapi_app()
    client_stripped = TestClient(app_stripped)

    # Container receives /.well-known/agent-card.json (path stripped by ALB)
    response = client_stripped.get("/.well-known/agent-card.json")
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


@pytest.mark.parametrize("build_app", [A2AServer.to_starlette_app, A2AServer.to_fastapi_app])
def test_app_serves_the_same_card_at_the_legacy_path(build_app, mock_strands_agent):
    """A client older than A2A 0.3 reads the card at `/.well-known/agent.json`, which main serves too."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}
    a2a_server = A2AServer(mock_strands_agent, http_url="https://my-alb.amazonaws.com/agent1", skills=[])
    client = TestClient(build_app(a2a_server))

    tru_legacy = client.get("/agent1/.well-known/agent.json")
    exp_card = client.get("/agent1/.well-known/agent-card.json").json()

    assert tru_legacy.status_code == 200
    assert tru_legacy.json() == exp_card
    assert exp_card["url"] == "https://my-alb.amazonaws.com/agent1/"


@pytest.mark.parametrize("build_app", [A2AServer.to_starlette_app, A2AServer.to_fastapi_app])
def test_to_app_honors_the_route_keys_of_app_kwargs(build_app, mock_strands_agent):
    """The `rpc_url`, `agent_card_url` and `routes` keys place the routes as they did on a2a-sdk 0.3."""
    mock_strands_agent.tool_registry.get_all_tools_config.return_value = {}
    a2a_server = A2AServer(mock_strands_agent, skills=[])
    health = Route("/health", lambda request: PlainTextResponse("ok"))
    app_kwargs = {
        "rpc_url": "/a2a",
        "agent_card_url": "/card.json",
        "extended_agent_card_url": "/extended.json",
        "routes": [health],
        "debug": True,
    }
    client = TestClient(build_app(a2a_server, app_kwargs=app_kwargs))

    tru_card = client.get("/card.json")
    tru_rpc = client.post(
        "/a2a",
        json={"jsonrpc": "2.0", "id": 1, "method": "GetTask", "params": {"id": "missing"}},
        headers={"A2A-Version": "1.0"},
    )

    assert tru_card.status_code == 200
    assert tru_card.json()["name"] == "Test Agent"
    assert client.get("/health").text == "ok"
    assert tru_rpc.json()["error"]["code"] == -32001
    assert client.get("/.well-known/agent-card.json").status_code == 404
    assert client.get("/.well-known/agent.json").status_code == 404
    assert client.get("/extended.json").status_code == 404
    assert app_kwargs["rpc_url"] == "/a2a"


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
    assert list(card.supported_interfaces) == _jsonrpc_interfaces("http://localhost:9210/")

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
    assert list(card.supported_interfaces) == _jsonrpc_interfaces("https://my-alb.amazonaws.com/agent1/")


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


@pytest.mark.asyncio
async def test_a2a_agent_gets_the_interrupt_question_from_non_streaming_server():
    """A server that does not stream replies with one task: the question follows the text it sent before."""
    tool_use = {"toolUse": {"toolUseId": "t1", "name": "approve_deletion", "input": {}}}
    server = A2AServer(
        agent_factory=lambda _context_id: Agent(
            name="File agent",
            description="Deletes files once a human approves",
            model=MockedModelProvider(
                [{"role": "assistant", "content": [{"text": "I am about to delete report.txt."}, tool_use]}]
            ),
            tools=[approve_deletion],
            callback_handler=None,
        ),
        http_url="http://a2a.test",
        skills=[],
        enable_a2a_compliant_streaming=True,
    )
    server.capabilities = AgentCapabilities(streaming=False)
    transport = httpx.ASGITransport(app=server.to_starlette_app())

    async with httpx.AsyncClient(transport=transport) as httpx_client:
        a2a_agent = A2AAgent(endpoint="http://a2a.test", client_config=ClientConfig(httpx_client=httpx_client))
        tru_result = await a2a_agent.invoke_async("Delete report.txt")

    assert tru_result.stop_reason == "interrupt"
    assert tru_result.message["content"] == [
        {"text": "I am about to delete report.txt."},
        {"text": "Agent requires input:\n- approval: Delete report.txt?"},
    ]


@pytest.mark.asyncio
async def test_a2a_server_uses_the_given_queue_manager():
    """A queue manager passed to A2AServer carries the events of a request, as it did on a2a-sdk 0.3."""
    queue_manager = InMemoryQueueManager()
    create_or_tap = MagicMock(wraps=queue_manager.create_or_tap)
    queue_manager.create_or_tap = create_or_tap
    server = A2AServer(
        agent_factory=lambda _context_id: Agent(
            name="Echo agent",
            description="Says hello",
            model=MockedModelProvider([{"role": "assistant", "content": [{"text": "hello"}]}]),
            callback_handler=None,
        ),
        http_url="http://a2a.test",
        queue_manager=queue_manager,
        enable_a2a_compliant_streaming=True,
    )
    transport = httpx.ASGITransport(app=server.to_starlette_app())

    async with httpx.AsyncClient(transport=transport) as httpx_client:
        a2a_agent = A2AAgent(endpoint="http://a2a.test", client_config=ClientConfig(httpx_client=httpx_client))
        result = await a2a_agent.invoke_async("Hi")

    assert result.message["content"] == [{"text": "hello"}]
    assert result.state == {"a2a_task_state": "completed"}
    create_or_tap.assert_called()


@pytest.mark.asyncio
async def test_refused_interrupt_answer_keeps_the_task_answerable():
    """A refused interrupt answer is a JSON-RPC error and leaves the task parked on its interrupt."""
    server = A2AServer(
        agent_factory=lambda _context_id: Agent(
            name="File agent",
            description="Deletes files once a human approves",
            model=_interrupting_model(),
            tools=[approve_deletion],
            callback_handler=None,
        ),
        http_url="http://a2a.test",
        enable_a2a_compliant_streaming=True,
    )
    transport = httpx.ASGITransport(app=server.to_starlette_app())

    async with httpx.AsyncClient(transport=transport) as httpx_client:
        config = ClientConfig(httpx_client=httpx_client, streaming=False)
        async with ClientFactory(config).create(server.public_agent_card) as client:
            first = Message(message_id="m1", role=Role.ROLE_USER, parts=[Part(text="Delete report.txt")])
            [parked] = [response.task async for response in client.send_message(SendMessageRequest(message=first))]
            answer = Message(
                message_id="m2",
                role=Role.ROLE_USER,
                task_id=parked.id,
                context_id=parked.context_id,
                parts=[new_data_part({"interruptResponse": {"interruptId": "unknown", "response": True}})],
            )
            with pytest.raises(InvalidParamsError, match="No pending interrupt matches id"):
                async for _response in client.send_message(SendMessageRequest(message=answer)):
                    pass
            tru_task = await client.get_task(GetTaskRequest(id=parked.id))

    assert tru_task.status.state == TaskState.TASK_STATE_INPUT_REQUIRED
    assert tru_task.status.message == parked.status.message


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


def _rpc(client: TestClient, method: str, params: dict, *, v1_0: bool = False) -> dict:
    """Call one JSON-RPC method, in the 1.0 shape with its `A2A-Version` header or in the 0.3 shape."""
    headers = {"A2A-Version": "1.0"} if v1_0 else {}
    request = {"jsonrpc": "2.0", "id": method, "method": method, "params": params}
    return client.post("/", json=request, headers=headers).json()


def test_server_rejects_a_push_config_store_without_a_sender():
    """A store alone would accept push configs and never deliver one, so the server refuses to start."""
    with pytest.raises(ValueError, match="'push_config_store' needs a 'push_sender'"):
        _push_server(store=True, sender=False)


@pytest.mark.parametrize("sender", [False, True], ids=["neither", "sender_only"])
def test_server_without_a_push_config_store_neither_advertises_nor_serves_push(sender):
    """Without a store the card keeps push off and every push config method is refused, on both wires."""
    client = TestClient(_push_server(store=False, sender=sender).to_starlette_app())
    assert "pushNotifications" not in client.get("/.well-known/agent-card.json").json()["capabilities"]
    task_id = client.post("/", json=_v0_3_message_send("m1")).json()["result"]["id"]

    calls = [
        ("tasks/pushNotificationConfig/set", {"taskId": task_id, "pushNotificationConfig": {"url": "https://h.test"}}),
        ("tasks/pushNotificationConfig/get", {"id": task_id, "pushNotificationConfigId": "c1"}),
        ("tasks/pushNotificationConfig/list", {"id": task_id}),
        ("tasks/pushNotificationConfig/delete", {"id": task_id, "pushNotificationConfigId": "c1"}),
    ]
    tru_errors = [_rpc(client, method, params)["error"]["message"] for method, params in calls]
    calls_1_0 = [
        ("CreateTaskPushNotificationConfig", {"taskId": task_id, "id": "c1", "url": "https://h.test"}),
        ("GetTaskPushNotificationConfig", {"taskId": task_id, "id": "c1"}),
        ("ListTaskPushNotificationConfigs", {"taskId": task_id}),
        ("DeleteTaskPushNotificationConfig", {"taskId": task_id, "id": "c1"}),
    ]
    tru_errors_1_0 = [_rpc(client, method, params, v1_0=True)["error"] for method, params in calls_1_0]

    assert tru_errors == ["Push notifications are not supported by the agent"] * 4
    assert {error["code"] for error in tru_errors_1_0} == {-32003}


def test_server_with_a_push_store_and_sender_serves_the_push_config_lifecycle():
    """With a store and a sender the card turns push on, and the handler serves set, get, list and delete."""
    client = TestClient(_push_server(store=True, sender=True).to_starlette_app())
    assert client.get("/.well-known/agent-card.json").json()["capabilities"]["pushNotifications"] is True
    task_id = client.post("/", json=_v0_3_message_send("m1")).json()["result"]["id"]
    config = {"id": "c1", "url": "https://hook.test/a2a"}

    set_result = _rpc(client, "tasks/pushNotificationConfig/set", {"taskId": task_id, "pushNotificationConfig": config})
    get_result = _rpc(client, "tasks/pushNotificationConfig/get", {"id": task_id, "pushNotificationConfigId": "c1"})
    created = _rpc(
        client, "CreateTaskPushNotificationConfig", {"taskId": task_id, "id": "c2", "url": "https://h.test"}, v1_0=True
    )
    listed = _rpc(client, "ListTaskPushNotificationConfigs", {"taskId": task_id}, v1_0=True)
    deleted = _rpc(client, "tasks/pushNotificationConfig/delete", {"id": task_id, "pushNotificationConfigId": "c1"})
    get_deleted = _rpc(client, "GetTaskPushNotificationConfig", {"taskId": task_id, "id": "c1"}, v1_0=True)

    expected = {"taskId": task_id, "pushNotificationConfig": config}
    assert set_result["result"] == expected
    assert get_result["result"] == expected
    assert created["result"] == {"taskId": task_id, "id": "c2", "url": "https://h.test"}
    assert [entry["id"] for entry in listed["result"]["configs"]] == ["c1", "c2"]
    assert "error" not in deleted
    assert get_deleted["error"]["code"] == -32001


def test_server_with_push_posts_the_task_events_to_the_webhook():
    """A push config sent with the message makes the sender post each task event as A2A 1.0 `StreamResponse`."""
    webhook: list[dict] = []
    client = TestClient(_push_server(store=True, sender=True, webhook=webhook).to_starlette_app())
    request = _v0_3_message_send("m1")
    request["params"]["configuration"] = {"pushNotificationConfig": {"url": "https://hook.test/a2a"}, "blocking": True}

    task = client.post("/", json=request).json()["result"]

    assert task["status"]["state"] == "completed"
    assert next(iter(webhook[0])) == "task"
    assert webhook[-1]["statusUpdate"]["status"]["state"] == "TASK_STATE_COMPLETED"
    assert {body["task"]["id"] if "task" in body else next(iter(body.values()))["taskId"] for body in webhook} == {
        task["id"]
    }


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
