Session management restores one conversation, but Riley’s communication preference should survive across separate support cases. Store only the durable fact instead of treating the entire transcript as memory.

**In this lesson**

-   Long-term memory versus sessions
-   Scoped memory records
-   Explicit memory writes and reads

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Store Riley’s approved communication preference in a durable memory store, then search for it independently of the active conversation. Keep transient order status and support-case details out of long-term memory. Use Stash instead when a workflow needs larger working files or multi-step artifacts.

```python
"""Lesson 22: store and retrieve durable customer preferences."""

import asyncio

from strands.memory import MemoryManager
from strands.storage import LocalFileStorage
from strands.vended_memory_stores import FileMemoryStore


async def main() -> None:
    storage = LocalFileStorage(".workshop-memory")
    store = FileMemoryStore(
        name="support-preferences",
        description="Durable customer communication preferences.",
        storage=storage,
        extraction=False,
    )
    memory = MemoryManager(
        stores=[store],
        search_tool_config=True,
        add_tool_config=True,
        injection=False,
    )

    await memory.add("# Riley preferences\nSend shipment updates by SMS.")
    matches = await memory.search("How should Riley receive shipment updates?")

    for match in matches:
        print(f"{match.store_name}: {match.content}")


if __name__ == "__main__":
    asyncio.run(main())
```

## Run and verify

```bash
python 22_long_term_memory.py
```

Save the preference, restart the lesson, and search for it again. Confirm the full transcript was not stored.

**Checkpoint:** A durable preference survives beyond one conversation without retaining the full transcript.

**Take it further:** Add customer scoping, expiry, and deletion controls.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/22_long_term_memory.py)
