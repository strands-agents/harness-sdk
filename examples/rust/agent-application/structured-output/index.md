Riley now receives a grounded answer, but the rest of the support application cannot reliably route or display free-form prose. Turn the result into a contract that application code can validate and consume.

**In this lesson**

-   Schema-constrained model output
-   Typed deserialization
-   Stable application contracts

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

Define the support-triage fields the application needs, pass that schema with the request, and read the validated value from the agent result. The tool still supplies the facts; structured output makes the final handoff predictable across model wording changes.

**Shared lesson code**

```rust
use strands::InvokeOptions;
use strands_rust_agent_application::assembly::{WorkshopAgentOptions, create_workshop_agent};
use strands_rust_agent_application::{LookupOrder, MODEL_HELP, SYSTEM_PROMPT, TriageSummary};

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

    let summary: TriageSummary = agent
        .invoke_with(
            "Use the order tool, then return a concise support triage record \
             for Riley and order ORD-123.",
            InvokeOptions::default().structured_output_schema::<TriageSummary>(),
        )
        .await?
        .structured_output()?;

    println!("{}", serde_json::to_string_pretty(&summary)?);
    agent.shutdown().await
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
cargo run --features bedrock --example structured_output
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example structured_output
```
(( /tab "Harness SDK (direct)" ))

Run the lesson and inspect the customer, normalized order ID, status, and next action fields. Compare the typed object with the prose from the previous lesson and identify which values a UI could render directly.

**Checkpoint:** The response validates as a typed support-triage record.

**Take it further:** Add an expected-delivery field to the output contract and update the prompt so the validated record carries the complete order status.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/structured_output.rs)
