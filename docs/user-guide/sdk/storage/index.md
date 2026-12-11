To persist agent state between restarts, pass a Storage backend to the plugins that need it. You pick the backend once, and consumers like [Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) and [Memory](/docs/user-guide/sdk/memory/overview/index.md) handle the rest. This is the single place persistence backends are documented.

[Session Management](/docs/user-guide/sdk/agents/session-management/index.md) also composes a Storage backend. Its page documents how the selected SDK resolves storage and which compatibility managers configure persistence directly.

(( tab "Python" ))
| Backend | Where data lives | Best for |
| --- | --- | --- |
| `InMemoryStorage` | Process memory | Tests, short-lived agents |
| `LocalFileStorage` | Local filesystem | Development, single-machine |
| `S3Storage` | Amazon S3 | Production, multi-instance |
(( /tab "Python" ))

(( tab "TypeScript" ))
| Backend | Where data lives | Best for |
| --- | --- | --- |
| `InMemoryStorage` | Process memory | Tests, short-lived agents |
| `LocalFileStorage` | Local filesystem | Development, single-machine |
| `S3Storage` | Amazon S3 | Production, multi-instance |
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Storage implementation | Persistence | Best for |
| --- | --- | --- |
| [`InMemoryStorage`](/docs/api/rust/reference/strands/storage/struct.InMemoryStorage.html) | Process memory | Tests, short-lived agents |
| [`LocalFileStorage`](/docs/api/rust/reference/strands/storage/struct.LocalFileStorage.html) | Local filesystem | Development, single-machine |

Implement [`Storage`](/docs/api/rust/reference/strands/storage/trait.Storage.html) for another durable backend.
(( /tab "Rust" ))

## Agent-level storage

The simplest approach: pass a single storage backend to the Agent and let subsystems resolve from it.

(( tab "Python" ))
```python
from strands import Agent
from strands.session import SnapshotSessionManager
from strands.storage import S3Storage

storage = S3Storage("my-bucket", prefix="agents/prod/")

agent = Agent(
    storage=storage,
    session_manager=SnapshotSessionManager("my-session"),
    context_manager="auto",
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { S3Storage } from '@strands-agents/sdk/storage'
import { Agent, SessionManager } from '@strands-agents/sdk'

const storage = new S3Storage('my-bucket', {
  prefix: 'agents/prod/',
})

const agent = new Agent({
  storage,
  sessionManager: new SessionManager({
    sessionId: 'my-session',
  }),
  contextManager: 'auto',
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::storage::LocalFileStorage;
use strands::Agent;

fn agent() -> strands::Result<Agent> {
    Agent::builder()
        .storage(LocalFileStorage::new("./.strands"))
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

Both the session manager and context offloader read from the same backend without extra wiring. Each subsystem auto-namespaces its keys (`session/` for sessions, `offloader/` for offloaded content), so data never collides.

## Per-plugin storage

When different subsystems need different backends, pass storage directly to the plugin. This overrides the agent-level default for that plugin only.

(( tab "Python" ))
```python
from strands import Agent
from strands.session import SnapshotSessionManager
from strands.storage import InMemoryStorage, S3Storage
from strands.vended_plugins.context_offloader import ContextOffloader

