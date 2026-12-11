Riley can complete the support flow, but an application restart erases the conversation and forces the customer to repeat the problem. Give each browser chat a durable session so the support context survives the process.

**In this lesson**

-   Stable browser chat identifiers
-   Session managers and local storage
-   Conversation restoration across restarts

## Choose your agent assembly

Harness is the recommended default. The lesson inputs stay the same; switch tabs to compare only the assembly layer.

(( tab "Harness (recommended)" ))
[View agent\_factory.py on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/agent_factory.py#L227-L252)

```python
if implementation == "harness":
    if model is None:
        assert settings is not None
        # Custom endpoints and native Ollama need an explicit client so
        # endpoint configuration stays independent from Harness internals.
        resolved_model = (
            build_sdk_model(settings)
            if settings.base_url is not None or settings.provider == "ollama"
            else settings.harness_reference
        )
    else:
        resolved_model = model

    return _create_harness(
        model=resolved_model,
        instructions=instructions,
        tools=selected_tools,
        builtin_tools=[],
        background_tasks=False,
        context_manager=context_manager,
        session=False,
        skills=False,
        memory=False,
        builtin_plugins=[],
        **agent_kwargs,
    )
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
[View agent\_factory.py on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/agent_factory.py#L256-L263)

```python
resolved_model = model if model is not None else build_sdk_model(settings)
return Agent(
    model=resolved_model,
    system_prompt=instructions,
    tools=selected_tools,
    context_manager=context_manager,
    **agent_kwargs,
)
```
(( /tab "Harness SDK (direct)" ))

## Build it

Keep the chat UUID in browser storage, attach the same ID to each API request, and create the agent with a file-backed session manager. The server restores the prior message history when it sees that chat again after a restart.

**Shared lesson code**

```python
"""Lesson 10: run the browser application with durable conversations."""

import os


os.environ["PERSIST_SESSIONS"] = "1"

import uvicorn  # noqa: E402

from server import app  # noqa: E402


if __name__ == "__main__":
    print("Conversation snapshots are stored under .workshop-sessions/")
    print("Restart this process, then continue the same browser chat.")
    uvicorn.run(app, host="127.0.0.1", port=int(os.getenv("PORT", "8000")))
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python 10_persist_conversations.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python 10_persist_conversations.py
```
(( /tab "Harness SDK (direct)" ))

Start the persistent server, discuss ORD-123, stop the process, and restart it without clearing the browser. Continue the conversation and verify the agent retains the earlier support context.

**Checkpoint:** After a server restart, the same browser chat loads its prior order-support history before continuing.

**Take it further:** Use a separate session directory, create two browser chats, and inspect how their snapshots remain isolated.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/10_persist_conversations.py)
