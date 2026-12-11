Riley’s status card exists only in terminal JSON. Put a small HTTP boundary around the agent and connect the shared browser client so the support journey becomes an application someone can actually use.

**In this lesson**

-   Chat API request and response contracts
-   Per-chat in-memory state
-   Browser rendering for typed components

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

Serve the static client and accept `POST /api/chat` requests containing a chat ID and message. Route each request to its conversation, return the validated text-and-UI payload, and let the browser render only the known component types.

**Shared lesson code**

```rust
use strands_rust_agent_application::MODEL_HELP;
use strands_rust_agent_application::application::serve_support_app;

#[tokio::main]
async fn main() {
    if let Err(error) = serve_support_app(false).await {
        eprintln!("error: {error}\n\n{MODEL_HELP}");
        std::process::exit(1);
    }
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
cargo run --features bedrock --example serve_chat_api
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example serve_chat_api
```
(( /tab "Harness SDK (direct)" ))

Start the server, open the loopback URL, and ask where ORD-123 is. Trace the request from the browser to the agent and back to the rendered status card.

**Checkpoint:** The local browser client can send a message and, in a typical model turn, render the returned support status.

**Take it further:** Open a second browser profile or private window and confirm its chat ID receives independent in-memory conversation state.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/serve_chat_api.rs)
