# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says, briefly, what
differs, why it is kept, how to get the strands-ts behavior if there is a way, and whether a cross-SDK wire or persisted
format changes. Link the PR or issue for history. A PR that removes one of these differences is a behavior change: say
so in the PR, and remove the row in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

| Area | Topic | Difference | Reason | Wire impact |
|---|---|---|---|---|
| Snapshots | `session` preset | The preset leaves out `system_prompt`, so loading a `session` snapshot keeps the agent's current prompt. strands-ts and strands-rs include it. Pass `include=["system_prompt"]` to capture it | Python has left it out since snapshots were added ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)). Adding it would replace or clear the prompt of agents that load a saved snapshot after upgrading ([#5808](https://github.com/strands-agents/harness-sdk/issues/5808)) | None |
| Models | Unset `tools_ttl` TTL | An unset `tools_ttl` is raised to a longer TTL set on a later section (`system_prompt_ttl="1h"`, `messages_ttl="1h"`) without a warning, and the cache point limit of 4 drops its point without one. strands-ts warns in both cases. Set `tools_ttl` to see the warnings | Tools are cached by default since [#6215](https://github.com/strands-agents/harness-sdk/issues/6215); a warning here would fire for configs that never mention tools, including on models that take no tools cache point | None |
