# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says, briefly, what
differs, why it is kept, how to get the strands-ts behavior if there is a way, and whether a cross-SDK wire or persisted
format changes. Link the PR or issue for history. A PR that removes one of these differences is a behavior change: say
so in the PR, and remove the row in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

| Area | Topic | Difference | Reason | Wire impact |
|---|---|---|---|---|
| Snapshots | `session` preset | The preset leaves out `system_prompt`, so loading a `session` snapshot keeps the agent's current prompt. strands-ts and strands-rs include it. Pass `include=["system_prompt"]` to capture it | Python has left it out since snapshots were added ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)). Adding it would replace or clear the prompt of agents that load a saved snapshot after upgrading ([#5808](https://github.com/strands-agents/harness-sdk/issues/5808)) | None |
| MCP | `startup_timeout` units | The connect timeout is whole seconds: `MCPClient(startup_timeout=30)` and the `load_servers` key `startup_timeout`. strands-ts takes `startupTimeout` in milliseconds (default 30000), and strands-rs takes a `Duration` with a millisecond `startupTimeout` config key. Multiply by 1000 when porting a config | The Python parameter and config key shipped as seconds long before the TS and Rust ports gained the option ([#6155](https://github.com/strands-agents/harness-sdk/issues/6155)); reinterpreting the same number as milliseconds would silently shrink every existing timeout | None |
