Approval protects one sensitive operation, but the service still needs a consistent rule for which role may read an order or create a support case. Enforce that rule before tool calling crosses the application boundary.

**In this lesson**

-   Role and tool context
-   Tool allowlists
-   Deny-by-default policy

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Evaluate the current role and requested tool through one deterministic policy function. Allow order lookup for read-only roles, reserve case creation for the support role, and deny every unknown tool before business logic runs. Carry authenticated actor context into the tool boundary, including before optional Shell or Box execution.

```rust
use strands::hooks::BeforeToolCallEvent;
use strands::testing::{MockModel, MockTurn};
use strands::{
    Agent, ContentBlock, InterventionAction, InterventionHandler, InterventionResult, ToolUseBlock,
};
use strands_rust_agent_application::CreateSupportCase;
use strands_rust_agent_application::production::{SupportRole, tool_allowed};

struct ToolAuthorization {
    role: SupportRole,
}

#[strands::async_trait]
impl InterventionHandler for ToolAuthorization {
    fn name(&self) -> &str {
        "tool-authorization"
    }

    async fn before_tool_call(
        &self,
        event: &mut BeforeToolCallEvent,
    ) -> InterventionResult<BeforeToolCallEvent> {
        if tool_allowed(self.role, &event.tool_use().name) {
            Ok(InterventionAction::proceed())
        } else {
            Ok(InterventionAction::deny(format!(
                "{:?} is not authorized to call {}",
                self.role,
                event.tool_use().name
            )))
        }
    }
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = MockModel::from_turns([
        MockTurn::content([ContentBlock::from(ToolUseBlock::new(
            "create_support_case",
            "tool-use-1",
            serde_json::json!({
                "order_id": "ORD-123",
                "reason": "The package has not moved."
            }),
        ))]),
        MockTurn::text("The viewer role cannot open a support case."),
    ]);
    let mut agent = Agent::builder()
        .model(model)
        .tools([CreateSupportCase])
        .intervention(ToolAuthorization {
            role: SupportRole::Viewer,
        })
        .printer(false)
        .build()?;

    let result = agent.invoke("Open a support case for ORD-123.").await?;
    println!("{result}");
    println!("Authorization is enforced before the tool runs, not only in the prompt.");

    agent.shutdown().await
}
```

## Run and verify

```bash
cargo run --example authorize_tools
```

Run the viewer and support-role paths. Confirm the viewer can look up ORD-123 but cannot create a case, while the support role can perform both operations.

**Checkpoint:** Each actor receives the minimum tool access required for the support task.

**Take it further:** Add tenant context and audit every denied tool call.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/authorize_tools.rs)
