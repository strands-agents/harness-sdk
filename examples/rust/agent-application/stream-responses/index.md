The support result is trustworthy and typed, but Riley still sees nothing until the entire turn finishes. Stream the response so the application can acknowledge progress while tools and model output arrive.

**In this lesson**

-   Asynchronous agent streams
-   Incremental text events
-   Final-result lifecycle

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

Invoke the same grounded support turn through the streaming API and consume events as they arrive. Print text deltas immediately while allowing tool activity and the final agent result to complete through the same stream lifecycle.

**Shared lesson code**

```rust
use std::io::Write;

use futures::StreamExt;
use strands::AgentStreamEvent;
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

    {
        let mut stream = agent
            .stream("Look up ORD-123 and update Riley with the delivery date and next action.");
        while let Some(event) = stream.next().await {
            match event? {
                AgentStreamEvent::ModelStreamUpdate(update) => {
                    if let Some(text) = update.text_delta() {
                        print!("{text}");
                        let _ = std::io::stdout().flush();
                    }
                }
                AgentStreamEvent::BeforeToolCall(call) => {
                    println!("\n[calling {}]", call.tool_use.name);
                }
                AgentStreamEvent::AgentResult(result) => {
                    println!("\n[done: {}]", result.stop_reason());
                }
                _ => {}
            }
        }
    }

    agent.shutdown().await
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
cargo run --features bedrock --example stream_responses
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example stream_responses
```
(( /tab "Harness SDK (direct)" ))

Run the lesson in a terminal and watch the response appear incrementally. Compare the time to first visible text with the non-streaming lesson, without assuming the final wording will be identical.

**Checkpoint:** Text appears incrementally before the final agent result.

**Take it further:** Track whether each event contains text, tool activity, or the final result and print a small event label without changing the customer-facing response.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/stream_responses.rs)
