Snapshots capture agent state at a point in time so you can save and restore it later. You choose which fields to include, either by picking a preset (a preconfigured set of fields) or by specifying fields directly, and you can further refine with includes and excludes. Snapshots are plain JSON-serializable objects, so persistence is up to you. For automatic persistence across restarts, [session management](/docs/user-guide/sdk/agents/session-management/index.md) stores and restores snapshots for you.

## Basic Usage

### Taking a Snapshot

Use the `"session"``"session"``SnapshotPreset::Session` preset to capture the most common fields:

(( tab "Python" ))
```python
from strands import Agent

agent = Agent(system_prompt="You are a helpful assistant")
agent("Hello!")
agent.state.set("user_id", "user-123")

# Capture a snapshot with the session preset
snapshot = agent.take_snapshot(preset="session")

print(snapshot.schema_version)  # "1.0"
print(snapshot.created_at)      # ISO 8601 timestamp
print(snapshot.data.keys())     # messages, state, conversation_manager_state, interrupt_state, model_state
```

The `"session"` preset captures `messages`, `state`, `conversation_manager_state`, `interrupt_state`, and `model_state`. It does not include `system_prompt` by default. See [Field Selection](#field-selection) to customize which fields are captured.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({ systemPrompt: 'You are a helpful assistant' })
await agent.invoke('Hello!')
agent.appState.set('user_id', 'user-123')

// Capture a snapshot with the session preset
const snapshot = agent.takeSnapshot({ preset: 'session' })

console.log(snapshot.schemaVersion) // "1.0"
console.log(snapshot.createdAt) // ISO 8601 timestamp
console.log(Object.keys(snapshot.data)) // messages, state, systemPrompt, modelState, interrupts
```

The `"session"` preset captures `messages`, `state`, `systemPrompt`, `modelState`, and `interrupts`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The Rust examples on this page use `serde_json` directly:

```bash
cargo add serde_json
```

```rust
use strands::{Agent, TakeSnapshotOptions};

async fn run() -> strands::Result<()> {
    let mut agent = Agent::builder().system_prompt("You are a helpful assistant").build()?;
    agent.invoke("Hello!").await?;
    agent.app_state().set("user_id", "user-123")?;

    let snapshot = agent.take_snapshot(TakeSnapshotOptions::session())?;
    println!("{}", snapshot.schema_version);
    println!("{}", snapshot.created_at);
    println!("{:?}", snapshot.data.keys());
    Ok(())
}
```

The `Session` preset captures `messages`, `state`, `systemPrompt`, `modelState`, and `interrupts`.
(( /tab "Rust" ))

### Restoring a Snapshot

Load a snapshot to restore the agent to a previous state:

(( tab "Python" ))
```python
from strands import Agent

agent = Agent(system_prompt="You are a helpful assistant")
agent("Hello!")

# Take a snapshot
snapshot = agent.take_snapshot(preset="session")

# Continue the conversation
agent("Tell me a joke")
agent("Tell me another one")

# Restore to the earlier state
agent.load_snapshot(snapshot)

# The agent is back to the state after "Hello!"
print(len(agent.messages))  # Only the messages from before the jokes
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({ systemPrompt: 'You are a helpful assistant' })
await agent.invoke('Hello!')

// Take a snapshot
const snapshot = agent.takeSnapshot({ preset: 'session' })

// Continue the conversation
await agent.invoke('Tell me a joke')
await agent.invoke('Tell me another one')

// Restore to the earlier state
agent.loadSnapshot(snapshot)

// The agent is back to the state after "Hello!"
console.log(agent.messages.length) // Only the messages from before the jokes
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{Agent, TakeSnapshotOptions};

async fn restore() -> strands::Result<()> {
    let mut agent = Agent::builder().system_prompt("You are a helpful assistant").build()?;
    agent.invoke("Hello!").await?;
    let snapshot = agent.take_snapshot(TakeSnapshotOptions::session())?;

    agent.invoke("Tell me a joke").await?;
    agent.invoke("Tell me another one").await?;
    agent.load_snapshot(&snapshot)?;

    println!("{}", agent.messages().len());
    Ok(())
}
```
(( /tab "Rust" ))

Restoring only touches fields present in the snapshot. If you left a field out when you took the snapshot, the agent keeps its current value for that field.

(( tab "Python" ))
Snapshots are restored verbatim

A snapshot’s `messages` are loaded into the agent as-is, including any tool-call content they carry. Load snapshots only from a source you control. A snapshot influenced by an untrusted party is untrusted input: its content reaches the model, and a trailing tool-call block runs a tool directly on the next invocation. See [Trusted Message History](/docs/user-guide/sdk/safety-security/trusted-message-history/index.md).
(( /tab "Python" ))

(( tab "TypeScript" ))
Snapshots are restored verbatim

A snapshot’s `messages` are loaded into the agent as-is. Load snapshots only from a source you control. A snapshot influenced by an untrusted party is untrusted input: its content reaches the model and can include forged tool results or injected instructions. See [Trusted Message History](/docs/user-guide/sdk/safety-security/trusted-message-history/index.md).
(( /tab "TypeScript" ))

(( tab "Rust" ))
Snapshots are restored verbatim

A snapshot’s `messages` are loaded into the agent as-is. Load snapshots only from a source you control. A snapshot influenced by an untrusted party is untrusted input: its content reaches the model and can include forged tool results or injected instructions. See [Trusted Message History](/docs/user-guide/sdk/safety-security/trusted-message-history/index.md).
(( /tab "Rust" ))

## Field Selection

Select fields through presets, includes, and excludes. The resolution order is **preset → include → exclude**: start with the fields defined by the preset, add any fields listed in `include`, then remove any fields listed in `exclude`.

(( tab "Python" ))
| Field | Description |
| --- | --- |
| `messages` | Conversation history |
| `state` | Agent key-value state |
| `conversation_manager_state` | Conversation manager internal state |
| `interrupt_state` | Human-in-the-loop interrupt state |
| `system_prompt` | System prompt content |
| `model_state` | Model provider state (e.g. response IDs for stateful models) |
(( /tab "Python" ))

(( tab "TypeScript" ))
| Field | Description |
| --- | --- |
| `messages` | Conversation history |
| `state` | Agent key-value state (appState) |
| `systemPrompt` | System prompt content |
| `modelState` | Model provider state (e.g. response IDs for stateful models) |
| `interrupts` | Human-in-the-loop interrupt state |
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Field | Description |
| --- | --- |
| `Messages` | Conversation history |
| `State` | Agent application state |
| `SystemPrompt` | System prompt content |
| `ModelState` | Model provider state |
| `Interrupts` | Human-in-the-loop interrupt state |
(( /tab "Rust" ))

Note

The `"session"` preset is currently the only available preset. In TypeScript and Rust it includes the same fields that the [Session Manager](/docs/user-guide/sdk/agents/session-management/index.md) persists by default. In Python the Session Manager also persists `system_prompt`, which the preset leaves out.

Use `include` to select specific fields without a preset, or to add fields on top of a preset. Use `exclude` to remove fields from a preset:

(( tab "Python" ))
```python
# Capture only messages and state (no preset)
snapshot = agent.take_snapshot(include=["messages", "state"])

# Session preset plus system_prompt
snapshot = agent.take_snapshot(preset="session", include=["system_prompt"])

# Session preset minus interrupt_state
snapshot = agent.take_snapshot(preset="session", exclude=["interrupt_state"])
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

// Capture only messages and state (no preset)
const messagesOnly = agent.takeSnapshot({ include: ['messages', 'state'] })

// Session preset minus systemPrompt
const noPrompt = agent.takeSnapshot({ preset: 'session', exclude: ['systemPrompt'] })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{Agent, SnapshotField, SnapshotPreset, TakeSnapshotOptions};

fn snapshots(agent: &Agent) -> strands::Result<()> {
    let selected = agent.take_snapshot(TakeSnapshotOptions {
        include: vec![SnapshotField::Messages, SnapshotField::State],
        ..TakeSnapshotOptions::default()
    })?;
    let with_prompt = agent.take_snapshot(TakeSnapshotOptions {
        preset: Some(SnapshotPreset::Session),
        include: vec![SnapshotField::SystemPrompt],
        ..TakeSnapshotOptions::default()
    })?;
    let without_interrupts = agent.take_snapshot(TakeSnapshotOptions {
        preset: Some(SnapshotPreset::Session),
        exclude: vec![SnapshotField::Interrupts],
        ..TakeSnapshotOptions::default()
    })?;
    let _ = (selected, with_prompt, without_interrupts);
    Ok(())
}
```
(( /tab "Rust" ))

## Application Data

Snapshots carry an `app_data``appData``app_data` field for storing application-owned data alongside the agent state. Strands passes this data through verbatim, without reading or modifying it.

This is useful for attaching metadata like a display name for the snapshot, the current step in a workflow, user preferences, or any other context your application needs to associate with a particular point in time.

(( tab "Python" ))
```python
snapshot = agent.take_snapshot(
    preset="session",
    app_data={
        "snapshot_label": "After onboarding",
        "workflow_step": 3,
        "user_display_name": "Alice",
    },
)

# Access app data later
print(snapshot.app_data["snapshot_label"])     # "After onboarding"
print(snapshot.app_data["user_display_name"])  # "Alice"
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const snapshot = agent.takeSnapshot({
  preset: 'session',
  appData: {
    snapshotLabel: 'After onboarding',
    workflowStep: 3,
    userDisplayName: 'Alice',
  },
})

// Access app data later
console.log(snapshot.appData.snapshotLabel) // "After onboarding"
console.log(snapshot.appData.userDisplayName) // "Alice"
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{Agent, JsonObject, TakeSnapshotOptions};

fn snapshot(agent: &Agent) -> strands::Result<()> {
    let app_data: JsonObject = serde_json::from_value(serde_json::json!({
        "snapshot_label": "After onboarding",
        "workflow_step": 3,
        "user_display_name": "Alice"
    }))?;
    let snapshot = agent.take_snapshot(TakeSnapshotOptions {
        app_data: Some(app_data),
        ..TakeSnapshotOptions::session()
    })?;

    println!("{}", snapshot.app_data["snapshot_label"]);
    println!("{}", snapshot.app_data["user_display_name"]);
    Ok(())
}
```
(( /tab "Rust" ))

## Serialization

Snapshots are JSON-serializable, making them easy to persist to any storage backend.

(( tab "Python" ))
```python
import json
from strands import Agent, Snapshot

agent = Agent()
agent("Hello!")

# Take a snapshot
snapshot = agent.take_snapshot(preset="session")

# Serialize to JSON
json_str = json.dumps(snapshot.to_dict())

# Store to file, database, S3, etc.
with open("snapshot.json", "w") as f:
    f.write(json_str)

# Later, restore from JSON
with open("snapshot.json", "r") as f:
    data = json.loads(f.read())

restored_snapshot = Snapshot.from_dict(data)

# Load into a new agent
new_agent = Agent()
new_agent.load_snapshot(restored_snapshot)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, type Snapshot } from '@strands-agents/sdk'

