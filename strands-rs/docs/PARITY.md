# Parity map: TS specs to Rust tests

<!-- parity-sweep:begin -->
Sweep (`python3 strands-rs/docs/parity-sweep.py --write`):

| | Count |
|---|---|
| TS spec files | 309 (244 unit, 65 integ) |
| In-scope spec files | 218 |
| Out-of-scope spec files | 91 |
| TS cases in in-scope rows | 5607 (5325 unit, 282 integ) |
| Ported cases | 4608 (4562 unit, 46 integ) |
| `it(...)`/`test(...)` call sites in in-scope specs | 5580 |

The last row counts call sites in the TS source; `it.each` tables and `describe.each` blocks count once there, while row totals count the cases they generate where the porter expanded them.
<!-- parity-sweep:end -->
Counts follow strands-ts in this checkout: a PR that ports TS cases recounts their section against its base branch (see [TESTING.md](TESTING.md#parity-map)). `parity-sweep.py` checks that every TS spec has exactly one section.

Each section tracks how close one TS spec file is to fully ported: `Ported` counts TS `it(...)` cases with a Rust test
of the same intent, `Not ported yet` names the cases still to port, and `Won't port` names the cases Rust can't or
won't have, with the reason. The format is in [TESTING.md](TESTING.md#parity-map).

## Spec files

### `src/types/__tests__/messages.test.ts`

- Rust tests: `strands/src/types/messages.rs`
- Ported / total: 82 / 99
- Not ported yet: "roundtrips through toJSON and contentBlockFromData" and "keeps an empty loadedTools in toJSON" (Rust
  has no `ServerToolBlock`)
- Won't port:
  - the per-block-type `systemPromptFromData`/`systemPromptToData` cases (Rust has one serde form, no class and data
    forms)
  - "returns them unchanged" for class instances and "passes a live instance through unchanged" (Rust parses data, not
    instances)
  - "Message.with replaces metadata" (Rust has `with_metadata`) and "Message.with keeps a field set to undefined" (no
    `undefined`)

### `src/types/__tests__/media.test.ts`

- Rust tests: `strands/src/types/media.rs`
- Ported / total: 54 / 54

### `src/types/__tests__/citations.test.ts`

- Rust tests: `strands/src/types/citations.rs`
- Ported / total: 6 / 6

### `src/types/__tests__/json.test.ts`

- Rust tests: none
- Ported / total: 0 / 44
- Won't port: the 44 `deepCopy`/`deepCopyWithValidation` cases (they reject JS functions, symbols, `undefined` and
  cycles, which `serde_json::Value` cannot hold)

### `src/__tests__/errors.test.ts`

- Rust tests: `strands/src/error.rs`
- Ported / total: 20 / 32
- Won't port:
  - 3 of the 4 "is an instance of Error" cases (the type system guarantees it)
  - the 3 `isFetchNetworkError` cases (fetch `TypeError` detection is JS-only)
  - the 6 `normalizeError` cases (JS throws arbitrary values)

### `src/__tests__/interrupt.test.ts`

- Rust tests: `strands/src/interrupt.rs`
- Ported / total: 25 / 31
- Won't port:
  - the 2 `InterruptError` cases (interrupts are values, not errors)
  - "throws for built-in property name %s as interrupt ID", "resumes an interrupt whose ID is %s", "round-trips
    interrupts whose IDs are built-in property names" and "still interrupts when Object.prototype carries an inherited
    response" (JS prototype names; Rust interrupt ids are map keys)

### `src/models/__tests__/streaming.test.ts`

- Rust tests: `strands/src/models/streaming.rs`
- Ported / total: 16 / 17
- Not ported yet: "encodes empty Uint8Array redactedContent as an empty string"

### `src/types/__tests__/agent.test.ts`

- Rust tests: `strands/src/agent/result.rs`
- Ported / total: 26 / 30
- Not ported yet: the 4 `checkpoint` cases (comes later; checkpointing is out of v0.1)

### `src/types/__tests__/validation.test.ts`

- Rust tests: none
- Ported / total: 0 / 5
- Won't port: the 5 `ensureDefined` cases (they guard against JS `null`/`undefined`; Rust `Option` makes it
  unnecessary)

### `src/__tests__/mime.test.ts`

