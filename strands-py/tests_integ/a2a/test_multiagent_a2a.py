import os
import subprocess
import threading
import time

import httpx
import pytest
import uvicorn
from a2a.client import ClientConfig, ClientFactory

from strands import Agent
from strands.agent.a2a_agent import A2AAgent
from strands.multiagent.a2a import A2AServer
from strands.multiagent.graph import GraphBuilder, Status


@pytest.fixture
def a2a_server():
    """Start A2A server as subprocess fixture."""
    server_path = os.path.join(os.path.dirname(__file__), "a2a_server.py")
    process = subprocess.Popen(["python", server_path])
    time.sleep(5)  # Wait for A2A server to start

    yield "http://localhost:9000"

    # Cleanup
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()


def test_a2a_agent_invoke_sync(a2a_server):
    """Test synchronous invocation via __call__."""
    a2a_agent = A2AAgent(endpoint=a2a_server)
    result = a2a_agent("Hello there!")
    assert result.stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_a2a_agent_invoke_async(a2a_server):
    """Test async invocation."""
    a2a_agent = A2AAgent(endpoint=a2a_server)
    result = await a2a_agent.invoke_async("Hello there!")
    assert result.stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_a2a_agent_stream_async(a2a_server):
    """Test async streaming."""
    a2a_agent = A2AAgent(endpoint=a2a_server)

    events = []
    async for event in a2a_agent.stream_async("Hello there!"):
        events.append(event)

    # Should have at least one A2A stream event and one final result event
    assert len(events) >= 2
    assert events[0]["type"] == "a2a_stream"
    assert "result" in events[-1]
    assert events[-1]["result"].stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_a2a_agent_with_non_streaming_client_config(a2a_server):
    """Test with streaming=False client configuration (non-default)."""
    httpx_client = httpx.AsyncClient(timeout=300)
    config = ClientConfig(httpx_client=httpx_client, streaming=False)
    factory = ClientFactory(config)

    try:
        a2a_agent = A2AAgent(endpoint=a2a_server, a2a_client_factory=factory)
        result = await a2a_agent.invoke_async("Hello there!")
        assert result.stop_reason == "end_turn"
    finally:
        await httpx_client.aclose()


@pytest.mark.asyncio
async def test_graph_with_a2a_agent_and_regular_agent(a2a_server):
    """Test Graph execution with both A2AAgent and regular Agent nodes."""
    # Create A2AAgent pointing to the test server
    a2a_agent = A2AAgent(endpoint=a2a_server, name="remote_agent")

    # Create a regular Agent
    regular_agent = Agent(
        model="us.amazon.nova-lite-v1:0",
        system_prompt="You are a summarizer. Summarize the input briefly.",
        name="summarizer",
    )

    # Build graph with both agent types
    builder = GraphBuilder()
    builder.add_node(a2a_agent, "remote")
    builder.add_node(regular_agent, "summarizer")
    builder.add_edge("remote", "summarizer")
    builder.set_entry_point("remote")
    graph = builder.build()

    # Execute the graph
    result = await graph.invoke_async("Say hello in one sentence")

    assert result.status == Status.COMPLETED
    assert result.completed_nodes == 2
    assert "remote" in result.results
    assert "summarizer" in result.results


@pytest.mark.asyncio
async def test_a2a_agent_content_round_trip_streaming_disabled():
    """End-to-end: A2AAgent → A2AServer with enable_a2a_compliant_streaming=False.

    Asserts the reply *content* is preserved through convert_responses_to_agent_result,
    not just stop_reason.
    """
    from tests.fixtures.mocked_model_provider import MockedModelProvider

    reply_text = "The capital of France is Paris."
    model = MockedModelProvider([{"role": "assistant", "content": [{"text": reply_text}]}])
    strands_agent = Agent(
        name="Content Agent",
        description="Agent that returns a known answer",
        model=model,
        callback_handler=None,
    )

    port = 9003
    a2a_server = A2AServer(agent=strands_agent, port=port, enable_a2a_compliant_streaming=False)
    fastapi_app = a2a_server.to_fastapi_app()

    server_thread = threading.Thread(target=lambda: uvicorn.run(fastapi_app, port=port), daemon=True)
    server_thread.start()
    time.sleep(1)

    a2a_agent = A2AAgent(endpoint=f"http://127.0.0.1:{port}")
    result = await a2a_agent.invoke_async("What is the capital of France?")

    assert result.stop_reason == "end_turn"
    content_text = " ".join(block["text"] for block in result.message["content"] if "text" in block)
    assert reply_text in content_text


