Riley can request escalation, but some support cases carry account or fulfillment impact that requires a person to approve the action. Add a resumable approval point before the sensitive tool runs.

**In this lesson**

-   Interrupts and resumable work
-   Approval payload validation
-   Deny-by-default behavior

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Pause before the support-case operation, return a compact approval request, and resume only after receiving a validated approve or deny decision. Treat missing, malformed, and expired decisions as denials. This focused lesson does not add an approval endpoint to the HTTP server; production integration must persist the interrupt and authenticate the reviewer who resumes it.

```rust
use strands::hooks::BeforeToolCallEvent;
use strands::interventions::Confirm;
use strands::testing::{MockModel, MockTurn};
use strands::{
    Agent, ContentBlock, InterruptResponse, InterventionHandler, InterventionResult, ToolUseBlock,
};
use strands_rust_agent_application::CreateSupportCase;

struct SupportCaseApproval;

#[strands::async_trait]
impl InterventionHandler for SupportCaseApproval {
    fn name(&self) -> &str {
        "support-case-approval"
    }

    async fn before_tool_call(
        &self,
        event: &mut BeforeToolCallEvent,
    ) -> InterventionResult<BeforeToolCallEvent> {
        if event.tool_use().name == "create_support_case" {
            return Ok(Confirm::new("Approve creation of a human support case?").into());
        }
        Ok(strands::InterventionAction::proceed())
    }
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let approved = std::env::var("APPROVE_SUPPORT_CASE").is_ok_and(|value| value == "1");
    let final_reply = if approved {
        "Support case CASE-123 is open."
    } else {
        "The support case was not created because approval was denied."
    };
    let model = MockModel::from_turns([
        MockTurn::content([ContentBlock::from(ToolUseBlock::new(
            "create_support_case",
            "tool-use-1",
            serde_json::json!({
                "order_id": "ORD-123",
                "reason": "The package has not moved."
            }),
        ))]),
        MockTurn::text(final_reply),
    ]);
    let mut agent = Agent::builder()
        .model(model)
        .tools([CreateSupportCase])
        .intervention(SupportCaseApproval)
        .printer(false)
        .build()?;

    let paused = agent.invoke("Open a support case for ORD-123.").await?;
    let approval = paused
        .interrupts()
        .first()
        .expect("the tool call pauses for approval");
    println!("paused: {}", approval.reason.as_ref().unwrap());
    println!(
        "resume decision: {}",
        if approved { "approved" } else { "denied" }
    );

    let result = agent
        .invoke(vec![InterruptResponse::new(approval.id.clone(), approved)])
        .await?;
    println!("{result}");

    agent.shutdown().await
}
```

## Run and verify

```bash
cargo run --example require_approval
```

Run the denied path, then provide an explicit approval and resume the same invocation. Confirm the tool runs only after the approval response is supplied.

**Checkpoint:** Sensitive support work runs only after an explicit, validated approval decision.

**Take it further:** Add an approval expiry and require the reviewer identity in the resume payload.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/require_approval.rs)
