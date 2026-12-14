# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says, briefly, what
differs, why it is kept, how to get the strands-ts behavior if there is a way, and whether a cross-SDK wire or persisted
format changes. Link the PR or issue for history. A PR that removes one of these differences is a behavior change: say
so in the PR, and remove the row in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

| Area | Topic | Difference | Reason | Wire impact |
|---|---|---|---|---|
| Snapshots | `session` preset | The preset leaves out `system_prompt`, so loading a `session` snapshot keeps the agent's current prompt. strands-ts and strands-rs include it. Pass `include=["system_prompt"]` to capture it | Python has left it out since snapshots were added ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)). Adding it would replace or clear the prompt of agents that load a saved snapshot after upgrading ([#5808](https://github.com/strands-agents/harness-sdk/issues/5808)) | None |
| Timeouts | Units | Timeout options take seconds as `int` or `float` (`MCPClient(startup_timeout=30)`, `Swarm(execution_timeout=900.0)`) or a `timedelta` (`TasksConfig(poll_timeout=timedelta(minutes=5))`); strands-ts takes millisecond numbers (`startupTimeout: 30000`, `pollTimeout`). Multiply seconds by 1000 when porting a config. This row covers every timeout option, so a new one needs no row of its own; tool input fields the model fills in are seconds in both SDKs and are outside it | Each SDK follows its language's duration idiom ([decision](../../team/DECISIONS.md#timeouts-follow-each-languages-native-duration-idiom), [#6155](https://github.com/strands-agents/harness-sdk/issues/6155)) | None |
