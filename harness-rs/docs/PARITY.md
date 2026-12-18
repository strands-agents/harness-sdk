# Parity map: harness-ts specs to Rust tests

<!-- parity-sweep:begin -->
Sweep (`python3 strands-rs/docs/parity-sweep.py --harness --write`):

| | Count |
|---|---|
| TS spec files | 24 (21 unit, 3 integ) |
| In-scope spec files | 24 |
| Out-of-scope spec files | 0 |
| TS cases in in-scope rows | 551 (537 unit, 14 integ) |
| Ported cases | 487 (483 unit, 4 integ) |
| `it(...)`/`test(...)` call sites in in-scope specs | 511 |

The last row counts call sites in the TS source; `it.each` tables and `describe.each` blocks count once there, while row totals count the cases they generate where the porter expanded them.
<!-- parity-sweep:end -->
Counts follow harness-ts in this checkout, as in the strands-ts map. One section per harness-ts spec file; `Ported` counts TS `it(...)` cases (the tool and
plugin sections count each `it.each` row; the core sections, `prompt.test.ts` to `agent.test.ts`, count an `it.each`
table once)
with a Rust test of the same intent; `Not ported yet` and `Won't port` name the rest, in the format of the strands-ts
map. Paths are relative to
`harness-ts/test/` and `harness-rs/strands-harness/src/`. The strands-ts map is
[`strands-rs/docs/PARITY.md`](../../strands-rs/docs/PARITY.md).

Tool specs are also checked byte for byte against the TS-written `strands-rs/conformance/fixtures/harness_tools.json`
(`tools/conformance_tests.rs`), and `HARNESS_CONTRACT` against `strands-rs/conformance/fixtures/harness_prompt.json`
(`prompt.rs`). The session interop test (`tests/cross_sdk_session.rs`) is ignored by default; run it with
`STRANDS_CONFORMANCE_TS=1 cargo test -p strands-harness --all-features --test cross_sdk_session -- --ignored`.

## Spec files

### `tools/file-tools.test.ts`

- Rust tests: `tools/file_tools/tests.rs`
- Ported / total: 48 / 49 (hand count, 31 call sites)
- Not ported yet: "defaults to a text placeholder for Bedrock Grok"

### `tools/shell.test.ts`

- Rust tests: `tools/file_tools/tests.rs`
- Ported / total: 3 / 3

### `tools/web-fetch.test.ts`

- Rust tests: `tools/web_fetch/tests.rs`
- Ported / total: 36 / 36 (hand count, 21 call sites)

### `tools/web-search.test.ts`

- Rust tests: `tools/web_search/tests.rs`, `tools/web_search/agentcore/tests.rs`
- Ported / total: 18 / 19
- Won't port: "keeps the result when teardown fails" (a teardown error cannot be injected through the real client)

### `tools/programmatic-tool-caller.test.ts`

- Rust tests: `tools/programmatic_tool_caller/tests.rs`, `tools/programmatic_tool_caller/tests/isolation.rs`
- Ported / total: 46 / 49 (hand count, 43 call sites)
- Won't port:
  - "keeps inner calls from changing the parent state" (`ToolAgent::call_tool_without_interrupts` takes no invocation
    state)
  - "refuses inner calls when the agent hooks cannot be reached" (the call always runs the pipeline when one is
    attached)
  - the `eval` row of the host-unreachable table (monty 1.5 has a sandboxed `eval`)

### `tools/subagent.test.ts`

- Rust tests: `agent/tests/subagent_tool.rs`
- Ported / total: 6 / 6 (hand count, 5 call sites)

### `plugins/todos.test.ts`

- Rust tests: `agent/tests.rs`, `config/tests.rs`
- Ported / total: 3 / 11
- Won't port: "persists the list to app state and reports remaining count", "clears app state when given an empty
  list", "clears safely when no list was ever set", "re-surfaces the list as a reminder when todos are present",
  "renders no reminder when there are no todos", "contributes the todo_write tool when selected", "warns once that it
  is moving to the SDK" and "registers a context injector on initAgent" (the harness `Todos` is deprecated in TS)

### `plugins/environment.test.ts`

- Rust tests: `plugins/environment/tests.rs`, `agent/tests.rs`
- Ported / total: 12 / 12

### `prompt.test.ts`

- Rust tests: `prompt.rs`
- Ported / total: 3 / 3

### `models.test.ts`