agent = Agent(
    session_manager=SnapshotSessionManager(
        "my-session", storage=S3Storage("my-bucket")
    ),
    plugins=[ContextOffloader(storage=InMemoryStorage())],
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { InMemoryStorage, S3Storage } from '@strands-agents/sdk/storage'
import { Agent, SessionManager } from '@strands-agents/sdk'
import { ContextOffloader } from '@strands-agents/sdk/vended-plugins/context-offloader'

const agent = new Agent({
  sessionManager: new SessionManager({
    sessionId: 'my-session',
    storage: new S3Storage('my-bucket'),
  }),
  plugins: [
    new ContextOffloader({
      storage: new InMemoryStorage(),
    }),
  ],
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::session::SessionManager;
use strands::storage::{InMemoryStorage, LocalFileStorage};
use strands::Agent;

fn agent() -> strands::Result<Agent> {
    let sessions = SessionManager::builder()
        .session_id("my-session")
        .storage(LocalFileStorage::new("./sessions"))
        .build()?;
    Agent::builder()
        .storage(InMemoryStorage::new())
        .session_manager(sessions)
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

## Precedence

Storage resolves in this order for each subsystem:

1.  **Explicit**: storage passed directly to the plugin
2.  **Agent-level**: the agent’s `storage``storage``storage` parameter (namespaced automatically)
3.  **Fallback**: `InMemoryStorage` for Context Offloader. Session storage uses `LocalFileStorage``an explicit-storage requirement``an explicit-storage requirement`.

(( tab "Python" ))
Python’s repository-based managers (`RepositorySessionManager`, `FileSessionManager`, `S3SessionManager`) are deprecated and do not use the provided `Storage` parameter. Use `SnapshotSessionManager` for agent-level storage.
(( /tab "Python" ))

(( tab "TypeScript" ))
Use `SessionManager` with an explicit or agent-level backend.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use `SessionManager` with an explicit or agent-level backend.
(( /tab "Rust" ))

## Built-in backends

### InMemoryStorage

Data lives in process memory. No required constructor arguments. Fast, zero-config, gone when the process exits.

(( tab "Python" ))
```python
from strands.storage import InMemoryStorage

storage = InMemoryStorage()
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { InMemoryStorage } from '@strands-agents/sdk/storage'

const storage = new InMemoryStorage()
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::storage::{InMemoryStorage, Storage};

async fn store() -> strands::Result<()> {
    let storage = InMemoryStorage::new();
    storage.write("notes/today.md", b"Ship the feature").await?;
    let _note = storage.read("notes/today.md").await?;
    Ok(())
}
```
(( /tab "Rust" ))

### LocalFileStorage

Each key becomes a file under a base directory. Writes are atomic (temp file + rename).

In TypeScript, on the host filesystem, the directories it creates from the base directory down and the files it writes are accessible to the owner only (`0o700` and `0o600`). Reading or writing a key whose file is a symbolic link throws a `StorageError`, and so does reading, writing or deleting through a directory between the base directory and the file that is one; the base directory itself may be a link. A key that is not a regular file, such as a named pipe, is not read. The directory checks run before the file is opened, so they do not stop a process that can write inside the base directory and swaps in a link at that moment. An existing directory keeps its permissions, and an existing file becomes `0o600` when it is next written. In Python, directories and files get the default permissions, a read follows a symbolic link, and a write replaces the link without touching its target. When bound to a sandbox, permissions and symbolic links are handled by the sandbox.

| Parameter | Default | Description |
| --- | --- | --- |
| `base_dir``baseDir``base_dir` | `"./.strands/"``"./.strands/"``required` | Root directory |
| `sandbox``sandbox``sandbox` | `None` / `undefined` / `None` | Optional [Sandbox](/docs/user-guide/sdk/sandbox/index.md) |

(( tab "Python" ))
```python
from strands.storage import LocalFileStorage

storage = LocalFileStorage("./my-data/")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { LocalFileStorage } from '@strands-agents/sdk/storage'

const storage = new LocalFileStorage('./my-data/')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::storage::{LocalFileStorage, Storage};

async fn store() -> strands::Result<()> {
    let storage = LocalFileStorage::new("./.strands");
    storage.write("notes/today.md", b"Ship the feature").await?;
    let _note = storage.read("notes/today.md").await?;
    Ok(())
}
```
(( /tab "Rust" ))

You can also bind a sandbox after construction with `for_sandbox(sandbox)``forSandbox(sandbox)``for_sandbox(sandbox)`, which returns a new instance routed through the sandbox.

### S3Storage

(( tab "Python" ))
Stores data as objects in an S3 bucket. The AWS SDK loads lazily, so applications that never construct an `S3Storage` pay nothing.

| Parameter | Default | Description |
| --- | --- | --- |
| `bucket` | *(required)* | S3 bucket name |
| `prefix` | `""` | Key prefix within the bucket |
| `region_name` | `None` | AWS region override |
| `boto_session` | `None` | Preconfigured client |
| `put_object_kwargs` | `None` | Extra boto3 `put_object` parameters for every write, such as `{"ServerSideEncryption": "aws:kms", "SSEKMSKeyId": "..."}`. `Bucket`, `Key`, `Body`, `ContentType` and SSE-C parameters are rejected |

```python
from strands.storage import S3Storage

storage = S3Storage("my-bucket", prefix="agents/prod/")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Stores data as objects in an S3 bucket. The AWS SDK loads lazily, so applications that never construct an `S3Storage` pay nothing.

| Parameter | Default | Description |
| --- | --- | --- |
| `bucket` | *(required)* | S3 bucket name |
| `prefix` | `""` | Key prefix within the bucket |
| `region` | `undefined` | AWS region override |
| `s3Client` | `undefined` | Preconfigured client |

```typescript
import { S3Storage } from '@strands-agents/sdk/storage'

const storage = new S3Storage('my-bucket', {
  prefix: 'agents/prod/',
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
`S3Storage` is not available. Implement `Storage` around your preferred S3 client, or use `LocalFileStorage` when local persistence fits.
(( /tab "Rust" ))

#### Required S3 permissions

The credentials used by `S3Storage` need these permissions:

-   `s3:PutObject` to create and update data
-   `s3:GetObject` to retrieve data
-   `s3:DeleteObject` to delete data
-   `s3:ListBucket` to list keys under the configured prefix

With SSE-KMS, the credentials also need `kms:GenerateDataKey` to write and `kms:Decrypt` to read.

This policy grants the required permissions for one bucket:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::my-agent-sessions/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::my-agent-sessions"
    }
  ]
}
```

You cannot pass both a region and a pre-configured client; pick one or the other.

## Custom backends

Implement four async methods (`write, read, delete, list``write, read, delete, list``write, read, delete, list`) and pass your class anywhere a `Storage` is accepted. In Python, `Storage` is a [protocol](/docs/api/python/strands.storage.storage#Storage); in TypeScript, implement the [interface](/docs/api/typescript/Storage/index.md).

Community backends can add methods beyond the core four (e.g. `search` for vector similarity, or structured queries for databases like DynamoDB). Plugins that only need basic persistence use the four standard methods; plugins that need richer access can check for and use the extra surface your backend provides.

When using agent-level storage, each subsystem scopes its keys under its own prefix automatically (`session/`, `offloader/`), so you never need to worry about collisions. If you write a custom plugin that consumes agent-level storage, call `storage.namespace('my-prefix/')``storage.namespace('my-prefix/')``strands::storage::namespace(storage, "my-prefix/")?` to claim your own prefix and avoid overlapping with other subsystems.

```rust
use std::collections::BTreeMap;
use std::sync::Mutex;

use strands::storage::Storage;

#[derive(Default)]
struct MapStorage(Mutex<BTreeMap<String, Vec<u8>>>);

#[strands::async_trait]
impl Storage for MapStorage {
    async fn write(&self, key: &str, data: &[u8]) -> strands::Result<()> {
        self.0
            .lock()
            .expect("storage lock")
            .insert(key.to_owned(), data.to_vec());
        Ok(())
    }

    async fn read(&self, key: &str) -> strands::Result<Option<Vec<u8>>> {
        Ok(self
            .0
            .lock()
            .expect("storage lock")
            .get(key)
            .cloned())
    }

    async fn delete(&self, key: &str) -> strands::Result<()> {
        self.0.lock().expect("storage lock").remove(key);
        Ok(())
    }

    async fn list(&self, prefix: &str) -> strands::Result<Vec<String>> {
        Ok(self
            .0
            .lock()
            .expect("storage lock")
            .keys()
            .filter(|key| key.starts_with(prefix))
            .cloned()
            .collect())
    }
}
```

## Next steps

-   [Search Strategies](/docs/user-guide/sdk/storage/search-strategies/index.md): plug in keyword, BM25, or custom search over stored content
-   [Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md): offload large tool results
-   [Session Management](/docs/user-guide/sdk/agents/session-management/index.md): persist conversations across restarts
-   [Sandbox](/docs/user-guide/sdk/sandbox/index.md): route Storage I/O through a sandboxed environment

## Related pages

- [Search Strategies](/docs/user-guide/sdk/storage/search-strategies/index.md) (1 shared tag)
- [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) (1 shared tag)
- [Session Management](/docs/user-guide/sdk/bidi/session-management/index.md) (1 shared tag)
- [Migrate repository-based sessions](/docs/user-guide/sdk/agents/migrate-repository-sessions/index.md) (1 shared tag)
- [Persist state across sessions](/docs/user-guide/sdk/agents/session-management/index.md) (1 shared tag)
- [State Management](/docs/user-guide/sdk/agents/state/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/storage/storage.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/storage/storage.py)
- [harness-sdk/strands-py/src/strands/storage/in_memory_storage.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/storage/in_memory_storage.py)
- [harness-sdk/strands-py/src/strands/storage/local_file_storage.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/storage/local_file_storage.py)
- [harness-sdk/strands-py/src/strands/storage/s3_storage.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/storage/s3_storage.py)

### TypeScript

- [harness-sdk/strands-ts/src/storage/storage.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/storage/storage.ts)
- [harness-sdk/strands-ts/src/storage/in-memory-storage.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/storage/in-memory-storage.ts)
- [harness-sdk/strands-ts/src/storage/local-file-storage.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/storage/local-file-storage.ts)
- [harness-sdk/strands-ts/src/storage/s3-storage.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/storage/s3-storage.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/storage/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/storage/mod.rs)
- [harness-sdk/strands-rs/strands/src/storage/in_memory_storage.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/storage/in_memory_storage.rs)
- [harness-sdk/strands-rs/strands/src/storage/local_file_storage.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/storage/local_file_storage.rs)
