# Divergences from strands-ts

User-visible differences between the Rust SDK and strands-ts at `d6c5fae7c`. Each entry says what differs, why, and confirms that no cross-SDK wire or persisted format changes.

Rust-native differences that the design calls for (string slicing by `char`, `Result` instead of exceptions, compile-time rejection of concurrent invocation) are not listed.

## Wire and types

### JSON numbers

- Difference:
  - User-supplied numbers (tool input, JSON tool results, `appData`) can be written in a different form: JS writes
    `1e+21` and `18446744073709552000`, serde_json writes `1e21` and `1.8446744073709552e19`.
  - A bound moved into a description under `strict_tools` keeps the number as written: `{minimum: 1.0}` and
    `{minimum: -0.0}` where TS writes `{minimum: 1}` and `{minimum: 0}`, and an integer beyond ±2^53 stays exact where
    JS rounds it
- Reason: serde_json formats floats with the shortest round-trip form, not the ECMAScript algorithm
- Wire impact: None: every JSON reader parses both forms to the same value. Strands-owned fields are integers and match
  byte for byte. Fixture `tool_use_block_number_forms` checks value equality

### JSON key order

- Difference: An object with integer-like keys keeps its insertion order when Rust writes it; JS writes integer-like
  keys (`"1"`, `"10"`) first, in numeric order, then the others in insertion order, so `{"10","2","beta","1","alpha"}`
  is `1,2,10,beta,alpha` from TS
- Reason: serde_json with `preserve_order` keeps the order it built or read; JS object key order is fixed by the
  language
- Wire impact: JSON that TS wrote reads and writes back byte for byte, so stored sessions and snapshots round-trip
  unchanged. Only JSON Rust builds itself (tool input from a model, `appData` set in Rust) can order such keys
  differently, with equal values. Fixture `tool_use_block_integer_like_keys` checks both

### JSON strings and depth

- Difference: Text with a lone UTF-16 surrogate escape (`"\ud83d"`) fails to load; JSON nested deeper than 128 levels
  fails to load
- Reason: serde_json rejects invalid Unicode escapes and caps recursion
- Wire impact: Data only JS can produce (a lone surrogate cannot be a Rust `String`). Fixture
  `text_block_lone_surrogate` checks the error

### Base64

- Difference: Base64 text with characters outside both the standard and URL-safe alphabets fails to load; Node's
  `Buffer.from` skips them. Missing padding, the URL-safe alphabet and whitespace are accepted, as in Node, and writing
  is standard padded base64, as in TS
- Reason: Reject corrupt data rather than silently dropping characters
- Wire impact: Only malformed input, which TS never writes

### Input and structured output validation

- Difference:
  - Tool input validated against a schemars schema (`FunctionToolBuilder::input_schema_for`, `#[tool]`) and structured
    output are checked with JSON Schema.
  - The error text lists the violations (`Validation failed:\n- /age: "x" is not of type "number"`); TS shows zod's
    issue JSON.
  - Keys the schema does not forbid are kept in structured output, where zod strips them
- Reason: zod is TS-only; Rust validates the schema it sends to the model. Callers read the output through
  `structured_output::<T>()`, which ignores extra keys
- Wire impact: None: the text is model-facing feedback, not a cross-SDK format

## Agent loop

### Dropped agent stream

