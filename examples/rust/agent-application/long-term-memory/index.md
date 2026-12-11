Session management restores one conversation, but Riley’s communication preference should survive across separate support cases. Store only the durable fact instead of treating the entire transcript as memory.

**In this lesson**

-   Long-term memory versus sessions
-   Scoped memory records
-   Explicit memory writes and reads

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Store Riley’s approved communication preference in a durable memory store, then search for it independently of the active conversation. Keep transient order status and support-case details out of long-term memory. Use Stash instead when a workflow needs larger working files or multi-step artifacts.

```rust
use std::path::PathBuf;
use std::sync::Arc;

use strands::SearchOptions;
use strands::storage::LocalFileStorage;
use strands::vended_memory_stores::file_memory_store::{FileMemoryStore, FileMemoryStoreConfig};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let root = std::env::var_os("MEMORY_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(".workshop-memory"));
    let store = FileMemoryStore::new(FileMemoryStoreConfig {
        description: Some("Durable customer support preferences".to_owned()),
        storage: Some(Arc::new(LocalFileStorage::new(&root))),
        ..FileMemoryStoreConfig::new("support")
    })?;

    let key = store
        .add(
            "# Riley preferences\nUse concise delivery updates and avoid SMS notifications.",
            None,
        )
        .await?;
    let matches = store
        .search(
            "How should Riley receive delivery updates?",
            SearchOptions::default(),
        )
        .await?;

    println!("stored {key} under {}", root.display());
    for entry in matches {
        println!("memory match:\n{}", entry.content);
    }
    Ok(())
}
```

## Run and verify

```bash
cargo run --example long_term_memory
```

Save the preference, restart the lesson, and search for it again. Confirm the full transcript was not stored.

**Checkpoint:** A durable preference survives beyond one conversation without retaining the full transcript.

**Take it further:** Add customer scoping, expiry, and deletion controls.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/long_term_memory.rs)
