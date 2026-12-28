//! An agent picking up MCP tool-list changes, and the trace context an MCP tool call carries in an
//! agent run.

#[cfg(feature = "otel")]
use opentelemetry::trace::TraceContextExt as _;
use std::time::Duration;

use rmcp::model::Tool as ServerTool;

use super::*;
use crate::Agent;
#[cfg(feature = "otel")]
use crate::telemetry::test_support::capture_spans;
use crate::testing::MockModel;
#[cfg(feature = "otel")]
use crate::testing::MockTurn;
#[cfg(feature = "otel")]
use crate::types::{ContentBlock, ToolResultContent, ToolUseBlock};

fn tool(name: &str, description: &str) -> ServerTool {
    ServerTool::new(
        name.to_owned(),
        description.to_owned(),
        Arc::new(serde_json::Map::new()),
    )
}

fn tool_names(agent: &Agent) -> Vec<String> {
    agent.tools().iter().map(|tool| tool.name().to_owned()).collect()
}

#[tokio::test]
async fn removes_old_tools_and_adds_new_tools_when_on_tools_changed_fires() {
    let server = TestServer::with_tools(vec![tool("tool_a", "A"), tool("tool_b", "B")]);
    let client = client_with(server.clone(), McpClientOptions::default());
    let mut agent = Agent::builder()
        .model(MockModel::new().with_turn("done"))
        .tools([client.clone()])
        .printer(false)
        .build()
        .unwrap();
    agent.initialize().await.unwrap();
    assert_eq!(tool_names(&agent), ["tool_a", "tool_b"]);

    server.set_tools(vec![tool("tool_b", "B-updated"), tool("tool_c", "C")]);
    client.handle_tools_changed().await;
    agent.invoke("hi").await.unwrap();

    assert_eq!(tool_names(&agent), ["tool_b", "tool_c"]);
    assert_eq!(agent.tool_registry().get("tool_b").unwrap().description(), "B-updated");
}

#[tokio::test]
async fn a_direct_tool_call_while_idle_sees_a_refresh_without_a_model_call() {
    let server = TestServer::with_tools(vec![tool("tool_a", "A")]);
    let client = client_with(server.clone(), McpClientOptions::default());
    let mut agent = Agent::builder()
        .model(MockModel::new())
        .tools([client.clone()])
        .printer(false)
        .build()
        .unwrap();
    agent.initialize().await.unwrap();

    server.set_tools(vec![tool("echo", "Echo")]);
    client.handle_tools_changed().await;
    let result = agent
        .tool("echo")
        .invoke(serde_json::json!({"value": "hi"}))
        .await
        .unwrap();

    assert_eq!(
        serde_json::to_value(&result.content).unwrap(),
        serde_json::json!([{"text": "hi"}])
    );
    assert_eq!(tool_names(&agent), ["echo"]);
}

#[tokio::test]
async fn a_refresh_after_the_last_model_call_applies_when_the_invocation_ends() {
    let server = TestServer::with_tools(vec![tool("tool_a", "A")]);
    let client = client_with(server.clone(), McpClientOptions::default());
    let mut agent = Agent::builder()
        .model(MockModel::new().with_turn("done"))
        .tools([client.clone()])
        .printer(false)
        .build()
        .unwrap();
    agent.initialize().await.unwrap();
    let (hook_server, hook_client) = (server.clone(), client.clone());
    agent.add_async_hook::<crate::hooks::AfterInvocationEvent<'_>>(move |_event| {
        let (server, client) = (hook_server.clone(), hook_client.clone());
        Box::pin(async move {
            server.set_tools(vec![tool("tool_b", "B")]);
            client.handle_tools_changed().await;
        })
    });

    agent.invoke("hi").await.unwrap();

    assert_eq!(tool_names(&agent), ["tool_b"]);
}

#[tokio::test]
async fn a_refresh_after_the_last_model_call_applies_when_the_stream_is_dropped() {
    use futures::StreamExt as _;
    let server = TestServer::with_tools(vec![tool("tool_a", "A")]);
    let client = client_with(server.clone(), McpClientOptions::default());
    let mut agent = Agent::builder()
        .model(MockModel::new().with_turn("done"))
        .tools([client.clone()])
        .printer(false)
        .build()
        .unwrap();
    agent.initialize().await.unwrap();

    {
        let mut stream = agent.stream("hi");
        let mut messages_added = 0;
        while let Some(event) = stream.next().await {
            if matches!(event.unwrap(), crate::AgentStreamEvent::MessageAdded(_)) {
                messages_added += 1;
                if messages_added == 2 {
                    server.set_tools(vec![tool("tool_b", "B")]);
                    client.handle_tools_changed().await;
                    break;
                }
            }
        }
    }

    assert_eq!(tool_names(&agent), ["tool_b"]);
}

