Keep an agent’s state and conversation history across restarts and requests. A session persists what the agent knows, so it can pick up where it left off even when your application restarts or runs across several machines.

## What a session contains

A session holds the stateful information agents and multi-agent systems need to function, including:

**Single Agent Sessions**:

-   Conversation history (messages)
-   Agent state (key-value storage)
-   Other stateful information (like [Conversation Manager](/docs/user-guide/sdk/agents/state/index.md#conversation-manager))

**Multi-Agent Sessions**:

-   Orchestrator state and configuration
-   Individual agent states and result within the orchestrator
-   Cross-agent shared state and context
-   Execution flow and node transition history

Built-in session persistence captures and restores this information automatically, so an agent continues a conversation where it left off.

Beyond the built-in options, [third-party session managers](#third-party-session-managers) provide additional storage and memory capabilities.

## Basic usage

### Single agent sessions

Create an agent with a session manager and use it:

(( tab "Python" ))
```python
from strands import Agent
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

# Create a snapshot session manager with a unique session ID
session_manager = SnapshotSessionManager(
    session_id="test-session",
    storage=LocalFileStorage("./sessions/"),
)

# Create an agent with the session manager
agent = Agent(session_manager=session_manager)

# Use the agent - all messages and state are automatically persisted
agent("Hello!")  # This conversation is persisted
```

`SnapshotSessionManager` is the recommended manager for new single-agent sessions. `FileSessionManager` and `S3SessionManager` remain supported as the [compatibility path](#storage-backends) for Graph, Swarm, and existing repository-format sessions.
(( /tab "Python" ))

(( tab "TypeScript" ))
`SessionManager` implements both [Plugin](/docs/user-guide/sdk/plugins/index.md) (for agents) and `MultiAgentPlugin` (for orchestrators). The `sessionManager` constructor field is a convenience shorthand: you can also pass it directly in the `plugins` array:

```typescript
const session = new SessionManager({
  sessionId: 'test-session',
  storage: new LocalFileStorage('./sessions/'),
})

const agent = new Agent({ sessionManager: session })

// Use the agent - all messages and state are automatically persisted
await agent.invoke('Hello!') // This conversation is persisted
```

```typescript
const session = new SessionManager({
  sessionId: 'test-session',
  storage: new LocalFileStorage('./sessions/'),
})

// Equivalent to passing via sessionManager field
const agent = new Agent({ plugins: [session] })
await agent.invoke('Hello!')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```bash
cargo add tokio --features macros,rt-multi-thread
```

Attach a [`SessionManager`](/docs/api/rust/reference/strands/session/struct.SessionManager.html) backed by [`LocalFileStorage`](/docs/api/rust/reference/strands/storage/struct.LocalFileStorage.html):

```rust
use std::sync::Arc;

use strands::storage::LocalFileStorage;
use strands::{Agent, SessionManager};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let storage = Arc::new(LocalFileStorage::new("./sessions"));
    let session = SessionManager::builder()
        .session_id("support-chat")
        .storage(storage)
        .build()?;
    let mut agent = Agent::builder()
        .session_manager(session)
        .printer(false)
        .build()?;

    agent.invoke("Remember that my order number is 4815.").await?;
    agent.shutdown().await
}
```
(( /tab "Rust" ))

Strands persists the conversation and its state to the underlying storage backend.

### Multi-agent sessions

Multi-agent systems (Graph/Swarm) can also use session management to persist their state.

(( tab "Python" ))
Caution

Only the orchestrator should have a session manager. Agents inside a graph or swarm must not have their own session manager. Adding one to a Graph or Swarm raises a `ValueError`.

Pass an explicit storage backend to [`SnapshotSessionManager`](/docs/api/python/strands.session.snapshot_session_manager):

```python
from strands import Agent
from strands.multiagent import GraphBuilder
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

researcher = Agent(name="researcher")
writer = Agent(name="writer")

session_manager = SnapshotSessionManager(
    session_id="multi-agent-session",
    storage=LocalFileStorage("./sessions/"),
    multi_agent_save_latest_on="node",
)

builder = GraphBuilder()
builder.add_node(researcher, "researcher")
builder.add_node(writer, "writer")
builder.add_edge("researcher", "writer")
builder.set_session_manager(session_manager)
graph = builder.build()

result = graph("Research and write about AI")
```

The default `"node"` strategy saves after every node and when the invocation ends. Use `"invocation"` to reduce storage writes and save only when the invocation ends. See the [API reference](/docs/api/python/strands.session.snapshot_session_manager) for `MultiAgentSaveLatestStrategy` and its accepted values.
(( /tab "Python" ))

(( tab "TypeScript" ))
Caution

Agents inside a multi-agent system must not have their own session manager: only the orchestrator should have one. The orchestrator captures and restores each agent node’s state on every execution, so an agent-level session manager would conflict with the orchestrator’s persistence.

```typescript
const session = new SessionManager({
  sessionId: 'graph-session',
  storage: new LocalFileStorage('./sessions/'),
})

const researcher = new Agent({
  id: 'researcher',
  systemPrompt: 'You are a research specialist.',
})
const writer = new Agent({
  id: 'writer',
  systemPrompt: 'You are a writing specialist.',
})

const graph = new Graph({
  nodes: [researcher, writer],
  edges: [['researcher', 'writer']],
  sessionManager: session,
})

// Orchestrator state is automatically persisted after each node completes
const result = await graph.invoke('Research and write about AI')
```

Swarm works the same way:

```typescript
const session = new SessionManager({
  sessionId: 'swarm-session',
  storage: new LocalFileStorage('./sessions/'),
})

const researcher = new Agent({
  id: 'researcher',
  description: 'Researches a topic and gathers key facts.',
  systemPrompt: 'Research the answer, then hand off to the writer.',
})

const writer = new Agent({
  id: 'writer',
  description: 'Writes a polished final answer.',
  systemPrompt: 'Write the final answer. Do not hand off.',
})

const swarm = new Swarm({
  nodes: [researcher, writer],
  start: 'researcher',
  sessionManager: session,
})

const result = await swarm.invoke('Explain quantum computing')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Graph and Swarm are not available. Attach `SessionManager` to each single agent that needs persistent state.
(( /tab "Rust" ))

Multi-agent session managers only track the current state of the Graph/Swarm execution and do not persist individual agent conversation histories.

## Reading the session ID

An agent exposes its session identifier through `agent.session_id``agent.sessionId``agent.session_id()`. When a session manager is attached, the value matches `session_id``sessionId``session_id()` on the manager. Without a session manager, the agent uses a generated, non-persisted identifier.

Snapshot-based session managers accept a [Storage](/docs/user-guide/sdk/storage/index.md) backend. See the storage guide for backend configuration, tradeoffs, and custom implementations.

(( tab "Python" ))
```python
from strands import Agent
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

session_manager = SnapshotSessionManager(
    session_id="user-123",
    storage=LocalFileStorage("./sessions/"),
)
agent = Agent(session_manager=session_manager)

print(agent.session_id)            # "user-123"
print(session_manager.session_id)  # "user-123"

# Without a session manager, the id is a generated, non-persisted handle
print(Agent().session_id)          # e.g. "a1b2c3d4"
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const session = new SessionManager({
  sessionId: 'user-123',
  storage: new LocalFileStorage('./sessions/'),
})
const agent = new Agent({ sessionManager: session })

console.log(agent.sessionId) // "user-123"
console.log(session.sessionId) // "user-123"

// Without a session manager, the id is a generated, non-persisted handle
console.log(new Agent().sessionId) // e.g. "a1b2c3d4"
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::storage::InMemoryStorage;
use strands::{Agent, SessionManager};

fn main() -> strands::Result<()> {
    let session = SessionManager::builder()
        .session_id("user-123")
        .storage(InMemoryStorage::new())
        .build()?;
    let agent = Agent::builder()
        .session_manager(session.clone())
        .printer(false)
        .build()?;

    assert_eq!(agent.session_id(), "user-123");
    assert_eq!(session.session_id(), "user-123");
    Ok(())
}
```
(( /tab "Rust" ))

## Storage backends

[Storage](/docs/user-guide/sdk/storage/index.md) documents the persistence backends. The examples below show how each session manager receives one.

(( tab "Python" ))
The recommended `SnapshotSessionManager` accepts any [Storage](/docs/user-guide/sdk/storage/index.md) backend. Manager-level storage takes precedence over agent-level storage. Without either, it uses `LocalFileStorage("./.strands/")`.

```python
from strands import Agent
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage, S3Storage

# File-based persistence (development, single-machine)
session_manager = SnapshotSessionManager(
    session_id="user-123",
    storage=LocalFileStorage("./sessions/"),
)

# S3-based persistence (production, distributed)
session_manager = SnapshotSessionManager(
    session_id="user-123",
    storage=S3Storage(bucket="my-agent-sessions", prefix="production/"),
)

agent = Agent(session_manager=session_manager)
```

The repository-based managers cover Graph, Swarm, and existing repository-format sessions. They configure storage directly rather than through a `Storage` backend:

| Session Manager | Persistence | Best for |
| --- | --- | --- |
| [`FileSessionManager`](/docs/api/python/strands.session.file_session_manager#FileSessionManager) | Local disk | Development, single-machine |
| [`S3SessionManager`](/docs/api/python/strands.session.s3_session_manager#S3SessionManager) | Amazon S3 | Production, distributed |

```python
from strands import Agent
from strands.session import FileSessionManager, S3SessionManager

# File-based persistence
session_manager = FileSessionManager(
    session_id="user-123",
    storage_dir="/path/to/sessions",
)

# S3-based persistence
session_manager = S3SessionManager(
    session_id="user-123",
    bucket="my-agent-sessions",
    prefix="production/",
)

agent = Agent(session_manager=session_manager)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Pass storage to `SessionManager` or to the agent. Manager-level storage takes precedence over agent-level storage. If neither provides storage, initialization fails.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use `LocalFileStorage` for durable local sessions and `InMemoryStorage` for tests or short-lived processes. Manager-level storage takes precedence over agent-level storage. Initialization fails if neither provides storage:

```rust
use strands::storage::{InMemoryStorage, LocalFileStorage};
use strands::SessionManager;

fn main() -> strands::Result<()> {
    let local = SessionManager::builder()
        .session_id("durable-session")
        .storage(LocalFileStorage::new("./sessions"))
        .build()?;
    let temporary = SessionManager::builder()
        .session_id("test-session")
        .storage(InMemoryStorage::new())
        .build()?;

    let _ = (local, temporary);
    Ok(())
}
```

The SDK does not provide an S3 storage backend.
(( /tab "Rust" ))

## How session management works

### Snapshot-based session managers

Snapshot-based session managers persist a complete point-in-time snapshot. For single agents, they restore `snapshot_latest` during initialization and support immutable checkpoints. Multi-agent managers restore the latest orchestrator snapshot before the first invocation.

**Single Agent Events**

(( tab "Python" ))
-   **Agent Initialization**: When an agent is created with a session manager, it automatically restores any existing state and messages from the session.
-   **Message Addition**: When a new message is added to the conversation, it’s automatically persisted to the session (`SnapshotSessionManager` does this under `save_latest_on="message"`).
-   **Agent Invocation**: After each agent invocation, the agent state is synchronized with the session to capture any updates (`SnapshotSessionManager` default, `save_latest_on="invocation"`).
-   **Message Redaction**: When sensitive information needs to be redacted, the session manager replaces the original message with a redacted version while maintaining conversation flow. `SnapshotSessionManager` flushes the redacted content to the latest snapshot under every strategy.
-   **Snapshot Trigger** (`SnapshotSessionManager`): Creates an immutable checkpoint when the `snapshot_trigger` callback returns `True`.
(( /tab "Python" ))

(( tab "TypeScript" ))
-   **Agent Initialization**: Restores state from `snapshot_latest` if it exists.
-   **Message Addition** (`saveLatestOn: 'message'`): Saves after each message and again when the invocation ends.
-   **Agent Invocation** (`saveLatestOn: 'invocation'`, default): Saves when the invocation ends.
-   **Snapshot Trigger**: Creates an immutable checkpoint when `snapshotTrigger` returns `true`.
-   **Message Redaction**: Saves redacted content for the `message` and `invocation` strategies, but not for `trigger`.

See [Basic Usage](#basic-usage) for configuration examples.
(( /tab "TypeScript" ))

(( tab "Rust" ))
-   **Agent initialization**: restores `snapshot_latest` when it exists.
-   **Agent invocation**: saves `snapshot_latest` after each invocation by default.
-   **Message addition**: saves after each message with `SaveLatestStrategy::Message`.
-   **Snapshot trigger**: creates an immutable snapshot when its callback returns `true`.
-   **Message redaction**: persists redacted content under message and invocation strategies.
(( /tab "Rust" ))

**Multi-Agent Events**

(( tab "Python" ))
-   **Before Multi-Agent Invocation**: Restores orchestrator state from `snapshot_latest` on the first invocation.
-   **After Node Call** (`multi_agent_save_latest_on="node"`, default): Saves after each node and again when the invocation ends.
-   **After Multi-Agent Invocation** (`multi_agent_save_latest_on="invocation"`): Saves only when the full invocation ends.
(( /tab "Python" ))

(( tab "TypeScript" ))
-   **Before Multi-Agent Invocation**: Restores orchestrator state from `snapshot_latest` on the first invocation.
-   **After Node Call** (`multiAgentSaveLatestOn: 'node'`, default): Saves after each node and again when the invocation ends.
-   **After Multi-Agent Invocation** (`multiAgentSaveLatestOn: 'invocation'`): Saves only when the full invocation ends.

```typescript
const session = new SessionManager({
  sessionId: 'my-session',
  storage: new LocalFileStorage('./sessions/'),
  // Save orchestrator state after each node completes (default)
  multiAgentSaveLatestOn: 'node',
  // Or save only after the full orchestrator invocation completes:
  // multiAgentSaveLatestOn: 'invocation',
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Graph and Swarm session events are not available.
(( /tab "Rust" ))

## Immutable snapshots

A [snapshot](/docs/user-guide/sdk/agents/snapshots/index.md) captures agent state at a point in time. Snapshot-based managers persist `snapshot_latest` and append-only immutable snapshots identified by UUID v7. You can restore the agent to any checkpoint.

### Creating immutable snapshots

Use the snapshot-trigger callback to control when an immutable snapshot is created. The callback receives the current agent data and returns a boolean:

(( tab "Python" ))
```python
from strands import Agent
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

session_manager = SnapshotSessionManager(
    session_id="my-session",
    storage=LocalFileStorage("./sessions/"),
    snapshot_trigger=lambda *, agent_data, **_: len(agent_data.messages) % 4 == 0,
)

agent = Agent(session_manager=session_manager)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const session = new SessionManager({
  sessionId: 'my-session',
  storage: new LocalFileStorage('./sessions/'),
  // Create an immutable snapshot after every 4 messages
  snapshotTrigger: ({ agentData }) => agentData.messages.length % 4 === 0,
})

const agent = new Agent({ sessionManager: session })
await agent.invoke('First message') // 2 messages, no snapshot
await agent.invoke('Second message') // 4 messages, immutable snapshot created
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::session::SnapshotTriggerCallback;
use strands::storage::LocalFileStorage;
use strands::SessionManager;

fn main() -> strands::Result<()> {
    let every_four_messages = SnapshotTriggerCallback::new(|params| {
        params.agent_data.messages().len() % 4 == 0
    });
    let session = SessionManager::builder()
        .session_id("support-chat")
        .storage(LocalFileStorage::new("./sessions"))
        .snapshot_trigger(every_four_messages)
        .build()?;

    let _ = session;
    Ok(())
}
```
(( /tab "Rust" ))

### Listing and restoring snapshots

Snapshot IDs are UUID v7, so they sort lexicographically in chronological order. Use `list_snapshot_ids``listSnapshotIds``list_snapshot_ids` to retrieve them, then pass the selected ID to `restore_snapshot``restoreSnapshot``restore_snapshot`:

(( tab "Python" ))
```python
import asyncio

from strands import Agent
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

session_manager = SnapshotSessionManager(
    session_id="my-session",
    storage=LocalFileStorage("./sessions/"),
)
agent = Agent(session_manager=session_manager)


async def restore() -> None:
    # Force an immutable checkpoint and read it back later
    snapshot_id = await session_manager.save_snapshot(agent, is_latest=False)
    snapshot_ids = await session_manager.list_snapshot_ids(agent)
    assert snapshot_id in snapshot_ids
    await session_manager.restore_snapshot(agent, snapshot_id=snapshot_id)


asyncio.run(restore())
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const storage = new LocalFileStorage('./sessions/')

const session = new SessionManager({
  sessionId: 'my-session',
  storage,
})
const agent = new Agent({ sessionManager: session })
await agent.initialize()

// List all immutable snapshot IDs (chronological order)
const snapshotIds = await session.listSnapshotIds({
  target: agent,
})

// Restore agent to a specific checkpoint
await session.restoreSnapshot({
  target: agent,
  snapshotId: snapshotIds[0]!,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::storage::LocalFileStorage;
use strands::{Agent, SessionManager};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let session = SessionManager::builder()
        .session_id("support-chat")
        .storage(LocalFileStorage::new("./sessions"))
        .build()?;
    let mut agent = Agent::builder()
        .session_manager(session.clone())
        .printer(false)
        .build()?;
    agent.initialize().await?;

    session.save_snapshot(agent.local(), false).await?;
    let ids = session.list_snapshot_ids(agent.local(), None, None).await?;
    if let Some(snapshot_id) = ids.last() {
        session
            .restore_snapshot(agent.local_mut(), Some(snapshot_id))
            .await?;
    }
    Ok(())
}
```
(( /tab "Rust" ))

## Deleting sessions

To remove all snapshots for a session, call the session manager’s delete method. This removes the entire session root directory (filesystem) or all objects under the session prefix (S3):

(( tab "Python" ))
```python
import asyncio

from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

session_manager = SnapshotSessionManager(
    session_id="my-session",
    storage=LocalFileStorage("./sessions/"),
)
asyncio.run(session_manager.delete_session())
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const session = new SessionManager({
  sessionId: 'my-session',
  storage: new LocalFileStorage('./sessions/'),
})

// Remove all snapshots and manifests for this session
await session.deleteSession()
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::storage::LocalFileStorage;
use strands::SessionManager;

#[tokio::main]
async fn main() -> strands::Result<()> {
    let session = SessionManager::builder()
        .session_id("support-chat")
        .storage(LocalFileStorage::new("./sessions"))
        .build()?;
    session.delete_session().await
}
```
(( /tab "Rust" ))

## Data models

(( tab "Python" ))
`SnapshotSessionManager` stores a single versioned [`Snapshot`](/docs/user-guide/sdk/agents/snapshots/index.md) JSON blob whose `data` field carries the messages, agent state, conversation manager state, interrupt state, model state, and system prompt.

The record-based models below apply to `FileSessionManager`, `S3SessionManager`, and `RepositorySessionManager`, which persist each message individually:

**Session**

The [`Session`](/docs/api/python/strands.types.session#Session) model is the top-level container for session data:

-   **Purpose**: Provides a namespace for organizing multiple agents and their interactions
-   **Key Fields**:
    -   `session_id`: Unique identifier for the session
    -   `session_type`: Type of session (currently `"AGENT"` for both agent & multiagent in order to keep backward compatibility)
    -   `created_at`: ISO format timestamp of when the session was created
    -   `updated_at`: ISO format timestamp of when the session was last updated

**SessionAgent**

The [`SessionAgent`](/docs/api/python/strands.types.session#SessionAgent) model stores agent-specific data:

-   **Purpose**: Maintains the state and configuration of a specific agent within a session
-   **Key Fields**:
    -   `agent_id`: Unique identifier for the agent within the session
    -   `state`: Dictionary containing the agent’s state data (key-value pairs)
    -   `conversation_manager_state`: Dictionary containing the state of the conversation manager
    -   `created_at`: ISO format timestamp of when the agent was created
    -   `updated_at`: ISO format timestamp of when the agent was last updated

**SessionMessage**

The [`SessionMessage`](/docs/api/python/strands.types.session#SessionMessage) model stores individual messages in the conversation:

-   **Purpose**: Preserves the conversation history with support for message redaction
-   **Key Fields**:
    -   `message`: The original message content (role, content blocks)
    -   `redact_message`: Optional redacted version of the message (used when sensitive information is detected)
    -   `message_id`: Index of the message in the agent’s messages array
    -   `created_at`: ISO format timestamp of when the message was created
    -   `updated_at`: ISO format timestamp of when the message was last updated

These data models work together to provide a complete representation of an agent’s state and conversation history. The session management system handles serialization and deserialization of these models, including special handling for binary data using base64 encoding.

**Multi-Agent State**

Multi-agent systems serialize their state as JSON objects containing:

-   **Orchestrator Configuration**: Settings, parameters, and execution preferences
-   **Node State**: Current execution state and node transition history
-   **Shared Context**: Cross-agent shared state and variables
(( /tab "Python" ))

(( tab "TypeScript" ))
The session manager stores state as a `Snapshot` object written to JSON. Each snapshot contains:

-   `data.messages`: The full conversation history
-   `data.state`: Agent key-value state
-   `data.systemPrompt`: The agent’s system prompt
-   `schemaVersion`: Schema version for forward compatibility
-   `createdAt`: ISO 8601 timestamp

There are two kinds of snapshots:

-   **`snapshot_latest.json`**: A single mutable file overwritten on each save. Used to resume the most recent state after a restart.
-   **Immutable snapshots** (`immutable_history/snapshot_<uuid7>.json`): Append-only checkpoints created when `snapshotTrigger` fires. Used for time-travel restore.
(( /tab "TypeScript" ))

(( tab "Rust" ))
`SessionManager` stores the versioned `Snapshot` JSON shape. Its data includes messages, agent state, system prompt, model state, and interrupt state. The manager maintains `snapshot_latest.json` and optional immutable snapshots under `immutable_history/`.
(( /tab "Rust" ))

## Third-party session managers

The following third-party session managers extend Strands with additional storage and memory capabilities:

| Session Manager | Provider | Description | Documentation |
| --- | --- | --- | --- |
| AgentCoreMemorySessionManager | Amazon | Advanced memory with intelligent retrieval using Amazon Bedrock AgentCore Memory. Supports both short-term memory (STM) and long-term memory (LTM) with strategies for user preferences, facts, and session summaries. | [View Documentation](/docs/integrations/session-managers/agentcore-memory/index.md) |
| **Contribute Your Own** | Community | Have you built a session manager? Share it with the community! | [Learn How](/integrations/index.md) |

## Custom session repositories

For advanced use cases, you can implement your own session storage backend.

(( tab "Python" ))
For new single-agent sessions, implement a [custom `Storage` backend](/docs/user-guide/sdk/storage/index.md#custom-backends) and pass it to `SnapshotSessionManager`: the manager owns the session layout, so the backend only moves bytes.

To customize a repository-based session, implement the `SessionRepository` interface:

```python
from typing import Optional
from strands import Agent
from strands.session.repository_session_manager import RepositorySessionManager
from strands.session.session_repository import SessionRepository
from strands.types.session import Session, SessionAgent, SessionMessage

class CustomSessionRepository(SessionRepository):
    """Custom session repository implementation."""

    def __init__(self):
        """Initialize with your custom storage backend."""
        # Initialize your storage backend (e.g., database connection)
        self.db = YourDatabaseClient()

    def create_session(self, session: Session) -> Session:
        """Create a new session."""
        self.db.sessions.insert(asdict(session))
        return session

    def read_session(self, session_id: str) -> Optional[Session]:
        """Read a session by ID."""
        data = self.db.sessions.find_one({"session_id": session_id})
        if data:
            return Session.from_dict(data)
        return None

    # Implement other required methods...
    # create_agent, read_agent, update_agent
    # create_message, read_message, update_message, list_messages

# Use your custom repository with RepositorySessionManager
custom_repo = CustomSessionRepository()
session_manager = RepositorySessionManager(
    session_id="user-789",
    session_repository=custom_repo
)

agent = Agent(session_manager=session_manager)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
The simplest approach is to pass any [Storage](/docs/user-guide/sdk/storage/index.md) backend directly: the `SessionManager` wraps it automatically. For full control, implement the `SnapshotStorage` interface:

```typescript
// Implement SnapshotStorage to plug in any backend
class MyStorage implements SnapshotStorage {
  async saveSnapshot({
    location,
    snapshotId,
    snapshot,
  }: {
    location: SnapshotLocation
    snapshotId: string
    isLatest: boolean
    snapshot: Snapshot
  }) {
    // Store the snapshot JSON keyed by location + snapshotId
  }

  async loadSnapshot({
    location,
    snapshotId,
  }: {
    location: SnapshotLocation
    snapshotId?: string
  }) {
    // Return the snapshot, or null if not found
    return null
  }

  async listSnapshotIds({
    location,
  }: {
    location: SnapshotLocation
    limit?: number
    startAfter?: string
  }) {
    // Return immutable snapshot IDs sorted chronologically
    return []
  }

  async deleteSession({ sessionId }: { sessionId: string }) {
    // Remove all stored data for this session
  }

  async loadManifest({
    location,
  }: {
    location: SnapshotLocation
  }): Promise<SnapshotManifest> {
    return {
      schemaVersion: '1',
      updatedAt: new Date().toISOString(),
    }
  }

  async saveManifest({
    location,
    manifest,
  }: {
    location: SnapshotLocation
    manifest: SnapshotManifest
  }) {
    // Persist the manifest
  }
}

const agent = new Agent({
  sessionManager: new SessionManager({
    sessionId: 'user-789',
    storage: { snapshot: new MyStorage() },
  }),
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Implement the `Storage` trait and pass the backend to `SessionManager`. The manager owns the key layout, serialization, and snapshot lifecycle.
(( /tab "Rust" ))

This lets you store session data in any backend while reusing the built-in session management logic.

## Data layout

Both file and S3 backends use the same key structure:

(( tab "Python" ))
`SnapshotSessionManager` layout for new single-agent sessions. The `Storage` backend prepends a `session/` namespace:

```plaintext
<root>/
└── session/
    └── <session_id>/
        └── scopes/
            └── agent/
                └── <agent_id>/
                    └── snapshots/
                        ├── snapshot_latest.json
                        └── immutable_history/
                            └── snapshot_<uuid7>.json
```

Repository-based layout (`FileSessionManager`, `S3SessionManager`):

```plaintext
<root>/
└── session_<session_id>/
    ├── session.json
    ├── agents/
    │   └── agent_<agent_id>/
    │       ├── agent.json
    │       └── messages/
    │           ├── message_0.json
    │           └── message_1.json
    └── multi_agents/
        └── multi_agent_<orchestrator_id>/
            └── multi_agent.json
```

Using the same session ID and storage location does not migrate repository-based data to `SnapshotSessionManager`. Existing sessions can continue using their current manager, or applications can migrate the required state explicitly.

`FileSessionManager` creates a new storage directory with mode `0o700`. It leaves existing permissions unchanged and, on POSIX systems, emits a `UserWarning` when the directory is accessible by group or others. It refuses to read or write a session file that is itself a symlink, but still follows symlinked directories.
(( /tab "Python" ))

(( tab "TypeScript" ))
```plaintext
<root>/
└── <sessionId>/
    └── scopes/
        ├── agent/
        │   └── <agentId>/
        │       └── snapshots/
        │           ├── snapshot_latest.json
        │           └── immutable_history/
        │               └── snapshot_<uuid7>.json
        └── multiAgent/
            └── <orchestratorId>/
                └── snapshots/
                    └── snapshot_latest.json
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```text
<root>/
└── session/
    └── <session_id>/
        └── scopes/
            └── agent/
                └── <agent_id>/
                    └── snapshots/
                        ├── snapshot_latest.json
                        └── immutable_history/
                            └── snapshot_<uuid7>.json
```
(( /tab "Rust" ))

## Sessions, agents, and concurrency

Session management is designed around a single live writer per conversation: the session ID plus the agent ID (`agent_id``id``id`), or the orchestrator ID for a Graph or Swarm, address one conversation thread in storage.

### One conversation per session

Give each conversation its own session ID. Several agents can share one session ID as long as their agent IDs differ: the session acts as a namespace, and each agent keeps its own messages and state inside it. A single agent instance processes one invocation at a time by default and rejects overlap, as described in [Concurrent Invocations](/docs/user-guide/sdk/agents/agent-loop/index.md#concurrent-invocations).

### Create an agent per conversation

Constructing an agent is cheap: it wires up tools, hooks, and plugins locally and makes no model call. Build one per request, invoke it, and let it go out of scope. The model provider is the part worth reusing: providers such as `BedrockModel` build their client in the constructor, so create the provider once per process and pass the same instance to every agent.

### Common failure modes

The built-in session managers take no distributed lock, and the single-instance invocation guard is in-process, so neither can detect a second writer running elsewhere. Two patterns result:

-   **Two live agents addressing the same session ID and agent ID.** The default IDs (`agent_id="default"``id: 'agent'``.id("agent")`) make this easy to do by accident, including across separate executions that each build their own agent. Overlapping invocations overwrite each other’s turns, sequential ones merge two conversations into one history, and neither call errors.
-   **Two callers creating the same session at the same time.** Session creation is a check followed by a write, not an atomic operation, so simultaneous cold starts on a new session ID can both succeed, with the later write winning.

## Session persistence best practices

When implementing session persistence in your applications, consider these best practices:

-   **Use Unique Session IDs**: Generate unique session IDs for each user or conversation context to prevent data overlap.
-   **Session Cleanup**: Implement a strategy for cleaning up old or inactive sessions. Consider adding TTL (Time To Live) for sessions in production environments.
-   **Understand Persistence Triggers**: Remember that changes to agent state or messages are only persisted during specific lifecycle events.
-   **Concurrent Access**: Built-in session managers provide no cross-process or distributed coordination. Use one live writer per conversation. See [Sessions, Agents, and Concurrency](#sessions-agents-and-concurrency).
-   **Secure Storage Directories**: Treat the session storage directory as a trusted data store. Session state is trusted input, so do not load session files from untrusted sources, such as a cloned repository. Restrict filesystem permissions to the agent process. In shared or multi-tenant environments, do not allow untrusted users to create files or symlinks in the directory. A malicious link could load sensitive file contents into the conversation history.

## Related pages

- [State Management](/docs/user-guide/sdk/agents/state/index.md) (3 shared tags)
- [Session Management](/docs/user-guide/sdk/bidi/session-management/index.md) (2 shared tags)
- [Search Strategies](/docs/user-guide/sdk/storage/search-strategies/index.md) (1 shared tag)
- [Storage](/docs/user-guide/sdk/storage/index.md) (1 shared tag)
- [OpenAI Responses API](/docs/user-guide/sdk/model-providers/openai-responses/index.md) (1 shared tag)
- [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/session/session_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_manager.py)
- [harness-sdk/strands-py/src/strands/session/snapshot_session_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/snapshot_session_manager.py)
- [harness-sdk/strands-py/src/strands/session/file_session_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/file_session_manager.py)
- [harness-sdk/strands-py/src/strands/session/s3_session_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/s3_session_manager.py)
- [harness-sdk/strands-py/src/strands/storage/storage.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/storage/storage.py)

### TypeScript

- [harness-sdk/strands-ts/src/session/session-manager.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/session/session-manager.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/session/session_manager.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/session/session_manager.rs)
- [harness-sdk/strands-rs/strands/src/storage/local_file_storage.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/storage/local_file_storage.rs)