@pytest.mark.asyncio
async def test_a2a_agent_content_round_trip_streaming_enabled():
    """End-to-end: A2AAgent → A2AServer with enable_a2a_compliant_streaming=True.

    Asserts content is correctly accumulated from artifact_update deltas through
    convert_responses_to_agent_result.
    """
    from tests.fixtures.mocked_model_provider import MockedModelProvider

    reply_text = "The capital of France is Paris."
    model = MockedModelProvider([{"role": "assistant", "content": [{"text": reply_text}]}])
    strands_agent = Agent(
        name="Streaming Content Agent",
        description="Agent that returns a known answer via compliant streaming",
        model=model,
        callback_handler=None,
    )

    port = 9004
    a2a_server = A2AServer(agent=strands_agent, port=port, enable_a2a_compliant_streaming=True)
    fastapi_app = a2a_server.to_fastapi_app()

    server_thread = threading.Thread(target=lambda: uvicorn.run(fastapi_app, port=port), daemon=True)
    server_thread.start()
    time.sleep(1)

    a2a_agent = A2AAgent(endpoint=f"http://127.0.0.1:{port}")
    result = await a2a_agent.invoke_async("What is the capital of France?")

    assert result.stop_reason == "end_turn"
    content_text = " ".join(block["text"] for block in result.message["content"] if "text" in block)
    assert reply_text in content_text


@pytest.mark.asyncio
async def test_a2a_agent_interrupt_round_trip():
    """End-to-end: A2AAgent sees interrupt content through convert_responses_to_agent_result.

    The agent streams text before it parks on input_required, so the question arrives after
    artifact content. Asserts the A2AAgent receives stop_reason="interrupt", the streamed text
    and the interrupt question.
    """
    from strands import tool
    from strands.types.tools import ToolContext
    from tests.fixtures.mocked_model_provider import MockedModelProvider

    @tool(name="ask_user", context=True)
    def ask_user(tool_context: ToolContext) -> str:
        return tool_context.interrupt("ask_interrupt", reason="Do you approve this action?")

    tool_use_message = {
        "role": "assistant",
        "content": [
            {"text": "Let me check with you."},
            {"toolUse": {"toolUseId": "t1", "name": "ask_user", "input": {}}},
        ],
    }
    model = MockedModelProvider([tool_use_message])
    strands_agent = Agent(
        name="Interrupt Agent",
        description="Agent that asks for approval",
        model=model,
        tools=[ask_user],
        callback_handler=None,
    )

    port = 9005
    a2a_server = A2AServer(agent=strands_agent, port=port, enable_a2a_compliant_streaming=True)
    fastapi_app = a2a_server.to_fastapi_app()

    server_thread = threading.Thread(target=lambda: uvicorn.run(fastapi_app, port=port), daemon=True)
    server_thread.start()
    time.sleep(1)

    a2a_agent = A2AAgent(endpoint=f"http://127.0.0.1:{port}")
    result = await a2a_agent.invoke_async("Please ask for approval.")

    assert result.stop_reason == "interrupt"
    assert result.message["content"] == [
        {"text": "Let me check with you."},
        {"text": "Agent requires input:\n- ask_interrupt: Do you approve this action?"},
    ]


@pytest.mark.asyncio
async def test_a2a_agent_live_model_round_trip_with_a_tagged_tool():
    """End-to-end on a live model: a factory-built agent with a tagged tool, served over A2A 1.0.

    The card lists the tool as a skill with its tags, and the reply carries the tool's answer.
    """
    from a2a.types import AgentSkill

    from strands import tool

    @tool(tags=["lore", "witcher"])
    def secret_word() -> str:
        """Return the secret word of the day."""
        return "silverquill"

    def agent_factory(context_id: str) -> Agent:
        return Agent(
            name="Lore Keeper",
            description="Knows the secret word of the day",
            system_prompt="Answer with the secret word from your tool. Reply in one short sentence.",
            tools=[secret_word],
            callback_handler=None,
        )

    port = 9006
    a2a_server = A2AServer(agent_factory=agent_factory, port=port, enable_a2a_compliant_streaming=True)
    server_thread = threading.Thread(target=lambda: uvicorn.run(a2a_server.to_starlette_app(), port=port), daemon=True)
    server_thread.start()
    time.sleep(1)

    a2a_agent = A2AAgent(endpoint=f"http://127.0.0.1:{port}")
    card = await a2a_agent.get_agent_card()
    result = await a2a_agent.invoke_async("What is the secret word of the day?")

    assert list(card.skills) == [
        AgentSkill(
            id="secret_word",
            name="secret_word",
            description="Return the secret word of the day.",
            tags=["lore", "witcher"],
        )
    ]
    assert result.stop_reason == "end_turn"
    assert result.state == {"a2a_task_state": "completed"}
    # Compliant streaming sends the reply as text deltas, one content block each.
    content_text = "".join(block["text"] for block in result.message["content"] if "text" in block)
    assert "silverquill" in content_text.lower()