- Rust tests: `strands/src/mime.rs`
- Ported / total: 6 / 9
- Not ported yet: the audio MIME cases ("converts %s to %s", the MIME-to-format table and "is case-insensitive and
  returns undefined for unknown MIME types")

### `src/__tests__/state-store.test.ts`

- Rust tests: `strands/src/state_store.rs`
- Ported / total: 29 / 49
- Won't port:
  - the 12 cases that reject JS functions, symbols, `undefined` and a `null` key (Rust `set` takes any `Serialize`)
  - the 7 `StateSerializable` symbol-helper and `isStateSerializable` cases (TS-only mechanism)
  - "returns new array each time" (`keys()` returns an owned `Vec`)

### `src/logging/__tests__/warn-once.test.ts`

- Rust tests: `strands/src/logging.rs`
- Ported / total: 3 / 3

### `src/models/__tests__/model.test.ts`

- Rust tests: `strands/src/models/model/tests.rs`
- Ported / total: 82 / 94
- Not ported yet:
  - "resets tool-use state after malformed tool input so a following text block is preserved on maxTokens"
    (Rust leaves the malformed tool use out of the partial message)
  - "resets tool-use state after malformed tool input and still surfaces parse error on endTurn" and "resets tool-use
    state after malformed tool input before a subsequent valid tool-use block"
    ([#6436](https://github.com/strands-agents/harness-sdk/pull/6436))
  - the four "when signed reasoning blocks share a content block index" cases
    ([#6081](https://github.com/strands-agents/harness-sdk/pull/6081)): "keeps each block and its signature distinct
    $name", "starts a new block on $name and passes every delta through", "yields the finished block before the delta
    that starts the next one", "leaves a pending tool use intact"
  - "aggregates a server tool delta into a ServerToolBlock, and keeps the provider data of a tool use" (Rust has no
    `ServerToolBlock`)
  - the four summary cases of [#7084](https://github.com/strands-agents/harness-sdk/pull/7084): "asks again without the
    tool specs and never runs the tool", "drops the deferred tools from the retry", "keeps the first reply when the
    retry fails", "returns an empty summary when the retry calls a tool too"

### `src/models/__tests__/model-info.test.ts`

- Rust tests: `strands/src/models/model_info.rs`
- Ported / total: 6 / 7
- Won't port: "returns a frozen record" (TS-only)

### `src/models/__tests__/model-info-lookup.test.ts`

- Rust tests: `strands/src/models/model_info.rs`
- Ported / total: 13 / 14
- Not ported yet: "gives gemini-4-carbon the same MIME types as gemini-4-argon"

### `src/models/__tests__/model-info.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Won't port: the one case (the build script embeds `shared/model-info.json` itself, so there is no copy to compare)

### `src/models/__tests__/defaults.test.ts`

- Rust tests: `strands/src/models/model_info.rs`, `strands/src/models/defaults.rs`
- Ported / total: 7 / 7

### `src/models/__tests__/strict-schema.test.ts`

- Rust tests: `strands/src/models/strict_schema.rs`
- Ported / total: 33 / 33

### `src/models/__tests__/native-output.test.ts`

- Rust tests: `strands/src/models/native_output.rs`
- Ported / total: 15 / 15

### `src/models/__tests__/server-side-summary-capability.test.ts`

- Rust tests: `strands/src/models/model/tests.rs`, `strands/src/models/bedrock/tests/config.rs`,
  `strands/src/models/openai/tests.rs`
- Ported / total: 2 / 2

### `src/models/__tests__/cache-portability.test.ts`

- Rust tests: `strands/src/models/model/tests.rs`, `strands/src/models/bedrock/tests/cache.rs`,
  `strands/src/models/anthropic/tests/caching.rs`
- Ported / total: 2 / 2

### `src/models/__tests__/bedrock.test.ts`

- Rust tests: `strands/src/models/bedrock/tests/`, `strands/src/models/thinking_binding.rs`
- Ported / total: 318 / 357
- Not ported yet:
  - "merges an additionalArgs inferenceConfig over the default maxTokens" and "lets additionalArgs inferenceConfig
    keys win over the typed options" ([#5759](https://github.com/strands-agents/harness-sdk/pull/5759))
  - "preserves the Bedrock error as the cause of ContextWindowOverflowError", "sends both blocks with their own
    signatures on the next request", "maps request-level ThrottlingException in non-streaming mode to
    ModelThrottledError", "maps mid-stream connection failure to ModelNetworkError", "does not misclassify $label as
    ModelThrottledError or ModelNetworkError", "places no fallback cache point after one dropped behind a leading
    document"
  - the GPT-5.6+ cache point cases of [#6548](https://github.com/strands-agents/harness-sdk/pull/6548): "caches the
    system prompt and the prompt that started a tool loop but not the tool definitions: %s", "keeps per-call text after
    a tool result out of the cached prefix", "drops every configured TTL and warns", "warns that an explicit toolsTTL
    has no effect" (the GPT one), "sends no cache point for a model Converse does not take them for: %s", "resends
    without cache points after a prompt caching refusal and keeps them off for $name (stream: $stream)", "reports
    implicit caching for a GPT-5.6+ id once its cache points are refused", "rethrows $name without resending or turning
    cache points off (stream: $stream)", "rethrows a prompt caching refusal without resending or turning cache points
    off: $modelId", "keeps cache points off only in the region that refused them", "formats the first request of a new
    instance in a refusing region without cache points", "strips a tools cache point and keeps the rest of the tool
    config", "keeps cache points on when the resend is rejected", "rethrows $name without resending or turning cache
    points off", "rethrows a cache point rejection for a request without cache points", "keeps the structured output
    mechanism when cache points are rejected"
  - the non-PDF document cases of [#6538](https://github.com/strands-agents/harness-sdk/pull/6538): "inserts cache
    point before a trailing non-PDF document", "inserts cache point before the trailing non-PDF documents, after a
    PDF", "inserts cache point before a trailing run of non-PDF documents", "appends cache point after text that
    follows a leading non-PDF document", "appends cache point after text that follows a non-PDF document", "skips cache
    point when the message holds only non-PDF documents"
- Won't port:
  - "lets the caller override requestTimeout" and the two handler-instance cases (Rust has one `request_timeout` and no
    handler instances)
  - "extends custom user agent if provided" (the SDK app name cannot hold a user agent)
  - the three API-key middleware cases (covered by one end-to-end bearer test)
  - "rethrows other region errors" (no region callback)
  - "passes the cancellation signal to the $mode request" (Rust stops polling the SDK stream on cancel)

### `src/models/__tests__/bedrock-cache.test.ts`

- Rust tests: `strands/src/models/bedrock_cache.rs`
- Ported / total: 2 / 2

### `src/models/__tests__/thinking-binding.test.ts`

- Rust tests: `strands/src/models/thinking_binding.rs`
- Ported / total: 0 / 2
- Not ported yet: "reads Anthropic and Bedrock thinking blocks", "evicts the oldest keys past the cap"

### `test/integ/models/bedrock.test.ts`, `bedrock.test.node.ts`

- Rust tests: `strands/tests/live_bedrock.rs`
- Ported / total: 11 / 33
- Won't port:
  - the 9 guardrail cases (they create a guardrail; the live tests create no AWS resources)
  - the six region cases, audio transcription, the leading cache point, "accepts a cache point after a %s document",
    and the TTL normalization and automatic injection variants (unit tests cover them instead)
  - "throws ContextWindowOverflowError with NullConversationManager" (cost)
  - the explicit `anthropic` cache strategy for application inference profiles (needs a profile resource)

### `src/retry/__tests__/backoff-strategy.test.ts`

- Rust tests: `strands/src/retry/backoff_strategy/tests.rs`
- Ported / total: 20 / 26
- Won't port: the three "rejects attempts below 1" cases, "rejects non-integer attempts", the delay and `maxMs`
  "rejects %s" cases and "%s rejects an unknown jitter" (the Rust types rule them out)

### `src/retry/__tests__/default-model-retry-strategy.test.ts`

- Rust tests: `strands/src/retry/default_model_retry_strategy/tests.rs`, `strands/src/retry/plugin.rs`
- Ported / total: 16 / 17
- Won't port: "throws without retrying when computeRetryDecision returns waitMs %s" (a `Duration` cannot be NaN,
  negative or infinite)

### `src/hooks/__tests__/registry.test.ts`

- Rust tests: `strands/src/hooks/registry/tests.rs`
- Ported / total: 25 / 25

### `src/hooks/__tests__/events.test.ts`

- Rust tests: `strands/src/hooks/events/tests.rs`
- Ported / total: 71 / 74
- Not ported yet: "answers interrupt with the override it was created with", "serializes redactedContent consistently
  as base64 across Agent.stream() events while preserving Uint8Array in memory", "encodes Uint8Array redactedContent
  in reasoningContentDelta as base64 without mutating the event"

### `src/tools/__tests__/tool.test.ts`

- Rust tests: `strands/src/tools/tool.rs`, `strands/src/tools/function_tool/tests.rs`
- Ported / total: 34 / 47
- Not ported yet: "closes the callback generator when the stream is closed early"
- Won't port:
  - the 2 deep-copy cases (Rust values are owned)
  - "catches synchronous errors", "wraps non-Error thrown values", "preserves custom Error subclass instances",
    "preserves error stack traces", "handles non-Error thrown values", "returns error for circular references" and
    "silently drops non-serializable values" (JS-only)
  - the 2 interface-signature cases and the 2 `instanceof` cases (the trait guarantees them)
  - "callback receives empty object when no schema provided" (the input is passed as given)

### `src/registry/__tests__/tool-registry.test.ts`

- Rust tests: `strands/src/tools/registry/tests.rs`
- Ported / total: 36 / 39
- Won't port: the non-string name and description cases and "allows a tool with a null or undefined description"
  (`Tool::name`/`description` are `&str`)

### `src/tools/__tests__/search-tools.test.ts`

- Rust tests: none
- Ported / total: 0 / 10
- Not ported yet: "lists %s, in 1%% of the context window", "lists the first sentence of each description, cut at
  120 characters, and a name without one alone", "reads past a period that ends an abbreviation", "cuts by character,
  so an emoji at the cut stays whole", "lists every deferred tool with its whole description for load_tools, which
  takes only names", "lists the deferred tools within 1% of the context window for search_tools", "returns the best
  keyword matches, an exact name first, at most the limit", "ranks by BM25: %s", "leaves common words out of the
  query", "tells the SDK's search_tools from a user's tool with its name"

### `src/tools/__tests__/structured-output-tool.test.ts`

- Rust tests: `strands/src/tools/structured_output_tool.rs`
- Ported / total: 11 / 12
- Won't port: "returns error result for non-ZodError exceptions" (it spies on zod; Rust validates with JSON Schema)

### `src/tools/executors/__tests__/executor.cancel-signal.test.ts`

- Rust tests: `strands/src/tools/executors/tests.rs`, `strands/tests/agent_cancel.rs`
- Ported / total: 6 / 7 (hand count, 6 call sites)
- Not ported yet: "closes the tool stream early without waiting for its cleanup (%s)"

### `src/plugins/__tests__/plugin.test.ts`

- Rust tests: `strands/src/plugins/registry/tests.rs`
- Ported / total: 6 / 7
- Won't port: "has a no-op default when not overridden" (it checks a JS `undefined` return)

### `src/plugins/__tests__/registry.test.ts`

- Rust tests: `strands/src/plugins/registry/tests.rs`
- Ported / total: 10 / 11
- Not ported yet: "takes _toolsFor over getTools so a shared plugin can vend a tool per agent"

### `src/agent/__tests__/invocation-context.test.ts`

- Rust tests: `strands/src/agent/invocation_context.rs`
- Ported / total: 2 / 2

### `src/agent/__tests__/agent.test.ts`

- Rust tests: `strands/tests/agent.rs`, `strands/src/agent/event_loop/tests.rs`, `strands/src/agent/printer/tests.rs`,
  `strands/src/mcp/tests/agent.rs`, `strands/src/memory/extraction/tests.rs`
- Ported / total: 153 / 168 (hand count, 167 call sites)
- Not ported yet:
  - The checkpoint case (comes later, [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))
  - Tool refresh: "applies a refresh at once while the agent is idle", "keeps the tool list a running tool batch
    started with", "sends the tool list the BeforeModelCallEvent hooks saw", "applies each client's latest pending
    refresh in configured order"
  - Partial messages: "adds the recovered partial message to history and continues on the next invocation", "replaces
    every tool use, keeps metadata, and leaves partialMessage unmodified", "does not add an empty partial message to
    history", "does not add the partial message when a hook retries the model call", "does not add a message for
    other model errors"
  - "throws and keeps an agent tool named like the structured output tool"
- Won't port:
  - "prevents parallel invocations" and the unrecognized limit keys (compile errors: `&mut self` and a closed
    `InvokeLimits` struct)
  - The two `await using` disposal cases (Rust has no async drop,
    [RFC: explicit shutdown](../../team/designs/0022-rust-sdk.md#decision-explicit-shutdown))

### `src/agent/__tests__/agent.hook.test.ts`

- Rust tests: `strands/tests/agent_hooks.rs`
- Ported / total: 69 / 70
- Won't port: "receives no events when passed via non-existent hooks config field" (`AgentConfig` has no `hooks`
  field)

### `src/agent/__tests__/agent.interrupt.test.ts`

- Rust tests: `strands/tests/agent_interrupt.rs`
- Ported / total: 32 / 41
- Not ported yet: "keeps waiting for the approval when invalid resume limits reject the invocation", "clears obsolete
  interrupts after resume: %s", "preserves a streamed interrupt through resume and model retries", "clears preemptive
  approvals after a request (model fails: %s)", "requires a new approval after a preapproved model call executes tools"
  (they need `interrupt` on `BeforeModelCallEvent`, which Rust lacks)
- Won't port:
  - `interrupt()` on an event without an agent, and mixed interrupt-response input (compile-time:
    `InvokeArgs::InterruptResponses` holds only responses)
  - "rejects a resume response for a built-in property name and still pauses on later interrupts", "keeps a completed
    tool result whose toolUseId is a built-in property name" (JS-only, `Object.prototype` keys)

### `src/agent/__tests__/agent.cancel.test.ts`

- Rust tests: `strands/tests/agent_cancel.rs`
- Ported / total: 29 / 30
- Not ported yet: "closes the underlying model generator when the stream is broken out of"

### `src/agent/__tests__/agent.tool-order.test.ts`

- Rust tests: `strands/tests/agent_tool_order.rs`
- Ported / total: 2 / 2

### `src/agent/__tests__/agent.concurrent.test.ts`

- Rust tests: `strands/tests/agent_concurrent.rs`
- Ported / total: 20 / 22
- Won't port: "rejects an unknown tool executor string" and "rejects an unknown string assigned to toolExecutor"
  (`ToolExecutorStrategy` is an enum)

### `src/agent/__tests__/agent.invocation-state.test.ts`

- Rust tests: `strands/tests/agent_invocation.rs`
- Ported / total: 11 / 11

### `src/agent/__tests__/agent.invocation-context.test.ts`

- Rust tests: `strands/tests/agent_invocation.rs`
- Ported / total: 13 / 20
- Not ported yet: "records the usage streamed before a failure retried by %s, matching the streamed metadata", "counts
  the usage streamed before a retried failure toward the token limits", "meters a finished call whose wrap middleware
  throws, as the request does", "counts the usage of a call cancelled on its %s, in the request and the metrics"
- Won't port: the frozen bag (JS-only), "rejects an invocation context the SDK did not create" (no public
  constructor), "folds an auxiliary call into the request total" (crate-internal `auxiliary`)

### `src/agent/__tests__/agent.model-retry.test.ts`

- Rust tests: `strands/tests/agent_model_retry.rs`
- Ported / total: 12 / 12

### `src/agent/__tests__/agent.stateful-model.test.ts`

- Rust tests: `strands/tests/agent_stateful_model.rs`, `strands/src/conversation_manager/tests.rs`
- Ported / total: 12 / 12

### `src/agent/__tests__/agent.continuation.test.ts`

- Rust tests: `strands/src/agent/continuation/tests.rs`
- Ported / total: 6 / 6

### `src/agent/__tests__/agent.execute-tool-call.test.ts`

- Rust tests: `strands/src/agent/tool_agent.rs`
- Ported / total: 1 / 12
- Not ported yet: "runs hooks and tool middleware around the tool and returns its result", "refuses the call with the
  interrupt error when a hook interrupts", "refuses the call even when the hook swallows the interrupt error", "hands
  the interrupt response to the hook and runs the tool", "does not carry a refused tool interrupt into a retry",
  "rejects with a hook error and does not run the tool", "rejects with a hook error raised after another hook swallowed
  an interrupt", "wraps the interrupt response for tool middleware", "keeps the stream events of the tool away from
  hooks", "leaves nothing on the agent when a child agent pauses", "retries when an afterToolCall hook asks for it"

### `src/agent/__tests__/snapshot.test.ts`

- Rust tests: `strands/src/agent/snapshot/tests.rs`
- Ported / total: 32 / 33
- Won't port: "keeps snapshot interrupt state independent of live mutations (%s)" (a Rust snapshot owns a copy of its
  data)

### `src/middleware/__tests__/registry.test.ts`

- Rust tests: `strands/src/middleware/registry_tests.rs`
- Ported / total: 24 / 24

### `src/middleware/__tests__/agent-middleware.test.ts`

- Rust tests: `strands/tests/agent_middleware.rs`, `strands/src/agent/event_loop/tests.rs`
- Ported / total: 41 / 63
- Won't port: the 19 `AgentStreamStage` cases and the 2 "stream final turn only" cases that use it (the stage is
  internal in TS and not public in Rust), and "throws on unknown phase" (phases are an enum)

### `src/middleware/__tests__/copy-on-input.test.ts`

- Rust tests: `strands/tests/agent_middleware.rs`
- Ported / total: 11 / 21
- Won't port: the 8 deep-copy cases (messages, content blocks, metadata, string and array system prompts, tool choice,
  tool input and its mutation; contexts are owned values), "modelState is not exposed" (no such field), and the
  `AgentStreamStage` args case (internal stage)

### `src/middleware/__tests__/middleware-interrupts.test.ts`

- Rust tests: `strands/tests/agent_middleware.rs`
- Ported / total: 8 / 18
- Won't port: the 9 `AgentStreamStage` cases (internal stage), "middleware still interrupts when Object.prototype
  carries an inherited response" (JS-only, `Object.prototype` keys)

### `src/middleware/__tests__/custom-stages.test.ts`

- Rust tests: none
- Ported / total: 0 / 5
- Won't port: all 5 cases (`createStage` is internal in TS; `MiddlewareStage` is sealed in Rust)

### `src/conversation-manager/__tests__/conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 19 / 19

### `src/conversation-manager/__tests__/null-conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 4 / 4

### `src/conversation-manager/__tests__/sliding-window-conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 66 / 66

### `src/conversation-manager/__tests__/summarizing-conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 20 / 21
- Won't port: "wraps non-Error throw values" (JS-only; Rust errors are values)

### `src/conversation-manager/__tests__/context-compression.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 32 / 32

### `src/conversation-manager/__tests__/pin.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 16 / 16

### `src/conversation-manager/__tests__/token-usage-middleware.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`, `strands/src/context_manager/context_manager/agent_tests.rs`
- Ported / total: 15 / 15

### `src/conversation-manager/__tests__/agentic-context.test.ts`

- Rust tests: `strands/src/context_manager/modes/agentic/tests.rs`
- Ported / total: 30 / 31
- Not ported yet: "treats a user turn whose text was offloaded as the turn boundary and as user text"

### `src/context-manager/__tests__/context-manager.test.ts`

- Rust tests: `strands/src/context_manager/context_manager/tests.rs`
- Ported / total: 25 / 30
- Won't port: "honors the stash config key when archive is omitted", "honors stash: false", "prefers archive when both
  keys are set", "resolves the stash getters to the archive" and "sets stash alongside archive on the state a strategy
  receives" (Rust has no deprecated items)

### `src/context-manager/__tests__/context-manager.shared-agents.test.ts`

- Rust tests: `strands/src/context_manager/context_manager/tests.rs`
- Ported / total: 4 / 10
- Not ported yet: "runs strategies against the archive of the agent they run for", "gives each agent a retrieval tool
  reading its own archive", "warns and serves the most recently initialized agent when the archive is read without
  one", "warns and serves the most recently initialized agent when the tools are read without one", "does not warn
  when only one agent has been initialized", "does not warn when the same agent is initialized twice"

### `src/context-manager/__tests__/presets.test.ts`

- Rust tests: `strands/src/context_manager/presets/tests.rs`
- Ported / total: 19 / 20
- Won't port: "rejects a null/undefined entry" (`StrategyEntry` has no null)

### `src/context-manager/__tests__/placeholder.test.ts`

- Rust tests: `strands/src/context_manager/placeholder/tests.rs`
- Ported / total: 3 / 3

### `src/context-manager/__tests__/content-rendering.test.ts`

- Rust tests: `strands/src/context_manager/content_rendering/tests.rs`
- Ported / total: 10 / 10

### `src/context-manager/__tests__/message-trimming.test.ts`

- Rust tests: `strands/src/context_manager/message_trimming/tests.rs`
- Ported / total: 0 / 7
- Won't port: the 4 `holdsRun` cases and the 3 `removeMessages` cases ("replaces a run whose messages all remain",
  "keeps the history when the run head leaves during the count", "keeps unselected messages when the run is broken up
  during the count") (a strategy holds `&mut LocalAgent`, so the history cannot change under it)

### `src/context-manager/__tests__/retrieval-tool.test.ts`

- Rust tests: `strands/src/context_manager/retrieval_tool/tests.rs`
- Ported / total: 27 / 27

### `src/context-manager/strategies/__tests__/offload-strategy.test.ts`

- Rust tests: `strands/src/context_manager/strategies/offload/tests.rs`
- Ported / total: 91 / 92
- Won't port: "rejects the unknown condition name" (`OffloadConditions` is a struct, so an unknown name does not
  compile)

### `src/context-manager/strategies/__tests__/summarize-strategy.test.ts`

- Rust tests: `strands/src/context_manager/strategies/offload/summarize_tests.rs`
- Ported / total: 59 / 62 (hand count, 61 call sites)
- Won't port:
  - "returns false when no model is available" (a Rust agent always has a model)
  - "leaves the summary unplaced when the messages it covers leave the history" (the history cannot change during the
    summary call)
  - the "a different provider" row of "summarizes client-side when the agent model is $name" (Rust runs the different
    model id row only)

### `src/context-manager/strategies/__tests__/deferred-tool-loading.test.ts`

- Rust tests: `strands/src/context_manager/strategies/deferred_tool_loading/tests.rs`,
  `strands/src/models/tool_references.rs`
- Ported / total: 42 / 67 (hand count, 64 call sites)
- Not ported yet:
  - "keeps the ContextOffloader's retrieval tool ... out of the deferred tools" (`ContextOffloader` comes later)
  - Search (Rust has no `search` option, `search_tools` loader, search strategy or provider tool search yet,
    [#6404](https://github.com/strands-agents/harness-sdk/pull/6404)):
    - "registers %s", "with %o loads %o: an exact name first, then the best keyword matches", "rejects a query asking
      for more than 20 tools", "loads what it picks, without tools it may not return or repeats, and at most the
      limit", "searches only the tools the call does not name", "leaves the search to the keywords when it declines",
      "answers the call with its error when it throws", "rejects %o", "matches a query to an MCP tool's server name",
      "loads nothing and says why with %o"
    - "with search '%s' on a %s model, passes it on as the call's toolSearch", "points each stub at search_tools",
      "throws with search 'server' on a %s model, which has no provider tool search", "keeps the config when .when()
      sets conditions", "rejects a search it does not know", the `searchStrategy` warning table ("warns once that the
      search strategy won't run on a model with its own tool search", ...)
    - "sends a model that can not take stubs only the tools it searched for under 'client', in full, in load order",
      "answers a call to a tool a model that can not take stubs has not searched for, and loads it", "sends every full
      spec without a loader to a model that can not take stubs when %s"
    - "runs a call to a tool the provider's own search loaded", "runs an approved call on a restored agent to a tool the
      provider's search loaded in the same response", "after Claude's search loaded a tool, %s", "runs an approved call
      on a restored agent behind a router whose default takes stubs, when the provider's search loaded the tool in the
      same response", "counts a tool the provider's search loaded %s when the context manager measures the next
      request"
- Won't port: the rejection of a non-list target such as `'toolResults'` (`DeferTarget` is typed) and the unknown
  condition name case (`DeferConditions` is a struct, so it does not compile)

### `src/context-manager/strategies/__tests__/deferred-tool-loading-background.test.ts`

- Rust tests: `strands/src/context_manager/strategies/deferred_tool_loading/tests.rs`
- Ported / total: 0 / 3
- Not ported yet: "runs when another call of the response waits for approval and the call starts later", "runs when
  queued behind another and an AfterToolsEvent hook awaits", "runs when it starts at once" (Rust has no provider tool
  search yet)

### `src/context-manager/strategies/__tests__/current-turn-opener.test.ts`

- Rust tests: `strands/src/context_manager/strategies/offload/current_turn_opener_tests.rs`
- Ported / total: 33 / 33 (hand count, 30 call sites)

### `src/agent/__tests__/agent.context-manager.test.ts`

- Rust tests: `strands/src/context_manager/context_manager/agent_tests.rs`,
  `strands/src/context_manager/context_manager/tests.rs`
- Ported / total: 20 / 21
- Not ported yet: "runs an agent tool named %s, which is not the loader of %s"

### `src/agent/__tests__/agent.conversation-manager-deprecation.test.ts`

- Rust tests: none
- Ported / total: 0 / 4
- Not ported yet: "warns when a conversation manager is provided", "stays silent for the internally constructed
  default", "stays silent when contextManager is used instead", "stays silent when context management is disabled"

### `src/vended-plugins/context-offloader/**`

- Rust tests: none
- Ported / total: out of scope
- Reason: `ContextOffloader` comes later
  ([RFC: context manager](../../team/designs/0022-rust-sdk.md#decision-context-manager))

### `src/background-tasks/__tests__/background-tasks.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 20 / 22
- Won't port: "delivers %s AbortError and finishes the invocation" (Rust tools have no `AbortError`) and "rejects a
  bare string where a selector array is expected" (compile-time: `always` and `never` are `Option<Vec<String>>`)

### `src/context-manager/__tests__/archive.test.ts`

- Rust tests: `strands/src/context_manager/archive/tests.rs`
- Ported / total: 17 / 21
- Not ported yet: "replaces multi-block text", "removes text and stale tool result items", "removes tool result items
  dropped from the redacted content", "stores the redacted content when the archive delete fails" (Rust has no
  guardrail redaction of archive entries)

### `src/context-manager/__tests__/archive-integration.test.ts`

- Rust tests: `strands/src/context_manager/archive_integration_tests.rs`, `retrieval_tool/tests.rs`,
  `context_manager/tests.rs`
- Ported / total: 28 / 28

### `src/context-manager/__tests__/archive-integration.test.node.ts`

- Rust tests: `strands/src/context_manager/archive_integration_tests.rs`
- Ported / total: 0 / 2
- Not ported yet: "redacts the archived prompt before the snapshot ($name)", "redacts archived tool results" (Rust has
  no guardrail redaction of archive entries)

### `src/background-tasks/in-process/__tests__/engine-transitions.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 9 / 9

### `src/background-tasks/in-process/__tests__/engine-execution.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 5 / 5

### `src/background-tasks/in-process/__tests__/manager.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 10 / 10

### `src/agent/__tests__/agent-as-tool.test.ts`

- Rust tests: `strands/tests/agent_as_tool.rs`
- Ported / total: 32 / 32

### `src/agent/__tests__/agent-delegation.test.ts`

- Rust tests: `strands/src/agent/agent_delegation/tests.rs`
- Ported / total: 17 / 17

### `src/agent/__tests__/agent-as-tool.interrupt.test.ts`

- Rust tests: `strands/src/agent/agent_as_tool/tests.rs`, `strands/src/interrupt.rs`
- Ported / total: 15 / 15

### `src/agent/__tests__/agent-as-tool.invocation-state.test.ts`

- Rust tests: `strands/tests/agent_as_tool.rs`
- Ported / total: 1 / 1

### `src/agent/__tests__/agent-as-tool.invocation-context.test.ts`

- Rust tests: `strands/tests/agent_as_tool.rs`
- Ported / total: 3 / 3

### `src/agent/__tests__/tool-caller.test.ts`

- Rust tests: `strands/tests/tool_caller.rs`
- Ported / total: 22 / 34
- Not ported yet: "clears cancel state a direct stop call sets, so the next invocation runs to completion", "reaches
  a running direct tool call through its cancelSignal", "leaves the agent idle when a $name direct tool call fails",
  "stops counting a .stream() direct call that the caller breaks out of"
- Won't port:
  - "throws ConcurrentInvocationError when agent is invoking and recording is enabled", "reaches a running direct tool
    call after an overlapping invocation ends", "does not carry a cancel of an overlapping invocation into the next
    invocation", "drops a $name cancel issued during a direct tool call when an invocation starts" and "keeps a cancel
    for a direct call that is still running when another one ends" (`agent.tool` takes `&mut Agent`, so a direct call
    cannot overlap an invocation or another direct call)
  - "is accessible as a property" and "returns same instance on multiple accesses" (JS `Proxy`)
  - "returns a ToolHandle with invoke and stream methods" (compile-time)

### `src/agent/__tests__/printer.test.ts`

- Rust tests: `strands/src/agent/printer/tests.rs`
- Ported / total: 10 / 10

### `src/models/__tests__/model-proxy.test.ts`

- Rust tests: `strands/src/models/model_proxy/tests.rs`
- Ported / total: 34 / 39
- Not ported yet: "closes the model stream when the consumer stops early"
  ([#3993](https://github.com/strands-agents/harness-sdk/pull/3993)), and the three server tool block cases of
  [#6404](https://github.com/strands-agents/harness-sdk/pull/6404): "sends a block to a natively deferring model of the
  provider that wrote it", "sends the tools a block loaded as text to %s", "keeps a turn that held only a block that
  loaded nothing as blank text"
- Won't port: "sends and counts well-formed text and leaves the messages it was given unchanged" (lone surrogates
  cannot occur in a Rust `String`)

### `src/models/__tests__/reasoning-provenance.test.ts`

- Rust tests: `strands/src/models/model_proxy/tests.rs`, `strands/src/models/anthropic/tests.rs`,
  `strands/src/models/bedrock/tests/stream.rs`, `strands/src/models/openai/tests/responses.rs`
- Ported / total: 5 / 5

### `src/models/__tests__/well-formed-request.test.ts`

- Rust tests: none
- Ported / total: 0 / 18
- Won't port: all 18 cases (lone UTF-16 surrogates cannot occur in a Rust `String`, so there is no repair pass)

### `src/agent/__tests__/agent.storage.test.ts`

- Rust tests: `strands/tests/agent_storage.rs`, `strands/src/context_manager/context_manager/agent_tests.rs`
- Ported / total: 7 / 7

### `src/agent/__tests__/agent.checkpoint.test.ts`, `src/experimental/__tests__/checkpoint.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: checkpointing comes later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `conformance/fixtures/{messages,model_stream_events,snapshots,interrupts}.json`

- Rust tests: `strands/tests/conformance.rs`, `strands/src/interrupt.rs`
- Ported / total: all cases

### `conformance/fixtures/sessions.json`

- Rust tests: `strands/tests/conformance.rs`, `strands/src/session/snapshot_storage_adapter.rs`
- Ported / total: all cases

### `conformance/fixtures/session-tree/`, `conformance/check-session-tree.ts`

- Rust tests: `strands/tests/session_interop.rs`
- Ported / total: both directions

### `conformance/fixtures/{agent_stream_events,hook_events}.json`

- Rust tests: `strands/tests/conformance.rs`
- Ported / total: all cases

### `conformance/fixtures/archive.json`

- Rust tests: `strands/tests/conformance.rs`
- Ported / total: all cases

### `conformance/fixtures/metrics.json`

- Rust tests: `strands/src/telemetry/tests/meter.rs`, `strands/tests/conformance.rs`
- Ported / total: all cases

### `conformance/fixtures/vended_tools.json`

- Rust tests: `strands/src/vended_tools/conformance_tests.rs`
- Ported / total: all cases

### `src/tools/__tests__/zod-tool.test.ts`

- Rust tests: `strands/tests/tool_macro.rs`, `strands/tests/tool_macro_ui.rs`, `strands/tests/design_examples.rs`,
  `strands/src/tools/function_tool/tests.rs`
- Ported / total: 24 / 33
- Won't port:
  - the 4 async-generator cases (`#[tool]` has no streaming form)
  - "throws on invalid input" through `invoke()` (a direct call is typed)
  - "generates valid JSON schema from Zod schema" and "does not throw Zod conversion errors" (zod-only)
  - the `instanceof` case (the trait guarantees it)
  - "callback receives empty object when no schema" (a tool without parameters has no input argument)

### `src/tools/__tests__/zod-tool.test-d.ts`

- Rust tests: `strands/tests/tool_macro.rs`
- Ported / total: 13 / 20
- Won't port:
  - the three async generator cases (`#[tool]` functions are not generators)
  - the union and conditional return cases (TS type-level features; a Rust tool returns one type)
  - the two generic-constraint cases (the TS `tool<Input, Output>()` generics; Rust tools are generic-free functions)

### `src/tools/__tests__/tool-factory.test.ts`

- Rust tests: `strands/tests/tool_macro.rs`
- Ported / total: 3 / 8
- Won't port: the plain-JSON-schema dispatch case and the 4 `FunctionTool` `invoke()` cases (`FunctionTool` behaviour,
  and Rust has no `invoke()`; direct calls go through `agent.tool`)

### `src/models/__tests__/anthropic.test.ts`

- Rust tests: `strands/src/models/anthropic/tests.rs`, `anthropic/tests/{formatting,caching,server_tools,summary}.rs`,
  `anthropic/bedrock.rs`, `anthropic/tests/deferred_tools.rs`
- Ported / total: 212 / 247
- Not ported yet:
  - "defers credential resolution to the SDK when none is set"
  - the User-Agent cases of [#1751](https://github.com/strands-agents/harness-sdk/pull/1751): "adds Strands to the SDK
    User-Agent and keeps the other default headers", "keeps a User-Agent set in clientConfig.defaultHeaders", "keeps a
    User-Agent set in ANTHROPIC_CUSTOM_HEADERS"
  - the `params.max_tokens` cases: "treats a null params.max_tokens as unset", "reports params.max_tokens added through
    updateConfig", "uses params.max_tokens when the model info has no output limit", "getConfig reports
    params.max_tokens, the value sent (%o)"
  - "keeps drop_block on when the retry fails after streaming" and "drops stale thinking in the compaction request
    after a binding error"
  - the cancellation cases of [#3993](https://github.com/strands-agents/harness-sdk/pull/3993): "passes the
    cancellation signal to the stream request", "omits request options entirely without betas or a cancellation
    signal", "merges betas and the cancellation signal into one request options object", "passes the cancellation
    signal to the compaction request (#3992)", "stops on a cancel during compaction instead of reporting a failure
    (#3992)"
  - the tool search cases of [#6404](https://github.com/strands-agents/harness-sdk/pull/6404): "counts the tools and
    system prompt a request with tool search sends", "sends the provider's tool search in place of search_tools, and
    lists the deferred tools after the system prompt cache point", "sends the listing as the system prompt when the call
    has none", "caches on a copy of the provider's tool search, so a later request without caching sends it bare",
    "leaves the provider's tool search out of a forced turn without a warning", "keeps a tool search the caller
    configured, and adds no other", "lists the deferred tools in the search_tools description within 1% of the context
    window", "sends search_tools and no provider's tool search %s", "keeps each tool search block whole and names the
    tools its result loaded", "names as loaded %s", "names no loaded tools for a failed search", "sends its own server
    tool blocks back as they came, leaves out another provider's, and drops a reference to a tool the request doesn't
    list", "replays it on a forced turn, which sends no tool search", "leaves it out for a model without tool search"
- Won't port:
  - "uses provided client instance", "throws when a provided client is combined with $name", "accepts a provided client
    with an empty clientConfig" and the two Bedrock InvokeModel cases that recognize a client by class name or base URL
    and leave the Mantle client alone (no client injection)
  - "disables caching for an unknown strategy" (`CacheStrategy` is a closed enum)
  - "maps a 429 from the compaction request" (every 429 is an API error, which falls back)

### `test/integ/models/anthropic.test.ts`

- Rust tests: `strands/tests/live_anthropic.rs`
- Ported / total: 11 / 14
- Won't port: "rejects temperature locally on the current API version" (a unit test), "cacheConfig toolsTTL earns a
  read" (needs a tool schema over the minimum cacheable prefix and a second paid request) and "caches the tools on the
  last non-deferred tool and reads the cache on the second turn" (unit-tested instead)

### `src/models/openai/__tests__/chat.test.ts`

- Rust tests: `strands/src/models/openai/tests.rs`, `openai/tests/{chat,http}.rs`
- Ported / total: 96 / 112
- Not ported yet:
  - the inline tool streaming cases of [#6979](https://github.com/strands-agents/harness-sdk/pull/6979): "yields tool
    input deltas while the turn is in flight", "buffers tool fragments when the opening fragment has no identity",
    "closes the tool block when the stream ends without finish_reason", "replays buffered parallel tool calls when the
    stream ends without finish_reason", "holds text that arrives while a tool block is open until the block closes"
  - "appends the format extension to a bare document name"
    ([#6193](https://github.com/strands-agents/harness-sdk/pull/6193))
  - the tool-result document cases of [#6977](https://github.com/strands-agents/harness-sdk/pull/6977): "moves pdf
    document from tool result into separate user message", "injects placeholder text when tool result contains $name",
    "skips $name in tool result with warning"
- Won't port:
  - "keeps the class of a rejection that comes from another copy of the openai package" (one error type, no package
    copies)
  - "keeps the stream_options default when params sets it to undefined" (a JSON object has no `undefined`)
  - "uses provided client instance", "throws when a provided client is combined with $name", "accepts a provided client
    with an empty clientConfig", "does not require API key when client is provided" (no client option)
  - "throws error for circular reference in tool input" (a `JsonValue` cannot be circular)

### `src/models/openai/__tests__/responses.test.ts`

- Rust tests: `strands/src/models/openai/tests.rs`, `openai/tests/responses.rs`
- Ported / total: 91 / 116
- Not ported yet:
  - "serializes JSON tool result content into the output string"
  - the document filename cases of [#6193](https://github.com/strands-agents/harness-sdk/pull/6193): "appends the format
    extension to a bare document name in a tool result", "sends filename $expected for a user document named $name",
    "sends filename $expected for a document named $name with non-document format $format"
  - the tool search cases of [#6404](https://github.com/strands-agents/harness-sdk/pull/6404): "defers tools natively
    only through %s", "sends the provider's tool search in place of search_tools, each deferred function with
    defer_loading", "keeps a tool search the caller put in params, and adds no other, %s", "sends search_tools as a
    client tool search that lists the deferred tools, with toolSearch client", "sends stubs and load_tools as a
    function when the model loads by name, and each reference as its parameters", "counts each deferred function %s",
    "sends every function as it is on a model that does not defer tools natively", "keeps the provider's tool search
    items where they came and the namespace of a call to a tool it loaded", "names as loaded %s", "turns a client tool
    search call into a search_tools call", "sends its own server tool items back before the calls, leaves out another
    provider's, and keeps each call's namespace", "replays a turn's reasoning ahead of its own tool search and calls,
    which the API accepts", "leaves its tool search items out for a model without tool search, and keeps the call",
    "sends a search_tools call that loaded tools as a client tool search, its output loading the tools the request
    still has", "sends no namespace from another provider's data on a call", "puts a call another model made to a tool a
    client tool search loaded in that tool's namespace", "sends a search_tools call that loaded nothing, and a reference
    beside text, as text a function call output holds"
- Won't port: the three injected-client constructor cases, one of them "throws when a provided client is combined with
  $name" (no client option), and "resolves stateful once per stream" (the stream reads one config snapshot by
  construction)

### `src/models/openai/__tests__/responses-cache.test.ts`

- Rust tests: `strands/src/models/openai/tests/responses_cache.rs`
- Ported / total: 20 / 20

### `src/models/openai/__tests__/mantle.test.ts`

- Rust tests: `strands/src/models/openai/tests/mantle.rs`
- Ported / total: 28 / 30
- Won't port: "throws when bedrockMantleConfig is combined with a pre-built client" and "throws when
  clientConfig.apiKey is set" (neither option exists)

### `src/models/openai/__tests__/errors.test.ts`

- Rust tests: `strands/src/models/openai/errors.rs`
- Ported / total: 7 / 7

### `test/integ/models/openai/{responses,chat}.test.ts`, `mantle.test.node.ts`, `mantle-routing.test.node.ts`, `session-cache-key.test.ts`

- Rust tests: `strands/tests/live_openai.rs`, `strands/tests/live_bedrock_mantle.rs`
- Ported / total: 21 / 32
- Not ported yet: "reads the cached system prompt on the second turn with GPT-6.2", "sends a bare-named PDF document
  on the %s API"
- Won't port: the two "sends no key when cacheKey is false" cases (an absent key cannot be observed through a live
  cache read; unit-tested instead) and "code_interpreter produces correct results" (a paid hosted container per call)

### `src/storage/__tests__/in-memory-storage.test.ts`

- Rust tests: `strands/src/storage/in_memory_storage.rs`, `strands/src/storage/mod.rs`
- Ported / total: 23 / 25
- Won't port: "accepts a positional search strategy" (Rust has no constructor overloads) and "keeps a subclass's
  overrides and fields on the scoped instance" (no inheritance)

### `src/storage/__tests__/namespaced-storage.test.ts`

- Rust tests: `strands/src/storage/namespaced_storage.rs`
- Ported / total: 12 / 13
- Not ported yet: "supports valid keys, empty list prefix, and nested namespaces on custom storage"

### `src/storage/__tests__/local-file-storage.test.node.ts`

- Rust tests: `strands/src/storage/local_file_storage.rs`
- Ported / total: 28 / 44
- Not ported yet:
  - "marks QmdSearchStrategy as requiring host filesystem access" (comes later: `QmdSearchStrategy` is in a later v0.x
    release)
  - "stores a key with a leading slash under the base directory"
  - Storage root: "writes when the directory above the storage root cannot be created, as on a Windows drive root",
    "creates the storage root, its directories and its files accessible to the owner only", "creates the storage root
    accessible to the owner only when %s", "leaves the mode of an existing storage root unchanged"
  - Symbolic links and named pipes: "refuses to read through a symbolic link swapped in after the check", "does not
    write through a symbolic link planted at the scratch path", "%s, refuses to read and logs it once", "%s, refuses to
    write", "refuses a namespace whose directory is the link", "refuses to delete through a linked directory", "follows
    a storage root that is itself a symbolic link", "refuses to read a named pipe without blocking"
- Won't port: "accepts a positional sandbox and search strategy" and "rejects a host filesystem strategy passed with a
  sandbox" (Rust has no positional constructor; the "in config" cases cover the check)

### `src/storage/__tests__/local-file-storage.test-d.ts`

- Rust tests: none
- Ported / total: 0 / 4
- Won't port: the 4 type tests of the TS constructor overloads (Rust has one config form checked at run time, and no
  `QmdSearchStrategy` in v0.1)

### `src/storage/search/__tests__/keyword.test.ts`

- Rust tests: `strands/src/storage/search/keyword.rs`
- Ported / total: 17 / 17

### `src/storage/__tests__/s3-storage.test.ts`, `src/storage/search/__tests__/{qmd.test.node,s3-vector.test}.ts`, `src/storage/embeddings/__tests__/bedrock.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: S3 storage, QMD, vector search and embeddings (71 cases) come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/session/__tests__/snapshot-storage-adapter.test.ts`

- Rust tests: `strands/src/session/snapshot_storage_adapter.rs`
- Ported / total: 24 / 24

### `src/session/__tests__/validation.test.ts`

- Rust tests: `strands/src/session/validation.rs`
- Ported / total: 10 / 10

### `src/session/__tests__/session-manager.test.ts`

- Rust tests: `strands/src/session/session_manager/tests.rs`, `strands/src/session/session_manager/archive_tests.rs`
- Ported / total: 53 / 74
- Not ported yet: the 18 multi-agent cases (comes later, with Graph/Swarm), "saves the snapshot after the sliding
  window trim"
- Won't port: "restores inline archive data written under the pre-rename stash key" and "prefers the archive key when a
  snapshot carries both" (deprecated)

### `src/session/__tests__/{file-storage.test.node,s3-storage.test}.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: deprecated `FileStorage` and the legacy `SnapshotStorage` layer are not ported
  ([RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis)),
  and S3 comes later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)); 83 cases

### `src/sandbox/__tests__/errors.test.node.ts`

- Rust tests: `strands/src/sandbox/errors_tests.rs`
- Ported / total: 10 / 10

### `src/sandbox/__tests__/stream-process.test.node.ts`

- Rust tests: `strands/src/sandbox/stream_process/tests.rs`
- Ported / total: 12 / 12

### `src/sandbox/__tests__/posix-shell.test.node.ts`

- Rust tests: `strands/src/sandbox/posix_shell/tests.rs`
- Ported / total: 55 / 55

### `src/sandbox/__tests__/not-a-sandbox-local-environment.test.node.ts`

- Rust tests: `strands/src/sandbox/not_a_sandbox_local_environment/tests.rs`
- Ported / total: 27 / 27

### `src/sandbox/__tests__/read-file-errors.test.node.ts`

- Rust tests: `strands/src/sandbox/read_file_errors_tests.rs`
- Ported / total: 6 / 6

### `src/sandbox/__tests__/default.test.node.ts`

- Rust tests: `strands/src/sandbox/default.rs`
- Ported / total: 4 / 4

### `src/sandbox/__tests__/default.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: browser-only, and there is no browser build

### `src/sandbox/__tests__/{docker,ssh}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: Docker and SSH sandboxes come in a later v0.x release
  ([RFC: sandbox seam](../../team/designs/0022-rust-sdk.md#decision-sandbox-seam))

### `src/injection/__tests__/message-injection.test.ts`

- Rust tests: `strands/src/injection/tests.rs`, `strands/src/injection/xml.rs`
- Ported / total: 31 / 31

### `src/injection/__tests__/xml.test.ts`

- Rust tests: `strands/src/injection/xml.rs`
- Ported / total: 2 / 2

### `src/vended-plugins/context-injector/__tests__/plugin.test.ts`

- Rust tests: `strands/src/vended_plugins/context_injector/tests.rs`
- Ported / total: 19 / 19

### `src/vended-plugins/todos/__tests__/plugin.test.ts`

- Rust tests: `strands/src/vended_plugins/todos/tests.rs`
- Ported / total: 18 / 22 (hand count, 16 call sites)
- Won't port: the 4 `rejects a reminderInterval` rows (the Rust type rules them out: `reminder_interval` is a
  `NonZeroUsize`)

### `src/memory/__tests__/memory-manager.test.ts`

- Rust tests: `strands/src/memory/tests.rs`
- Ported / total: 81 / 83
- Not ported yet: "awaits fire-and-forget add tool writes", "awaits fire-and-forget writes started while it waits"

### `src/memory/__tests__/memory-tracing.test.ts`

- Rust tests: `strands/src/memory/memory_manager/tracing_tests.rs`
- Ported / total: 15 / 17
- Won't port: "ends the inject span and rethrows when search throws" (injection logs and skips store search failures,
  so there is no error path) and "a span-end failure does not throw nor mark the save as failed" (ending a span cannot
  fail)

### `src/memory/extraction/__tests__/extraction.test.ts`

- Rust tests: `strands/src/memory/extraction/tests.rs`
- Ported / total: 42 / 42

### `src/memory/extraction/__tests__/resolve-extraction-config.test.ts`

- Rust tests: `strands/src/memory/extraction/tests.rs`
- Ported / total: 13 / 13

### `src/memory/extraction/__tests__/model-extractor.test.ts`

- Rust tests: `strands/src/memory/extraction/model_extractor/tests.rs`
- Ported / total: 14 / 17
- Not ported yet: "parses the answer without JSON examples from reasoning", "joins text blocks separated by reasoning",
  "returns no entries when only reasoning contains JSON"

### `src/vended-memory-stores/file-memory-store/__tests__/file-memory-store.test.node.ts`

- Rust tests: `strands/src/vended_memory_stores/file_memory_store/tests.rs`
- Ported / total: 48 / 52
- Won't port: the two warning cases of the store-level `search` option, "does not warn when search is not set" and
  "prefers the store-level search strategy" (deprecated,
  [RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis))

### `src/vended-memory-stores/test-memory-store/__tests__/test-memory-store.test.node.ts`

- Rust tests: `strands/src/vended_memory_stores/test_memory_store/tests.rs`
- Ported / total: 36 / 36

### `src/vended-memory-stores/bedrock-knowledge-base/__tests__/bedrock-knowledge-base-store.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: the Bedrock knowledge base store (84 cases) comes later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/mcp/__tests__/client.test.ts`

- Rust tests:
  `strands/src/mcp/tests/{client,listing,annotations,progress,elicitation,tools_changed,tool,prompts,logging,transports,lifecycle,output_schema}.rs`,
  `strands/src/mcp/error.rs`
- Ported / total: 127 / 138
- Not ported yet:
  - "still lists tools when tasksConfig is set" (comes later: MCP tasks are out of v0.1)
  - "passes issuer as expectedIssuer without warning", "warns once per host when auth has no issuer", "throws when
    issuer is %j" (the client-credentials auth has no `issuer` option yet)
- Won't port:
  - "accepts URL instance for url field" (`url` is a `String`)
  - "passes the startup budget as the initialize request timeout" and "still closes the transport when the client close
    fails after a startup timeout" (Rust has no separate initialize request timeout and no two-step close)
  - "gives a stdio transport a quarter of the startup budget as the probe timeout", "gives a url-configured client no
    probe timeout", "waits for the abandoned vendor connect to settle before failing" and "clears the startup timer
    after a successful connect" (rmcp runs no version-negotiation probe, and the Rust teardown drops a single timeout
    future)

### `src/mcp/__tests__/client-annotations.test.ts`

- Rust tests: `strands/src/mcp/tests/annotations.rs`
- Ported / total: 4 / 4

### `src/mcp/__tests__/client-progress.test.ts`

- Rust tests: `strands/src/mcp/tests/progress.rs`
- Ported / total: 2 / 2

### `src/mcp/__tests__/client-reconnect.test.ts`

- Rust tests: `strands/src/mcp/tests/reconnect.rs`, `strands/src/mcp/error.rs`
- Ported / total: 35 / 39
- Not ported yet: "rebuilds the session for a call that runs through tasksConfig" (MCP tasks come later,
  [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))
- Won't port:
  - "resends without rebuilding when a closed connection leaves the session ready" (rmcp raises `ConnectionClosed`
    only once the transport is closed)
  - "backs off when a call finds the server down and a new session once it is back" (the network-failure rule is
    covered by a refused request instead of a server restart)
  - "replaces a terminated session on the first call of a client that connected lazily" (a TS-only ordering fix)

### `src/mcp/__tests__/client-reconnect-stdio.test.node.ts`

- Rust tests: `strands/tests/mcp.rs`
- Ported / total: 1 / 1

### `src/mcp/__tests__/config.test.node.ts`

- Rust tests: `strands/src/mcp/tests/config.rs`, `strands/tests/mcp.rs`
- Ported / total: 47 / 52
- Not ported yet:
  - the 3 `tasksConfig` cases (MCP tasks come later,
    [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))
  - "interpolates the auth issuer and passes it to the provider" and "treats a null auth issuer as omitted"

### `src/mcp/__tests__/config.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: a browser-only error; `load_servers` exists wherever the crate builds

### `src/mcp/__tests__/{task-client,task-transport}.test.ts`, `task-client-legacy.test.node.ts`, `task-client-stdio.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: MCP tasks (48 cases) come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/vended-tools/__tests__/paths.test.ts`

- Rust tests: `strands/src/vended_tools/paths.rs`
- Ported / total: 7 / 7

### `src/vended-tools/shell/__tests__/shell.test.node.ts`

- Rust tests: `strands/src/vended_tools/shell/tests.rs`
- Ported / total: 14 / 22
- Not ported yet: "forwards the execution-scoped signal to the %s sandbox with timeout %s", "rejects pre-aborted work
  without executing a command"
- Won't port: the pre-rename `BashTimeoutError`/`BashSessionError` subclass checks, the three deprecated `makeBash`
  cases and the pre-rename `bash` barrel (deprecated aliases,
  [RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis))

### `src/vended-tools/read/__tests__/read.test.node.ts`

- Rust tests: `strands/src/vended_tools/read/tests.rs`
- Ported / total: 35 / 37
- Won't port: "bound sandbox does not require context" and "unbound sandbox requires context" (a Rust tool always has
  a context)

### `src/vended-tools/write/__tests__/write.test.node.ts`

- Rust tests: `strands/src/vended_tools/write.rs`
- Ported / total: 11 / 14
- Won't port: "bound sandbox does not require context", "unbound sandbox requires context" and "validates the path
  before requiring context" (a Rust tool always has a context)

### `src/vended-tools/edit/__tests__/edit.test.node.ts`

- Rust tests: `strands/src/vended_tools/edit.rs`
- Ported / total: 27 / 30
- Won't port: "bound sandbox does not require context", "unbound sandbox requires context" and "validates the path
  before requiring context" (a Rust tool always has a context)

### `src/vended-tools/file-editor/__tests__/file-editor.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 68
- Won't port: all 68 cases (`fileEditor` is deprecated in TS; `edit`, `read` and `write` cover it)

### `src/vended-tools/bash/__tests__/bash.test.node.ts`

- Rust tests: `strands/src/vended_tools/bash/tests.rs`
- Ported / total: 41 / 47
- Won't port: "requires context for bash operations", the two module-export cases and the three process-exit cleanup
  cases (Node lifecycle events; sessions end on drop)

### `src/vended-tools/python-repl/__tests__/python-repl.test.node.ts`

- Rust tests: `strands/src/vended_tools/python_repl/tests.rs`
- Ported / total: 11 / 12
- Won't port: "requires a tool context"; the string-thrown sandbox error row (no Rust form)

### `src/vended-tools/notebook/__tests__/notebook.test.ts`

- Rust tests: `strands/src/vended_tools/notebook/tests.rs`
- Ported / total: 60 / 62
- Won't port: "requires context" (a Rust tool always has one) and "throws when maxNotebookSizeBytes is a float"
  (`usize`)

### `src/vended-tools/http-request/__tests__/http-request.test.ts`

- Rust tests: `strands/src/vended_tools/http_request/tests.rs`
- Ported / total: 12 / 12

### `src/vended-tools/sleep/__tests__/sleep.test.ts`

- Rust tests: `strands/src/vended_tools/sleep.rs`
- Ported / total: 14 / 19
- Won't port: the NaN and infinite `duration` cases (JSON cannot carry them), "rejects non-numeric maxDuration" (typed
  `f64`) and "works without a context"

### `src/vended-tools/stop/__tests__/stop.test.ts`

- Rust tests: `strands/src/vended_tools/stop.rs`
- Ported / total: 17 / 18
- Won't port: "throws when invoked without a tool context"; the non-integer `maxMessageLength` row (`usize`)

### `src/vended-tools/handoff-to-user/__tests__/handoff-to-user.test.ts`

- Rust tests: `strands/src/vended_tools/handoff_to_user/tests.rs`
- Ported / total: 8 / 9
- Won't port: "throws when invoked without a tool context"

### `src/vended-tools/web-fetch/__tests__/web-fetch.test.ts`

- Rust tests: `strands/src/vended_tools/web_fetch/tests.rs`
- Ported / total: 34 / 38
- Won't port: the two non-finite limit cases (`usize`), "aborts mid-body-read when the stream reader throws an
  AbortError" (no injectable reader) and "requires a model when no context agent" (no Rust path)

### `src/vended-tools/web-fetch/__tests__/extract.test.ts`

- Rust tests: `strands/src/vended_tools/web_fetch/extract.rs`
- Ported / total: 24 / 25
- Won't port: "returns original input on conversion failure" with `null` (a `&str` cannot be null)

### `src/vended-tools/subagent/__tests__/subagent.test.ts`

- Rust tests: `strands/src/vended_tools/subagent/tests.rs`
- Ported / total: 36 / 37 (hand count, 34 call sites)
- Won't port: "rethrows child interrupts as-is when the parent has no interrupt state" (a Rust agent always has one);
  "a missing child result" (a finished stream always has a result)

### `src/multiagent/__tests__/spec.test.ts`

- Rust tests: `strands/src/multiagent/spec.rs`, `strands/src/vended_tools/subagent/tests.rs`
- Ported / total: 23 / 27
- Not ported yet: the multi-input `_resolveSpecs` table (Graph and Swarm come later,
  [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))
- Won't port: "does not overwrite an explicit null value" (`SpecValue` has no null distinct from unset), "is frozen"
  (Rust values are not shared mutable) and the MCP-tool default builder table (MCP tools are ordinary registry tools)

### `src/vended-tools/mcp-router/__tests__/mcp-router.test.ts`

- Rust tests: `strands/src/vended_tools/mcp_router/tests.rs`
- Ported / total: 28 / 28

### `src/vended-tools/mcp-router/__tests__/mcp-router.test.node.ts`

- Rust tests: `strands/src/vended_tools/mcp_router/tests.rs`
- Ported / total: 1 / 1

### `src/vended-tools/programmatic-tool-caller/__tests__/{monty-runtime,programmatic-tool-caller}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: the programmatic tool caller (69 cases) is vended in `strands-harness` and mapped in
  [`harness-rs/docs/PARITY.md`](../../harness-rs/docs/PARITY.md)
  ([RFC: dependency features](../../team/designs/0022-rust-sdk.md#decision-dependency-features))

### `src/telemetry/__tests__/tracer.test.node.ts`

- Rust tests: `strands/src/telemetry/tracer/tests.rs`, `strands/src/telemetry/tracer/memory/tests.rs`
- Ported / total: 113 / 114 (+0 / 3 `it.each`) (hand count, 115 call sites)
- Not ported yet: "leaves usage off the multi-agent and node spans" (Graph and Swarm come later), and the `it.each`
  tables "skips serialization when not recording ($spanType, semconv=$semconv)" and "serializes when recording
  ($spanType, semconv=$semconv)"
- Won't port: the `it.each` "returns null when ... throws internally" (4 rows; starting a `tracing` span cannot fail)

### `src/telemetry/__tests__/local-trace.test.ts`

- Rust tests: `strands/src/telemetry/tracer/tests.rs`
- Ported / total: 16 / 16

### `src/telemetry/__tests__/meter.test.ts`

- Rust tests: `strands/src/telemetry/tests/meter.rs`
- Ported / total: 61 / 62
- Won't port: "returns an AgentMetrics instance" (the type system guarantees it)

### `src/telemetry/__tests__/config.test.ts`

- Rust tests: `strands/src/telemetry/tests/config.rs`
- Ported / total: 6 / 6

### `src/telemetry/__tests__/config.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/config.rs`
- Ported / total: 17 / 20
- Not ported yet: "forwards views to the MeterProvider it builds", "ignores views with a warning when a custom provider
  is passed"
- Won't port: "throws when its package is absent" (no optional package in Rust)

### `src/telemetry/__tests__/json.test.ts`

- Rust tests: none
- Ported / total: 0 / 15
- Won't port: the 15 `jsonReplacer` cases (they cover JS values such as `Date`, `BigInt`, functions, symbols and typed
  arrays that serde types cannot hold)

### `src/telemetry/__tests__/telemetry-disabled.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/telemetry_disabled.rs`
- Ported / total: 4 / 5
- Not ported yet: "exports no decision span when STRANDS_OTEL_DISABLED is set" (decision models come later,
  [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/telemetry/__tests__/utils.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/utils.rs`
- Ported / total: 2 / 2

### `src/agent/__tests__/agent.tracer.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/agent.rs`
- Ported / total: 47 / 50 (+1 / 2 `it.each`) (hand count, 51 call sites)
- Not ported yet: "passes the usage of each invocation to endAgentSpan alongside the accumulated usage", "keeps the
  chat span active across every step of the model stream", "keeps the chat span active when the model stream throws"
- Won't port: the baggage "consumer throws" row (a Rust stream consumer cannot throw into the generator)

### `src/interventions/__tests__/registry.test.ts`

- Rust tests: `strands/src/interventions/registry/tests.rs`, `strands/tests/agent_interventions.rs`
- Ported / total: 43 / 45
- Won't port: "pauses when the response is only inherited from Object.prototype" (JS-only `Object.prototype` keys),
  "is logged in the audit trail" (the TS case asserts nothing)

### `src/interventions/__tests__/handler.test.ts`

- Rust tests: `strands/src/interventions/registry/tests.rs`
- Ported / total: 1 / 2
- Won't port: "override detection works via prototype comparison" (a TS mechanism)

### `src/vended-interventions/hitl/__tests__/hitl.test.ts`

- Rust tests: `strands/src/vended_interventions/hitl/tests.rs`
- Ported / total: 32 / 44
- Not ported yet:
  - the 8 `decision model classifier` cases (comes later,
    [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))
  - "remembers a false classifier verdict when the same tool use resumes"
- Won't port: the 3 `'auto' mode` argument checks (strategy options, a second argument after a config, an unknown
  mode) (the Rust types rule them out)

### `src/vended-interventions/cedar/__tests__/cedar.test.node.ts`

- Rust tests: `strands/src/vended_interventions/cedar/tests.rs`
- Ported / total: 44 / 44

### `src/vended-interventions/dogwood/__tests__/dogwood.test.node.ts`

- Rust tests: `strands/src/vended_interventions/dogwood/tests.rs`
- Ported / total: 72 / 72 (hand count, 61 call sites)

### `src/vended-tools/subagent/__tests__/subagent.test.node.ts`

- Rust tests: `strands/src/vended_interventions/cedar/tests.rs`
- Ported / total: 1 / 1

### `src/models/routing/__tests__/router.test.ts`

- Rust tests: `strands/src/models/routing/router/tests.rs`
- Ported / total: 18 / 22
- Won't port: subclassed candidates (no inheritance), a non-async `select` returning a Promise and `select` returning
  `null` (the types rule them out), plugin attachment of a router (`ModelRouter` is not a `Plugin`)

### `src/models/routing/__tests__/fallback-strategy.test.ts`

- Rust tests: `strands/src/models/routing/fallback_strategy.rs`
- Ported / total: 5 / 5

### `src/models/routing/__tests__/classifier-strategy.test.ts`

- Rust tests: `strands/src/models/routing/classifier_strategy/tests.rs`
- Ported / total: 25 / 25

### `src/models/routing/__tests__/classifier-strategy.decision-model.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: `DecisionModel` and the decision-model classifier come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/agent/__tests__/agent.model-routing.test.ts`

- Rust tests: `strands/tests/agent_model_routing.rs`, `strands/src/models/routing/router/tests.rs`
- Ported / total: 10 / 10

### `src/vended-plugins/skills/__tests__/skill.test.node.ts`

- Rust tests: `strands/src/vended_plugins/skills/skill/tests.rs`
- Ported / total: 45 / 46
- Won't port: "has fromFile, fromContent, fromDirectory, and fromUrl" (the compiler checks it)

### `src/vended-plugins/skills/__tests__/agent-skills.test.node.ts`

- Rust tests: `strands/src/vended_plugins/skills/agent_skills/tests.rs`
- Ported / total: 39 / 39

### `src/__tests__/default-slot.test.ts`

- Rust tests: none
- Ported / total: 0 / 4
- Won't port: the 4 `createDefaultSlot` cases (Rust picks the platform defaults at compile time, so no slot can be read
  unset)

### `src/__tests__/index.test.ts`

- Rust tests: `strands/tests/index.rs`
- Ported / total: 9 / 10
- Won't port: "does not export the internal ToolExecutor base" (an absent name only fails to compile)

### `src/__tests__/queue.test.ts`

- Rust tests: none
- Ported / total: 0 / 10
- Won't port: the 10 `Queue` cases (Rust uses `futures` channels instead of the TS async hand-off)

### `src/logging/__tests__/logger.test.ts`

- Rust tests: none
- Ported / total: 0 / 6
- Won't port: the 6 `configureLogging` and console logger cases (`tracing` subscribers replace them)

### `src/multiagent/__tests__/agent-tool-streamer.test.ts`

- Rust tests: `strands/src/agent/agent_as_tool/streamer_tests.rs`
- Ported / total: 9 / 16
- Not ported yet:
  - the three `ChildMultiAgentAdapter` cases and the two multi-agent rows of "raises the interrupts %s still awaits
    again" (Graph and Swarm come later, [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))
  - "stores the child turn under a toolUseId that is a built-in property name", "resumes a built-in toolUseId with no
    stored turn as missing"
- Won't port: the `raiseUnfinished` case (only the Graph and Swarm tools set it), "sets an error when the child does
  not produce a result" (a finished Rust stream always yields its result)

### `src/models/__tests__/bedrock.transport.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: browser-only (the browser fetch transport and its abort)

### `src/models/__tests__/{google,vercel}.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: the Google and Vercel providers (229 cases) come later
  ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))

### `src/a2a/__tests__/{a2a-agent,adapters,async-lock,events,executor,server}.test.ts`, `server.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: A2A (107 cases) comes later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/multiagent/__tests__/{events,graph,graph.invocation-context,graph.invocation-state,graph.tracer,interrupts,nodes,plugins,snapshot,state,swarm,swarm.invocation-context,swarm.invocation-state,swarm.tracer}.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: Graph and Swarm (290 cases) come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/vended-tools/a2a-client/__tests__/a2a-client.test.ts`, `src/vended-tools/graph/__tests__/graph.test.ts`, `src/vended-tools/swarm/__tests__/swarm.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: the A2A, graph and swarm tools (47 cases) come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/decisions/__tests__/{decision-model,http-decision-model,llm-decision-model,sagemaker}.test.ts`, `{http-decision-model,llm-decision-model.tracing,system-one-decision-models}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: decision models (153 cases) come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/vended-interventions/steering/__tests__/{handler,llm,tool-ledger}.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: steering (17 cases) comes in a later v0.x release

### `src/vended-plugins/goal/__tests__/plugin.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: `GoalLoop` (40 cases) comes in a later v0.x release

### `test/integ/agent.test.ts`

- Rust tests: none
- Ported / total: 0 / 18
- Not ported yet: all 18 live cases

### `test/integ/agent-as-tool.test.ts`, `test/integ/agent.cancel.test.ts`, `test/integ/interrupt.test.ts`, `test/integ/session-manager.test.node.ts`, `test/integ/skills/agent-skills.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 22
- Not ported yet: all 22 live-model cases (the S3 session cases come later,
  [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/interventions.test.ts`

- Rust tests: `strands/tests/live_interventions.rs`
- Ported / total: 0 / 52
- Not ported yet: all 52 live-model cases

### `test/integ/max-tokens.test.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Not ported yet: "adds the recovered partial message to history so the agent can be invoked again"

### `test/integ/models/classifier-strategy.test.ts`

- Rust tests: `strands/tests/live_interventions.rs`
- Ported / total: 1 / 1

### `test/integ/models/per-call-content-cache.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 2
- Not ported yet: "reads the cache on a later call through the Responses API on Bedrock Mantle", "reads the cache on a
  later call through Converse"

### `test/integ/cedar.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 3
- Not ported yet: all 3 live-model cases

### `test/integ/conversation-manager/{agentic-context,context-manager-message-reduction,context-manager-summarize-tool-calls,summarizing-conversation-manager}.test.ts`

- Rust tests: none
- Ported / total: 0 / 15
- Not ported yet: all 15 live-model cases

### `test/integ/conversation-manager/deferred-tool-loading.test.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Not ported yet: the live-model case per provider (Bedrock, Anthropic, OpenAI) that loads a deferred tool and calls it

### `test/integ/models/{context-windows,model-smoke}.test.ts`

- Rust tests: none
- Ported / total: 0 / 3
- Won't port: the 3 cases that sweep every catalog model (cost and scope)

### `test/integ/models/model-switch-reasoning.test.ts`

- Rust tests: none
- Ported / total: 0 / 4
- Not ported yet: "carries Claude reasoning from $name", "keeps going from $name without sending a foreign
  signature", "never sends reasoning another vendor signed to Claude", "keeps OpenAI Responses reasoning through a
  round trip via Claude" (the Gemini rows are out of scope,
  [RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))

### `test/integ/mcp/{mcp,mcp-v2}.test.node.ts`

- Rust tests: `strands/tests/mcp.rs`
- Ported / total: 0 / 14
- Not ported yet: the live-model cases over the TS test MCP servers
- Won't port: "negotiates protocol revision 2026-07-28" and the 2.0 transport cases (TS SDK protocol; `rmcp`
  negotiates its own revision)

### `test/integ/mcp/{mcp-connect-abort,mcp-legacy-fallback,mcp-reconnect}.test.node.ts`

- Rust tests: `strands/tests/mcp.rs`
- Ported / total: 1 / 10
- Not ported yet:
  - "recovers with connect(true) once the server becomes available"
  - "autoReconnect backs off until a stopped server is back and resends the call" (the Rust test HTTP server cannot
    simulate a server going away)
  - the task rerun (MCP tasks come later, [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))
- Won't port: the aborted-creator case (no creator callback), the five legacy-fallback cases (TS SDK 2.0 protocol
  revisions and version probe; `rmcp` negotiates its own revision)

### `test/integ/mcp/mcp-programmatic-tool-caller.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: Rust vends the programmatic tool caller in `strands-harness`, not `strands`

### `test/integ/mcp/{mcp-sep2663,mcp-tasks}.test.node.ts`, `mcp-tasks-stdio.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: MCP tasks (20 cases) come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/telemetry.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/agent.rs`
- Ported / total: 1 / 37
- Not ported yet: every case except "counts each model call once across the trace with
  gen_ai_usage_on_model_spans_only"

### `test/integ/tools/{bash,file-editor}.test.node.ts`, `test/integ/tools/{http-request,notebook}.test.ts`

- Rust tests: none
- Ported / total: 0 / 15
- Not ported yet: all 15 live-model cases

### `test/integ/tools/programmatic-tool-caller.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: Rust vends the programmatic tool caller in `strands-harness`, not `strands`

### `test/integ/{environment.test,environment.test.node}.ts`

- Rust tests: none
- Ported / total: 0 / 5
- Won't port: the 5 JavaScript runtime checks (modern syntax, async/await, Node detection) (no Rust counterpart)

### `test/integ/environment.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: browser-only

### `test/integ/a2a/a2a-agent.test.ts`, `express-server.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: A2A comes later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/multiagent/{graph,swarm}.test.ts`, `test/integ/multiagent/{interrupt-hook,interrupt-node,interrupt-session,session-manager}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: Graph and Swarm come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/agent.checkpoint.test.node.ts`, `test/integ/goal/goal.test.node.ts`, `test/integ/vended-interventions/steering/steering.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: checkpointing comes later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope));
  `GoalLoop` and steering come in a later v0.x release

### `test/integ/decisions/decision-model.test.ts`, `test/integ/decisions/system-one-decision-models.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: decision models come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/memory/{bedrock-knowledge-base-memory-manager,bedrock-knowledge-base-store}.test.node.ts`, `test/integ/{qmd-search-strategy,s3-vector-search-strategy}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: the Bedrock knowledge base store, QMD and vector search come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/sandbox/{docker,ssh}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: Docker and SSH sandboxes come later
  ([RFC: sandbox seam](../../team/designs/0022-rust-sdk.md#decision-sandbox-seam))

### `test/integ/models/google.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Reason: Google comes later ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))
