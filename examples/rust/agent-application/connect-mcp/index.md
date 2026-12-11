The support application owns order data, but shipping policy changes belong to another service. Connect that service through MCP so the agent can discover the policy tool without copying its implementation into the application.

**In this lesson**

-   MCP client connections
-   Remote tool discovery
-   External tool trust boundaries

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Connect an MCP client to a shipping-policy server over the transport supported by the language SDK, discover its tools, and register an allowlisted policy tool with the support agent. Harness still assembles the base agent, while the SDK owns the MCP connection. Keep credentials and trust decisions at the connection boundary.

```rust
use std::sync::Arc;

use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock as McpContent, ErrorData,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig,
    Tool as McpServerTool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ServerHandler, ServiceExt};
use serde_json::json;
use strands::mcp::{McpClient, McpClientConfig, McpClientOptions, McpToolFilters, McpTransport};
use strands::testing::{MockModel, MockTurn};
use strands::{Agent, BoxError, ContentBlock, ToolUseBlock};

#[derive(Clone)]
struct ShippingPolicyServer;

impl ServerHandler for ShippingPolicyServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let mut schema = rmcp::model::JsonObject::new();
        schema.insert("type".to_owned(), json!("object"));
        schema.insert(
            "properties".to_owned(),
            json!({"status": {"type": "string"}}),
        );
        schema.insert("required".to_owned(), json!(["status"]));

        Ok(ListToolsResult::with_all_items(vec![McpServerTool::new(
            "shipping_policy",
            "Return the approved next step for an order status.",
            Arc::new(schema),
        )]))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let arguments = request.arguments.unwrap_or_default();
        let status = arguments
            .get("status")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let policy = if status.eq_ignore_ascii_case("in transit") {
            "Wait through the expected delivery date, then offer support escalation."
        } else {
            "Confirm the order record before recommending a next action."
        };
        Ok(CallToolResult::success(vec![McpContent::text(policy)]).into())
    }
}

fn local_policy_server() -> McpTransport {
    McpTransport::from_fn(|| async {
        let (client, server) = tokio::io::duplex(1 << 16);
        tokio::spawn(async move {
            if let Ok(running) = ShippingPolicyServer.serve(server).await {
                let _ = running.waiting().await;
            }
        });
        Ok::<_, BoxError>(client)
    })
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let client = McpClient::new(McpClientConfig {
        transport: Some(local_policy_server()),
        options: McpClientOptions {
            application_name: Some("strands-support-workshop".to_owned()),
            prefix: Some("support".to_owned()),
            tool_filters: Some(McpToolFilters {
                allowed: Some(vec!["shipping_policy".into()]),
                ..McpToolFilters::default()
            }),
            ..McpClientOptions::default()
        },
        ..McpClientConfig::default()
    })?;
    let model = MockModel::from_turns([
        MockTurn::content([ContentBlock::from(ToolUseBlock::new(
            "support_shipping_policy",
            "policy-1",
            json!({"status": "in transit"}),
        ))]),
        MockTurn::text("Wait through the expected delivery date, then offer support escalation."),
    ]);
    let mut agent = Agent::builder()
        .model(model)
        .tools([client.clone()])
        .printer(false)
        .build()?;
    let result = agent
        .invoke("Use the connected shipping policy for an order that is in transit.")
        .await?;
    println!("{result}");
    println!("The agent discovered and called support_shipping_policy over MCP.");

    agent.shutdown().await?;
    client.disconnect().await
}
```

## Run and verify

```bash
cargo run --features mcp --example connect_mcp
```

Start or select the lesson’s MCP server, request the late-delivery policy for ORD-123, and inspect the discovered tool metadata. Confirm the agent cannot see tools outside the configured filter or unrelated Harness built-ins.

**Checkpoint:** The application discovers an allowlisted MCP tool and can use it during the support workflow.

**Take it further:** Add a second policy tool and expose it through the same allowlist.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/connect_mcp.rs)
