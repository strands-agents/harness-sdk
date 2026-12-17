# Parity map: harness-ts specs to Rust tests

Baseline: harness-ts at `d6c5fae7c`. One section per harness-ts spec file; `Ported` counts TS `it(...)` cases (the tool and
plugin sections count each `it.each` row; the core sections, `prompt.test.ts` to `agent.test.ts`, count an `it.each`
table once)
with a Rust test of the same intent, and `Gaps` lists the cases not ported and why. Paths are relative to
`harness-ts/test/` and `harness-rs/strands-harness/src/`. The strands-ts map is
[`strands-rs/docs/PARITY.md`](../../strands-rs/docs/PARITY.md).

Tool specs are also checked byte for byte against the TS-written `strands-rs/conformance/fixtures/harness_tools.json`
(`tools/conformance_tests.rs`), except the `web_fetch` redirect sentence (see `DIVERGENCES.md`), and
`HARNESS_CONTRACT` against `strands-rs/conformance/fixtures/harness_prompt.json`
(`prompt.rs`). The session interop test (`tests/cross_sdk_session.rs`) is ignored by default; run it with
`STRANDS_CONFORMANCE_TS=1 cargo test -p strands-harness --all-features --test cross_sdk_session -- --ignored`.

## Spec files

### `tools/file-tools.test.ts`

- Rust tests: `tools/file_tools/tests.rs`
- Ported / total: 31 / 31
- Gaps: The `it.each` tables are one test each. Rust adds the past-the-end text and the spec check

### `tools/shell.test.ts`

- Rust tests: `tools/file_tools/tests.rs`
- Ported / total: 3 / 3
- Gaps: Rust adds the configured description

### `tools/web-fetch.test.ts`

- Rust tests: `tools/web_fetch/tests.rs`
- Ported / total: 27 / 27
- Gaps:
  - The summarizer is a `MockModel`, the direct transport and the end-to-end run use local TCP servers.
  - "rejects an unknown transport" asserts the serde rejection.
  - Rust adds the TTL expiry and the `aux_model` fallback, and ports the binary-body marker cases TS added after the
    baseline (each `it.each` table loops in one test)

### `tools/web-search.test.ts`

- Rust tests: `tools/web_search/tests.rs`, `tools/web_search/agentcore/tests.rs`
- Ported / total: 18 / 19
- Gaps:
  - "keeps the result when teardown fails": a teardown error is logged and cannot be injected through the real client.
  - The Exa cases run the SDK `McpClient` against a local streamable HTTP rmcp server; disconnection is asserted as the
    session `DELETE`.
  - Rust adds the `WebSearchSetting` JSON forms and the native tool records.
  - The AgentCore cases stub the `InvokeWebSearch` call behind a crate-internal seam and check the request, region
    resolution and client config (2 attempts, the 30 s operation timeout) on a real client; `clientConfig` is an AWS
    `sdk_config`, and "passes clientConfig" checks that its credentials sign the request.
  - Rust adds the SDK error classification (`classifies_sdk_failures`) and the profile-region step

### `tools/programmatic-tool-caller.test.ts`

