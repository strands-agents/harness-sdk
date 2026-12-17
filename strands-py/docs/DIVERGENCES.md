# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says, briefly, what
differs, why it is kept, how to get the strands-ts behavior if there is a way, and whether a cross-SDK wire or persisted
format changes. Link the PR or issue for history. A PR that removes one of these differences is a behavior change: say
so in the PR, and remove the entry in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

## Snapshots

### `session` preset

- Difference: The preset leaves out `system_prompt`, so loading a `session` snapshot keeps the agent's current prompt.
  strands-ts and strands-rs include it. Pass `include=["system_prompt"]` to capture it
- Reason: Python has left it out since snapshots were added
  ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)). Adding it would replace or clear the prompt of
  agents that load a saved snapshot after upgrading ([#5808](https://github.com/strands-agents/harness-sdk/issues/5808))
- Wire impact: None

## Conversation managers

### `SlidingWindowConversationManager` truncation

- Difference: Truncated tool-result text uses a `... [truncated: N chars removed] ...` marker, and only images get a
  placeholder (`[image: png, N bytes]`). strands-ts uses `<truncated chars="N"/>` and typed placeholders for images,
  videos, documents and large JSON
- Reason: The class is deprecated for removal in v2.0.0
  ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)), and Python tool results cannot hold video
  ([#3157](https://github.com/strands-agents/harness-sdk/issues/3157)). Use `context_manager` instead
- Wire impact: None: model-facing text

### `SlidingWindowConversationManager` `per_turn`

- Difference: `per_turn` applies the window before every model call or every Nth one, and saves its call count in the
  session. strands-ts has no such option
- Reason:
  - The class is deprecated for removal in v2.0.0 ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)),
    and strands-ts conversation managers have no saved state for the count
    ([#3167](https://github.com/strands-agents/harness-sdk/issues/3167)).
  - `context_manager` checks its strategies before every model call in both SDKs
- Wire impact: Python-only `model_call_count` in the conversation manager's session state

### `SummarizingConversationManager` `summarization_agent`

- Difference: A full `Agent` can write the summary. The strands-ts `SummarizingConversationManager` takes only a `model`
- Reason:
  - The class is deprecated for removal in v2.0.0 ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)),
    and the port needs a new public `LocalAgent` invoke contract
    ([#3164](https://github.com/strands-agents/harness-sdk/issues/3164)).
  - To summarize with a different model in both SDKs, pass `model` to the context manager's `Offload.summarize`, which
    defaults to the agent's model
- Wire impact: None

## Tools

### `load_tools_from_directory`

- Difference: `Agent(load_tools_from_directory=True)` loads every `./tools/*.py` at startup and reloads a file when it
  changes. strands-ts has no such option: the application imports its tools
- Reason:
  - We'd rather this be a plugin or a separate tool than part of the core agent, and few users use it
    ([usage](https://github.com/strands-agents/harness-sdk/issues/3163#issuecomment-7783009298)).
  - If a plugin can't do it today, the plugin interface should fill that gap
    ([#3163](https://github.com/strands-agents/harness-sdk/issues/3163#issuecomment-7783032737))
- Wire impact: None

### Recorded direct tool calls

- Difference: A recorded direct call (`agent.tool.<name>(...)`, `invoke_async`, `stream_async`) holds the agent's
  invocation lock until it ends, including while a `stream_async` consumer is suspended, so an invocation or another
  recorded direct call started meanwhile raises `ConcurrencyException`. strands-ts checks `isInvoking` only when the
  call starts. Pass `record_direct_tool_call=False` to run a direct call next to an invocation
- Reason: Holding the lock keeps a direct call's messages from landing inside a running invocation's history, which
  strands-ts still allows ([#4572](https://github.com/strands-agents/harness-sdk/issues/4572)). Streaming shares the
  blocking call's path ([#1436](https://github.com/strands-agents/harness-sdk/issues/1436))
- Wire impact: None