#[tokio::test]
async fn tool_registry_mut_while_idle_applies_a_refresh() {
    let server = TestServer::with_tools(vec![tool("tool_a", "A")]);
    let client = client_with(server.clone(), McpClientOptions::default());
    let mut agent = Agent::builder()
        .model(MockModel::new())
        .tools([client.clone()])
        .printer(false)
        .build()
        .unwrap();
    agent.initialize().await.unwrap();

    server.set_tools(vec![tool("tool_b", "B")]);
    client.handle_tools_changed().await;
    assert_eq!(tool_names(&agent), ["tool_a"]);

    assert!(agent.tool_registry_mut().get("tool_b").is_some());
    assert_eq!(tool_names(&agent), ["tool_b"]);
}

/// An agent with one MCP tool, a user tool and the context manager's retrieval tool.
async fn refresh_setup() -> (Agent, TestServer, McpClient) {
    let server = TestServer::with_tools(vec![tool("tool_a", "MCP tool_a")]);
    let client = client_with(server.clone(), McpClientOptions::default());
    let mut agent = Agent::builder()
        .model(MockModel::new().with_turn("one").with_turn("two"))
        .tools(crate::tool_list![
            client.clone(),
            crate::test_support::MockTool::new("shell")
        ])
        .context_manager(crate::context_manager::ContextManagerStrategy::Auto)
        .printer(false)
        .build()
        .unwrap();
    agent.initialize().await.unwrap();
    (agent, server, client)
}

async fn refresh(agent: &mut Agent, server: &TestServer, client: &McpClient, tools: Vec<ServerTool>) {
    server.set_tools(tools);
    client.handle_tools_changed().await;
    agent.invoke("hi").await.unwrap();
}

#[tokio::test]
async fn skips_a_refreshed_tool_that_takes_the_name_of_another_source_and_applies_the_rest() {
    for name in ["retrieve_context", "shell"] {
        let (mut agent, server, client) = refresh_setup().await;
        let before = agent.tool_registry().get(name).cloned().unwrap();
        let (captured, _guard) = crate::test_support::record_logs();

        let tools = vec![tool("tool_a", "A2"), tool("tool_c", "C"), tool(name, "taken")];
        refresh(&mut agent, &server, &client, tools).await;

        assert!(Arc::ptr_eq(agent.tool_registry().get(name).unwrap(), &before), "{name}");
        assert_eq!(agent.tool_registry().get("tool_a").unwrap().description(), "A2");
        assert_eq!(agent.tool_registry().get("tool_c").unwrap().description(), "C");
        assert!(
            captured.text().contains(&format!(
                "client=<{}>, tool_name=<{name}>, error=<Tool with name '{name}' already registered> | skipping refreshed mcp tool",
                client.client_name()
            )),
            "{}",
            captured.text()
        );
    }
}

#[tokio::test]
async fn skips_an_invalid_refreshed_tool_and_removes_the_tools_the_server_dropped() {
    let (mut agent, server, client) = refresh_setup().await;

    refresh(
        &mut agent,
        &server,
        &client,
        vec![tool("tool_c", "C"), tool("bad name!", "bad")],
    )
    .await;

    assert!(agent.tool_registry().get("tool_a").is_none());
    assert_eq!(agent.tool_registry().get("tool_c").unwrap().description(), "C");
    assert!(agent.tool_registry().get("bad name!").is_none());
}

#[tokio::test]
async fn keeps_the_other_source_tool_on_the_next_refresh_though_the_client_reports_it_as_an_old_tool() {
    let (mut agent, server, client) = refresh_setup().await;
    let retrieval = agent.tool_registry().get("retrieve_context").cloned().unwrap();
    let tools = vec![tool("tool_a", "A"), tool("retrieve_context", "taken")];
    refresh(&mut agent, &server, &client, tools).await;

    refresh(&mut agent, &server, &client, vec![tool("tool_d", "MCP tool_d")]).await;

    assert!(Arc::ptr_eq(
        agent.tool_registry().get("retrieve_context").unwrap(),
        &retrieval
    ));
    assert!(agent.tool_registry().get("tool_a").is_none());
    assert_eq!(agent.tool_registry().get("tool_d").unwrap().description(), "MCP tool_d");
}

fn mcp_agent(clients: [&McpClient; 2], turns: usize) -> Agent {
    let model = (0..turns).fold(MockModel::new(), |model, _| model.with_turn("done"));
    Agent::builder()
        .model(model)
        .tools(crate::tool_list![
            crate::test_support::MockTool::new("local_tool"),
            clients[0].clone(),
            clients[1].clone()
        ])
        .context_manager(crate::context_manager::ContextManagerStrategy::Auto)
        .printer(false)
        .build()
        .unwrap()
}

#[tokio::test]
async fn registers_clients_in_configured_order_when_the_listings_finish_out_of_order() {
    let (server_a, server_b) = (
        TestServer::with_tools(vec![tool("a_tool", "A")]),
        TestServer::with_tools(vec![tool("b_tool", "B")]),
    );
    server_a.set_list_delay(Duration::from_millis(200));
    let (client_a, client_b) = (
        client_with(server_a, McpClientOptions::default()),
        client_with(server_b, McpClientOptions::default()),
    );
    let mut agent = mcp_agent([&client_a, &client_b], 0);

    agent.initialize().await.unwrap();

    assert_eq!(
        tool_names(&agent),
        ["local_tool", "a_tool", "b_tool", "retrieve_context"]
    );
}