const agent = new Agent()
await agent.invoke('Hello!')

// Take a snapshot
const snapshot = agent.takeSnapshot({ preset: 'session' })

// Serialize to JSON string
const jsonString = JSON.stringify(snapshot)

// Store to file, database, S3, etc.
// ...

// Later, restore from JSON
const parsed: Snapshot = JSON.parse(jsonString)

// Load into a new agent
const newAgent = new Agent()
newAgent.loadSnapshot(parsed)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{Agent, Snapshot, TakeSnapshotOptions};

fn save(agent: &Agent) -> strands::Result<()> {
    let snapshot = agent.take_snapshot(TakeSnapshotOptions::session())?;
    let json = serde_json::to_string_pretty(&snapshot)?;
    std::fs::write("snapshot.json", json)?;

    let json = std::fs::read_to_string("snapshot.json")?;
    let restored: Snapshot = serde_json::from_str(&json)?;
    let mut new_agent = Agent::builder().build()?;
    new_agent.load_snapshot(&restored)?;
    Ok(())
}
```
(( /tab "Rust" ))

## Use Cases

### Checkpointing

Save agent state at key points in a workflow so you can resume from the last checkpoint if something goes wrong:

(( tab "Python" ))
```python
from strands import Agent

agent = Agent(system_prompt="You are a research assistant")

