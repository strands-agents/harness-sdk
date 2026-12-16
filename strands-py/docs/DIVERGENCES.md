# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says, briefly, what
differs, why it is kept, how to get the strands-ts behavior if there is a way, and whether a cross-SDK wire or persisted
format changes. Link the PR or issue for history. A PR that removes one of these differences is a behavior change: say
so in the PR, and remove the row in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

| Area | Topic | Difference | Reason | Wire impact |
|---|---|---|---|---|
| Snapshots | `session` preset | The preset leaves out `system_prompt`, so loading a `session` snapshot keeps the agent's current prompt. strands-ts and strands-rs include it. Pass `include=["system_prompt"]` to capture it | Python has left it out since snapshots were added ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)). Adding it would replace or clear the prompt of agents that load a saved snapshot after upgrading ([#5808](https://github.com/strands-agents/harness-sdk/issues/5808)) | None |
| Conversation managers | `SlidingWindowConversationManager` truncation | Truncated tool-result text uses a `... [truncated: N chars removed] ...` marker, and only images get a placeholder (`[image: png, N bytes]`). strands-ts uses `<truncated chars="N"/>` and typed placeholders for images, videos, documents and large JSON | The class is deprecated for removal in v2.0.0 ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)), and Python tool results cannot hold video ([#3157](https://github.com/strands-agents/harness-sdk/issues/3157)). Use `context_manager` instead | None: model-facing text |
| Conversation managers | `SlidingWindowConversationManager` `per_turn` | `per_turn` applies the window before every model call or every Nth one, and saves its call count in the session. strands-ts has no such option | The class is deprecated for removal in v2.0.0 ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)), and strands-ts conversation managers have no saved state for the count ([#3167](https://github.com/strands-agents/harness-sdk/issues/3167)). `context_manager` checks its strategies before every model call in both SDKs | Python-only `model_call_count` in the conversation manager's session state |
| Conversation managers | `SummarizingConversationManager` `summarization_agent` | A full `Agent` can write the summary. The strands-ts `SummarizingConversationManager` takes only a `model` | The class is deprecated for removal in v2.0.0 ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)), and the port needs a new public `LocalAgent` invoke contract ([#3164](https://github.com/strands-agents/harness-sdk/issues/3164)). To summarize with a different model in both SDKs, pass `model` to the context manager's `Offload.summarize`, which defaults to the agent's model | None |