#[tokio::test]
async fn keeps_a_refresh_that_arrives_while_another_client_is_still_listing_tools() {
    let (server_a, server_b) = (
        TestServer::with_tools(vec![tool("a_tool", "A")]),
        TestServer::with_tools(vec![tool("b_old", "B")]),
    );
    server_a.set_list_delay(Duration::from_millis(500));
    let (client_a, client_b) = (
        client_with(server_a.clone(), McpClientOptions::default()),
        client_with(server_b.clone(), McpClientOptions::default()),
    );
    let mut agent = mcp_agent([&client_a, &client_b], 1);
    let refresh_b = async {
        while server_b.lists() == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        server_b.set_tools(vec![tool("b_new", "B")]);
        client_b.handle_tools_changed().await;
        assert_eq!(server_a.lists(), 1, "client A is still listing");
    };

    let (initialized, ()) = tokio::join!(agent.initialize(), refresh_b);
    initialized.unwrap();
    agent.invoke("hi").await.unwrap();

    assert_eq!(
        tool_names(&agent),
        ["local_tool", "a_tool", "b_new", "retrieve_context"]
    );
}

#[tokio::test]
async fn keeps_refreshed_tools_in_their_client_slot() {
    let (server_a, server_b) = (
        TestServer::with_tools(vec![tool("a_tool", "A")]),
        TestServer::with_tools(vec![tool("b_tool", "B")]),
    );
    let (client_a, client_b) = (
        client_with(server_a.clone(), McpClientOptions::default()),
        client_with(server_b, McpClientOptions::default()),
    );
    let mut agent = mcp_agent([&client_a, &client_b], 2);
    agent.initialize().await.unwrap();

    refresh(&mut agent, &server_a, &client_a, vec![tool("a_tool", "A2")]).await;
    assert_eq!(
        tool_names(&agent),
        ["local_tool", "a_tool", "b_tool", "retrieve_context"]
    );

    refresh(
        &mut agent,
        &server_a,
        &client_a,
        vec![tool("a_one", "1"), tool("a_two", "2")],
    )
    .await;
    assert_eq!(
        tool_names(&agent),
        ["local_tool", "a_one", "a_two", "b_tool", "retrieve_context"]
    );
}

#[tokio::test]
async fn inserts_tools_from_initially_empty_clients_in_configured_order() {
    let (server_a, server_b) = (TestServer::with_tools(vec![]), TestServer::with_tools(vec![]));
    let (client_a, client_b) = (
        client_with(server_a.clone(), McpClientOptions::default()),
        client_with(server_b.clone(), McpClientOptions::default()),
    );
    let mut agent = mcp_agent([&client_a, &client_b], 3);
    agent.initialize().await.unwrap();
    agent
        .tool_registry_mut()
        .add_or_replace(crate::test_support::MockTool::new("local_tool"))
        .unwrap();

    refresh(&mut agent, &server_b, &client_b, vec![tool("b_tool", "B")]).await;
    assert_eq!(tool_names(&agent), ["local_tool", "b_tool", "retrieve_context"]);

    refresh(&mut agent, &server_a, &client_a, vec![tool("a_tool", "A")]).await;
    assert_eq!(
        tool_names(&agent),
        ["local_tool", "a_tool", "b_tool", "retrieve_context"]
    );

    server_a.set_tools(vec![]);
    client_a.handle_tools_changed().await;
    refresh(&mut agent, &server_a, &client_a, vec![tool("a_next", "A")]).await;
    assert_eq!(
        tool_names(&agent),
        ["local_tool", "a_next", "b_tool", "retrieve_context"]
    );
}

/// The trace context an MCP tool call carries in an agent run is the `execute_tool` span's.
#[cfg(feature = "otel")]
#[tokio::test]
async fn injects_the_tool_span_trace_context_into_mcp_tool_calls_in_an_agent_run() {
    opentelemetry::global::set_text_map_propagator(opentelemetry_sdk::propagation::TraceContextPropagator::new());
    let capture = capture_spans();
    let client = client(TestServer::new());
    let model = MockModel::new()
        .with_turn(MockTurn::content([ToolUseBlock::new(
            "args",
            "t1",
            json!({"op": "add"}),
        )]))
        .with_turn("done");
    let mut agent = Agent::builder()
        .model(model)
        .tools([client])
        .printer(false)
        .build()
        .unwrap();
    agent.invoke("hi").await.unwrap();

    let result = agent.messages().iter().find_map(|message| {
        message.content.iter().find_map(|block| match block {
            ContentBlock::ToolResult(result) => Some(result.clone()),
            _ => None,
        })
    });
    let Some(ToolResultContent::Text(text)) = result.unwrap().content.first().cloned() else {
        panic!("expected a text result");
    };
    let args: JsonValue = serde_json::from_str(&text.text).unwrap();
    let span = capture.span("execute_tool args");
    let context = span.span_context;
    let expected = format!("00-{}-{}-01", context.trace_id(), context.span_id());
    assert_eq!(args["_meta"]["traceparent"], json!(expected));
    assert!(!opentelemetry::Context::current().span().span_context().is_valid());
}