# Step 1: Gather information
agent("Research the latest trends in AI agents")
checkpoint_1 = agent.take_snapshot(preset="session")

# Step 2: Analyze (might fail or produce poor results)
agent("Analyze the key themes and summarize")
checkpoint_2 = agent.take_snapshot(preset="session")

# If step 2 didn't go well, roll back to checkpoint 1
agent.load_snapshot(checkpoint_1)
agent("Focus specifically on multi-agent systems and summarize")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({ systemPrompt: 'You are a research assistant' })

// Step 1: Gather information
await agent.invoke('Research the latest trends in AI agents')
const checkpoint1 = agent.takeSnapshot({ preset: 'session' })

// Step 2: Analyze (might fail or produce poor results)
await agent.invoke('Analyze the key themes and summarize')
const checkpoint2 = agent.takeSnapshot({ preset: 'session' })

// If step 2 didn't go well, roll back to checkpoint 1
agent.loadSnapshot(checkpoint1)
await agent.invoke('Focus specifically on multi-agent systems and summarize')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{Agent, TakeSnapshotOptions};

async fn run() -> strands::Result<()> {
    let mut agent = Agent::builder().system_prompt("You are a research assistant").build()?;
    agent.invoke("Research the latest trends in AI agents").await?;
    let checkpoint = agent.take_snapshot(TakeSnapshotOptions::session())?;

    agent.invoke("Analyze the key themes and summarize").await?;
    agent.load_snapshot(&checkpoint)?;
    agent
        .invoke("Focus specifically on multi-agent systems and summarize")
        .await?;
    Ok(())
}
```
(( /tab "Rust" ))

### Branching Conversations

Create multiple conversation branches from the same starting point:

(( tab "Python" ))
```python
from strands import Agent

