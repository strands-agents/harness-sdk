Riley opens the support chat because order ORD-123 has not arrived. Before the application can inspect an order, it needs an assistant with a clear role, a safe boundary, and a useful first response.

**In this lesson**

-   Harness-first agent assembly and direct SDK construction
-   Portable model provider configuration
-   System prompts as behavioral boundaries
-   One-turn invocation and result handling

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

Build the smallest complete support agent with Strands Harness. The shared factory selects a provider from MODEL\_PROVIDER, MODEL\_ID, and MODEL\_BASE\_URL and disables unrelated built-in tools. Set STRANDS\_IMPLEMENTATION=sdk to assemble the same inputs directly with the Strands Harness SDK. Both paths forbid invented order status and keep presentation under application control.

**Shared lesson code**

```rust
use strands_rust_agent_application::assembly::{WorkshopAgentOptions, create_workshop_agent};
use strands_rust_agent_application::{MODEL_HELP, SYSTEM_PROMPT};

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}\n\n{MODEL_HELP}");
        std::process::exit(1);
    }
}

async fn run() -> strands::Result<()> {
    let mut agent = create_workshop_agent(WorkshopAgentOptions::new(SYSTEM_PROMPT)).await?;

    let result = agent
        .invoke("Riley says order ORD-123 is late. Ask one useful triage question.")
        .await?;
    println!("{result}");

    agent.shutdown().await
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
cargo run --features bedrock --example first_agent
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example first_agent
```
(( /tab "Harness SDK (direct)" ))

Run both paths for ORD-123. Compare assembly code rather than model wording, and confirm neither claims a status before a trusted data source exists.

**Checkpoint:** Inspect a response shaped by the configured support role without a claimed order status.

**Take it further:** Switch to another configured provider without changing the prompt or support contract, then tighten the system prompt so the assistant asks for an order ID when one is missing.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/first_agent.rs)
