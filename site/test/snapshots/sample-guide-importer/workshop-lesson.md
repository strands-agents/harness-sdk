import AutoSyncTabs from '@components/AutoSyncTabs.astro'
import { TabItem } from '@astrojs/starlight/components'

Riley has asked the support team where order ORD-123 is. Start with one agent response.

**In this lesson**

- Create an agent with a focused system prompt.
- Send one support request through the agent loop.

## Choose your agent assembly

Harness is the recommended default. The lesson inputs stay the same; switch tabs to compare only the assembly layer.

<AutoSyncTabs syncKey="workshop-agent-implementation">
  <TabItem label="Harness (recommended)">
    [View src/assembly.rs on GitHub](https://github.com/strands-agents/samples/blob/<source-commit>/rust/01-learn/01-agent-fundamentals/src/assembly.rs#L2-L2)

    ```rust
    create_harness(options).await
    ```
  </TabItem>
  <TabItem label="Harness SDK (direct)">
    [View src/assembly.rs on GitHub](https://github.com/strands-agents/samples/blob/<source-commit>/rust/01-learn/01-agent-fundamentals/src/assembly.rs#L6-L6)

    ```rust
    Agent::new(config)
    ```
  </TabItem>
</AutoSyncTabs>

## Build it

The model provider handles the model request while the system prompt defines the support role.

**Shared lesson code**

```rust
// first-agent
fn main() { println!("rust lesson"); }
```

## Run and verify

<AutoSyncTabs syncKey="workshop-agent-implementation">
  <TabItem label="Harness (recommended)">
    ```bash
    cargo run --features bedrock --example first_agent
    ```
  </TabItem>
  <TabItem label="Harness SDK (direct)">
    ```bash
    STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example first_agent
    ```
  </TabItem>
</AutoSyncTabs>

Run the lesson with the Riley support request and inspect the model response.

**Checkpoint:** The agent responds to one support request.

**Take it further:** Change the customer name while keeping the order request the same.
