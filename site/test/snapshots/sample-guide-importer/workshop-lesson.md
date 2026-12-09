Riley has asked the support team where order ORD-123 is. Start with one agent response.

**In this lesson**

- Create an agent with a focused system prompt.
- Send one support request through the agent loop.

## Strands Harness and Harness SDK

**Harness (recommended):** Harness assembles the agent from the lesson's model, prompt, tools, and safe workshop defaults.

**Strands SDK (direct):** Using the Strands SDK directly assembles the same lesson inputs without the Harness convenience layer. The shared factory in the complete sample contains provider-specific constructor details.

**Shared:** Prompts, tools, schemas, and application contracts are shared by both paths.

## Build it

The model provider handles the model request while the system prompt defines the support role.

```rust
// first-agent
fn main() { println!("rust lesson"); }
```

## Run and verify

**Harness (default)**

```bash
cargo run --features bedrock --example first_agent
```

**Strands SDK (direct)**

```bash
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example first_agent
```

Run the lesson with the Riley support request and inspect the model response.

**Checkpoint:** The agent responds to one support request.

**Take it further:** Change the customer name while keeping the order request the same.
