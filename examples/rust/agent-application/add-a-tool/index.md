The assistant can talk to Riley, but conversation alone cannot answer the question that matters: where is ORD-123? Connect the model to a trusted lookup so facts come from application code rather than model memory.

**In this lesson**

-   Typed tool definitions
-   Tool calling and tool selection
-   Deterministic business data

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

Register the order-status tool with the agent and instruct it to use trusted data before discussing an order. The model decides when to call the tool, while the application normalizes the order ID and returns the stable status, expected delivery, and next action.

**Shared lesson code**

```rust
use strands_rust_agent_application::assembly::{WorkshopAgentOptions, create_workshop_agent};
use strands_rust_agent_application::{LookupOrder, MODEL_HELP, SYSTEM_PROMPT};

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}\n\n{MODEL_HELP}");
        std::process::exit(1);
    }
}

async fn run() -> strands::Result<()> {
    let mut agent =
        create_workshop_agent(WorkshopAgentOptions::new(SYSTEM_PROMPT).tools([LookupOrder]))
            .await?;

    let result = agent
        .invoke(
            "Look up ORD-123 and tell Riley the status, expected delivery, and exact next action.",
        )
        .await?;
    println!("{result}");

    agent.shutdown().await
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
cargo run --features bedrock --example add_a_tool
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example add_a_tool
```
(( /tab "Harness SDK (direct)" ))

Ask for ORD-123 and inspect the tool trace and response. In a typical run, the agent uses the order-status tool and reports the in-transit fixture with Friday delivery. Then try an unknown order and inspect the tool’s stable not-found result.

**Checkpoint:** In a typical run, the trace includes the order-status tool and the response reflects the known ORD-123 fixture.

**Take it further:** Add a second deterministic order fixture and verify the agent selects the correct record for each customer request.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/add_a_tool.rs)