- Difference:
  - Dropping an `AgentStream` mid-invocation is a cancel: in-flight tool tasks are aborted, `AfterToolsEvent` does not
    fire for the abandoned batch, and history ending on a user turn is closed with the cancel message
    (`Cancelled by user` or the cancel's message), except while interrupts await a resume.
  - An assistant tool-use message and its results enter history together, so a drop between them leaves no dangling tool
    use.
  - The `MessageAddedEvent`s that had not finished (those messages and the cancel message) and a due
    `AfterInvocationEvent` run at the start of the next `invoke`, `stream` or `shutdown`, each from the callback the
    drop interrupted: callbacks that finished do not run again, the interrupted one runs again from its start.
  - An interrupted plugin initialization likewise continues with the plugin it interrupted.
  - TS on a consumer `break` without `cancel()` keeps running the loop to completion in `_streamCore`'s drain during
    tools, leaves the user turn open during model streaming, and fires `AfterToolsEvent` with
    `Tool execution interrupted` fallbacks
- Reason: `Drop` cannot run async hooks, and history must stay re-invokable without running more model calls after the
  consumer left ([RFC: drop guard](../../team/designs/0022-rust-sdk.md#decision-drop-guard))
- Wire impact: None: history uses the TS cancel shape

### `AgentResult` text log

- Difference: `AgentResult`'s text skips blocks other than text, reasoning and citations with the debug log
  `block=<toolUseBlock> | skipping content block type`; TS writes `Skipping content block type: toolUseBlock` through
  `console.debug` (`types/agent.ts:678`)
- Reason: The cross-SDK structured log format (`field=<value> | message`) through `tracing`
- Wire impact: None: debug log text only

### Agent as tool with several interrupts

- Difference: A sub-agent that stops with several interrupts registers all of them on the caller with scoped ids (so
  `AgentResult::interrupts` lists all), but the tool's outcome carries the first, so `InterruptEvent` fires for that
  one; TS's `InterruptError` carries all
- Reason: `ToolOutcome::Interrupt` holds one interrupt
- Wire impact: None

### Agent as tool with a session manager

- Difference:
  - `Agent::as_tool` on an agent that has a session manager and `preserve_context` other than `true` logs the conflict
    at error level and builds a tool whose every call returns the conflict text as an error result; TS throws from the
    `AgentAsTool` constructor.
  - `Agent::try_as_tool` returns the same text as an error, as TS throws it
- Reason: `as_tool` and `From<Agent> for ToolSource` are infallible conversions
- Wire impact: None: the error text is the TS text

### `isInvoking`

- Difference: There is no `Agent::is_invoking()`. `agent.isInvoking` is `agent.cancel_handle().is_invoking()`, as
  `agent.cancel()` is `agent.cancel_handle().cancel(..)`; hooks and tools read `event.agent().is_invoking()` and
  `ctx.agent().is_invoking()`
- Reason: An invocation borrows the agent mutably, so no caller can reach `Agent` while one runs and a method on it
  could only return `false`; a cloned handle can be read from another task
- Wire impact: None

## Hooks

### Hook panics and errors

- Difference:
  - A panicking hook propagates to the caller of `invoke` or the stream's consumer, also on a tool call's task; only a
    panic inside a tool's body becomes an error result (`Error: ..` text is the panic message).
  - A hook error on a per-tool event stops the batch (sequential: later calls do not run; concurrent: calls still
    running are aborted and end as `Tool execution interrupted`), `AfterToolsEvent` fires, and the invocation fails with
    the error
- Reason: TS has no panics; a throw from a per-tool hook propagates out of the executor generator and the agent loop, as
  here
- Wire impact: None

## Tools

### Tool event back-pressure

- Difference: A tool's stream events wait in a bounded channel (one slot per call) until the agent stream is polled
- Reason: TS pulls each tool generator, so a tool never runs ahead of a slow consumer
- Wire impact: None

### Concurrent tool interrupts

- Difference: When several tools of one concurrent batch interrupt, an `InterruptEvent` fires for every interrupt; TS
  rethrows only the last tool's `InterruptError`, so it fires events for that tool's interrupts only.
  `AgentResult::interrupts` is the same in both (every unanswered interrupt)
- Reason: All interrupts are registered either way; reporting every one is consistent with the result
- Wire impact: None

### `#[tool]` input schemas

- Difference:
  - An `Option<T>` parameter is optional and nullable (`{"type": ["string", "null"]}`), where zod's `.optional()` writes
    `{"type": "string"}`; `null` and a missing key both mean `None`.
  - Struct-typed parameters get `additionalProperties: false` only when the struct declares `deny_unknown_fields`, where
    every zod object has it; the root input object always has it.
  - Property keys follow schemars' order (`type` before `description`)
- Reason: The schema is what schemars derives from the Rust types, normalized as `tools::schema_for` does
- Wire impact: None: tool specs are model-facing, not a cross-SDK wire or persisted format

### `#[tool]` descriptions and errors

- Difference:
  - A `#[tool]` without a doc comment or `description = ".."` (or with an empty override) does not compile; TS `tool()`
    defaults the description to `""` and the registry rejects the tool when the agent is built.
  - Registry validation errors name the tool: `tool_name=<name> | Tool description must be a non-empty string` (the TS
    text, which TS tests match as a substring, after the prefix).
  - A `#[tool]` body may return any `E: Into<BoxError>` (`String`, `&str`, `BoxError`), each an error result with
    `Error: <message>`
- Reason: Fail at compile time what fails at construction anyway; name the tool in an error that otherwise does not say
  which
- Wire impact: None: compile-time checks and error text

## Models

### Lone surrogates in requests

- Difference:
  - No repair pass before a model call or token count: a Rust `String` is always valid UTF-8, so a request cannot hold a
    lone UTF-16 surrogate.
  - Text with a lone surrogate escape fails to load (see JSON strings and depth), and length-based cuts fall on
    character boundaries. strands-ts sends lone surrogates in messages, the system prompt and tool specs as U+FFFD and
    warns once
- Reason: `String` cannot represent a lone surrogate
- Wire impact: None: nothing is persisted or sent differently

### Retry strategy names

- Difference: The duplicate-strategy warning and the attach error name the strategy by `name()`
  (`strands:default-model-retry-strategy`); TS uses the class name
- Reason: No constructor name without `Any`
- Wire impact: None

### Long retry waits

- Difference: A retry wait longer than 2^31 - 1 ms (about 24.8 days) lasts the full delay; strands-ts waits at most
  that long, the largest `setTimeout` delay ([#6937](https://github.com/strands-agents/harness-sdk/pull/6937))
- Reason: The tokio timer has no such limit
- Wire impact: None

### Bedrock error mapping

- Difference: A `ThrottlingException` that rejects the request itself (HTTP 429, after the AWS SDK's own retries) is a
  `ModelThrottledError`, and a connection failure or timeout is a `ModelNetworkError`, so the default model retry
  strategy retries both. strands-ts maps only the in-stream `throttlingException` and rethrows the others unchanged
  (they become a plain `ModelError`)
- Reason:
  - TS bug ([#6424](https://github.com/strands-agents/harness-sdk/issues/6424)): a throttle that rejects the request is
    never retried.
  - The Anthropic and OpenAI providers classify throttles and transport failures the same way
    ([RFC: own HTTP providers](../../team/designs/0022-rust-sdk.md#decision-own-http-providers)), and the Python SDK
    maps both throttle paths
- Wire impact: None

### Bedrock user agent

- Difference: Requests carry the SDK app name `strands-agents-rust-sdk` (`app/strands-agents-rust-sdk` in the user
  agent) unless `sdk_config` sets one; TS sets `customUserAgent: 'strands-agents-ts-sdk'` and appends it to a caller's
  agent
- Reason: The Rust AWS SDK has an app name, not a free-form user agent string
- Wire impact: None

### Bedrock cache warning field

- Difference: The warning that a Nova model takes no tool-level cache point names the setting `tools_ttl=<..>`; TS
  writes `toolsTTL=<..>`
- Reason: The Rust option is `CacheConfig::tools_ttl`
- Wire impact: None: log text only

### Cache TTL order

- Difference:
  - A `cache_config` whose own section TTLs put a longer one after a shorter one (`tools_ttl("5m")` with
    `messages_ttl("1h")`) is an error from `AnthropicModel::new`, `AnthropicModel::bedrock` and each provider's
    `update_config`, as TS throws from its constructors and `updateConfig`.
  - `BedrockModel::new` logs the error at error level instead and every request fails with it before anything is sent.
  - The error and the warnings for a raised or lowered inherited TTL name the Rust fields
    (`cache_config.tools_ttl=<5m>`, `section=<tools_ttl>`); TS writes `cacheConfig.toolsTTL` and `section=<toolsTTL>`
- Reason: `BedrockModel::new` is infallible public API; the Rust options are `CacheConfig::tools_ttl`,
  `system_prompt_ttl` and `messages_ttl`
- Wire impact: None: the cache points sent are the same; error and log text only

### Bedrock response JSON

- Difference:
  - Converse (non-streaming) tool inputs and `additionalModelResponseFields` arrive through the AWS SDK's unordered
    document type, so their key order can differ from the service's; guardrail trace automated-reasoning findings keep
    only their kind (`{"valid": {}}`).
  - Streamed tool input is a string and keeps its order
- Reason: The Rust SDK models documents as hash maps and the findings as deep nested unions
- Wire impact: Values are equal; only key order and the finding details differ

### Anthropic transport errors

- Difference: A connection failure or timeout (after the transport's own retries), or a stream that breaks while its
  body is read, is `ModelNetworkError`; strands-ts lets the SDK's `APIConnectionError` through, which aggregation wraps
  as `ModelError`. The default retry strategy therefore retries them
- Reason: Transport failures are `ModelNetworkError`
  ([RFC: own HTTP providers](../../team/designs/0022-rust-sdk.md#decision-own-http-providers))
- Wire impact: None: error types only

### Anthropic credentials

- Difference: `AnthropicModel::new` reads only the `api_key` and `auth_token` options and
  `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`, and fails with `Anthropic API key is required ...` when none is set.
  strands-ts leaves credentials to `@anthropic-ai/sdk`, which also resolves the `credentials`, `config` and `profile`
  client options, `ANTHROPIC_PROFILE`, the Workload Identity Federation environment variables and on-disk profiles; with
  no credential, the first request fails with `Could not resolve authentication method`
- Reason: Rust builds its own HTTP client, so there is no SDK credential resolver
  ([RFC: own HTTP providers](../../team/designs/0022-rust-sdk.md#decision-own-http-providers))
- Wire impact: None: request headers only

### Anthropic option names in messages

- Difference: Error texts that name TS options use the Rust names:
  `pinned by client_config.default_headers['anthropic-version']`, `the default for strands <version>` (TS names the
  `@anthropic-ai/sdk` version) and a Rust-shaped pin hint that keeps `'anthropic-version': '2023-06-01'`
- Reason: The Rust options have Rust names and there is no Anthropic SDK version
- Wire impact: None: message text only

### OpenAI chat tool calls

- Difference:
  - Chat Completions buffers tool calls by their `index` until the finish reason, then closes the text block and emits
    each call as its own start, input deltas and stop, in the order the calls began; a later delta that repeats a call's
    id and name adds to that call, and a new id on an index already in use starts a new call.
  - A message with text and parallel tool calls keeps the text and every call; strands-ts keeps only the last call and
    loses the text in aggregation
- Reason: TS bug ([#4975](https://github.com/strands-agents/harness-sdk/issues/4975), fixed after the pin by
  [#4980](https://github.com/strands-agents/harness-sdk/pull/4980))
- Wire impact: Stream events only: a text block stops before the first tool use start, and tool use events arrive
  together with the finish reason, one closed block per call

### OpenAI transport errors

- Difference: Connection failures and timeouts (after the transport's own retries) are `ModelNetworkError`; strands-ts
  lets the SDK's `APIConnectionError` through, which aggregation wraps as `ModelError`. A cancelled request ends with
  `ModelError` `Request was aborted.`
- Reason: Transport failures are `ModelNetworkError`
  ([RFC: own HTTP providers](../../team/designs/0022-rust-sdk.md#decision-own-http-providers))
- Wire impact: None: error types only

### OpenAI option names in messages

- Difference: Texts that name TS options use the Rust names: `'api_key' option (string or function)`,
  `'api_key' cannot be combined with Bedrock Mantle`, `client_config must not contain base_url for Bedrock Mantle`,
  `Pass 'region' in BedrockMantleConfig`, `cannot be changed via update_config`,
  `Failed to get token from 'api_key' function`, and the Chat Completions tool-limit warning and rejection hint, which
  name `api: OpenAIApi::Responses` where TS writes `api: 'responses'`
- Reason: The Rust options have Rust names
- Wire impact: None: message text only

### Bedrock Mantle construction

- Difference: A Mantle model is built with `OpenAIModel::bedrock_mantle(options, BedrockMantleConfig)` behind the
  `mantle` cargo feature; TS passes `bedrockMantleConfig` in the `OpenAIModel` options
- Reason: Cargo features must be additive: a field that exists only with `mantle` on an exhaustive options struct breaks
  struct literals in crates built without it, and keeping Mantle out of `openai` leaves the AWS signing crates out of
  OpenAI-only builds
- Wire impact: None: construction API only

### Anthropic on Bedrock InvokeModel

- Difference:
  - Claude on Bedrock's InvokeModel API is built with `AnthropicModel::bedrock(options, AnthropicBedrockConfig)` (with
    the `anthropic` and `bedrock` features); TS passes an `AnthropicBedrock` client from `@anthropic-ai/bedrock-sdk` in
    `client` and recognizes it by class name or base URL.
  - The AWS SDK for Rust signs and retries; without a region the shared AWS config's region, else `us-west-2`, applies
    (the Bedrock SDK defaults to `us-east-1`), and `client_config` fields other than `anthropic-beta` default headers
    are rejected
- Reason: Rust has no client injection, and the AWS SDK already resolves credentials, endpoints and bearer tokens for
  `BedrockModel`
- Wire impact: None: the request body (`anthropic_version`, `anthropic_beta`, no `model` or `stream`) is what
  `AnthropicBedrock` sends

### Model routing labels

- Difference: Candidate labels in router logs and errors (`candidate=<..> is stateful`, `.. repeats a model ..`) use the
  model id (`us.amazon.nova-lite-v1:0`); TS writes `<provider class>/<model id>`
  (`BedrockModel/us.amazon.nova-lite-v1:0`). A nested router without a name is `ModelRouter` in both
- Reason: Rust models have no class name
- Wire impact: None: log and error text only

### Classifier strategy question placement

- Difference: The routing question is in the structured-output tool description, not the nested `candidate` schema
  description
- Reason: Keep routing instructions separate from the answer shape so models do not collapse the one-field object
  ([#6767](https://github.com/strands-agents/harness-sdk/issues/6767))
- Wire impact: Model-facing descriptions only; the nested answer shape and persisted data are unchanged

### Classifier strategy invalid answer

- Difference: Declined answers log `reason=<no_structured_answers>`, `reason=<invalid_answer_shape>` or
  `reason=<invalid_answer_value>`; provider failures still log only their error type
- Reason: Diagnose rejected answers without logging request content, candidate evidence or provider error messages
  ([#6767](https://github.com/strands-agents/harness-sdk/issues/6767))
- Wire impact: None: warning text only

### Image detail

- Difference:
  - `ImageBlock` has an optional `detail` (`ImageDetail`: `low`, `high`, `auto`) that `OpenAIModel` sends as
    `image_url.detail` (Chat Completions) and `input_image.detail` (Responses), as strands-ts does after
    [#6830](https://github.com/strands-agents/harness-sdk/pull/6830).
  - Without a detail the requests are unchanged: unlike the Python SDK, Chat Completions sends no `detail` rather than
    `auto`
- Reason: Ported from the Python SDK ([#4966](https://github.com/strands-agents/harness-sdk/pull/4966)); OpenAI treats a
  missing detail as `auto`
- Wire impact: Image blocks without a detail serialize unchanged. A block with one writes `"detail"` after `source`, the
  Python SDK's key

## Middleware and background tasks

### Middleware stage events

- Difference:
  - Hooks fire on the stream updates and content blocks that come out of the `InvokeModelStage` chain, and on the tool
    stream updates that come out of `ExecuteToolStage`; any other record a Wrap handler injects is passed to the agent's
    stream without hooks.
  - TS fires hooks on every event object that reaches the loop.
  - Hook events borrow the agent, so the chain carries owned records and the loop rebuilds the hook event from the
    record
- Reason: Middleware cannot hold the agent mutably while the loop fires hooks
- Wire impact: None

### Background task cancellation

- Difference: A background tool that fails after its task was cancelled settles the task as `cancelled`; any other error
  result is `failed` with `toolError`. TS settles as `cancelled` when the tool's error is named `AbortError`, even if
  nothing cancelled the task
- Reason: Rust tools return error values, not typed exceptions, so there is no `AbortError` to inspect
- Wire impact: None: task records keep the TS shape and values

### Background tasks at shutdown

- Difference:
  - `Agent::shutdown` and dropping the agent cancel every unfinished background task (status `cancelled`) and stop its
    execution; TS leaves executions running after `shutdown`.
  - A stream dropped mid-invocation runs its deferred `AfterInvocationEvent` with a cancelled signal, so it does not
    wait for background tasks
- Reason: A tokio task would otherwise keep the tool, model and plugins alive after the agent is gone
- Wire impact: Cancelled tasks are persisted in app state as TS persists a cancel

### Management tool name

- Difference: The management tool defaults to `manage_background_task`; strands-ts and strands-py default to
  `strands_manage_background_task`. `manage_tool_name` sets either name
- Reason: The harnesses use `manage_background_task` ([#6528](https://github.com/strands-agents/harness-sdk/pull/6528)),
  and strands-harness gets it from this default instead of setting it; the TS and Python SDKs keep the old default so
  existing sessions don't break
- Wire impact: The name is written into conversation history and completion records, so a session saved by a default TS
  or Python SDK agent needs `manage_tool_name: Some("strands_manage_background_task")` to resume in Rust

### Background tasks option names in messages

- Difference: The error for a management tool name that another tool already has names the Rust field:
  `manage_tool_name=<lookup> | tool already registered`; TS writes `manageToolName=<lookup>`
- Reason: The Rust option is `BackgroundTasksConfig::manage_tool_name`
- Wire impact: None: message text only

## Interventions

### HITL classifier failure log

- Difference: The warning when a classifier fails adds the error:
  `tool=<..>, error=<..> | classifier failed, defaulting to approval required`; TS logs only the tool
- Reason: The error is the only clue to a misconfigured classifier
- Wire impact: None: log text only

### Cedar option names in messages

- Difference: The error for setting both principal options names the Rust field:
  ``Provide either `principal` or `principal_resolver`, not both``
- Reason: The Rust options have Rust names
- Wire impact: None: message text only

### Cedar call counts

- Difference: `CedarAuthorization` reads an agent's call counts from its app state on every call; TS caches them per
  agent object after the first read, so a value written to `cedar-authorization` mid-session (by the caller or a session
  restore into the same agent) takes effect in Rust at once and in TS only for an agent the handler has not seen
- Reason: Keying on agent identity needs `Any` or pointer identity; app state already holds the counts per agent
- Wire impact: None: the persisted counts are the same

### Dogwood option names in messages

- Difference: `DogwoodAuthorization` configuration errors name the Rust fields:
  ``Provide either `principal` or `principal_resolver`, not both``, `` Provide either `action_schema` or `tools` ``,
  `` `entities` requires `action_schema` ``,
  `` `namespace` applies to a generated schema; a hand-written `action_schema` declares its own ``
- Reason: The Rust options have Rust names
- Wire impact: None: message text only

### Dogwood tools

- Difference: `DogwoodAuthorizationConfig::tools` takes `ToolSpec`s; pass a tool as `tool.tool_spec()`. TS accepts tools
  and specs mixed
- Reason: The config is a plain data struct, and `Tool` is a trait object
- Wire impact: None

### Dogwood engine and `context.system.now`

- Difference:
  - `DogwoodAuthorization` runs the 1.2 engine (`dogwood-ops` 1.2, the only release on crates.io, and its
    `dogwood-language`); strands-ts runs `@aws/dogwood-wasm` 1.1.
  - A call without arguments sends `input` as an empty record, which `dogwood-ops`'s own live authorizer would drop.
  - The 1.2 engine checks that a request's context conforms to the action schema, so for an action whose context
    declares `system` the handler supplies `context.system.now`, the event time as a Cedar `datetime`, and a policy can
    read it.
  - On 1.1 `system` is never supplied and a policy reading it fails closed.
  - A generated schema declares an object parameter as a record type (`type http_request_Input_headers = {..}`) where
    TS's generation declares an entity type, so the object the model sends conforms; `has` and attribute reads behave
    the same.
  - The engine also rejects context the schema does not declare, so with a generated schema a `context_enricher` that
    returns fields denies every call
    (`nonconforming request: .. has the attribute `session`, which its type .. does not declare`); declare `session` in
    a hand-written `action_schema` to use one, as TS allows only on 1.1
- Reason: The 1.2 engine denies a nonconforming request or logged field rather than deciding it
- Wire impact: None: the temporal record (`logged`) is the same; only the per-decision context gains `system`

### Dogwood engine failure

- Difference:
  - A panic inside the Dogwood engine denies the call (`Dogwood evaluation panicked; denying`) and latches the handler
    so every later call denies; TS latches on a WebAssembly trap
    (`Dogwood evaluation trapped the wasm module; denying`).
  - A tool input that is not a JSON object denies with `Dogwood could not decide: invalid type: .., expected a map`
    (serde's text)
- Reason: Rust runs the engine natively, so a panic is the counterpart of a trap
- Wire impact: None: message text only

## A2A

### A2A protocol version

- Difference: Rust speaks A2A 1.0 only, through the official Rust SDK (a2a-rs: `a2a-lf`, `a2a-client-lf`,
  `a2a-server-lf`). The agent card lists the JSON-RPC interface at `protocolVersion` 1.0 only, where TS lists it at 1.0
  and again at 0.3. `A2AAgent` reads only a 1.0 agent card (`supportedInterfaces`) and sends `A2A-Version: 1.0`;
  given an A2A 0.3 card it fails before any message with an error that says Rust A2A requires A2A 1.0;
  `A2AServer` refuses a request without that header, which is how a 0.3 peer calls, with `-32009` (version not
  supported). TS and Python keep A2A 0.3 peers working through their SDKs' 0.3 compatibility layers
- Reason: a2a-rs has no A2A 0.3 compatibility layer, and Rust A2A was never released on 0.3
- Wire impact: Yes: a Rust client or server cannot talk to a peer that speaks only A2A 0.3. Between 1.0 peers the card,
  method names, parts, task states and error codes are the 1.0 ones

### A2A client configuration

- Difference: `A2AAgentConfig::headers` (and the same field on an `a2a_client` endpoint) sets headers sent with every
  request, the card fetch included; TS takes an `@a2a-js/sdk` `ClientFactory`. Both keep every request on the agent
  card's origin (scheme, host and effective port): they skip interfaces on another origin or with credentials in their
  URL, fail a redirect to another origin, and report a non-A2A HTTP error as `HTTP <status> (response body withheld)`.
  Rust returns the card as served and uses a filtered copy internally; TS callers see the filtered card. Rust follows
  same-origin redirects; TS in a browser fails every redirect. A custom TS card resolver or transport makes its own
  requests
- Reason: Rust has no `@a2a-js/sdk`; headers cover bearer and API-key authentication without a dependency on a2a-rs.
  The headers are credentials for the allowlisted endpoint, and reqwest and `fetch` keep every header but
  `Authorization` on a cross-origin redirect. A browser returns an `opaqueredirect` response, which hides the
  destination, so TS cannot check it there
- Wire impact: A card whose only A2A interface is on another origin cannot be called from either SDK. In a browser, a TS
  client cannot reach an agent whose endpoint redirects

### A2A server transport

- Difference: `A2AExpressServer` is `A2AServer` itself: `host` and `port` (default `127.0.0.1:9000`) configure
  `serve()`, and `router()` returns the axum routes to mount in your own app, as `createMiddleware()` returns an Express
  router. There is no `userBuilder`: add authentication as axum middleware around `router()`. `serve()` runs until the
  server fails; abort its task to stop it, where TS takes an `AbortSignal`
- Reason: The a2a-rs transport is axum routers, so the Rust server is axum's, as the TS one is Express's
- Wire impact: None

### A2A executor agents

- Difference: `AgentFactory` returns a Strands `Agent`; TS accepts any `InvokableAgent`
- Reason: Rust has no `InvokableAgent` trait yet
- Wire impact: None

### A2A request handling

- Difference: The a2a-rs `DefaultRequestHandler` runs each request. A failed execution reaches the caller as a JSON-RPC
  error with the agent's message, and the stored task turns `TASK_STATE_FAILED` with the status message
  `Internal error`; `@a2a-js/sdk` reports a failed task whose status message names the error
- Reason: a2a-rs keeps server error details out of stored tasks
- Wire impact: Only the text of a failed task's status message

### A2A interrupted tasks

- Difference: A run that stops on an interrupt (a tool, hook or intervention, such as `handoff_to_user`) ends its task
  `TASK_STATE_FAILED` with the status message `The agent stopped to ask for input, which this server cannot take over
  A2A yet. ...`, and the executor drops the context's agent, so the next message on that `contextId`, including one
  already queued behind the interrupted run, starts a new conversation. TS and Python park the task as
  `input-required` and take the answer by `interruptId`
- Reason: The Rust executor has no interrupt round trip yet, so `input-required` would invite an answer it cannot take.
  `Agent` has no public way to clear a pending interrupt and keep the conversation, and the conversation ends on a tool
  use with no result, so it is dropped
- Wire impact: Yes: an interrupted task is `failed`, not `input-required`, and the context's history is lost

### A2A task store

- Difference: A custom store implements the a2a-rs `TaskStore` trait (`create`, `update`, `get`, `list`,
  `begin_cancel`), re-exported as `strands::a2a::TaskStore`; the `@a2a-js/sdk` store has `save` and `load`
- Reason: The a2a-rs request handler lists tasks and cancels them atomically through the store
- Wire impact: None

### A2A file parts

- Difference: A raw part whose media type maps to a format the Rust media enums cannot hold
  (`application/octet-stream`, `audio/aiff`, `image/tiff`) is skipped with
  `part_kind=<raw> \| failed to convert A2A part to content block`; TS builds a block with the raw MIME subtype as its
  format
- Reason: The format enums hold only the formats the providers accept
- Wire impact: None

### `a2a_client` error text

- Difference: Failures read `Failed to send message to '<url>': <error>`; TS writes `String(error)`, which prefixes the
  JS class (`Error: ..`), and keeps the error as `cause`
- Reason: A tool error carries its message
- Wire impact: None: model-facing text only

## Context

### Context retrieval patterns

- Difference: `retrieve_context` compiles `pattern` with the Rust `regex` crate; a JS-only construct (look-around,
  backreferences) is searched as a literal, where TS `RegExp` would match it as a pattern. Invalid patterns fall back to
  a literal in both
- Reason: No JS regex engine; `regex` is linear-time
- Wire impact: None

### Agentic context tools

- Difference:
  - `summarize_context`, `truncate_context` and `pin_context` edit a working copy of the history (without the calling
    assistant message, as TS appends it after the batch); the agent installs the copy when the batch ends, before an
    interrupt stops the turn and before the assistant message and results are appended.
  - TS tools edit `agent.messages` while they run, so a hook that reads the history between the tool and the end of the
    batch sees the edit earlier in TS
- Reason: Tools get a messages snapshot
  ([RFC: two agent views](../../team/designs/0022-rust-sdk.md#decision-two-agent-views),
  [RFC: agentic context working copy](../../team/designs/0022-rust-sdk.md#decision-agentic-context-working-copy))
- Wire impact: None: the history after the batch, and the history a session saves at an interrupt, are the same

### Context manager logs

- Difference: Offload and summary log lines name the model by `model_id` (`model=<claude-sonnet-5-5>`); TS prints the
  provider class name
- Reason: No constructor name without reflection
- Wire impact: None

### Offload placeholders

- Difference: A placeholder is a `TextBlock` whose `offloaded` field is `Some(Offloaded)`; TS has an `OffloadedBlock`
  subclass of `TextBlock`. The archive reference is `Offloaded::reference` (serialized `ref`, a Rust keyword)
- Reason: Rust has no subclassing, and a field keeps every reader that matches `ContentBlock::Text` working
- Wire impact: None: the JSON is the same

### Offload conditions

- Difference: `OffloadConditions` fields take a `ConditionValue` (a number or a `"N%"` string), so an unknown condition
  name does not compile and the TS `unknown condition` error has no counterpart; values are checked when `when` runs,
  with the TS error texts
- Reason: Typed struct fields
- Wire impact: None

### Server-side summary model check

- Difference: A server-side summary replays on the agent's model when the summarizer is the same instance or reports the
  same `model_id`; TS also requires the same provider class, so a different provider with the same model id summarizes
  server-side in Rust
- Reason: No constructor identity without reflection
- Wire impact: None

### Deferred tool loading target

- Difference: `DeferTarget` is `ToolSpecs` or `Tools(list)`, so the TS rejection of another offload target
  (`'toolResults'`) cannot be written; `DeferConditions` takes `ConditionValue`s like `OffloadConditions`, with the TS
  rejection texts
- Reason: Rust types rule out the malformed target
- Wire impact: None

### Deferred tools per agent

- Difference: `Offload::defer` records the tools each agent's latest model call deferred by agent id; TS keys the record
  by agent object, so two agents with the same id sharing one `ContextManager` share the record in Rust
- Reason: No object identity for a `LocalAgent` across hook and middleware calls
- Wire impact: None

### `load_tools` input errors

- Difference: A `load_tools` call whose input fails its schema (no `names`, an empty list) is answered with the SDK's
  JSON-schema validation text; TS answers with zod's
- Reason: No zod
- Wire impact: None: error text only

### Shared context manager

- Difference:
  - One `ContextManager` instance given to several agents makes an archive per agent, and each agent's hooks,
    strategies, `retrieve_context` tool and session manager use that agent's archive; `ContextManager::archive()`
    returns the archive of the agent attached last, as the TS getter does.
  - TS strategies read the instance's latest archive and the retrieval tool is built once, from the first agent's
    archive, so the first agent offloads into the last agent's archive and the later agents' `retrieve_context` reads
    the first one's
- Reason: TS bug ([#6431](https://github.com/strands-agents/harness-sdk/issues/6431)): offloaded content lands where its
  agent cannot read it back
- Wire impact: None: archive keys are per agent in both

### Context injector history write

- Difference:
  - A `ContextInjector` block reaches the model input at once and the stored conversation when the model call ends
    (before `ModelMessageEvent` hooks; also on a cancelled or interrupted call at the next `BeforeModelCallEvent` or
    `AfterInvocationEvent`); TS writes the history before the call.
  - Hooks that read history during the model stream see the message without the block
- Reason: Middleware gets a `ToolAgent` snapshot, not the `LocalAgent`, so the plugin writes the block from its
  SDK-first hooks, matched by tracking id and in the injectors' order
- Wire impact: None: the persisted message is the same

### No `stash` config key

- Difference: The archive is configured only through `ContextManagerConfig::archive` (`ArchiveConfig`); TS still accepts
  the pre-rename `stash` key and getters (`contextManager.stash`, `stashIsDurable`, `ArchiveConfig as StashConfig`) with
  a deprecation warning
- Reason: The Rust crate has no released API under the old name to keep working
- Wire impact: None: config only

### No snapshot `stash` fallback

- Difference: A snapshot's archive is read only from `data.archive`; TS also restores inline data written under the
  pre-rename `data.stash` key (`archive ?? stash`)
- Reason: No Rust release wrote `stash`, and new snapshots from either SDK write `archive`
- Wire impact: A snapshot written before the TS rename restores without its inline archive entries in Rust

## Storage and sessions

### Namespaced storage

- Difference:
  - `NamespacedStorage` (TS `namespace(storage, prefix)`) strips a trailing `/` from its prefix, so `list` and `search`
    through a view created with `"a/"` return correct relative keys; TS builds the separator `a//` and cuts one
    character too many from listed keys (`a/abc` lists as `bc`) and its search filter matches nothing.
  - The view also rejects a key with no segments (`""`, `"/"`) with `Storage key must not be empty`; TS forwards
    `prefix/` and reads or writes the key `prefix` outside the namespace
- Reason: TS bugs: a prefix ending in `/` cuts listed keys short
  ([#5685](https://github.com/strands-agents/harness-sdk/issues/5685)), and an empty key reaches the parent key
  ([#6425](https://github.com/strands-agents/harness-sdk/issues/6425))
- Wire impact: None: the keys written are the same; only listed and searched keys and the empty-key case differ

### Local file storage

- Difference:
  - `delete` of a key under a path that is a file (`file/child`) is a no-op, as for any missing key; TS
    `rm({ force: true })` ignores only `ENOENT`, so it reports `ENOTDIR` as a `StorageError`.
  - `read` already treats `ENOTDIR` as missing in both.
  - A key, prefix or namespace segment the platform reads as more than one plain name (a Windows drive prefix such as
    `C:`) is rejected with `Invalid storage key '<key>': '<segment>' is not a plain path segment`, since joining it
    would leave the base directory; TS concatenates strings
- Reason: `delete` is a no-op for keys that do not exist, and `read` of the same key returns `None`
- Wire impact: None

### Session reads

- Difference: A snapshot or manifest whose JSON parses but does not have the snapshot shape (a missing `appData`, `data`
  not an object) fails to load with `Corrupted JSON at '<key>'`; TS `JSON.parse` returns it unchecked and fails later,
  or not at all
- Reason: `Snapshot` is a typed struct
- Wire impact: None: TS always writes the full shape

## Sandbox

### Sandbox process kill

- Difference:
  - On timeout or abort the local sandbox kills the command with `SIGKILL` at once; TS sends `SIGTERM`, and its
    scheduled `SIGKILL` never fires, so a command that ignores `SIGTERM` keeps running.
  - A cancel signal that has already fired fails before the command is spawned; TS spawns it and kills it at once
- Reason: TS bug ([#6426](https://github.com/strands-agents/harness-sdk/issues/6426)): the escalation it schedules never
  runs, and the call has already returned, so Rust does not wait the second
- Wire impact: None: process handling only

### Process-group kill

- Difference:
  - On unix a timeout, an abort or a dropped execution kills the command's whole process group (`SIGKILL` to the group),
    so the processes a shell command, an interpreter or a `bash` session started end with it; strands-ts signals only
    the direct child and leaves them running, including a background job that holds the output pipes.
  - A process that moves itself to another group (`setsid`) is not reached; off unix only the child is killed, as in TS.
  - Each spawned process leads its own group, so it does not receive a terminal's `Ctrl-C` aimed at the host program
- Reason: TS bug ([#5044](https://github.com/strands-agents/harness-sdk/issues/5044)): orphaned commands keep running
  after the call failed
- Wire impact: None: process handling only

### Sandbox file listing order

- Difference: `NotASandboxLocalEnvironment::list_files` sorts names case-insensitively, then lowercase first; TS uses
  ICU `localeCompare`, which can order some punctuation and non-ASCII names differently
- Reason: No ICU collation in the crate
- Wire impact: None: listing order only

## MCP

### MCP handshake

- Difference: An `McpClient` always uses the `initialize` handshake at protocol 2025-11-25; strands-ts negotiates
  (`versionNegotiation: 'auto'`) and can use the 2026-07-28 `server/discover` lifecycle
- Reason: rmcp delivers 2026-07-28 list-changed notifications only on listen subscriptions; the `initialize` lifecycle
  works with every server generation
- Wire impact: None: MCP protocol traffic, not a Strands format

### MCP tool-list changes

- Difference: A refresh that completes while the agent is idle reaches the registry at the agent's next `&mut` use: a
  model call, a direct tool call (`agent.tool(..)`) or `tool_registry_mut()`. Until then `tools()` and `tool_registry()`
  list the old tools; strands-ts swaps a refresh in at once, so `agent.tools` sees it while idle. During an invocation
  both apply it before the next model call or when the invocation ends
- Reason: The registry is owned by the agent behind `&mut`; a notification task queues the change instead
- Wire impact: None

### MCP initialization retry

- Difference: After one MCP client fails to list its tools, a later `initialize` lists every client again and succeeds
  once the server is back; strands-ts keeps the tools of the clients that succeeded and fails every retry with a
  duplicate-name error
- Reason: TS bug ([#3710](https://github.com/strands-agents/harness-sdk/issues/3710))
- Wire impact: None

### MCP config regexes

- Difference: `toolFilters` patterns in `load_servers` configs use the Rust `regex` syntax (no look-around or
  backreferences), and the text after `Server "<name>": invalid regex in toolFilters.<key>: "<pattern>": ` is the
  `regex` crate's error
- Reason: No JavaScript regex engine in Rust
- Wire impact: None: config input; patterns in the common subset behave the same

### MCP transports

- Difference:
  - A transport passed as one `rmcp` instance (`McpTransport::new`) cannot start twice, so `connect(true)` fails with
    `MCP transport already started and cannot start again; ...`; strands-ts reuses the instance (which works for stdio).
  - The built-in stdio, SSE and streamable HTTP transports and `McpTransport::from_fn` start afresh on every connect
- Reason: Rust transports are consumed when a connection starts
- Wire impact: None

### MCP request texts

- Difference: Transport failures and timeouts carry rmcp's and reqwest's texts (for example
  `Request timed out after 300ms`), not the TS SDK's
- Reason: Different client libraries
- Wire impact: None: error text for logs and model-facing tool errors

### MCP output-schema texts

- Difference: The text after `Structured content does not match the tool's output schema: ` lists the `jsonschema`
  crate's errors (`/temperature: 72 is not of type "string"`, joined with `; `); strands-ts shows the vendor validator's
  (AJV) text. Codes and the prefix match
- Reason: No AJV in Rust
- Wire impact: None: error text for logs and model-facing tool errors

### MCP client-credentials discovery

- Difference: Protected-resource and authorization-server metadata that names a private address is refused unless the
  server URL is of the same class or `McpClientCredentials::allow_private_addresses` is set; strands-ts follows any
  address
- Reason: rmcp's SSRF guard on discovered URLs, kept as the default
- Wire impact: None: `allowPrivateAddresses` is an extra config key TS ignores

### MCP legacy SSE reopen

- Difference: When a reopened legacy SSE stream answers with a non-success status the transport ends and pending
  requests fail; strands-ts's `EventSource` stops reconnecting and its requests stay pending
- Reason: Fail fast instead of hanging
- Wire impact: None

### `mcp_router` cleanup

- Difference: The connections of an agent that was dropped close on the router's next call, or when the router itself is
  dropped; strands-ts closes them when the agent is garbage collected
- Reason: No finalizers in Rust
- Wire impact: None

### `auto_reconnect`

- Difference:
  - A streamable HTTP 404 for the session is first recovered by `rmcp`'s own session re-initialization, also with the
    option off; `auto_reconnect` rebuilds only when that recovery ends in another 404.
  - A one-shot `McpTransport::new` fails its rebuild at once, where strands-ts retries a caller-supplied transport with
    backoff inside `startupTimeout` before failing; the error names `McpTransport::from_fn` where TS names `url`.
- Reason: `rmcp` re-initializes an expired streamable HTTP session itself, and Rust knows that a one-shot transport
  cannot start again
- Wire impact: None: both SDKs read the same `autoReconnect` key

## Telemetry

### Concurrent tool traces

- Difference: Each `Tool: <name>` local trace (`AgentResult::traces`) ends when its own call ends; strands-ts tracks one
  current tool trace, so with the concurrent executor every tool trace but the last started keeps `endTime: null` and
  the last ends at the first call's end
- Reason: TS bug ([#6429](https://github.com/strands-agents/harness-sdk/issues/6429)): one current tool trace is tracked
  for all concurrent calls
- Wire impact: `AgentTrace` JSON only: the same keys, with end times set

### `gen_ai_tool_definitions`

- Difference: With `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_tool_definitions` the agent span carries
  `gen_ai.tool.definitions` (`{"<tool name>": <tool spec>}`); strands-ts documents the opt-in but its agent never passes
  `toolsConfig`, so the attribute is never set
- Reason: TS bug at the pin, resolved upstream in [#5439](https://github.com/strands-agents/harness-sdk/issues/5439)
- Wire impact: An opt-in span attribute only

### Telemetry without `otel`

- Difference:
  - Without the `otel` feature the spans carry their declared `gen_ai.*` attributes (names, ids, status, token counts)
    as `tracing` fields only.
  - Message content (system prompt, messages, tool names, definitions, arguments and results), span events, custom trace
    attribute keys, array values, exception records and baggage need `otel` and an OpenTelemetry layer; a `fmt`
    subscriber never logs content
- Reason: `tracing` fields are declared at the callsite and every subscriber prints them; content and dynamic attributes
  go through `tracing-opentelemetry`
- Wire impact: None: with `otel` the exported spans match TS

### Telemetry resource and exporters

- Difference: The resource says `telemetry.sdk.language=rust`; OTLP over HTTP defaults to `http/protobuf` (the
  OpenTelemetry default; `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` selects the JSON strands-ts sends); the console
  exporter is `opentelemetry-stdout`'s format; an exception event carries `exception.message` without `exception.type`
  or a stack trace
- Reason: The Rust OpenTelemetry SDK and exporters
- Wire impact: Collector-side only: span names, attributes and metric names are the TS ones

### `setup_tracer` subscriber

- Difference:
  - `setup_tracer` registers the provider and propagators but does not install a `tracing` subscriber: call
    `TracerGuard::try_init_subscriber()` or add `TracerGuard::layer()` to the application's subscriber, whose filters
    must let `strands::telemetry` `INFO` spans through.
  - The guards flush on drop instead of on process `beforeExit`
- Reason: A library must not take the global subscriber unasked; Rust has no exit hook
  ([RFC: setup tracer](../../team/designs/0022-rust-sdk.md#decision-setup-tracer))
- Wire impact: None

### Telemetry setup after shutdown

- Difference: After `TracerGuard::shutdown` or `MeterGuard::shutdown`, the next `setup_tracer`/`setup_meter` builds and
  registers a new provider; TS returns the provider it registered first even when the caller has shut it down
- Reason: The guards own the provider's lifetime
- Wire impact: None

## Memory

### `memory.extractor`

- Difference: The extraction span records `Extractor::name()`: `ModelExtractor` for the built-in one and `Extractor` for
  a custom extractor that does not override it; TS records the extractor's class name (`constructor.name`, `Object` for
  an object literal)
- Reason: No class names without reflection
- Wire impact: None: a span attribute only

### Memory span tracer in extractors

- Difference: The coordinator hands its tracer to `ModelExtractor` only (a crate-internal `ExtractorContext` field); a
  custom extractor's own spans still nest under `memory.extract`, which is current while it runs. TS passes `tracer` to
  every extractor in its context
- Reason: `Tracer` is not public API
- Wire impact: None

## Vended tools

### `bash` description

- Difference: The tool description omits TS's closing `Node.js only.`
- Reason: That note is about the TS runtime and tells the model nothing
- Wire impact: Model-facing tool description only

### `http_request` timeout text

- Difference: A request that times out fails with `Request timed out after <n> seconds: <method> <url>`; strands-ts
  reaches that text only when `fetch` rejects with an `AbortError`, so a real timeout shows
  `The operation was aborted due to timeout`
- Reason: TS bug ([#6427](https://github.com/strands-agents/harness-sdk/issues/6427)): `AbortSignal.timeout` aborts with
  a `TimeoutError`
- Wire impact: None: model-facing tool error text

### HTTP tool proxies

- Difference:
  - `http_request` and `web_fetch` use the proxy settings of the environment (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
    `NO_PROXY`, as reqwest reads them); Node's `fetch` ignores them unless `NODE_USE_ENV_PROXY` is set.
  - Redirects (at most 20), decompression (gzip, deflate, brotli) and the GET/HEAD body rejection match `fetch`
- Reason: Services commonly reach the internet through an environment-configured proxy
- Wire impact: None

### HTTP tool responses

- Difference: `http_request`'s `statusText` and the status text in `HTTP <status> <text>` errors of both HTTP tools are
  the canonical reason phrase for the status (`Not Found`); strands-ts reports the phrase the server sent, which differs
  only for servers that send a non-standard one
- Reason: reqwest does not expose the received reason phrase
- Wire impact: None

### `web_fetch` decoding and conversion

- Difference:
  - Charsets other than UTF-8 and the WHATWG labels of UTF-16LE (`utf-16le`, `utf-16`, `unicode`, `unicodefeff`,
    `ucs-2`, `iso-10646-ucs-2`, `csunicode`), UTF-16BE (`utf-16be`, `unicodefffe`) and Windows-1252 (`windows-1252`,
    `x-cp1252`, `cp1252`, `iso-8859-1`, `iso8859-1`, `iso88591`, `iso_8859-1`, `iso_8859-1:1987`, `iso-ir-100`,
    `latin1`, `l1`, `csisolatin1`, `ibm819`, `cp819`, `ascii`, `us-ascii`, `ansi_x3.4-1968`) decode as UTF-8
    (`TextDecoder` supports every WHATWG encoding).
  - HTML goes through `htmd` instead of turndown: the same options and rules, but whitespace and escaping can differ in
    places (htmd keeps a space turndown collapses between inline elements, and escapes a `~` at the start of text where
    turndown escapes only `~~~`).
  - A content window (`max_content_chars` from `offset`) keeps whole characters where JS can cut a surrogate pair, so
    its bounds can differ from TS by one code unit around characters outside the BMP, and an `offset` inside the last
    character is past the end where TS returns its lone low surrogate
- Reason: No `TextDecoder` or turndown in Rust
- Wire impact: Model-facing page text; a text page in an unsupported charset (Shift_JIS, GBK, EUC-KR, windows-1251, ...)
  usually comes back as U+FFFD-laden text where strands-ts shows the page, because ASCII markup decodes cleanly and
  keeps the U+FFFD share under 30 percent; only a body that is mostly non-ASCII text crosses it and comes back as the
  `[undecodable text/..., N bytes; not shown]` marker ([#5824](https://github.com/strands-agents/harness-sdk/pull/5824))

### `bash` tool output

- Difference: A command's stderr is collected until a stderr sentinel arrives, so all of it is in that call's `error`;
  strands-ts stops reading at the stdout sentinel and loses stderr written after it. Sessions belong to the tool
  instance and end when their agent or the tool is dropped
- Reason: Deterministic output; no finalizers or process-exit hooks in Rust
- Wire impact: None

### Vended tool input errors

- Difference: Invalid tool input fails with `Validation failed:\n- /<field>: <message>` listing every issue, using the
  TS custom messages and zod's wording for type and option failures; strands-ts shows zod's issue JSON
- Reason: No zod in Rust
- Wire impact: None: model-facing tool error text

## Plugins and skills

### URL skill order

- Difference: `AgentSkills` fetches its URL sources concurrently and adds the skills in source order; TS adds each when
  its fetch completes, so with several URL sources the order of the available skills (and of the system prompt listing)
  can differ between runs in TS and is stable in Rust
- Reason: Deterministic prompts; completion order is a race
- Wire impact: None: in-memory skill order only

## Logging

### Log field keys

- Difference: Structured log fields use snake_case keys across the crate (`agent_id=<..>`, `tool_name=<..>`,
  `session_id=<..>`); TS writes camelCase keys (`agentId=<..>`) in some lines and snake_case in others. The message
  after `|` is the TS text
- Reason: One crate-wide `field=<value> | message` form with Rust field names
- Wire impact: None: log text only, not a Strands-owned format