- Rust tests: `tools/programmatic_tool_caller/tests.rs`, `tools/programmatic_tool_caller/tests/isolation.rs`
- Ported / total: 46 / 49
- Gaps:
  - Counted by `it.each` row.
  - "keeps inner calls from changing the parent state" (`ToolAgent::call_tool_without_interrupts` takes no invocation
    state) and "refuses inner calls when the agent hooks cannot be reached" (no Rust equivalent: the call always runs
    the pipeline when one is attached); the `eval` row of the host-unreachable table (monty 1.5 has a sandboxed `eval`).
  - The MCP fixture is an in-process rmcp server.
  - The suite runs in-process; `isolation.rs` runs each isolation case in-process and, with `--ignored` and `MONTY_BIN`
    naming a `monty` 1.5.0 binary, in a worker.
  - Rust adds the portable config, the spec check, an inner approval inside the agent loop (the outer call completes,
    nothing re-runs), the tool-raised interrupt refusal, and the isolation cases (deep nesting both ways, recursion, the
    suspension limit, the worker's total memory cap, engine selection)

### `tools/subagent.test.ts`

- Rust tests: `agent/tests/subagent_tool.rs`
- Ported / total: 6 / 6
- Gaps: The tool itself is the SDK's `subagent`, whose spec lives in `strands`; these cover the harness wiring. "builds
  the delegate with its own context manager" checks the child resolves its own `Auto` strategy

### `plugins/todos.test.ts`

- Rust tests: `agent/tests.rs` (`builtin_plugins`), `config/tests.rs`
- Ported / total: 3 / 11
- Gaps:
  - The harness `Todos` is deprecated in TS and not ported (no deprecated items in Rust; see DIVERGENCES): the SDK
    `Todos` and its tests live in `strands::vended_plugins::todos`.
  - Ported: "is disabled when not selected" and "is not in the defaults"; "throws on an unknown built-in plugin name"
    also rejects `todos`

### `plugins/environment.test.ts`

- Rust tests: `plugins/environment/tests.rs`, `agent/tests.rs` (`builtin_plugins`)
- Ported / total: 11 / 11
- Gaps: "reports the real working directory" uses the test process's directory (changing it would race other tests).
  Rust adds the depth limit and an agent-level injection

### `prompt.test.ts`

- Rust tests: `prompt.rs`
- Ported / total: 3 / 3
- Gaps: The contract text is also checked byte for byte against `prompt.ts`

### `models.test.ts`

- Rust tests: `models/tests.rs`, `model_info/tests.rs`
- Ported / total: 108 / 119
- Gaps:
  - TS reads the built model's `getConfig()`; Rust asserts the `ModelPlan` the provider is built from, and builds each
    provider once.
  - Not ported: the region fallback to the AWS config, the endpoint-override table and the `AWS_BEARER_TOKEN_BEDROCK`
    case, which the AWS SDK resolves inside `AnthropicModel::bedrock` (see DIVERGENCES); the `google` and `litellm`
    cases (`maps google auto`, `uses the google model id directly`, the `googleSearch` pair, and "builds litellm with
    explicit caching and sets no cacheConfig";
    [RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers); "does not warn when caching is
    supported for litellm" is ported on a Bedrock Mantle model, `does_not_warn_when_caching_is_supported`), replaced by
    the Rust `not supported in Rust yet` error; the `google` rows of mixed tables are dropped.
  - The `AWS_REGION` case asserts the planned region.
  - Rust adds the feature-disabled error, the unknown-provider text and `supports_thinking` for the providers Rust does
    not build yet.
  - Not ported, because AgentCore web search is chosen from the model string only (see DIVERGENCES): "is true for a
    BedrockModel instance and false for another Model", "covers every Bedrock API: Anthropic Bedrock/Mantle clients and
    OpenAI bedrockMantleConfig" (its string assertions are in `web_search_kind_names_the_backend`) and "is true for an
    all-Bedrock ModelRouter and false for a mixed one"; `web_search_kind_names_the_backend` drops the `BedrockModel`
    instance line. 3 further cases TS added by `d6c5fae7c` are not counted as ported yet.
  - After the pin, [#6472](https://github.com/strands-agents/harness-sdk/pull/6472) adds GPT-6.2 Astra and Sol to the
    Bedrock no-none case (`resolves_bedrock_gpt_effort_without_none`), and
    [#6696](https://github.com/strands-agents/harness-sdk/pull/6696) adds "resolves GPT-6 effort without none or minimal
    on OpenAI" and "keeps none and minimal for default OpenAI models"
    (`resolves_gpt_6_effort_without_none_or_minimal_on_openai`, `keeps_none_and_minimal_for_default_openai_models`);
    these are ported and not counted until the pin moves

### `model-info.test.ts`

- Rust tests: `model_info/tests.rs`
- Ported / total: 5 / 5
- Gaps:
  - "reads a copy equal to the shared data" checks the data `build.rs` embeds against `shared/model-info.json`; "matches
    the same entry as the SDK" compares with `AnthropicModel`'s `model_info()`.
  - The dated snapshot `it.each` of [#6497](https://github.com/strands-agents/harness-sdk/pull/6497), after the pin, is
    ported (`resolves_a_dated_snapshot_to_its_model`) and not counted until the pin moves

### `openai-cache.test.ts`

- Rust tests: `agent/tests/openai_cache.rs`
- Ported / total: 2 / 2
- Gaps:
  - The OpenAI rows of both tables, against a local server that records each Responses request and streams native events
    through the real SDK client and loop.
  - Not ported: the Bedrock Mantle rows (its endpoint is derived from the region and cannot be pointed at a local
    server).
  - The environment plugin reads the real date and working directory, so the fixed-date and project `AGENTS.md`
    assertions become structural ones

### `builtin-tools.test.ts`

- Rust tests: `builtin_tools/tests.rs`, `config/tests.rs`
- Ported / total: 16 / 22
- Gaps: Typed options make six checks on untyped input compile errors (an unknown key in a mapping, a config object on
  `write`/`edit`, an unknown config key, a non-boolean value or `*`, a non-list non-mapping value); their JSON forms are
  rejected by the portable config schema, tested in `config/tests.rs` (`builtin_tool_config_keys`) with the schema's
  messages

### `interventions.test.ts`

- Rust tests: `interventions.rs`
- Ported / total: 10 / 11
- Gaps: "throws on an invalid value" (a number is not an `InterventionValue`). The Cedar-unavailable case runs without
  the `cedar` feature, the Cedar-load case with it. The HITL config is asserted through the config the harness builds

### `memory.test.ts`

- Rust tests: `memory/tests.rs`, `agent/tests.rs` (`create_harness_memory`)
- Ported / total: 17 / 19
- Gaps:
  - "leaves the injection trigger at the SDK default" (the manager's injection config is private; the harness passes
    none); "honors a custom memory dir" through `create_harness` (the store is private;
    `writes_memory_files_directly_under_the_memory_dir_not_a_nested_memory_path` covers the directory).
  - Extraction models are read from what `default_store` returns

### `agent-generalist-memory.test.ts`

- Rust tests: `agent/tests.rs` (`subagent_memory_and_plugin_forwarding`)
- Ported / total: 3 / 3
- Gaps: The captured parent config is the `ParentConfig` `assemble` builds

### `sandbox.test.ts`

- Rust tests: `sandbox.rs`
- Ported / total: 3 / 3

### `telemetry.test.ts`

- Rust tests: `telemetry.rs`
- Ported / total: 9 / 9
- Gaps: `setup_tracer` is replaced by a recorder and the selector passed in (tests never touch the process environment).
  Rust adds two cases for the `tracing` subscriber: installed when the program has none, left alone with a warning when
  it has one

### `internal.test.ts`

- Rust tests: none
- Ported / total: 0 / 2
- Gaps: No `internal` module: it exists for the TS CLI, which Rust does not have
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `config.test.ts`

- Rust tests: `config/tests.rs`
- Ported / total: 32 / 32
- Gaps:
  - The four module-loader cases ("loads executable values", the project ESM export table, the missing project package,
    TypeScript helper imports) assert the Rust `module references are not supported in Rust yet` error
    ([RFC: portable config](../../team/designs/0022-rust-sdk.md#decision-portable-config)).
  - The multi-issue case replaces the non-JSON `Date` line, which a `serde_json::Value` cannot hold, with a non-object
    `agentConfig`.
  - Rust adds the serialized defaults, serde parsing, `define_harness_agent_config` and stdio `cwd` resolution

### `agent.test.ts`

- Rust tests: `agent/tests.rs`, `agent/tests/connected_mcp_delegates.rs`
- Ported / total: 96 / 107
- Gaps:
  - TS reads the built agent's private fields; Rust asserts the `AgentConfig` `assemble` resolves and builds the agent
    where the behaviour shows (sandbox tool cleanup, session snapshots, archive retrieval).
  - The factory-spy tables run `assemble_with` on a recording factory.
  - The connected MCP cases (every server on a narrowed delegate, grandchildren) use an in-process rmcp server passed in
    `tools` as an `McpClient`; the client-handoff cases also run on unconnected clients.
  - Not ported: four rejections of untyped input (an unknown name in a list or mapping, a config on `write`, an unknown
    config key), which are compile errors; the `google` web-search case
    ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers)); the three `todo_write`
    collision cases, since no built-in plugin vends a tool without the deprecated `todos`.
  - The AgentCore tool on bedrock is checked by name and, through the recording factory, by mode and the harness
    environment its region resolves from
    (`builds_the_agentcore_web_search_tool_on_bedrock_from_the_harness_environment`).
  - Not ported, because AgentCore web search is chosen from the model string only (see DIVERGENCES): "serves web_search
    on a BedrockModel instance from AgentCore, taking nothing from the model", "serves web_search from AgentCore for an
    AnthropicModel on a Bedrock client" and "serves web_search on an all-Bedrock ModelRouter and names the router when
    it cannot", whose second half is `names_a_model_router_when_it_cannot_serve_web_search`

### `integration/e2e.test.ts`

- Rust tests: `tests/live_harness.rs` (`#[ignore]`, per provider)
- Ported / total: 3 / 11
- Gaps:
  - "allows an approved tool call via interventions" is `live_interrupt_and_resume`, "persists sessions across agents"
    is `live_session_resume`.
  - Not ported: the shell tool, the two combined file/web/todos/subagent turns, `todo_write`, the project `AGENTS.md`
    injection, the denied call, the minted session id, memory across agents (covered offline in `agent/tests.rs` and the
    plugin tests).
  - Rust adds a `write`/`read` round trip and an MCP tool call per provider.
  - "serves web_search on bedrock from AgentCore" is `live_serves_web_search_on_bedrock_from_agentcore`.

### `integration/caching.test.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Gaps: "reads grow across turns" needs live cache metrics; the request shapes are covered offline in `models/tests.rs`
  and `agent/tests/openai_cache.rs`

### `integration/web-search.test.ts`

- Rust tests: `tests/live_harness.rs` (`live_agentcore_backend_returns_parsed_results`, `#[ignore]`)
- Ported / total: 1 / 2
- Gaps: "returns parsed results" calls Exa live; the Exa backend runs against a local rmcp server in
  `tools/web_search/tests.rs`; the AgentCore case is ported