agent = Agent(system_prompt="You are a creative writer")
agent("Write the opening paragraph of a mystery novel")

# Save the branch point
branch_point = agent.take_snapshot(preset="session")

# Branch A: formal tone
agent("Continue in a formal, academic tone")
formal_snapshot = agent.take_snapshot(preset="session")

# Branch B: go back and try casual tone
agent.load_snapshot(branch_point)
agent("Continue in a casual, conversational tone")
casual_snapshot = agent.take_snapshot(preset="session")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({ systemPrompt: 'You are a creative writer' })
await agent.invoke('Write the opening paragraph of a mystery novel')

// Save the branch point
const branchPoint = agent.takeSnapshot({ preset: 'session' })

// Branch A: formal tone
await agent.invoke('Continue in a formal, academic tone')
const formalSnapshot = agent.takeSnapshot({ preset: 'session' })

// Branch B: go back and try casual tone
agent.loadSnapshot(branchPoint)
await agent.invoke('Continue in a casual, conversational tone')
const casualSnapshot = agent.takeSnapshot({ preset: 'session' })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{Agent, TakeSnapshotOptions};

async fn run() -> strands::Result<()> {
    let mut agent = Agent::builder().system_prompt("You are a creative writer").build()?;
    agent.invoke("Write the opening paragraph of a mystery novel").await?;
    let branch_point = agent.take_snapshot(TakeSnapshotOptions::session())?;

    agent.invoke("Continue in a formal, academic tone").await?;
    let formal = agent.take_snapshot(TakeSnapshotOptions::session())?;

    agent.load_snapshot(&branch_point)?;
    agent.invoke("Continue in a casual, conversational tone").await?;
    let casual = agent.take_snapshot(TakeSnapshotOptions::session())?;
    let _ = (formal, casual);
    Ok(())
}
```
(( /tab "Rust" ))

## Relationship to Session Management

[Session management](/docs/user-guide/sdk/agents/session-management/index.md) handles persistence automatically: it saves and restores state at the right lifecycle points without you writing any persistence code. The snapshot-based `SnapshotSessionManager``SessionManager``SessionManager` persists these same snapshots to a [Storage](/docs/user-guide/sdk/storage/index.md) backend and supports time-travel restore from immutable checkpoints. Snapshots give you manual control: you decide when to capture state, what to include, and where to store it. Use session management for hands-off persistence, and snapshots when you need precise control over save points.

## See Also

-   [State Management](/docs/user-guide/sdk/agents/state/index.md): conversation history, agent state, and request state
-   [Session Management](/docs/user-guide/sdk/agents/session-management/index.md): automatic persistence with file or S3 storage
-   [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md): managing conversation history and the context window

## Implementation

### Python

- [harness-sdk/strands-py/src/strands/types/_snapshot.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/types/_snapshot.py)

### TypeScript

- [harness-sdk/strands-ts/src/agent/snapshot.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/agent/snapshot.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/agent/snapshot.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/agent/snapshot.rs)
- [harness-sdk/strands-rs/strands/src/types/snapshot.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/types/snapshot.rs)