- Rust tests: `models/tests.rs`, `model_info/tests.rs`
- Ported / total: 114 / 129
- Not ported yet:
  - the `google` and `litellm` cases: `maps google auto`, `uses the google model id directly`, the `googleSearch`
    pair, "builds litellm with explicit caching and sets no cacheConfig" and the `google` rows of mixed tables (come
    later, [RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))
  - "uses the Nova 2 Bedrock reasoning config", "keeps Nova 1 on Bedrock without thinking levels", "maps %s to the
    small regional summarizer %s", "disables tool-result media for Grok on Bedrock Converse"
- Won't port:
  - the region fallback to the AWS config, the endpoint-override table and the `AWS_BEARER_TOKEN_BEDROCK` case (the
    AWS SDK resolves them inside `AnthropicModel::bedrock`)
  - "is true for a BedrockModel instance and false for another Model", "covers every Bedrock API: Anthropic
    Bedrock/Mantle clients and OpenAI bedrockMantleConfig" and "is true for an all-Bedrock ModelRouter and false for a
    mixed one" (AgentCore web search is chosen from the model string only)

### `model-info.test.ts`

- Rust tests: `model_info/tests.rs`
- Ported / total: 6 / 6

### `openai-cache.test.ts`

- Rust tests: `agent/tests/openai_cache.rs`
- Ported / total: 2 / 2
- Won't port: the Bedrock Mantle rows (its endpoint is derived from the region and cannot be pointed at a local server)

### `builtin-tools.test.ts`

- Rust tests: `builtin_tools/tests.rs`, `config/tests.rs`
- Ported / total: 16 / 23
- Not ported yet: "leaves process lifecycle handlers with the embedding application"
- Won't port: the six checks on untyped input: an unknown key in a mapping, a config object on `write`/`edit`, an
  unknown config key, a non-boolean value or `*`, a non-list non-mapping value (typed options make them compile
  errors)

### `interventions.test.ts`

- Rust tests: `interventions.rs`
- Ported / total: 10 / 11
- Won't port: "throws on an invalid value" (a number is not an `InterventionValue`)

### `memory.test.ts`

- Rust tests: `memory/tests.rs`, `agent/tests.rs`
- Ported / total: 17 / 19
- Won't port: "leaves the injection trigger at the SDK default" and "honors a custom memory dir" (the manager's
  injection config and the store are private)

### `agent-generalist-memory.test.ts`

- Rust tests: `agent/tests.rs`
- Ported / total: 3 / 3

### `sandbox.test.ts`

- Rust tests: `sandbox.rs`
- Ported / total: 3 / 3

### `telemetry.test.ts`

- Rust tests: `telemetry.rs`
- Ported / total: 9 / 9

### `internal.test.ts`

- Rust tests: none
- Ported / total: 0 / 2
- Won't port: both cases (the `internal` module exists for the TS CLI, which Rust does not have;
  [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `config.test.ts`

- Rust tests: `config/tests.rs`
- Ported / total: 32 / 32

### `agent.test.ts`

- Rust tests: `agent/tests.rs`, `agent/tests/connected_mcp_delegates.rs`
- Ported / total: 96 / 110
- Not ported yet:
  - the `google` web-search case (comes later,
    [RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))
  - "is private when %s", "refuses a session folder that is a symbolic link before anything is stashed"
- Won't port:
  - five rejections of untyped input: an unknown name in a list or mapping, a config on `write`, an unknown config
    key, a bare string as a Background Tasks selector list (compile errors in Rust)
  - the three `todo_write` collision cases (no built-in plugin vends a tool without the deprecated `todos`)
  - "serves web_search on a BedrockModel instance from AgentCore, taking nothing from the model", "serves web_search
    from AgentCore for an AnthropicModel on a Bedrock client" and "serves web_search on an all-Bedrock ModelRouter and
    names the router when it cannot" (AgentCore web search is chosen from the model string only)

### `integration/e2e.test.ts`

- Rust tests: `tests/live_harness.rs`
- Ported / total: 3 / 11
- Not ported yet: every case except "allows an approved tool call via interventions", "persists sessions across
  agents" and "serves web_search on bedrock from AgentCore"

### `integration/caching.test.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Not ported yet: "reads grow across turns"

### `integration/web-search.test.ts`

- Rust tests: `tests/live_harness.rs`
- Ported / total: 1 / 2
- Not ported yet: "returns parsed results"
