# Divergences from strands-ts

User-visible differences between the Rust harness and harness-ts at `d6c5fae7c`. Each entry says what differs, why, and
confirms that no cross-SDK wire or persisted format changes.

Rust-native differences that the design calls for (string slicing by `char`, `Result` instead of exceptions,
compile-time rejection of concurrent invocation) are not listed.

## Differences

### model strings

- `google/` fails with `model provider "google" is not supported in Rust yet`; a provider whose cargo feature is off
  fails with `model '<spec>' requires the strands-harness feature "<f>"` (the harness features share the `strands`
  names; `ollama/` and `litellm/` need `openai`)
  - Reason: Google comes later ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers));
    cargo features replace peer dependencies
  - Wire impact: None

### Cedar interventions

- Without the `cedar` feature a `.cedar` value fails with
  `Cedar policy '<p>' needs the strands-harness feature "cedar"; enable it to use Cedar interventions.`
  - Reason: Cargo feature instead of the optional npm dependency
  - Wire impact: None

### portable config

- Module references parse and round-trip, but `harness_agent_options_from_config` fails on the first one with
  `module references are not supported in Rust yet` (plus ` (language "<l>")`); an explicit `allowedTools: null`
  normalizes to an absent key
  - Reason: Loading TS or Python modules has no Rust equivalent yet
    ([RFC: portable config](../../team/designs/0022-rust-sdk.md#decision-portable-config)); `allowedTools` absent and
    `null` mean the same
  - Wire impact: None: the JSON both runtimes read is unchanged
- `agentConfig` applies `id`, `systemPrompt`, `printer`, `appState`, `modelState` and `messages`; other keys are warned
  about and ignored
  - Reason: Rust options are typed; TS spreads arbitrary keys into the SDK config
  - Wire impact: None

### sandbox tools

- Tools a sandbox vends are dropped after initialization only when the harness did not register that name itself
  - Reason: TS bug ([#6433](https://github.com/strands-agents/harness-sdk/issues/6433)): harness-ts drops its own tool
    when a sandbox vends the same name
  - Wire impact: None

### background tasks

- `background_tasks: Toggle::On(BackgroundTasksConfig::default())` is treated as `true` (agentic `*`); TS treats an
  empty config object as a policy with no agentic selector
  - Reason: `Toggle` folds `true` into the default config
  - Wire impact: None

### sessions

- A harness-built session writes compact JSON through `LocalFileStorage::new(dir).namespace("")`, the same paths as
  harness-ts's `FileStorage(dir)`
  - Reason: Same paths as harness-ts, so sessions resume across SDKs
    ([RFC: harness session layout](../../team/designs/0022-rust-sdk.md#decision-harness-session-layout))
  - Wire impact: None: snapshots parse in both

### tracing

- With `OTEL_TRACES_EXPORTER` set and no global `tracing` subscriber, the harness installs one with only the SDK's
  OpenTelemetry layer; when the program already installed a global subscriber, the harness wires nothing and warns that
  the program should add `TracerGuard::layer`
  - Reason: The SDK's spans are `tracing` spans and reach OpenTelemetry only through a subscriber layer; replacing the
    program's subscriber would take over its logging
  - Wire impact: None

### `supports_media`

- A model instance is judged by its model id with the Bedrock rule (`openai.` family means no media), so an
  OpenAI-on-Mantle instance reads as text-only; TS checks `instanceof BedrockModel`
  - Reason: No downcasting in Rust
  - Wire impact: None

### read paths

- Text slicing counts chars; `read` has no byte caps (as harness-ts) and reads text lossily, as `readText`
  - Reason: Rust strings
  - Wire impact: None

### web_fetch

- Network errors on the direct transport carry reqwest's message (the `HTTP <status> <reason>` and timeout texts match);
  an unknown transport is a deserialization error
  - Reason: reqwest replaces undici; `WebFetchTransport` is an enum
  - Wire impact: None
- With no summarizer resolved, the tool falls back to the calling agent's `aux_model` (its model by default)
  - Reason: TS always passes a resolved model; the cross-SDK aux-model rule
  - Wire impact: None

### web_search

- Exa failures carry the SDK `McpClient` error text where TS has the MCP SDK's
  - Reason: Different MCP client
  - Wire impact: None
- AgentCore web search is chosen from the model string only (`bedrock/`, `bedrock-mantle/` without native search, or a
  bare Bedrock id); a model instance or `ModelRouter` gets no built-in search, where TS also serves a `BedrockModel`, an
  `AnthropicModel` on a Bedrock or Mantle client, an `OpenAIModel` with `bedrockMantleConfig` and an all-Bedrock router
  - Reason: No downcasting in Rust, and a model does not expose its client's host; pass a model string or opt into Exa
  - Wire impact: None
- `MakeAgentCoreWebSearchOptions` takes `region` and an AWS `sdk_config` where TS takes `region` and a
  `BedrockAgentCoreClientConfig`; the client always makes 2 attempts, where a TS `clientConfig.maxAttempts` overrides
  it; a failure that isn't a service error reports the AWS SDK's error text, where TS has the JS SDK's
  - Reason: AWS SDK for Rust config shapes
  - Wire impact: None

### programmatic_tool_caller

- The tool is the SDK's `strands::vended_tools::programmatic_tool_caller` with harness-ts's description, its 15-minute
  run timeout and no per-call timeout. The SDK tool's differences from TypeScript (shared `InvocationState`, refusal
  texts, `monty` 1.5.0 with `eval`, the worker found through `Isolation` and the in-process fallback, the
  single-allocation memory limit in-process, the 128-level nesting bound, `<toolUseId>:call:<n>` call ids) are in
  [strands-rs/docs/DIVERGENCES.md](../../strands-rs/docs/DIVERGENCES.md) and apply here. In-process guest time stays at
  60 seconds, where harness-ts caps its WebAssembly fallback lower (`WASM_MAX_DURATION_SECS`)
  - Reason: The harness layers on the SDK tool instead of keeping a copy
  - Wire impact: None
- Against harness-ts the tool also streams what the code prints as `{"type":"print","text":...}` tool stream events,
  fails a run that ends with inner calls unfinished
  (`Execution error: the code ended with calls to '<n>' unfinished ...`), keeps the printed output before
  `Execution cancelled.`, logs unregistered `allowed_tools` names at debug, and takes a `tool_timeout` option
  - Reason: These are the SDK tool's behaviours (TypeScript #6419); harness-ts still has its own copy of the tool
  - Wire impact: None

### subagent

- A `ModelRouter` cannot be a preset or `Choice` model value
  - Reason: `SpecValue` holds model instances and strings
  - Wire impact: None

### `OPENAI_BASE_URL`

- The harness passes `OPENAI_BASE_URL` to the OpenAI provider as its base URL (Bedrock Mantle excluded); the SDK reads
  the same variable itself
  - Reason: Keeps the environment injectable in tests
  - Wire impact: None

### `mcp_servers`

- `HarnessAgentOptions::mcp_servers` takes `McpServersOption` (a path, a JSON map, or with `mcp` an SDK
  `McpServersSource`); without the `mcp` feature, setting it fails at `create_harness` with
  `mcp_servers needs the strands-harness feature "mcp"; enable it to connect MCP servers.`
  - Reason: One options struct across feature sets
  - Wire impact: None

### built-in plugins

- There is no `todos` built-in plugin and no harness `Todos` export: `builtinPlugins: ["todos"]` fails like any unknown
  name (`Unknown built-in plugin "todos". Available: environment.`); pass the SDK's
  `strands::vended_plugins::todos::Todos` in `plugins` instead
  - Reason: harness-ts keeps the deprecated built-in with a warning; the Rust crates are unreleased, so they carry no
    deprecated items
  - Wire impact: None: a portable config naming `todos` is rejected rather than read differently

### Claude on Bedrock

- The harness passes only the region to `AnthropicModel::bedrock`; the AWS SDK for Rust resolves the rest itself: the
  shared AWS config region (else `us-west-2`) when no `AWS_REGION`/`AWS_DEFAULT_REGION` is set, the
  `ANTHROPIC_BEDROCK_BASE_URL`, `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` and `AWS_ENDPOINT_URL` overrides in that order, and
  `AWS_BEARER_TOKEN_BEDROCK`
  - Reason: harness-ts resolves the config region and endpoint overrides before handing them to `AnthropicBedrock`,
    which does not read the AWS endpoint variables; the Rust client is the AWS SDK, which does
  - Wire impact: None

## Names

Renamed, Rust-only and unported public names. Renamed: `ToolConfig<C>` is `Setting<C>`; `Option` (subagent) is
`ChoiceOption` ([RFC: prelude clash renames](../../team/designs/0022-rust-sdk.md#decision-prelude-clash-renames));
`PresetOptions` is the `Preset` builder; `MakeWebFetchOptions` is the arguments of `web_fetch_tool(config, summarizer)`;
`read`, `write`, `edit` are the SDK's `strands::vended_tools::{read, write, edit}` and are not re-exported;
`exaWebSearch` is `web_search_tool()` (`mcp`), `makeExaWebSearch` is `search_tool(Arc::new(ExaBackend::new(key).with_url(..)))`; `makeAgentCoreWebSearch` is
`make_agent_core_web_search` (`bedrock` or `mantle`), and its backend is `AgentCoreBackend`;
`mcpServers: string | McpServersConfig` is `McpServersOption`. The subagent types (`AgentSpec`, `Choice`,
`ChoiceOption`, `Fixed`, `Inherit`, `Open`, `Preset`, `MakeSubagentOptions`, `SubagentTool`, `make_subagent`) are
re-exported from `strands`, as harness-ts re-exports them from the SDK; its `AgentBuilder` is the SDK's
`ChildAgentBuilder`. Rust-only: `McpServersMode` is public, because a public field takes it (harness-ts defines it
without exporting it); `Isolation`, `MONTY_WORKER_VERSION` and `MONTY_WORKER_ENV` (`tools::programmatic_tool_caller`),
`SearchBackend`/`SearchResult`/`WebSearchError` (`tools::web_search`). Not ported: `configureLogging` (a `tracing`
subscriber replaces it). Harness limits, URLs and texts that harness-ts keeps out of `index.ts` (`USER_AGENT`,
`MAX_BYTES`, `MAX_CHARS`, `WEB_FETCH_DESCRIPTION`, `EXA_MCP_URL`, `EXA_TOOL`, `MAX_CONCURRENT_TOOL_CALLS`,
`AGENTS_MD_CAP`, `DEFAULT_SUBAGENT_MAX_DEPTH`, `BUILTIN_TOOL_CONFIG_KEYS`) are crate-private.
