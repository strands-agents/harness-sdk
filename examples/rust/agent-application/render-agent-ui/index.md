The application now knows what it can render, but the agent still returns only text. Let it choose a status card and the next useful control while keeping every component inside the validated catalog.

**In this lesson**

-   Stateful render tools
-   Validated agent-generated UI
-   Text and component response contracts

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

Register a `render_ui` tool that accepts only the typed component list, collects components for the current turn, and returns them beside a short text reply. The prompt asks the agent to show the order status and offer the two-step support escalation flow without duplicating every field in prose.

**Shared lesson code**

```rust
use strands_rust_agent_application::MODEL_HELP;
use strands_rust_agent_application::application::SupportChat;

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}\n\n{MODEL_HELP}");
        std::process::exit(1);
    }
}

async fn run() -> strands::Result<()> {
    let mut chat = SupportChat::new(None, None).await?;
    let reply = chat
        .send("Show Riley the latest status for order ORD-123 and the next step.")
        .await?;
    println!("{}", serde_json::to_string_pretty(&reply)?);
    chat.shutdown().await
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
cargo run --features bedrock --example render_agent_ui
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example render_agent_ui
```
(( /tab "Harness SDK (direct)" ))

Request the latest status for ORD-123 and inspect the `{ "text": ..., "ui": [...] }` result. Confirm that the status component contains the deterministic fixture and that the text remains brief.

**Checkpoint:** In a typical run, the order-status request returns brief reply text and validated UI components for ORD-123.

**Take it further:** Ask the agent to offer support escalation after the status card and verify every returned action is one the application recognizes.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/render_agent_ui.rs)
