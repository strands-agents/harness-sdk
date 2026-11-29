Riley has asked the support team where order ORD-123 is. Start with one agent response.

**In this lesson**

- Create an agent with a focused system prompt.
- Send one support request through the agent loop.

## Build it

The model provider handles the model request while the system prompt defines the support role.

```rust
// first-agent
fn main() { println!("rust lesson"); }
```

## Run and verify

```bash
cargo run --features bedrock --example first_agent
```

Run the lesson with the Riley support request and inspect the model response.

**Checkpoint:** The agent responds to one support request.

**Take it further:** Change the customer name while keeping the order request the same.
