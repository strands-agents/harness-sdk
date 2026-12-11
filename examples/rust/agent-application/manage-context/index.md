A long-running support conversation can outgrow the model’s useful context window. Keep recent turns and the support facts Riley still needs without sending the entire transcript on every request.

**In this lesson**

-   Current automatic context management
-   Explicit context strategies
-   Preserved support facts

## Choose your agent assembly

Harness is the recommended default. The lesson inputs stay the same; switch tabs to compare only the assembly layer.

(( tab "Harness (recommended)" ))
[View src/assembly.rs on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/src/assembly.rs#L406-L428)

```rust
let model = match model {
    Some(model) => model,
    None => settings
        .as_ref()
        .expect("settings exist when no model override is provided")
        .harness_model()?,
};
let harness_options = HarnessAgentOptions {
    model: Some(model),
    instructions: Some(instructions),
    tools,
    builtin_tools: Some(BuiltinToolsOption::List(Vec::new())),
    background_tasks: Some(false.into()),
    context_manager: Some(context_manager),
    session: Some(SessionOption::Off),
    skills: Some(SkillsOption::Off),
    memory: Some(MemoryOption::Off),
    builtin_plugins: Some(Vec::new()),
    printer: Some(false),
    session_manager,
    ..Default::default()
};
let agent = create_harness(harness_options).await?;
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
[View src/assembly.rs on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/src/assembly.rs#L434-L449)

```rust
let model = match model {
    Some(model) => model,
    None => settings
        .as_ref()
        .expect("settings exist when no model override is provided")
        .sdk_model()?,
};
let agent = Agent::new(AgentConfig {
    model: Some(model),
    system_prompt: Some(instructions.into()),
    tools,
    context_manager: Some(context_manager),
    printer: Some(false),
    session_manager,
    ..Default::default()
})?;
```
(( /tab "Harness SDK (direct)" ))

## Build it

Configure the current automatic context-management strategy, add enough history to trigger it, and inspect the context measurements. Harness configures the default strategy; the direct SDK path passes the same strategy to the agent. Keep durable order facts in tools, memory, or Stash instead of assuming every old turn will remain.

**Shared lesson code**

```rust
use strands::context_manager::ContextManagerStrategy;
use strands::testing::{MockModel, MockTurn};
use strands::{ContentBlock, ToolError, ToolUseBlock, tool};
use strands_rust_agent_application::assembly::{WorkshopAgentOptions, create_workshop_agent};

#[tool(description = "Load a deliberately large support-history export.")]
async fn load_support_history() -> Result<String, ToolError> {
    Ok("support-event: ORD-123 remained in transit\n".repeat(2_000))
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = MockModel::from_turns([
        MockTurn::content([ContentBlock::from(ToolUseBlock::new(
            "load_support_history",
            "history-1",
            serde_json::json!({}),
        ))]),
        MockTurn::text("The history was loaded without keeping the full export in the prompt."),
    ]);
    let mut agent = create_workshop_agent(
        WorkshopAgentOptions::new(
            "Summarize support history without keeping oversized tool results in active context.",
        )
        .model(model)
        .tools([LoadSupportHistory])
        .context_manager(ContextManagerStrategy::Auto),
    )
    .await?;

    let result = agent
        .invoke("Load the support history and summarize what happened to ORD-123.")
        .await?;
    let history = serde_json::to_string(&agent.messages())?;

    println!("{result}");
    println!(
        "history_messages={} context_size={:?} projected_context_size={:?} truncated={}",
        agent.messages().len(),
        result.context_size(),
        result.projected_context_size(),
        history.contains("[Truncated:")
    );
    assert!(
        history.contains("[Truncated:"),
        "the auto strategy should offload the oversized tool result"
    );
    println!("The auto strategy replaced the oversized tool result with a retrievable preview.");

    agent.shutdown().await
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
cargo run --features live-model --example manage_context
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features live-model --example manage_context
```
(( /tab "Harness SDK (direct)" ))

Run the context lesson in each language and compare total conversation activity with the managed context. Rust uses a deterministic model; Python and TypeScript seed the same oversized valid tool result before invoking the configured model. Verify both Harness and SDK paths preserve a valid user-assistant-tool sequence.

**Checkpoint:** The active context uses a bounded management strategy while durable support facts remain outside transient history.

**Take it further:** Replace automatic management with an explicit strategy and preserve the current order and unresolved escalation outside transient history.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/manage_context.rs)
