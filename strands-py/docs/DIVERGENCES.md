# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says, briefly, what
differs, why it is kept, how to get the strands-ts behavior if there is a way, and whether a cross-SDK wire or persisted
format changes. Link the PR or issue for history. A PR that removes one of these differences is a behavior change: say
so in the PR, and remove the row in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

| Area | Topic | Difference | Reason | Wire impact |
|---|---|---|---|---|
| Snapshots | `session` preset | The preset leaves out `system_prompt`, so loading a `session` snapshot keeps the agent's current prompt. strands-ts and strands-rs include it. Pass `include=["system_prompt"]` to capture it | Python has left it out since snapshots were added ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)). Adding it would replace or clear the prompt of agents that load a saved snapshot after upgrading ([#5808](https://github.com/strands-agents/harness-sdk/issues/5808)) | None |
| Context | `context_utilization` float `1.0` | Python takes the float `1.0` as a 100% share and rejects the int `1`; strands-ts and strands-rs take only a number above 0 and below 1 as a share, so they reject `1`/`1.0`. Write `"100%"` for the strands-ts behavior | Python tells a share from a count by type; strands-ts has one `number` type ([#6527](https://github.com/strands-agents/harness-sdk/issues/6527)) | None |
