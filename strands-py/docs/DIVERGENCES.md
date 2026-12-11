# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says what differs,
why it is kept, and whether a cross-SDK wire or persisted format changes. A PR that removes one of these differences is
a behavior change: say so in the PR, and remove the row in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

| Area | Topic | Difference | Reason | Wire impact |
|---|---|---|---|---|
| Snapshots | `session` preset | `take_snapshot(preset="session")` does not capture `system_prompt`, so `load_snapshot` of a `session` snapshot leaves the agent's system prompt as it is. The strands-ts `session` preset includes `systemPrompt`, and strands-rs follows strands-ts here. A caller that wants the prompt passes `include=["system_prompt"]`, as `SnapshotSessionManager` and the goal plugin do. The preset's `conversation_manager_state` has no strands-ts field to match, so it is not a difference to sync | Python left the prompt out when snapshots were added ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)), matching what the earlier Python session managers saved; the original reason was not recorded. Adding it now is a breaking change: an agent that loads a `session` snapshot would have its current prompt replaced by the saved one, or cleared, after an upgrade (the strands-ts behavior reported in [#5808](https://github.com/strands-agents/harness-sdk/issues/5808)) | None: an included `system_prompt` has the same format in both SDKs, and a snapshot without it loads in both |
