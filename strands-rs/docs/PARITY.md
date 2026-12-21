# Parity map: TS specs to Rust tests

<!-- parity-sweep:begin -->
Sweep (`python3 strands-rs/docs/parity-sweep.py --write`):

| | Count |
|---|---|
| TS spec files | 320 (254 unit, 66 integ) |
| In-scope spec files | 232 |
| Out-of-scope spec files | 87 |
| TS cases in in-scope rows | 5757 (5467 unit, 290 integ) |
| Ported cases | 4713 (4659 unit, 54 integ) |
| `it(...)`/`test(...)` call sites in in-scope specs | 5805 |

The last row counts call sites in the TS source; `it.each` tables and `describe.each` blocks count once there, while row totals count the cases they generate where the porter expanded them.
<!-- parity-sweep:end -->
Counts follow strands-ts in this checkout: a PR that ports TS cases recounts their section against its base branch (see [TESTING.md](TESTING.md#parity-map)). `parity-sweep.py` checks that every TS spec has exactly one section.

Each section maps one TS spec file to the Rust test module that ports it. `Ported` counts TS `it(...)` cases with a Rust test of the same intent; `Gaps` lists cases deliberately not ported and why (out of scope, TS-only mechanism, deprecated).

## Spec files

### `src/types/__tests__/messages.test.ts`

- Rust tests: `strands/src/types/messages.rs`
- Ported / total: 82 / 99
- Gaps:
  - The per-block-type `systemPromptFromData`/`systemPromptToData` cases (TS converts between class and data forms; Rust
    has one serde form) are folded into the mixed-block, empty and round-trip system prompt tests; "returns them
    unchanged" for class instances is TS-only.
  - Rust adds tests for blocks that fail to decode loading as `UnknownBlock` and for the `From` conversions.
  - Not ported from the `OffloadedBlock` and `with` cases: "passes a live instance through unchanged" (Rust parses data,
    not instances), "Message.with replaces metadata" (`with_metadata`) and "Message.with keeps a field set to undefined"
    (no `undefined`).
  - Not ported yet: the two `ServerToolBlock` cases, "roundtrips through toJSON and contentBlockFromData" and "keeps an
    empty loadedTools in toJSON" (Rust has no `ServerToolBlock`)

### `src/types/__tests__/media.test.ts`

- Rust tests: `strands/src/types/media.rs`
- Ported / total: 54 / 54
- Gaps: "throws error for invalid source" cases assert a deserialization error (the source enums cannot hold an invalid
  source). Rust adds every-format wire strings and lenient base64 decoding

### `src/types/__tests__/citations.test.ts`

- Rust tests: `strands/src/types/citations.rs`
- Ported / total: 6 / 6

### `src/types/__tests__/json.test.ts`

- Rust tests: none
- Ported / total: 0 / 44
- Gaps: `deepCopy`/`deepCopyWithValidation` reject JS functions, symbols, `undefined` and cycles; `serde_json::Value`
  cannot hold them

### `src/__tests__/errors.test.ts`

- Rust tests: `strands/src/error.rs`
- Ported / total: 20 / 32
- Gaps: Not ported: 3 of the 4 "is an instance of Error" cases (the type system guarantees it; the `ModelError` one is
  ported), the 3 `isFetchNetworkError` cases (fetch `TypeError` detection; the providers map reqwest errors) and the 6
  `normalizeError` cases (JS throws arbitrary values)

### `src/__tests__/interrupt.test.ts`

- Rust tests: `strands/src/interrupt.rs`
- Ported / total: 25 / 31
- Gaps:
  - `InterruptError` (2): interrupts are values, not errors (the unanswered interrupt is the `Err` of `raise`).
  - Not ported: "throws for built-in property name %s as interrupt ID", "resumes an interrupt whose ID is %s",
    "round-trips interrupts whose IDs are built-in property names" and "still interrupts when Object.prototype
    carries an inherited response" (JS prototype names; Rust interrupt ids are map keys).
  - The `SessionError` validation `it.each` is one table test.
  - Rust adds registering without the response, dropping an emptied context, and `from_json` dropping an unvalidated
    batch when not activated

### `src/models/__tests__/streaming.test.ts`

- Rust tests: `strands/src/models/streaming.rs`
- Ported / total: 16 / 17
- Gaps:
  - `isModelStreamEvent` cases assert whether `ModelStreamEvent` deserializes.
  - The `toJSON` cases check the serde form (`reasoning_delta_encodes_redacted_content_as_base64`,
    `events_serialize_with_the_type_first`); the not-mutated half is dropped (Rust values).
  - Rust adds saturating accumulation, kept `null` fields and index-keyed `redactedContent`.
  - Not ported yet: "encodes empty Uint8Array redactedContent as an empty string"

### `src/types/__tests__/agent.test.ts`

- Rust tests: `strands/src/agent/result.rs`
- Ported / total: 26 / 30
- Gaps: The 4 `checkpoint` cases: checkpointing is out of v0.1. Rust adds multi-line reasoning indentation,
  deserializing the `toJSON` shape and typed `structured_output::<T>()`

### `src/types/__tests__/validation.test.ts`

- Rust tests: none
- Ported / total: 0 / 5
- Gaps: `ensureDefined` guards against JS `null`/`undefined`; Rust `Option` makes it unnecessary

### `src/__tests__/mime.test.ts`

- Rust tests: `strands/src/mime.rs`
- Ported / total: 6 / 9
- Gaps: Not ported yet: the audio MIME cases ("converts %s to %s", the MIME-to-format table and "is case-insensitive
  and returns undefined for unknown MIME types")

### `src/__tests__/state-store.test.ts`

- Rust tests: `strands/src/state_store.rs`
- Ported / total: 29 / 49
- Gaps:
  - Not ported: the 12 cases that reject JS functions, symbols, `undefined` and a `null` key (Rust `set` takes any
    `Serialize`; the Rust test covers a value serde cannot serialize), the 7 `StateSerializable` symbol-helper and
    `isStateSerializable` cases (TS-only mechanism; `to_json`/`load_json` are crate-internal and tested directly) and
    "returns new array each time" (`keys()` returns an owned `Vec`).
  - Rust adds clone-sharing, `snapshot`, `replace_with` and `update` (atomic read-modify-write, including a concurrent
    test) tests

### `src/logging/__tests__/warn-once.test.ts`

- Rust tests: `strands/src/logging.rs`
- Ported / total: 3 / 3

### `src/models/__tests__/model.test.ts`

- Rust tests: `strands/src/models/model/tests.rs`
- Ported / total: 83 / 94
- Gaps:
  - `it.each` tables are one Rust test each, looping over the rows.
  - Object-identity and `Object.isFrozen` assertions are dropped (Rust values).
  - Client-side `summarize` renders its request through the model proxy, as `models/summarize.ts:73` does.
  - "resets tool-use state after malformed tool input so a following text block is preserved on maxTokens" is
    `does_not_carry_a_malformed_tool_use_into_the_next_block`.
  - The `limitCachePoints` cases limit the request Rust owns in place, so the inputs-unchanged assertion is dropped, and
    the warning is checked in `limit_cache_points_warns_once_per_count`.
  - Rust adds UTF-16 length counting, JS whitespace trimming, JS number forms in JSON lengths, model-error pass-through,
    the tool-use reasoning signature and the crate-internal `resolve_config_metadata`, `resolve_max_tokens` and
    `latest_user_index`.
  - Not ported yet: "resets tool-use state after malformed tool input and still surfaces parse error on endTurn" and
    "resets tool-use state after malformed tool input before a subsequent valid tool-use block"
    ([#6436](https://github.com/strands-agents/harness-sdk/pull/6436)), the four "when signed reasoning blocks share a
    content block index" cases of [#6081](https://github.com/strands-agents/harness-sdk/pull/6081) ("keeps each block
    and its signature distinct $name", "starts a new block on $name and passes every delta through", "yields the
    finished block before the delta that starts the next one", "leaves a pending tool use intact"), "aggregates a
    server tool delta into a ServerToolBlock, and keeps the provider data of a tool use" (Rust has no
    `ServerToolBlock`), and the four summary cases of [#7084](https://github.com/strands-agents/harness-sdk/pull/7084)
    ("asks again without the tool specs and never runs the tool", "drops the deferred tools from the retry", "keeps the
    first reply when the retry fails", "returns an empty summary when the retry calls a tool too")

### `src/models/__tests__/model-info.test.ts`

- Rust tests: `strands/src/models/model_info.rs`
- Ported / total: 6 / 7
- Gaps: "returns a frozen record" is TS-only; the frozen-list half of "keeps an empty accepted list as known, frozen"
  too. The `acceptsMimeType` `it.each` is one table test

### `src/models/__tests__/model-info-lookup.test.ts`

- Rust tests: `strands/src/models/model_info.rs`
- Ported / total: 13 / 14
- Gaps:
  - Identity (`toBe`) checks compare the entries by pointer or value.
  - The dashed snapshot dates of [#6497](https://github.com/strands-agents/harness-sdk/pull/6497) are checked in
    `resolves_a_dated_snapshot_to_the_undated_model`.
  - Not ported yet: "gives gemini-4-carbon the same MIME types as gemini-4-argon"

### `src/models/__tests__/model-info.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Gaps: Not ported: the build script embeds `shared/model-info.json` itself, so there is no copy to compare

### `src/models/__tests__/defaults.test.ts`

- Rust tests: `strands/src/models/model_info.rs`, `strands/src/models/defaults.rs`
- Ported / total: 7 / 7
- Gaps: Rust adds the `MODEL_DEFAULTS` values and the default-value warning texts. `MODEL_DEFAULTS.gemini` is omitted:
  Google is out of scope ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))

### `src/models/__tests__/strict-schema.test.ts`

- Rust tests: `strands/src/models/strict_schema.rs`
- Ported / total: 33 / 33
- Gaps: The two `__proto__` cases check that the key is an ordinary key

### `src/models/__tests__/native-output.test.ts`

- Rust tests: `strands/src/models/native_output.rs`
- Ported / total: 15 / 15
- Gaps: The zod schemas are the JSON schemas strands-ts generates from them, recorded in
  `src/models/testdata/native_output_schemas.json` with the Anthropic SDK `transformJSONSchema` output; tests use
  distinct provider names instead of clearing the process-wide learned support

### `src/models/__tests__/server-side-summary-capability.test.ts`

- Rust tests: `strands/src/models/model/tests.rs`, `strands/src/models/bedrock/tests/config.rs`
  (`keeps_a_server_side_summary_override_on_top`), `strands/src/models/openai/tests.rs`
  (`turns_server_side_summary_off_unless_the_override_sets_it`)
- Ported / total: 2 / 2
- Gaps:
  - The provider table runs for Bedrock and OpenAI Chat and Responses (Google and Vercel are out of scope).
  - "stores its summary as text" is `stores_its_summary_as_text` in
    `strands/src/context_manager/context_manager/agent_tests.rs`; the trait part (a listed model reports
    `serverSideSummary` and the default summary has no provider) is
    `stores_a_listed_models_client_side_summary_as_a_summary_block_without_a_provider`

### `src/models/__tests__/cache-portability.test.ts`

- Rust tests: `strands/src/models/model/tests.rs`, `strands/src/models/bedrock/tests/cache.rs`,
  `strands/src/models/anthropic/tests/caching.rs` (`agrees_on_cache_config_across_providers` in each)
- Ported / total: 2 / 2
- Gaps:
  - One `it.each` over nine rows: the generic part runs them through `resolve_cache_sections`, and the Bedrock and
    Anthropic tests check them on the Converse and Messages wire, as TTLs of the cache points per section.
  - The configuration-time rejection is
    `rejects_ttls_set_on_two_sections_that_put_a_longer_one_after_a_shorter_one_at_configuration` in
    `anthropic/tests/caching.rs` and `rejects_a_conflicting_cache_config_passed_to_update_config` in
    `bedrock/tests/cache.rs`.
  - The Vercel rows are out of scope ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))

### `src/models/__tests__/bedrock.test.ts`

- Rust tests: `strands/src/models/bedrock/tests/` (`config`, `format`, `stream`, `cache`, `guardrail`, `count_tokens`,
  `transport`), `strands/src/models/thinking_binding.rs`
- Ported / total: 320 / 357
- Gaps:
  - The TS suite mocks `client.send`; Rust swaps in a crate-internal `BedrockTransport` that records the Converse JSON
    and replays Converse JSON chunks (bytes as base64), and checks the real AWS SDK path against a local HTTP responder
    with hand-encoded event-stream frames.
  - Not ported: "lets the caller override requestTimeout" and the two handler-instance cases (Rust has one
    `request_timeout`, applied as the SDK's per-attempt timeout over the rest of `sdk_config`'s timeouts, and no handler
    instances); the `requestTimeout` cases check the built client's `TimeoutConfig`, and "merges the default timeout
    with other requestHandler options" is the connect-timeout assertion in
    `lets_the_request_timeout_option_take_precedence_over_client_config_request_handler`, "extends custom user agent if
    provided" (the SDK app name cannot hold a user agent; Rust sets `app/strands-agents-rust-sdk`), the three API-key
    middleware cases (one end-to-end bearer test replaces them), "rethrows other region errors" (no region callback),
    and "passes the cancellation signal to the $mode request" (Rust stops polling the SDK stream on cancel; one
    streaming cancel test).
  - `it.each` tables are one Rust test looping over the rows; warn-once assertions test the pure `construction_warnings`
    or capture logs.
  - The request-level throttling and network error rows of
    [#6438](https://github.com/strands-agents/harness-sdk/pull/6438) are checked against the Rust error mapping
    (`maps_a_throttling_exception_from_send_and_a_network_failure`, and at the HTTP level in
    `bedrock/tests/transport.rs`).
  - "rejects an explicit systemPromptTTL longer than an explicit toolsTTL" checks the logged error and the failed,
    unsent request (`BedrockModel::new` cannot fail, DIVERGENCES.md).
  - The thrown and stream-event content filter cases are one test (Rust receives both as an exception chunk), as are the
    two unfinished tool use cases.
  - The `strictTools` case for the SDK's own tools sends the retrieval tool and the three agentic context tools (Rust
    has no `ContextOffloader`).
  - The JSON/XML attachment streaming/non-streaming table is one Rust test.
  - The Nova json-as-text, blank-key and non-object json tables loop in one test each (`tool_json` in
    `bedrock/tests/format.rs`), and the "without mutating it" checks are dropped (the formatter borrows the messages).
  - The `requestMetadata` unset and empty rows are one test.
  - "reports an OpenAI GPT or xAI model as implicitly cached and sends no cache point" still lists GPT-5.6+ and GPT-6
    ids in Rust; TS moved them to cache points in [#6548](https://github.com/strands-agents/harness-sdk/pull/6548).
  - Rust's four non-PDF document cache point tests (`inserts_cache_point_before_a_non_pdf_document_block` and the three
    after it) check the placement TS replaced in [#6538](https://github.com/strands-agents/harness-sdk/pull/6538).
  - Rust adds the exception name in the error source, Converse `end_turn` to `tool_use` adjustment,
    document/video/S3/URL source shapes, key order of the sent body, in-stream exception chunks and the default
    stall-protection setting, a per-attempt timeout retried by the SDK
    (`times_out_each_attempt_and_retries_with_the_full_timeout`), the response released before an abort is reported,
    clones sharing one configuration, a text block closed before the content filter error, a finished tool use block
    kept on a content filter error, the content filter exception frame through the real SDK transport
    (`bedrock/tests/transport.rs`), non-object json sent as text for Nova instead of wrapped, and `additional_args`
    overriding `request_metadata` and the option set through the model builder (`bedrock/tests/config.rs`).
  - Not ported yet: "preserves the Bedrock error as the cause of ContextWindowOverflowError", "sends both blocks with
    their own signatures on the next request", "maps request-level ThrottlingException in non-streaming mode to
    ModelThrottledError", "maps mid-stream connection failure to ModelNetworkError", "does not misclassify $label as
    ModelThrottledError or ModelNetworkError", "places no fallback cache point after one dropped behind a leading
    document".
  - Not ported yet, the GPT-5.6+ cache point cases of [#6548](https://github.com/strands-agents/harness-sdk/pull/6548):
    "caches the system prompt and the prompt that started a tool loop but not the tool definitions: %s", "keeps per-call
    text after a tool result out of the cached prefix", "drops every configured TTL and warns", "warns that an explicit
    toolsTTL has no effect" (the GPT one), "sends no cache point for a model Converse does not take them for: %s",
    "resends without cache points after a prompt caching refusal and keeps them off for $name (stream: $stream)",
    "reports implicit caching for a GPT-5.6+ id once its cache points are refused", "rethrows $name without resending or
    turning cache points off (stream: $stream)", "rethrows a prompt caching refusal without resending or turning cache
    points off: $modelId", "keeps cache points off only in the region that refused them", "formats the first request of
    a new instance in a refusing region without cache points", "strips a tools cache point and keeps the rest of the
    tool config", "keeps cache points on when the resend is rejected", "rethrows $name without resending or turning
    cache points off", "rethrows a cache point rejection for a request without cache points", "keeps the structured
    output mechanism when cache points are rejected".
  - Not ported yet, the non-PDF document cases of [#6538](https://github.com/strands-agents/harness-sdk/pull/6538):
    "inserts cache point before a trailing non-PDF document", "inserts cache point before the trailing non-PDF
    documents, after a PDF", "inserts cache point before a trailing run of non-PDF documents", "appends cache point
    after text that follows a leading non-PDF document", "appends cache point after text that follows a non-PDF
    document", "skips cache point when the message holds only non-PDF documents"

### `src/models/__tests__/bedrock-cache.test.ts`

- Rust tests: `strands/src/models/bedrock_cache.rs`
- Ported / total: 2 / 2
- Gaps: `it.each` tables loop in one test

### `src/models/__tests__/thinking-binding.test.ts`

- Rust tests: `strands/src/models/thinking_binding.rs`
- Ported / total: 0 / 2
- Gaps:
  - Rust keeps the stale-thinking `drop_block` latch per model id, not per replayed thinking block
    ([#6825](https://github.com/strands-agents/harness-sdk/pull/6825)), so it has no key set to read or evict.
  - Not ported yet: "reads Anthropic and Bedrock thinking blocks", "evicts the oldest keys past the cap"

### `test/integ/models/bedrock.test.ts`, `bedrock.test.node.ts`

- Rust tests: `strands/tests/live_bedrock.rs` (`#[ignore]`, `live_*`)
- Ported / total: 11 / 33
- Gaps:
  - Ported: max tokens, system prompt caching (with the tools, one test), message cache points, Nova cache reads on
    later user turns, per-call content kept out of the cached prefix, invalid model id, the agent with a sliding window
    conversation manager, thinking with tool use through an agent, an agent on a string model id, native token counting
    and its growth with tools and a system prompt.
  - Not ported live: the 9 guardrail cases (they create a guardrail; the live tests create no AWS resources), the six
    region cases (unit tests against the built client), "throws ContextWindowOverflowError with NullConversationManager"
    (cost), audio transcription, the leading cache point, "accepts a cache point after a %s document", TTL normalization
    and automatic injection variants (unit tests on the Converse wire), and the explicit `anthropic` cache strategy for
    application inference profiles (needs a profile resource).
  - Rust adds plain text, streaming deltas, Converse, a model-level tool round trip, forced structured output, reasoning
    replay and an agent tool round trip

### `src/retry/__tests__/backoff-strategy.test.ts`

- Rust tests: `strands/src/retry/backoff_strategy/tests.rs`
- Ported / total: 20 / 26
- Gaps:
  - The three "rejects attempts below 1" cases and "rejects non-integer attempts" are compile-time:
    `BackoffContext::attempt` is a `NonZeroU32`.
  - The constructor validation cases for delays, "rejects %s" for `maxMs` and "%s rejects an unknown jitter" are
    compile-time: delays are `Duration` and the jitter is the `JitterKind` enum; the `multiplier` rows of the first
    "rejects %s" table are `exponential_backoff_multiplier_rejects`.
  - "returns maxMs for multiplier %s" is `returns_max_ms_for_multiplier`, and "stays finite for multiplier %s" is
    `stays_finite_for_multiplier_with_uncapped_max_ms` (a `Duration` is always finite and non-negative).
  - `Math.random` is replaced through `with_random`. Rust adds overflow saturation.

### `src/retry/__tests__/default-model-retry-strategy.test.ts`

- Rust tests: `strands/src/retry/default_model_retry_strategy/tests.rs`, `strands/src/retry/plugin.rs`
- Ported / total: 16 / 17
- Gaps:
  - "registers an AfterModelCallEvent hook" is in `retry/plugin.rs` with the single-agent attachment guard and the
    duplicate-strategy warning (by strategy `name()`).
  - "waits the full delay when it exceeds the setTimeout limit" runs on the paused tokio timer
    (`keeps_waiting_when_the_delay_exceeds_the_set_timeout_limit`).
  - Not ported: "throws without retrying when computeRetryDecision returns waitMs %s" (compile-time: `RetryDecision::Retry` holds a
    `Duration`, which cannot be NaN, negative or infinite)

### `src/hooks/__tests__/registry.test.ts`

- Rust tests: `strands/src/hooks/registry/tests.rs`
- Ported / total: 25 / 25
- Gaps:
  - Hooks return `()` or `Result` ([RFC: fallible hooks](../../team/designs/0022-rust-sdk.md#decision-fallible-hooks));
    an `InterruptError` returned with `?` is collected like one raised on the event, without duplicates.
  - Interrupts are raised through `event.interrupt(..)`, which records them on the event; the registry returns them
    after every callback ran.
  - Rust adds reverse ordering within order groups, cleanup after the registry is dropped, `Hook` impls for several
    events, answered interrupts, typed SDK errors through `BoxError`, resuming a tracked run after the callbacks that
    finished, and per-tool events on spawned tasks

### `src/hooks/__tests__/events.test.ts`

- Rust tests: `strands/src/hooks/events/tests.rs`, `strands/src/models/streaming.rs` (redacted reasoning content as
  base64)
- Ported / total: 72 / 74
- Gaps:
  - The `_shouldReverseCallbacks` cases are two tests over `HookEvent::REVERSE` for every event.
  - The 2 `toJSON serialization completeness` `it.each` cases destructure every event struct exhaustively (a new field
    fails to compile until it is classified) and check each field is serialized, transformed (`error`) or in the
    exclusion list, which excluded fields never reach the record, and that no record has an `agent` key;
    `InterruptEvent` is included.
  - "encodes Uint8Array redactedContent in reasoningContentDelta as base64 without mutating the event" is
    `reasoning_delta_encodes_redacted_content_as_base64`; serializing borrows the event, so it cannot mutate it.
  - Rust adds `BeforeToolsEvent::interrupt` ids, `EndTurn` values and `text_delta`.
  - Not ported yet: "answers interrupt with the override it was created with", "serializes redactedContent consistently
    as base64 across Agent.stream() events while preserving Uint8Array in memory"

### `src/tools/__tests__/tool.test.ts`

- Rust tests: `strands/src/tools/tool.rs`, `strands/src/tools/function_tool/tests.rs`
- Ported / total: 34 / 47
- Gaps:
  - Not ported (JS-only): the 2 deep-copy cases (Rust values are owned), "catches synchronous errors", "wraps non-Error
    thrown values", "preserves custom Error subclass instances", "preserves error stack traces", "handles non-Error
    thrown values", "returns error for circular references", "silently drops non-serializable values", the 2
    interface-signature cases, the 2 `instanceof` cases (the trait guarantees them), and "callback receives empty object
    when no schema provided" (the input is passed as given; covered by "passes input to callback exactly as provided").
  - Async generators are `stream_callback` with `FunctionToolItem`; "handles undefined return values correctly" returns
    the JSON form of `()` (`null`).
  - Rust adds content-block passthrough, JS number formatting, interrupts from callbacks and `input_schema_for`
    validation.
  - Not ported yet: "closes the callback generator when the stream is closed early"

### `src/registry/__tests__/tool-registry.test.ts`

- Rust tests: `strands/src/tools/registry/tests.rs`
- Ported / total: 36 / 39
- Gaps: Not ported: the non-string name and description cases and "allows a tool with a null or undefined description"
  (`Tool::name`/`description` are `&str`). Rust adds keeping tools before a failing one

### `src/tools/__tests__/search-tools.test.ts`

- Rust tests: none; a port would go in `strands/src/context_manager/strategies/deferred_tool_loading/tests.rs`
- Ported / total: 0 / 10
- Gaps:
  - Rust has no `search_tools` tool or `KeywordToolSearchStrategy`; deferred tools load only through `load_tools`.
  - Not ported yet: "lists %s, in 1%% of the context window", "lists the first sentence of each description, cut at
    120 characters, and a name without one alone", "reads past a period that ends an abbreviation", "cuts by character,
    so an emoji at the cut stays whole", "lists every deferred tool with its whole description for load_tools, which
    takes only names", "lists the deferred tools within 1% of the context window for search_tools", "returns the best
    keyword matches, an exact name first, at most the limit", "ranks by BM25: %s", "leaves common words out of the
    query", "tells the SDK's search_tools from a user's tool with its name"

### `src/tools/__tests__/structured-output-tool.test.ts`

- Rust tests: `strands/src/tools/structured_output_tool.rs`
- Ported / total: 11 / 12
- Gaps: "returns error result for non-ZodError exceptions" spies on zod. Validation is JSON Schema (`jsonschema`): error
  texts list the violations instead of zod issues, and keys the schema does not forbid are kept. Rust adds the schema of
  a type with its doc comment

### `src/tools/executors/__tests__/executor.cancel-signal.test.ts`

- Rust tests: `strands/src/tools/executors/tests.rs`, `strands/tests/agent_cancel.rs`
- Ported / total: 6 / 7 (hand count, 6 call sites)
- Gaps:
  - The two agent cases run through `InvokeOptions::cancel_signal`; the `BeforeToolCallEvent` cancel cases run through
    the agent, since the hooks run in the agent's tool pipeline rather than the executor; the middleware half of "keeps
    middleware and tools on the supplied execution signal" is compile-time: `ExecuteToolContext::cancel_signal` is a
    getter over a private field, so a handler cannot replace it.
  - Not ported yet: "closes the tool stream early without waiting for its cleanup (%s)"

### `src/plugins/__tests__/plugin.test.ts`

- Rust tests: `strands/src/plugins/registry/tests.rs`
- Ported / total: 6 / 7
- Gaps: "has a no-op default when not overridden" checks a JS `undefined` return

### `src/plugins/__tests__/registry.test.ts`

- Rust tests: `strands/src/plugins/registry/tests.rs`
- Ported / total: 10 / 11
- Gaps:
  - Rust adds `ModelPlugin` (no TS spec).
  - Not ported yet: "takes _toolsFor over getTools so a shared plugin can vend a tool per agent"

### `src/agent/__tests__/invocation-context.test.ts`

- Rust tests: `strands/src/agent/invocation_context.rs`
- Ported / total: 2 / 2
- Gaps: Rust adds auxiliary usage, limit priority and `resolve` (join, nest, zero limits)

### `src/agent/__tests__/agent.test.ts`

- Rust tests: `strands/tests/agent.rs`, `strands/src/agent/event_loop/tests.rs` (input redaction, local traces after a
  failed run), `strands/src/agent/printer/tests.rs` (printer configuration), `strands/src/mcp/tests/agent.rs` (MCP
  `toolsChanged`, refreshed tools that are invalid or taken, and the configured client order),
  `strands/src/memory/extraction/tests.rs` (`agent_shutdown_flushes_the_memory_manager`)
- Ported / total: 154 / 168 (hand count, 167 call sites)
- Gaps:
  - `it.each`/`it.for` tables are one Rust test each.
  - Under feature `bedrock` the default and string-id models are checked against a `BedrockModel` of the same id by
    config, model info and statefulness (no downcasting).
  - The hook-throw cleanup cases fail a model call, a tool batch, a blank prompt or `BeforeToolsEvent` (duplicate
    interrupt names); hook errors themselves are covered by the registry tests and
    `strands/tests/agent_loop_edge_cases.rs`.
  - The stream-break case asserts drop-is-cancel (DIVERGENCES).
  - Cycle durations use tokio's paused clock.
  - The memory flush case observes the flush through a store that saves raw messages on a 5-turn trigger, so only the
    flush writes.
  - The invalid-limit table ports its zero rows; negative, NaN and Infinity are unrepresentable in `u64`.
  - "should keep the partial %s output out of history and the next request" is
    `keeps_refused_partial_output_out_of_history_and_the_next_request`.
  - Not ported: "prevents parallel invocations" and the unrecognized limit keys (compile errors: `&mut self` and a
    closed `InvokeLimits` struct), the checkpoint case (checkpointing comes later,
    [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)), and the two `await using` disposal cases
    (Rust has no async drop; `shutdown().await` is explicit and a drop with pending work warns,
    [RFC: explicit shutdown](../../team/designs/0022-rust-sdk.md#decision-explicit-shutdown)).
  - "applies a refresh at once while the agent is idle" is
    `removes_old_tools_and_adds_new_tools_when_on_tools_changed_fires`.
  - Not ported yet: "keeps the tool list a running tool batch started with", "sends the tool list the
    BeforeModelCallEvent hooks saw", "applies each client's latest pending refresh in configured order",
    "adds the recovered partial message to history and continues on the next invocation", "replaces every tool use,
    keeps metadata, and leaves partialMessage unmodified", "does not add an empty partial message to history", "does
    not add the partial message when a hook retries the model call", "does not add a message for other model errors",
    "throws and keeps an agent tool named like the structured output tool"

### `src/agent/__tests__/agent.hook.test.ts`

- Rust tests: `strands/tests/agent_hooks.rs`
- Ported / total: 69 / 70
- Gaps: "receives no events when passed via non-existent hooks config field": `AgentConfig` has no `hooks` field
  (compile-time). Event equality is checked through each event's stream record and `Arc::ptr_eq` for tools; failing
  tools return `ToolError` results (`Error: ` prefix)

### `src/agent/__tests__/agent.interrupt.test.ts`

- Rust tests: `strands/tests/agent_interrupt.rs`
- Ported / total: 32 / 41
- Gaps:
  - Compile-time: `interrupt()` on an event without an agent, and mixed interrupt-response input
    (`InvokeArgs::InterruptResponses` holds only responses).
  - Not ported (JS-only, `Object.prototype` keys): "rejects a resume response for a built-in property name and still
    pauses on later interrupts", "keeps a completed tool result whose toolUseId is a built-in property name".
  - The "restored interrupt state" session is stored through `InMemoryStorage` instead of `MockSnapshotStorage`.
  - Private `pendingToolExecution` checks are asserted through behaviour (re-runs, model calls, history).
  - Rust adds an unknown-id resume, a stale-response resume from an `AfterInvocationEvent` hook and the per-tool
    `InterruptEvent` fan-out.
  - Not ported yet (Rust's `BeforeModelCallEvent` has no `interrupt`): "keeps waiting for the approval when invalid
    resume limits reject the invocation", "clears obsolete interrupts after resume: %s", "preserves a streamed
    interrupt through resume and model retries", "clears preemptive approvals after a request (model fails: %s)",
    "requires a new approval after a preapproved model call executes tools"

### `src/agent/__tests__/agent.cancel.test.ts`

- Rust tests: `strands/tests/agent_cancel.rs`
- Ported / total: 29 / 30
- Gaps:
  - Signal identity checks become shared-observation checks.
  - Rust adds the message and deferral of an external `InvokeOptions::cancel_signal`.
  - Not ported yet: "closes the underlying model generator when the stream is broken out of"

### `src/agent/__tests__/agent.tool-order.test.ts`

- Rust tests: `strands/tests/agent_tool_order.rs`
- Ported / total: 2 / 2

### `src/agent/__tests__/agent.concurrent.test.ts`

- Rust tests: `strands/tests/agent_concurrent.rs`
- Ported / total: 20 / 22
- Gaps:
  - Not ported: the two unknown executor string cases ("rejects an unknown tool executor string" and "rejects an unknown
    string assigned to toolExecutor"), which are compile-time: `ToolExecutorStrategy` is an enum, so an unknown executor
    cannot be written.
  - The string shorthand case sets the enum; "records span and metric telemetry when a tool interrupts" checks the
    metrics here and the tool span in `ends_the_tool_span_without_a_result_or_error_when_a_tool_interrupts`
    (`strands/src/telemetry/tests/agent.rs`, feature `otel`).
  - A throwing tool is a panicking tool; the consumer-break cases follow the drop guard (DIVERGENCES)

### `src/agent/__tests__/agent.invocation-state.test.ts`

- Rust tests: `strands/tests/agent_invocation.rs`
- Ported / total: 11 / 11
- Gaps: Typed `InvocationState` values; identity is checked through a marker inserted through one handle and read
  through another

### `src/agent/__tests__/agent.invocation-context.test.ts`

- Rust tests: `strands/tests/agent_invocation.rs`
- Ported / total: 17 / 20
- Gaps:
  - Not ported: the frozen bag (JS-only), "rejects an invocation context the SDK did not create" (no public
    constructor), "folds an auxiliary call into the request total" (crate-internal `auxiliary`, covered in
    `agent/invocation_context.rs`).
  - Contexts come from earlier calls, so one turn count includes the setup call.
  - The usage-on-failure cases of [#5881](https://github.com/strands-agents/harness-sdk/pull/5881) are ported; the
    two `it.each` tables loop in one test each.
  - Rust adds usage counted when the agent stream is dropped after the metadata or while a wrap middleware awaits
    after `Done`, and when a wrap middleware drops the model stream after the metadata. TS loses the first and last of
    these, a TS bug ([#7220](https://github.com/strands-agents/harness-sdk/issues/7220)).
  - Rust adds tests for the model terminal's cancel and stream-ends-without-a-result branches

### `src/agent/__tests__/agent.model-retry.test.ts`

- Rust tests: `strands/tests/agent_model_retry.rs`
- Ported / total: 12 / 12
- Gaps: Paused tokio time stands in for fake timers; `getTimerCount` becomes an elapsed-time check. Rust adds
  re-attaching a strategy freed by its dropped agent

### `src/agent/__tests__/agent.stateful-model.test.ts`

- Rust tests: `strands/tests/agent_stateful_model.rs`, `strands/src/conversation_manager/tests.rs`
- Ported / total: 12 / 12
- Gaps: The conversation-manager rejection, assignment and caller-manager cases check the crate-internal resolved
  manager. The session cases store through `InMemoryStorage` and read the stored `snapshot_latest.json`

### `src/agent/__tests__/agent.continuation.test.ts`

- Rust tests: `strands/src/agent/continuation/tests.rs`
- Ported / total: 6 / 6
- Gaps:
  - Crate-internal API, as in TS.
  - The stream-close case drops the stream and runs the deferred `AfterInvocationEvent` at `shutdown`; history ends with
    the cancel message (DIVERGENCES).
  - The `onAppended`/`onAbandoned` callbacks are infallible `FnOnce` closures, so TS's
    `continuation append callback failed` and `continuation abandon callback failed` warnings
    (`continuation.ts:149,201`) have no Rust counterpart

### `src/agent/__tests__/agent.execute-tool-call.test.ts`

- Rust tests: `strands/src/agent/tool_agent.rs`, `strands/tests/agent_interventions.rs`
- Ported / total: 2 / 12
- Gaps:
  - TS `Agent._executeToolCall` is `ToolAgent::call_tool_without_interrupts` in Rust, which the harness
    `programmatic_tool_caller` uses; it takes a refusal text instead of an interrupt callback, ignores saved responses
    and returns the interrupt in a `RefusedCall` error.
  - "refuses the call with the interrupt error when a hook interrupts" is
    `a_refused_inner_approval_reaches_after_tool_call_and_completes_the_outer_tool` (an intervention asks for the
    approval).
  - "removes an interrupt the tool registered on the agent and rejects with it" is
    `call_tool_without_interrupts_returns_the_interrupt_without_recording_it`.
  - Not ported yet: "runs hooks and tool middleware around the tool and returns its result", "refuses the call even
    when the hook swallows the interrupt error", "hands the interrupt response to the hook and runs the tool", "does
    not carry a refused tool interrupt into a retry", "rejects with a hook error and does not run the tool", "rejects
    with a hook error raised after another hook swallowed an interrupt", "wraps the interrupt response for tool
    middleware", "keeps the stream events of the tool away from hooks", "leaves nothing on the agent when a child agent
    pauses", "retries when an afterToolCall hook asks for it"

### `src/agent/__tests__/snapshot.test.ts`

- Rust tests: `strands/src/agent/snapshot/tests.rs`
- Ported / total: 32 / 33
- Gaps:
  - Invalid preset and field names are typed enums; the two cases test `FromStr` with the TS text.
  - Fake timers become a crate-internal fixed clock.
  - Not ported: "keeps snapshot interrupt state independent of live mutations (%s)" (a Rust snapshot owns a copy of its
    data, so live interrupt state cannot reach it).
  - Rust adds restoring nothing when part of a snapshot fails to decode, and
    `conformance_snapshots_match_what_a_ts_agent_takes`: the six agent cases of `conformance/fixtures/snapshots.json`
    taken from a Rust agent configured like the generator's, byte-identical modulo tracking ids

### `src/middleware/__tests__/registry.test.ts`

- Rust tests: `strands/src/middleware/registry_tests.rs`
- Ported / total: 24 / 24
- Gaps:
  - Runs against a crate-internal test stage (TS `createStage` is internal too).
  - Handlers are removed through their `MiddlewareCleanup`, so "only removes the first occurrence of a duplicate
    handler" removes one of two registrations; `finally` blocks are drop guards.
  - Rust adds Input/Output ordering around Wrap and a stream that ends without a result

### `src/middleware/__tests__/agent-middleware.test.ts`

- Rust tests: `strands/tests/agent_middleware.rs`, `strands/src/agent/event_loop/tests.rs` (the deferred tools case,
  which reads the recorded call tools)
- Ported / total: 41 / 63
- Gaps:
  - Not ported: the 19 `AgentStreamStage` cases and the 2 "stream final turn only" cases that use it (the stage is
    `@internal` in TS and not public in Rust), and "throws on unknown phase" (phases are an enum).
  - `context.agent` is the `ToolAgent` view, compared by id.
  - Rust adds `AfterModelCallEvent` reporting the middleware-selected model, filtering and injecting stage events (hooks
    fire on what comes out of the chain), and a tool middleware error becoming that tool's error result under the
    concurrent executor; `strands/tests/agent_pipeline_edge_cases.rs` covers the TS failure semantics (no
    `AfterToolCallEvent`, the sequential executor fails the invocation), a model middleware interrupt firing
    `AfterModelCallEvent`, and model state per terminal call

### `src/middleware/__tests__/copy-on-input.test.ts`

- Rust tests: `strands/tests/agent_middleware.rs`
- Ported / total: 11 / 21
- Gaps:
  - "middleware can pass a new context with modified messages/toolSpecs to next()" are
    `modified_messages_are_passed_to_the_model` and `modified_tool_specs_are_passed_to_the_model` (agent-middleware
    cases).
  - Contexts are owned values, so the deep-copy cases hold by construction (8: messages, content blocks, metadata,
    string and array system prompts, tool choice, tool input and its mutation); "modelState is not exposed" is
    compile-time (no field); `AgentStreamStage` args is internal (1)

### `src/middleware/__tests__/middleware-interrupts.test.ts`

- Rust tests: `strands/tests/agent_middleware.rs`
- Ported / total: 8 / 18
- Gaps:
  - The 9 `AgentStreamStage` cases are not ported (internal stage).
  - Not ported (JS-only, `Object.prototype` keys): "middleware still interrupts when Object.prototype carries an
    inherited response".
  - The `AfterInvocationEvent` resume case names the interrupt id (`_interruptState` is private)

### `src/middleware/__tests__/custom-stages.test.ts`

- Rust tests: none
- Ported / total: 0 / 5
- Gaps: `createStage` is internal in TS; `MiddlewareStage` is sealed in Rust, and stage identity is the type. The
  registry tests run a crate-internal stage

### `src/conversation-manager/__tests__/conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 19 / 19
- Gaps: Hooks are fired on real events against an agent with the manager's plugin installed. The 200k-default case
  checks the reduction; the one-time warning is the model's (`models` section). Rust adds the agent retrying after the
  default manager reduces on overflow

### `src/conversation-manager/__tests__/null-conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 4 / 4

### `src/conversation-manager/__tests__/sliding-window-conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 66 / 66
- Gaps:
  - Private helpers are crate-internal functions.
  - Lengths count `char`s, not UTF-16 units.
  - Cases that compare a TS array with itself by reference compare roles and texts.

### `src/conversation-manager/__tests__/summarizing-conversation-manager.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 20 / 21
- Gaps:
  - "wraps non-Error throw values" is JS-only (Rust errors are values).
  - Rust adds a failed summary replacing the loop error during overflow recovery.

### `src/conversation-manager/__tests__/context-compression.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 32 / 32

### `src/conversation-manager/__tests__/pin.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`
- Ported / total: 16 / 16

### `src/conversation-manager/__tests__/token-usage-middleware.test.ts`

- Rust tests: `strands/src/conversation_manager/tests.rs`, `strands/src/context_manager/context_manager/agent_tests.rs`
  (the two agent cases)
- Ported / total: 15 / 15

### `src/conversation-manager/__tests__/agentic-context.test.ts`

- Rust tests: `strands/src/context_manager/modes/agentic/tests.rs`
- Ported / total: 30 / 31
- Gaps:
  - The TS cases call each tool on a messages array; Rust calls the tool callback on one (the aux-model case runs the
    tool).
  - Rust tools see a messages snapshot, so a batch's agentic tools edit a working copy that the agent installs when the
    calling assistant message joins history
    ([RFC: agentic context working copy](../../team/designs/0022-rust-sdk.md#decision-agentic-context-working-copy));
    Rust adds agent-loop cases for a truncation and a `last_turn` pin.
  - Rust adds an edit made before an interrupt that applies after the resume
    (`a_truncation_before_an_interrupt_applies_after_the_resume`).
  - Not ported yet: "treats a user turn whose text was offloaded as the turn boundary and as user text"

### `src/context-manager/__tests__/context-manager.test.ts`

- Rust tests: `strands/src/context_manager/context_manager/tests.rs`
- Ported / total: 25 / 30
- Gaps:
  - The mock agent's `trackedHooks` count is the hook registry length.
  - Rust adds the retrieval-tool-off, durable-archive and arrival-archiving cases.
  - Rust also adds a failed recount after a strategy that continues the pipeline
    (`continues_when_the_recount_after_a_strategy_fails`).
  - The shared-manager tests in the same module port `context-manager.shared-agents.test.ts` (next section).
  - Not ported (no deprecated items in Rust): "honors the stash config key when archive is omitted", "honors stash:
    false", "prefers archive when both keys are set", "resolves the stash getters to the archive" and "sets stash
    alongside archive on the state a strategy receives"

### `src/context-manager/__tests__/context-manager.shared-agents.test.ts`

- Rust tests: `strands/src/context_manager/context_manager/tests.rs`
- Ported / total: 4 / 10
- Gaps:
  - `gives_each_agent_of_a_shared_manager_its_own_archive` covers the own-archive, message-hook and backfill cases;
    the archive root under the agent id is `keeps_the_per_agent_root_under_a_scoped_agent_storage`.
  - `offloads_eagerly_into_the_archive_of_the_agent_the_message_arrived_on` ports the eager-offload case.
  - Rust checks that each agent gets its own retrieval tool, but not which archive each one reads.
  - `ContextManager::archive` serves the agent attached last without a warning, and the manager has no tools getter,
    so the four warning cases have no Rust counterpart.
  - Not ported yet: "runs strategies against the archive of the agent they run for", "gives each agent a retrieval
    tool reading its own archive", "warns and serves the most recently initialized agent when the archive is read
    without one", "warns and serves the most recently initialized agent when the tools are read without one", "does
    not warn when only one agent has been initialized", "does not warn when the same agent is initialized twice"

### `src/context-manager/__tests__/presets.test.ts`

- Rust tests: `strands/src/context_manager/presets/tests.rs`
- Ported / total: 19 / 20
- Gaps: Presets are an enum: the unknown-preset cases parse the names with `FromStr` (TS texts). Not ported: "rejects a
  null/undefined entry" (`StrategyEntry` has no null)

### `src/context-manager/__tests__/placeholder.test.ts`

- Rust tests: `strands/src/context_manager/placeholder/tests.rs`
- Ported / total: 3 / 3
- Gaps: The marker table is one test looping over the rows

### `src/context-manager/__tests__/content-rendering.test.ts`

- Rust tests: `strands/src/context_manager/content_rendering/tests.rs`
- Ported / total: 10 / 10

### `src/context-manager/__tests__/message-trimming.test.ts`

- Rust tests: `strands/src/context_manager/message_trimming/tests.rs`
- Ported / total: 0 / 7
- Gaps:
  - Not ported: `holdsRun` and the runs a count call displaces or breaks up mid-removal.
  - A strategy holds `&mut LocalAgent` across its awaits, so the history cannot change under it and there is no identity
    check to port.
  - Rust adds one placeholder per run, a kept run whose text is `None`, run splitting, and a pass dropped while the run
    is archived keeping the run in the history

### `src/context-manager/__tests__/retrieval-tool.test.ts`

- Rust tests: `strands/src/context_manager/retrieval_tool/tests.rs`
- Ported / total: 27 / 27
- Gaps:
  - The callback's return value is checked as JSON, media as the tool result content it becomes.
  - Rust adds the full-retrieval cap and input validation through the tool.
  - The stored-audio `it.each` is `refuses_stored_audio_a_tool_result_cannot_carry`.

### `src/context-manager/strategies/__tests__/offload-strategy.test.ts`

- Rust tests: `strands/src/context_manager/strategies/offload/tests.rs`
- Ported / total: 91 / 92
- Gaps:
  - `it.each`/`describe.each` tables are one test looping over the rows; message identity (`toBe`) is compared by
    tracking id.
  - Rust adds the threshold-convergence error, `!tool::` excludes and an eager offload through `MessageAddedEvent`.
  - Not ported: "rejects the unknown condition name" (`OffloadConditions` is a struct, so an unknown name does not
    compile).
  - The `parseCondition` and `withoutPreserved` tables are in `strategies/offload/conditions_tests.rs`.
  - The marker before trailing `toolUse` blocks is `insert_marker_places_the_marker_before_trailing_tool_use_blocks`,
    and the alternation repair when a message-level pass fails mid-pass is
    `drop_all_repairs_alternation_when_a_pass_fails_after_removing_an_earlier_run`

### `src/context-manager/strategies/__tests__/summarize-strategy.test.ts`

- Rust tests: `strands/src/context_manager/strategies/offload/summarize_tests.rs`
- Ported / total: 59 / 62 (hand count, 61 call sites)
- Gaps:
  - "returns false when no model is available": a Rust agent always has a model.
  - Spied `summarize`/`stream`/`countTokens` calls are recorded by a test model; options are compared field by field
    (cancel signals by presence).
  - "summarizes client-side when the agent model is a different provider" runs for a different model id only (see
    DIVERGENCES).
  - Not ported: "leaves the summary unplaced when the messages it covers leave the history" (the history cannot change
    during the summary call)

### `src/context-manager/strategies/__tests__/deferred-tool-loading.test.ts`

- Rust tests: `strands/src/context_manager/strategies/deferred_tool_loading/tests.rs`,
  `strands/src/models/tool_references.rs`
- Ported / total: 42 / 67 (hand count, 64 call sites)
- Gaps:
  - `it.each` tables loop in one test.
  - Not ported: "keeps the ContextOffloader's retrieval tool ... out of the deferred tools" (`ContextOffloader` is out
    of scope; its tool name is still protected).
  - `DeferTarget` is typed, so the rejection of a non-list target such as `'toolResults'` is not expressible, and
    `DeferConditions` is a struct, so an unknown condition name does not compile.
  - The interrupt cases resume through a JSON round-trip of the session snapshot.
  - Rust's deferred tool loading has no `search` option, `search_tools` loader, search strategy or provider tool
    search ([#6404](https://github.com/strands-agents/harness-sdk/pull/6404)), so the search cases are not ported;
    `sends_every_spec_without_the_loader_on_a_model_that_can_not_defer_tools` covers that table's row without search.
  - Not ported yet: "registers %s", "with %o loads %o: an exact name first, then the best keyword matches", "rejects a
    query asking for more than 20 tools", "loads what it picks, without tools it may not return or repeats, and at
    most the limit", "searches only the tools the call does not name", "leaves the search to the keywords when it
    declines", "answers the call with its error when it throws", "rejects %o", "matches a query to an MCP tool's
    server name", "loads nothing and says why with %o", "with search '%s' on a %s model, passes it on as the call's
    toolSearch", "points each stub at search_tools", "throws with search 'server' on a %s model, which has no provider
    tool search", "sends a model that can not take stubs only the tools it searched for under 'client', in full, in
    load order", "answers a call to a tool a model that can not take stubs has not searched for, and loads it", "sends
    every full spec without a loader to a model that can not take stubs when %s", "runs a call to a tool the
    provider's own search loaded", "runs an approved call on a restored agent to a tool the provider's search loaded
    in the same response", "after Claude's search loaded a tool, %s", the `searchStrategy` warning table ("warns once
    that the search strategy won't run on a model with its own tool search", ...), "keeps the config when .when() sets
    conditions", "rejects a search it does not know", "runs an approved call on a restored agent behind a router whose
    default takes stubs, when the provider's search loaded the tool in the same response", "counts a tool the
    provider's search loaded %s when the context manager measures the next request"

### `src/context-manager/strategies/__tests__/deferred-tool-loading-background.test.ts`

- Rust tests: `strands/src/context_manager/strategies/deferred_tool_loading/tests.rs`
- Ported / total: 0 / 3
- Gaps:
  - The cases run background calls to tools that Claude's tool search loaded in the same response; Rust's deferred
    tool loading has no provider tool search yet.
  - Not ported yet: "runs when another call of the response waits for approval and the call starts later", "runs when
    queued behind another and an AfterToolsEvent hook awaits", "runs when it starts at once"

### `src/context-manager/strategies/__tests__/current-turn-opener.test.ts`

- Rust tests: `strands/src/context_manager/strategies/offload/current_turn_opener_tests.rs`
- Ported / total: 33 / 33 (hand count, 30 call sites)
- Gaps:
  - `it.each` tables are one test looping over the rows; message identity (`toBe`) is compared by tracking id.
  - The context manager's overflow hook runs through `ContextManager::init_agent` and the agent's hook registry, as
    the TS spec runs its tracked hooks

### `src/agent/__tests__/agent.context-manager.test.ts`

- Rust tests: `strands/src/context_manager/context_manager/agent_tests.rs`,
  `strands/src/context_manager/context_manager/tests.rs` (the `load_tools` registration cases)
- Ported / total: 20 / 21
- Gaps:
  - The resolved conversation manager is checked by name, plugin registration through the registry's names.
  - "rejects an agent tool named %s, the loader of %s" ports its `load_tools` row
    (`rejects_an_agent_tool_named_load_tools_when_it_defers_tools`); Rust has no `search_tools`.
  - Rust adds that `Disabled` is accepted with a stateful model, as TS `false` is.
  - The eager-media `it.each` table is one looped test
    (`sends_the_model_a_new_tool_image_when_targeting_all_tools_or_a_named_tool`).
  - Not ported yet: "runs an agent tool named %s, which is not the loader of %s"

### `src/agent/__tests__/agent.conversation-manager-deprecation.test.ts`

- Rust tests: none; a port would go in `strands/src/conversation_manager/tests.rs`
- Ported / total: 0 / 4
- Gaps: Not ported yet: "warns when a conversation manager is provided", "stays silent for the internally constructed
  default", "stays silent when contextManager is used instead", "stays silent when context management is disabled"

### `src/vended-plugins/context-offloader/**`

- Rust tests: none
- Ported / total: out of scope
- Gaps: `ContextOffloader` comes later
  ([RFC: context manager](../../team/designs/0022-rust-sdk.md#decision-context-manager)). Its `search.ts`, which
  `retrieve_context` uses, is ported in `strands/src/context_manager/search.rs` with Rust tests, including the
  `window notice` cases of `search.test.ts`

### `src/background-tasks/__tests__/background-tasks.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 20 / 22
- Gaps:
  - "finishes as cancelled whenever cancel lands while interrupt responses are applied" lands the cancel from the
    `BeforeInvocationEvent` and `BeforeModelCallEvent` hooks of the resumed invocation instead of after 1 to 40
    microtask ticks, since an immediate mock model never yields.
  - "delivers %s AbortError and finishes the invocation" (`it.each`): Rust tools have no `AbortError`; a tool's error
    result counts as cancelled only after the task's own signal fired (DIVERGENCES).
  - "rejects a bare string where a selector array is expected" is compile-time: `always` and `never` are
    `Option<Vec<String>>`.
  - `expect.poll` waits by yielding to the runtime.
  - Rust adds a delegation tool staying in the foreground with the selector stripped (the TS delegation routing case
    runs with background tasks on).
  - "rejects the management tool name $toolName when another tool has it" is one test looping over both rows
    (`rejects_the_management_tool_name_when_another_tool_has_it`); its message names `manage_tool_name`
    (DIVERGENCES).

### `src/context-manager/__tests__/archive.test.ts`

- Rust tests: `strands/src/context_manager/archive/tests.rs`
- Ported / total: 17 / 21
- Gaps:
  - Rust adds `clear_session` across agents and a `load_snapshot` round trip.
  - The fresh-reference-per-removal case is `gives_every_removal_its_own_reference`.
  - Rust has no guardrail redaction of archive entries (`redactMessage`).
  - Not ported yet: "replaces multi-block text", "removes text and stale tool result items", "removes tool result
    items dropped from the redacted content", "stores the redacted content when the archive delete fails"

### `src/context-manager/__tests__/archive-integration.test.ts`

- Rust tests: `strands/src/context_manager/archive_integration_tests.rs`, `retrieval_tool/tests.rs` (media restoration),
  `context_manager/tests.rs` (tool registration)
- Ported / total: 28 / 28
- Gaps: The document-restore case's stored data carries a `name`, which the Rust `DocumentBlock` requires; data that
  does not parse as a block is returned as stored

### `src/context-manager/__tests__/archive-integration.test.node.ts`

- Rust tests: `strands/src/context_manager/archive_integration_tests.rs`
- Ported / total: 0 / 2
- Gaps:
  - Rust has no guardrail redaction of archive entries, so a redacted turn's archived prompt and tool results keep the
    original content.
  - Not ported yet: "redacts the archived prompt before the snapshot ($name)" (`it.each`), "redacts archived tool
    results"

### `src/background-tasks/in-process/__tests__/engine-transitions.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 9 / 9
- Gaps: The idle wait is cancelled by a timeout instead of an `AbortSignal` (the engine's wait takes none). The
  `it.each` is one loop test. Timers use tokio's paused clock

### `src/background-tasks/in-process/__tests__/engine-execution.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 5 / 5
- Gaps:
  - "Infinity disables timeouts" waits an hour on the paused clock instead of spying on `setTimeout`; a callback cannot
    mutate engine records (they are copies), and the update callback is crate-internal and infallible, so the TS warning
    for a failed update notification has no Rust path.
  - Rust adds a cancel racing a completion (one terminal status, callbacks in commit order), cancelling a finished task,
    and a panicking execution failing its task and freeing its slot

### `src/background-tasks/in-process/__tests__/manager.test.ts`

- Rust tests: `strands/src/background_tasks/tests.rs`
- Ported / total: 10 / 10
- Gaps: The `AbortError` table becomes "a tool error is failed, an error after the task's cancellation is cancelled"
  (see above); "runs a task under the invocation context captured when it was submitted" is covered at agent level by
  `runs_queued_work_under_the_request_that_submitted_it_even_after_that_request_returned` (the manager receives the run
  function that carries the context)

### `src/agent/__tests__/agent-as-tool.test.ts`

- Rust tests: `strands/tests/agent_as_tool.rs`
- Ported / total: 32 / 32
- Gaps:
  - The 3 session-manager validation cases check `Agent::try_as_tool` (TS throws from the constructor; the infallible
    `as_tool` builds a tool that fails each call with the same text).
  - `instanceof AgentAsTool` checks become name and description checks.
  - `delegate` sets the description suffix and flag; delegation itself is the `agent-delegation.test.ts` row

### `src/agent/__tests__/agent-delegation.test.ts`

- Rust tests: `strands/src/agent/agent_delegation/tests.rs`
- Ported / total: 17 / 17
- Gaps: The late error flip changes the result in `AfterToolCallEvent` (`AfterToolsEvent` has no message setter, design
  decision 8). Rust adds the TS plugin registration order, the duplicate-name error for a built-in name and replacing
  the built-in plugin by name

### `src/agent/__tests__/agent-as-tool.interrupt.test.ts`

- Rust tests: `strands/src/agent/agent_as_tool/tests.rs`, `strands/src/interrupt.rs`
- Ported / total: 15 / 15
- Gaps: The rebuilt-from-a-session cases share one `InMemoryStorage` between the two process lifetimes. Rust adds
  `encodeURIComponent` parity

### `src/agent/__tests__/agent-as-tool.invocation-state.test.ts`

- Rust tests: `strands/tests/agent_as_tool.rs`
- Ported / total: 1 / 1

### `src/agent/__tests__/agent-as-tool.invocation-context.test.ts`

- Rust tests: `strands/tests/agent_as_tool.rs`
- Ported / total: 3 / 3

### `src/agent/__tests__/tool-caller.test.ts`

- Rust tests: `strands/tests/tool_caller.rs`
- Ported / total: 22 / 34
- Gaps:
  - Not ported: "throws ConcurrentInvocationError when agent is invoking and recording is enabled" (compile-time:
    `agent.tool` takes `&mut Agent`), "is accessible as a property" and "returns same instance on multiple accesses" (JS
    `Proxy`), "returns a ToolHandle with invoke and stream methods" (compile-time: `ToolHandle` has `invoke` and
    `stream`, which the other tests call).
  - Not ported (compile-time: `agent.tool` takes `&mut Agent`, so a direct call cannot overlap an invocation or another
    direct call): "reaches a running direct tool call after an overlapping invocation ends", "does not carry a cancel
    of an overlapping invocation into the next invocation", "drops a $name cancel issued during a direct tool call when
    an invocation starts", "keeps a cancel for a direct call that is still running when another one ends".
  - "allows direct tool call during invocation when recordDirectToolCall is false": `agent.tool` cannot run during an
    invocation (compile-time), so the test makes the call from a tool through its context's agent, which never records,
    and also checks a non-recording `agent.tool` call.
  - "propagates errors when tool throws" becomes an error result (tools return values).
  - Rust adds an interrupt reported as an error result.
  - Not ported yet: "clears cancel state a direct stop call sets, so the next invocation runs to completion", "reaches
    a running direct tool call through its cancelSignal", "leaves the agent idle when a $name direct tool call fails",
    "stops counting a .stream() direct call that the caller breaks out of"

### `src/agent/__tests__/printer.test.ts`

- Rust tests: `strands/src/agent/printer/tests.rs`
- Ported / total: 10 / 10
- Gaps: Rust adds reasoning split across deltas and tool numbering across denied and run calls

### `src/models/__tests__/model-proxy.test.ts`

- Rust tests: `strands/src/models/model_proxy/tests.rs`
- Ported / total: 34 / 39
- Gaps:
  - A format without a MIME type (`heic`) cannot be built: Rust media formats are closed enums, so that half of the
    tool-result error case is dropped.
  - `it.each` tables loop in one test; identity checks compare values.
  - Not ported: "sends and counts well-formed text and leaves the messages it was given unchanged" (lone surrogates, see
    DIVERGENCES).
  - Rust adds client-side `summarize` rendering through the proxy.
  - Not ported: "closes the model stream when the consumer stops early"
    ([#3993](https://github.com/strands-agents/harness-sdk/pull/3993)). Rust records usage in the agent's model
    terminal, and dropping a Rust stream closes it.
  - Not ported yet: the three server tool block cases of
    [#6404](https://github.com/strands-agents/harness-sdk/pull/6404) (Rust has no `ServerToolBlock`): "sends a block to
    a natively deferring model of the provider that wrote it", "sends the tools a block loaded as text to %s", "keeps a
    turn that held only a block that loaded nothing as blank text"

### `src/models/__tests__/reasoning-provenance.test.ts`

- Rust tests: `strands/src/models/model_proxy/tests.rs`, `strands/src/models/anthropic/tests.rs`,
  `strands/src/models/bedrock/tests/stream.rs`, `strands/src/models/openai/tests/responses.rs`
- Ported / total: 5 / 5
- Gaps: The reasoning-provider table has no `GoogleModel` row (no Google provider); the Gemini request case sends to a
  model that reports `google`

### `src/models/__tests__/well-formed-request.test.ts`

- Rust tests: none
- Ported / total: 0 / 18
- Gaps: Lone UTF-16 surrogates cannot occur in a Rust `String`, so there is no repair pass to test (DIVERGENCES)

### (no TS spec) agent stream and drop guard

- Rust tests: `strands/src/agent/stream/tests.rs`, `strands/tests/agent_lifecycle.rs`
- Ported / total: 20 tests
- Gaps: `AgentStream` order, result, error and `Send + Unpin`;
  [RFC: drop guard](../../team/designs/0022-rust-sdk.md#decision-drop-guard) and
  [RFC: explicit shutdown](../../team/designs/0022-rust-sdk.md#decision-explicit-shutdown): drops mid-model and
  mid-tools, history repair, deferred hooks at the next call or `shutdown`, the drop warning

### `src/agent/__tests__/agent.storage.test.ts`

- Rust tests: `strands/tests/agent_storage.rs`, `strands/src/context_manager/context_manager/agent_tests.rs` (context
  manager cases)
- Ported / total: 7 / 7
- Gaps: Rust adds the session id and model metadata from the session manager and a rebuilt agent resuming its
  conversation

### `src/agent/__tests__/agent.checkpoint.test.ts`, `src/experimental/__tests__/checkpoint.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Checkpointing (`AgentConfig.checkpointing`, `experimental/checkpoint.ts`) comes later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/__fixtures__/mock-message-model.ts`

- Rust tests: `strands/src/testing.rs` (`MockModel`, `MockTurn`)
- Ported / total: fixture
- Gaps: Rust adds raw event turns, error factories (throttles), per-turn delays and request recording;
  `testing::test_agent(model)` builds an agent on one (printer off), and `MockModel` clones share the script and the
  recorded requests

### `src/__fixtures__/tool-helpers.ts`

- Rust tests: `strands/src/testing/agents.rs` (`tool_context`, `HookRecorder`), `strands/src/test_support.rs`
  (`MockTool`)
- Ported / total: fixture
- Gaps: `createMockContext` is `testing::tool_context` (interrupts work, with TS ids); `HookRecorder` records hook event
  names in order and is also a `Plugin`

### `conformance/fixtures/{messages,model_stream_events,snapshots,interrupts}.json`

- Rust tests: `strands/tests/conformance.rs`, `strands/src/interrupt.rs`
- Ported / total: all cases
- Gaps:
  - Byte-identical round trip, or `input` to `json` for normalizing cases; the three `DIVERGENT` cases follow
    `DIVERGENCES.md`.
  - Snapshot `data.messages` and `data.systemPrompt` also round-trip through their typed forms; persisted interrupt
    state (`interrupt_state_*` and every snapshot's `data.interrupts`) round-trips in the crate-internal test in
    `src/interrupt.rs`.
  - The `agent_result_*` cases round-trip as `AgentResult`

### `conformance/fixtures/sessions.json`

- Rust tests: `strands/tests/conformance.rs`, `strands/src/session/snapshot_storage_adapter.rs`
- Ported / total: all cases
- Gaps: The snapshot files round-trip as `Snapshot`; `writes_the_sessions_fixture_byte_for_byte` writes the fixture's
  snapshots and manifest through `SnapshotStorageAdapter` over `InMemoryStorage` namespaced under `session` and compares
  the key list and every stored byte

### `conformance/fixtures/session-tree/`, `conformance/check-session-tree.ts`

- Rust tests: `strands/tests/session_interop.rs`
- Ported / total: both directions
- Gaps: Rust restores the TS-written `LocalFileStorage` tree (messages, state, system prompt, the immutable history
  entry) and writes back `snapshot_latest.json` byte for byte with `createdAt` masked (key order included); with
  `STRANDS_CONFORMANCE_TS=1` a Rust-written tree is restored by the TS `SessionManager` through `npx tsx` (not in CI:
  the conformance job has no Rust toolchain)

### `conformance/fixtures/{agent_stream_events,hook_events}.json`

- Rust tests: `strands/tests/conformance.rs`
- Ported / total: all cases
- Gaps:
  - Byte-identical round trip through `AgentStreamEvent` (`initialized_event` through `InitializedEventData`).
  - `agent_stream_events_match_a_rust_agent_run` and `hook_event_records_match_a_rust_agent_run` rebuild the generator's
    `conformanceAgent` and `interruptAgent` on `MockModel`, collect the first record per key as `generate.ts` does, and
    compare the bytes with tracking ids normalized; the run yields the same keys in the same order.
  - The 5 directly built stream cases are covered by the round trip

### `conformance/fixtures/archive.json`

- Rust tests: `strands/tests/conformance.rs` (`archive_cases_match_a_rust_archive`)
- Ported / total: all cases
- Gaps:
  - A Rust `Archive` stores the generator's two messages; storage keys, every stored entry, `take_snapshot` and both
    storage type names match byte for byte.
  - The two session snapshot envelopes are rebuilt from Rust agent runs with a session manager and compared byte for
    byte; the inline envelope's message tracking ids (random in both SDKs) are replaced with the generator's before its
    entries are listed in storage order

### `conformance/fixtures/metrics.json`

- Rust tests: `strands/src/telemetry/tests/meter.rs`, `strands/tests/conformance.rs`
- Ported / total: all cases
- Gaps: `instruments_match_the_conformance_fixture` compares the meter's instrument table (kind, name, description,
  unit, in creation order) with `metric_instruments` and `metric_names`; `span_names_match_a_rust_agent_run` runs the
  generator's `conformanceAgent` under a recording `tracing` layer and compares the unique span names (`otel.name`
  applied) with `span_names`

### `conformance/fixtures/vended_tools.json`

- Rust tests: `strands/src/vended_tools/conformance_tests.rs`
- Ported / total: all cases
- Gaps: The 20 vended tool specs (name, description and input schema) that TS writes from `vended-tools/index.ts` match
  the Rust tools byte for byte

### `src/tools/__tests__/zod-tool.test.ts`

- Rust tests: `strands/tests/tool_macro.rs`, `strands/tests/tool_macro_ui.rs` (compile errors),
  `strands/tests/design_examples.rs`, `strands/src/tools/function_tool/tests.rs` (returned tool references)
- Ported / total: 24 / 33
- Gaps:
  - `#[tool]` replaces `tool()` with a zod schema; the `invoke()` cases call the annotated function directly, and the 3
    `z.void()` cases without a generator map to the no-parameter tests.
  - Not ported: the 4 async-generator cases (`#[tool]` has no streaming form; streaming tools use
    `FunctionTool::stream_callback`), "throws on invalid input" through `invoke()` (a direct call is typed, so
    validation applies only to model input, tested through `stream`), "generates valid JSON schema from Zod schema"
    (zod's email `pattern`; schema shape is covered by the spec tests), the `instanceof` case (the trait guarantees it),
    "callback receives empty object when no schema" (a tool without parameters has no input argument; covered by "takes
    the input of a tool without parameters as given") and "does not throw Zod conversion errors".
  - Validation text is JSON Schema's; optional parameters are `["T", "null"]` (DIVERGENCES.md).
  - Rust adds key-order spec checks, parameter doc comments and `#[serde]`/`#[schemars]` passthrough, the doc-comment
    description, name and description overrides, interrupts, return shaping (`ToolResultBlock`,
    `Vec<ToolResultContent>`, `()`, lists, content-shaped values, unserializable values), unknown-key stripping, the
    `crate` override, `#[tools]` with state and 14 compile-fail cases, including a tool without a description
    (`handles_optional_description`, a compile error because the registry would reject the tool)

### `src/tools/__tests__/zod-tool.test-d.ts`

- Rust tests: `strands/tests/tool_macro.rs` (`tool_macro_keeps_the_return_type`)
- Ported / total: 13 / 20
- Gaps:
  - `#[tool]` keeps the annotated function's signature, so the compiler checks what TS checks with `expectTypeOf`: the
    test binds the results of tools returning a string, numbers, a boolean, a struct (an interface without an index
    signature), a list, `Option` (TS `null`) and JSON, sync and async, to their declared types, with typed, optional,
    list and nested struct and map parameters.
  - Not ported: the three async generator cases (`#[tool]` functions are not generators; a streaming tool is a
    `FunctionTool::stream_callback` or a `Tool` whose stream ends in one `ToolOutcome`), the union and conditional
    return cases (TS type-level features; a Rust tool returns one type, such as an enum or `JsonValue`) and the two
    generic-constraint cases (the TS `tool<Input, Output>()` generics; Rust tools are ordinary generic-free functions)

### `src/tools/__tests__/tool-factory.test.ts`

- Rust tests: `strands/tests/tool_macro.rs`
- Ported / total: 3 / 8
- Gaps:
  - The zod dispatch case (`additionalProperties: false`), the omitted-schema case and "defaults description to empty
    string" map to `#[tool]`.
  - The plain-JSON-schema dispatch case and the 4 `FunctionTool` `invoke()` cases are `FunctionTool` behaviour
    (`tool.test.ts` section), and `invoke()` is not ported (direct calls go through `agent.tool`)

### `src/models/__tests__/anthropic.test.ts`

- Rust tests: `strands/src/models/anthropic/tests.rs`, `anthropic/tests/{formatting,caching,server_tools,summary}.rs`,
  `anthropic/bedrock.rs`, `anthropic/tests/deferred_tools.rs`
- Ported / total: 212 / 247
- Gaps:
  - Not ported: "uses provided client instance", "throws when a provided client is combined with $name" and "accepts a
    provided client with an empty clientConfig" (no public client injection), "disables caching for an unknown
    strategy" (`CacheStrategy` is a closed enum), and the two Bedrock InvokeModel cases that recognize a client by class
    name or base URL and leave the Mantle client alone (Rust has no client injection: `AnthropicModel::bedrock` is the
    Bedrock client, and its body, error and option handling are tested in `anthropic/bedrock.rs`).
  - A crate-internal scripted client replaces the TS mock client; `it.each` tables loop in one test.
  - Adapted: env stubs go through `with_env`; the "header given as Headers/undefined/null" rows collapse into the
    pair-list rows; "maps a 429 from the compaction request" has no Rust case (every 429 is an API error, which falls
    back, as a real TS `RateLimitError` does) while the overflow row uses a decode error; the base-`summarize` spies are
    replaced by the real client-side fallback against the mock's stream; the paused-turn resend asserts the accumulated
    content; "sends sampling params" (run by TS against `@anthropic-ai/sdk` 0.x) pins `anthropic-version` 2023-06-01
    (`sends_sampling_params_on_the_previous_api_version`).
  - "accepts ANTHROPIC_AUTH_TOKEN without ANTHROPIC_API_KEY" and "accepts clientConfig.authToken without
    ANTHROPIC_API_KEY" are one test (`accepts_a_bearer_token_without_an_api_key`); the rows of "maps $name to
    ModelThrottledError" run on the real HTTP client (`maps_a_529_after_the_retries_to_model_throttled_error`,
    `maps_a_mid_stream_overloaded_error_to_model_throttled_error` in `anthropic/tests/http.rs`).
  - Rust adds JPEG/GIF/WebP media types, text documents from bytes, S3 image skipping, `ModelNetworkError` for transport
    failures, unsupported citation locations the serialized top-level key order (`sends_top_level_keys_in_ts_order`),
    `params`/`anthropic_tools` validation, and end-to-end tests on the real HTTP client against a local server
    (`anthropic/tests/http.rs`: paths, headers, `ANTHROPIC_BASE_URL`/`ANTHROPIC_CUSTOM_HEADERS`, trimmed environment
    values, invalid header values and base URLs, redacted `Debug`, SSE, a dropped stream closing its connection, a
    truncated message, retries, error mapping, count tokens, compaction).
  - Not ported yet: "defers credential resolution to the SDK when none is set" (Rust still fails construction without a
    credential, `throws_error_when_no_api_key_is_available`), the User-Agent cases of
    [#1751](https://github.com/strands-agents/harness-sdk/pull/1751) ("adds Strands to the SDK User-Agent and keeps the
    other default headers", "keeps a User-Agent set in clientConfig.defaultHeaders", "keeps a User-Agent set in
    ANTHROPIC_CUSTOM_HEADERS"), the `params.max_tokens` cases ("treats a null params.max_tokens as unset", "reports
    params.max_tokens added through updateConfig", "uses params.max_tokens when the model info has no output limit",
    "getConfig reports params.max_tokens, the value sent (%o)"), "keeps drop_block on when the retry fails after
    streaming", the cancellation cases of [#3993](https://github.com/strands-agents/harness-sdk/pull/3993) ("passes the
    cancellation signal to the stream request", "omits request options entirely without betas or a cancellation
    signal", "merges betas and the cancellation signal into one request options object", "passes the cancellation
    signal to the compaction request (#3992)", "stops on a cancel during compaction instead of reporting a failure
    (#3992)") and "drops stale thinking in the compaction request after a binding error".
  - Not ported yet, the tool search cases of [#6404](https://github.com/strands-agents/harness-sdk/pull/6404): "counts
    the tools and system prompt a request with tool search sends", "sends the provider's tool search in place of
    search_tools, and lists the deferred tools after the system prompt cache point", "sends the listing as the system
    prompt when the call has none", "caches on a copy of the provider's tool search, so a later request without caching
    sends it bare", "leaves the provider's tool search out of a forced turn without a warning", "keeps a tool search the
    caller configured, and adds no other", "lists the deferred tools in the search_tools description within 1% of the
    context window", "sends search_tools and no provider's tool search %s", "keeps each tool search block whole and
    names the tools its result loaded", "names as loaded %s", "names no loaded tools for a failed search", "sends its
    own server tool blocks back as they came, leaves out another provider's, and drops a reference to a tool the request
    doesn't list", "replays it on a forced turn, which sends no tool search", "leaves it out for a model without tool
    search"

### `@anthropic-ai/sdk` / `openai` transport (`client.ts`, `core/error.ts`, `core/streaming.ts`; no strands-ts spec)

- Rust tests: `strands/src/models/http/tests.rs`
- Ported / total: Rust only
- Gaps: Retry statuses, `x-should-retry`, `retry-after-ms`/`retry-after` (seconds and HTTP date), exponential backoff
  with jitter, connection and timeout retries, SDK error texts, SSE parsing and JSON bodies against a local server, with
  an injected sleeper; Rust also checks a byte-by-byte split SSE body with CRLF, UTF-8 and comments, a truncated body as
  a connection error, an invalid base URL failing at construction (never retried), invalid header values without echoing
  them, redacted credential headers, trimmed environment values and an unclamped `retry-after`

### `test/integ/models/anthropic.test.ts`

- Rust tests: `strands/tests/live_anthropic.rs` (`#[ignore]`, `live_*`)
- Ported / total: 11 / 14
- Gaps:
  - Ported: max tokens, sampling params on the previous API version, system prompt and message cache points,
    `cache_config` auto placement, image input, thinking, `web_search` with citations (model level, without the function
    tool), preserved thinking with injected text through an `Agent` (a `BeforeModelCall` hook writes the `InjectedBlock`
    where TS uses a `ContextInjector`; the plugin is ported and unit-tested in `context-injector/plugin.test.ts`),
    native token counting and its growth with tools and a system prompt.
  - Not ported live: "rejects temperature locally on the current API version" (a unit test) and "cacheConfig toolsTTL
    earns a read" (a separate tools TTL needs a tool schema over the minimum cacheable prefix and a second paid request;
    the per-section TTLs are unit-tested on the Messages wire in `cache-portability.test.ts`).
  - Rust adds plain text, streaming deltas, model-level and agent-level tool round trips, forced and native structured
    output, error mapping for an unknown model and a server-side compaction summary.
  - Not ported: "caches the tools on the last non-deferred tool and reads the cache on the second turn" (the tools cache
    point on deferred tools is unit-tested in `anthropic/tests/deferred_tools.rs`)

### `src/models/openai/__tests__/chat.test.ts`

- Rust tests: `strands/src/models/openai/tests.rs`, `openai/tests/{chat,http}.rs`
- Ported / total: 96 / 112
- Gaps:
  - Not ported: "keeps the class of a rejection that comes from another copy of the openai package" (one error type, no
    package copies), "keeps the stream_options default when params sets it to undefined" (a JSON object has no
    `undefined`; a missing key is the "does not set it" case), the four injected-client cases ("uses provided client
    instance", "throws when a provided client is combined with $name", "accepts a provided client with an empty
    clientConfig", "does not require API key when client is provided"; no client option) and "throws error for circular
    reference in tool input" (a `JsonValue` cannot be circular).
  - The constructor cases on API keys and `clientConfig` run against a local server (`http.rs`); errors are built as the
    SDK builds them (`"<status> <message>"`).
  - "serializes JSON tool result content into the tool message" is
    `joins_json_tool_results_and_converts_reasoning_to_text`, and "keeps text streamed before tool_calls" is
    `keeps_text_and_every_complete_parallel_tool_call`.
  - Rust adds a tool call that repeats its id and name, calls that reuse an index with a new id, penalties and forced
    tool choices, text and content document sources, reasoning-to-text, usage without a stop event, and timeouts as
    `ModelNetworkError`.
  - Not ported yet: the inline tool streaming cases of [#6979](https://github.com/strands-agents/harness-sdk/pull/6979)
    ("yields tool input deltas while the turn is in flight", "buffers tool fragments when the opening fragment has no
    identity", "closes the tool block when the stream ends without finish_reason", "replays buffered parallel tool calls
    when the stream ends without finish_reason", "holds text that arrives while a tool block is open until the block
    closes"; Rust buffers tool calls until the finish chunk), "appends the format extension to a bare document name"
    ([#6193](https://github.com/strands-agents/harness-sdk/pull/6193)), and the tool-result document cases of
    [#6977](https://github.com/strands-agents/harness-sdk/pull/6977) ("moves pdf document from tool result into separate
    user message", "injects placeholder text when tool result contains $name", "skips $name in tool result with
    warning"; Rust still skips every document in a tool result, `skips_document_block_in_tool_result_with_warning`)

### `src/models/openai/__tests__/responses.test.ts`

- Rust tests: `strands/src/models/openai/tests.rs`, `openai/tests/responses.rs`
- Ported / total: 91 / 116
- Gaps:
  - Not ported: the three injected-client constructor cases (one is "throws when a provided client is combined with
    $name"; no client option) and "resolves stateful once per stream" (the stream reads one config snapshot by
    construction).
  - The stateless reasoning replay `it.each` tables loop in one test each.
  - The image detail cases are `formats_image_block_with_detail_in_user_message` and
    `sends_image_detail_in_tool_result_output_only_when_set`.
  - Rust adds system prompt blocks to `instructions`, missing function call item ids, unsupported annotations and
    sources, and the reasoning-history warning.
  - Not ported yet: "serializes JSON tool result content into the output string", and the document filename cases of
    [#6193](https://github.com/strands-agents/harness-sdk/pull/6193) ("appends the format extension to a bare document
    name in a tool result", "sends filename $expected for a user document named $name", "sends filename $expected for a
    document named $name with non-document format $format").
  - Not ported yet, the tool search cases of [#6404](https://github.com/strands-agents/harness-sdk/pull/6404): "defers
    tools natively only through %s", "sends the provider's tool search in place of search_tools, each deferred function
    with defer_loading", "keeps a tool search the caller put in params, and adds no other, %s", "sends search_tools as
    a client tool search that lists the deferred tools, with toolSearch client", "sends stubs and load_tools as a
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

### `src/models/openai/__tests__/responses-cache.test.ts`

- Rust tests: `strands/src/models/openai/tests/responses_cache.rs`
- Ported / total: 20 / 20
- Gaps: `it.each` rows loop in one test. Rust adds the `toolsTTL`/`systemPromptTTL` warning on cache-point models

### `src/models/openai/__tests__/mantle.test.ts`

- Rust tests: `strands/src/models/openai/tests/mantle.rs`
- Ported / total: 28 / 30
- Gaps:
  - Not ported: "throws when bedrockMantleConfig is combined with a pre-built client" and "throws when
    clientConfig.apiKey is set" (neither option exists).
  - The token generator mock is replaced by counting credentials providers and decoded tokens; Rust adds a known-answer
    token check against `@smithy/signature-v4` (with and without a session token) and the token lifetime range

### `src/models/openai/__tests__/errors.test.ts`

- Rust tests: `strands/src/models/openai/errors.rs`
- Ported / total: 7 / 7
- Gaps: Rust adds the throttling classifications

### `test/integ/models/openai/{responses,chat}.test.ts`, `mantle.test.node.ts`, `mantle-routing.test.node.ts`, `session-cache-key.test.ts`

- Rust tests: `strands/tests/live_openai.rs`, `strands/tests/live_bedrock_mantle.rs` (`#[ignore]`, `live_*`)
- Ported / total: 21 / 32
- Gaps:
  - Ported: max tokens, temperature, streaming lifecycle, stop reasons, tool use, server-side state, the agent-loop
    round trip with a function tool (both APIs), `web_search` citations in their own blocks, invalid model; Mantle chat,
    responses, stateful and reasoning across turns, and the base-path routing over a fixed model list (listing the
    catalog needs `bedrock-mantle:ListModels`; the live tests only invoke models).
  - Session cache key: `live_agent_session_derived_cache_key_reads_on_the_second_turn` and
    `live_agent_restored_session_reuses_the_derived_cache_key` run the derive and restore cases on both APIs and assert
    the cache read (Rust cannot capture the outbound key through the client; the request key is unit-tested); the two
    `cacheKey: false` opt-out cases are not ported live (an absent key cannot be observed through a cache read; the
    opt-out request is unit-tested on both APIs,
    `treats_a_false_cache_key_as_an_opt_out_even_with_an_agent_metadata_session`).
  - Not ported live: `code_interpreter` (a paid hosted container per call; the request shape of OpenAI built-in tools
    through `params` is unit-tested).
  - `live_agent_explicit_cache_key_reads_on_the_second_turn` checks an explicit key.
  - Rust adds a Mantle agent tool round trip and a `/v1` to `/openai/v1` reroute through `update_config`.
  - Not ported yet: "reads the cached system prompt on the second turn with GPT-6.2", "sends a bare-named PDF document
    on the %s API".

### `src/storage/__tests__/in-memory-storage.test.ts`

- Rust tests: `strands/src/storage/in_memory_storage.rs`, `strands/src/storage/mod.rs`
- Ported / total: 23 / 25
- Gaps:
  - Not ported: "accepts a positional search strategy" (Rust has no constructor overloads; `with_config` is the one
    form) and "keeps a subclass's overrides and fields on the scoped instance" (no inheritance).
  - Identity checks of the storage passed to the strategy check what it lists instead.
  - Rust adds `dyn Storage` namespacing and search, an empty namespace and the key and prefix normalization texts in
    `mod.rs`

### `src/storage/__tests__/namespaced-storage.test.ts`

- Rust tests: `strands/src/storage/namespaced_storage.rs`
- Ported / total: 12 / 13
- Gaps:
  - "handles %j as no-op prefix" is `handles_empty_namespace_as_no_op_prefix` and
    `strips_a_trailing_slash_prefix_once`; the search case is `filters_and_strips_backend_search_results` and the
    empty-key `it.each` is `rejects_an_empty_key_instead_of_addressing_the_namespace_itself` (DIVERGENCES.md
    "Namespaced storage").
  - Rust adds nesting through `Storage::namespace` and the `Object` storage type.
  - Not ported yet: "supports valid keys, empty list prefix, and nested namespaces on custom storage"

### `src/storage/__tests__/local-file-storage.test.node.ts`

- Rust tests: `strands/src/storage/local_file_storage.rs`
- Ported / total: 31 / 44
- Gaps:
  - Not ported: "marks QmdSearchStrategy as requiring host filesystem access" (`QmdSearchStrategy` comes in a later v0.x
    release).
  - There is no positional constructor, so "accepts a positional sandbox and search strategy" and "rejects a host
    filesystem strategy passed with a sandbox" are `accepts_a_sandbox_and_search_strategy` and
    `rejects_a_host_filesystem_strategy_passed_with_a_sandbox_in_config` on the config form; the latter's test strategy
    declares `requires_host_fs` through the trait, so it is also "rejects at runtime a strategy typed as SearchStrategy
    that declares requiresHostFs".
  - Rust adds `..` rejection, partial-segment prefixes, a directory as a write target, non-missing read errors, base-dir
    normalization, the keyword scan without a strategy, sandboxed read/list/delete round trips and `for_sandbox` on
    bound storage.
  - "stores a key with a leading slash under the base directory" is `keeps_every_write_under_the_base_directory`,
    which also covers dotted and drive-prefixed keys; Rust adds `rejects_a_segment_that_is_not_one_plain_name`.
  - Rust does not yet restrict the storage root to its owner or refuse symbolic links and named pipes.
  - Not ported yet: "writes when the directory above the storage root cannot be created, as on a Windows drive root",
    "creates the storage root, its directories and its files accessible to the owner only", "creates the storage root
    accessible to the owner only when %s", "leaves the mode of an existing storage root unchanged", "refuses to read
    through a symbolic link swapped in after the check", "does not write through a symbolic link planted at the
    scratch path", "%s, refuses to read and logs it once", "%s, refuses to write", "refuses a namespace whose
    directory is the link", "refuses to delete through a linked directory", "follows a storage root that is itself a
    symbolic link", "refuses to read a named pipe without blocking"

### `src/storage/__tests__/local-file-storage.test-d.ts`

- Rust tests: none
- Ported / total: 0 / 4
- Gaps: Type tests of the TS constructor overloads: Rust has one config form whose sandbox and strategy combination is
  checked at run time, and no `QmdSearchStrategy` (out of v0.1)

### `src/storage/search/__tests__/keyword.test.ts`

- Rust tests: `strands/src/storage/search/keyword.rs`
- Ported / total: 17 / 17
- Gaps:
  - The batch test counts reads in flight across one `yield_now`, with no timer.
  - The three `stem` cases are one test, `stems_common_english_inflections_without_corrupting_short_or_special_tokens`.
  - Rust adds Unicode tokenization, the extension-stripping rules and overlap scoring

### `src/storage/__tests__/s3-storage.test.ts`, `src/storage/search/__tests__/{qmd.test.node,s3-vector.test}.ts`, `src/storage/embeddings/__tests__/bedrock.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: S3 storage, QMD, vector search and embeddings (71 cases) come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/session/__tests__/snapshot-storage-adapter.test.ts`

- Rust tests: `strands/src/session/snapshot_storage_adapter.rs`
- Ported / total: 24 / 24
- Gaps: Rust adds the exact error texts and causes, cursor validation, batched deletes over 100 keys, invalid location
  ids, multi-agent keys, compact writes, pretty JSON with a byte-order mark, the TS id regex, the `sessions` fixture and
  the harness-ts `FileStorage` paths through `LocalFileStorage::new(dir).namespace("sessions")`
  ([RFC: harness session layout](../../team/designs/0022-rust-sdk.md#decision-harness-session-layout))

### `src/session/__tests__/validation.test.ts`

- Rust tests: `strands/src/session/validation.rs`
- Ported / total: 10 / 10
- Gaps: Rust adds uppercase, empty, trailing-newline and wrong-variant cases

### `src/session/__tests__/session-manager.test.ts`

- Rust tests: `strands/src/session/session_manager/tests.rs`, `strands/src/session/session_manager/archive_tests.rs`
- Ported / total: 53 / 74
- Gaps:
  - The agent-scope cases store through `InMemoryStorage` (scoped under `session`) instead of `MockSnapshotStorage`;
    "does not register" cases check the hook count; the `it.each` is one test looping over both strategies.
  - The 18 archive cases give the agent a `ContextManager` holding the test's archive where TS hands it a plain object.
  - Later (Graph/Swarm): the 18 multi-agent cases.
  - Rust adds id validation and the default id, the missing-storage text, a pre-namespaced storage used as is, the
    plugin name, and archive data in the immutable snapshot the trigger writes.
  - Rust adds a retried `initialize` that restores the session after a failed read
    (`a_retried_initialize_restores_the_session_after_a_failed_read`).
  - Not ported (no deprecated items in Rust): "restores inline archive data written under the pre-rename stash key" and
    "prefers the archive key when a snapshot carries both".
  - Not ported yet: "saves the snapshot after the sliding window trim"

### `src/session/__tests__/{file-storage.test.node,s3-storage.test}.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps:
  - Deprecated `FileStorage` and the legacy `SnapshotStorage` layer are not ported
    ([RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis));
    their layout is covered by the `LocalFileStorage` sessions test above.
  - S3 comes later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)). 83 cases

### `src/sandbox/__tests__/errors.test.node.ts`

- Rust tests: `strands/src/sandbox/errors_tests.rs`
- Ported / total: 10 / 10
- Gaps: The `describe.each` table is one test looping over its three rows. "is an instance of Error" casts to
  `&dyn std::error::Error`

### `src/sandbox/__tests__/stream-process.test.node.ts`

- Rust tests: `strands/src/sandbox/stream_process/tests.rs`
- Ported / total: 12 / 12
- Gaps:
  - Unix only, as in TS.
  - "does not spawn when the signal is already aborted" checks that the command did not run instead of spying on
    `spawn`, and the missing-binary abort case checks the error instead of spying on `kill`.
  - Rust adds an unlisted signal mapping to 129, a split character written by `printf` (no Node needed), both streams
    before the result, a missing binary without an ENOENT message, and the kill when the stream is dropped.
  - Rust-only process-group kills (TS bug [#5044](https://github.com/strands-agents/harness-sdk/issues/5044)) are in
    `strands/src/sandbox/process_group/tests.rs`: the commands a shell started end on timeout, on cancel, when the
    stream is dropped, and when a background job holds the pipes after the shell exits (`ps`-based, skipped without
    `ps`); `Utf8Decoder` has unit tests in `stream_process.rs`

### `src/sandbox/__tests__/posix-shell.test.node.ts`

- Rust tests: `strands/src/sandbox/posix_shell/tests.rs`
- Ported / total: 55 / 55
- Gaps:
  - Unix only, as in TS.
  - `TestSandbox` (`src/__fixtures__/test-sandbox.node.ts`) is `strands/src/sandbox/test_sandbox.rs`.
  - Fixed `/tmp` directories are per-test temp directories; the abort test cancels after the first output chunk instead
    of a 100 ms timer; the partial-output timeout uses 1 s instead of 0.3 s.
  - Interpreter cases skip with a message when `python3` or `node` is missing, and permission cases when file
    permissions do not apply (root).
  - Rust adds `ls -1ap` line parsing

### `src/sandbox/__tests__/not-a-sandbox-local-environment.test.node.ts`

- Rust tests: `strands/src/sandbox/not_a_sandbox_local_environment/tests.rs`
- Ported / total: 27 / 27
- Gaps:
  - The six PowerShell cases run on Windows and are ignored elsewhere; the two POSIX-only cases are ignored on Windows.
  - The case-insensitive override builds the child environment instead of mutating the process environment (`set_var` is
    `unsafe`).
  - `console.log(String(2 + 2))` keeps `FORCE_COLOR` from colouring the output.
  - Rust adds hostile env values, env keys, working directories and languages that are never evaluated
    (`never_evaluates_hostile_env_values_keys_cwd_or_language`), the UTF-16LE base64 encoder and the PowerShell script
    (checked on every platform), case-insensitive env merging, the listing order and an already-cancelled signal

### `src/sandbox/__tests__/read-file-errors.test.node.ts`

- Rust tests: `strands/src/sandbox/read_file_errors_tests.rs`
- Ported / total: 6 / 6
- Gaps: Each test runs both backends (`NotASandboxLocalEnvironment` and `TestSandbox`). Unix only, as in TS

### `src/sandbox/__tests__/default.test.node.ts`

- Rust tests: `strands/src/sandbox/default.rs`
- Ported / total: 4 / 4
- Gaps: `sandbox: false` is `None`. Rust adds the registration of a configured sandbox's tools (skipping names the user
  registered) and that the default vends none

### `src/sandbox/__tests__/default.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: browser-only: there is no browser build, and the default sandbox is always registered

### `src/sandbox/__tests__/{docker,ssh}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Docker and SSH sandboxes come in a later v0.x release
  ([RFC: sandbox seam](../../team/designs/0022-rust-sdk.md#decision-sandbox-seam))

### `src/injection/__tests__/message-injection.test.ts`

- Rust tests: `strands/src/injection/tests.rs`, `strands/src/injection/xml.rs`
- Ported / total: 31 / 31
- Gaps:
  - Handlers run on a built `InvokeModelContext`; the "returns the context unchanged" identity checks compare messages
    and `dynamic_trailing_blocks`.
  - Predicates and callbacks return `Result`, so "throws" is an `Err`.
  - Rust adds the middleware form through an agent and the XML escaping cases

### `src/injection/__tests__/xml.test.ts`

- Rust tests: `strands/src/injection/xml.rs`
- Ported / total: 2 / 2

### `src/vended-plugins/context-injector/__tests__/plugin.test.ts`

- Rust tests: `strands/src/vended_plugins/context_injector/tests.rs`
- Ported / total: 19 / 19
- Gaps: The middleware-registration case asserts one `InvokeModelStage` handler, in the Input phase. The write reaches
  history when the model call ends

### `src/vended-plugins/todos/__tests__/plugin.test.ts`

- Rust tests: `strands/src/vended_plugins/todos/tests.rs`
- Ported / total: 18 / 22 (hand count, 16 call sites)
- Gaps:
  - Each `it.each` row counts.
  - The 4 `rejects a reminderInterval` rows are type errors: `reminder_interval` is a `NonZeroUsize`.
  - "registers the re-surfacing injector as model-input middleware" runs a real agent and checks the injected block;
    "rejects a second instance" fails `Agent::initialize`; the four reminder-pacing rows are one table test.
  - Rust adds the `todo_write` spec and the stripped unknown keys

### `src/memory/__tests__/memory-manager.test.ts`

- Rust tests: `strands/src/memory/tests.rs`
- Ported / total: 81 / 83
- Gaps:
  - Private-member cases (`_injectionConfig`, `_provideMemoryContext`, `_defaultInjectionFormat`) go through
    crate-internal accessors.
  - `addToolConfig.stores` takes names, so the store-instance cases pass `store.name()`.
  - The `createMockAgent` middleware cases count the registered input handlers or run a real agent.
  - Rust adds the TS zod schemas byte for byte, an invalid config failing `Agent::build`, and the tools reaching the
    agent's registry.
  - Rust adds an `Arc` handle that shares the manager (`shares_the_manager_an_arc_holds`).
  - Rust's `MemoryManager::flush` waits for extraction, not for the add tool's fire-and-forget writes.
  - Not ported yet: "awaits fire-and-forget add tool writes", "awaits fire-and-forget writes started while it waits"

### `src/memory/__tests__/memory-tracing.test.ts`

- Rust tests: `strands/src/memory/memory_manager/tracing_tests.rs` (feature `otel`)
- Ported / total: 15 / 17
- Gaps:
  - TS spies on `Tracer` methods; the Rust cases read the exported spans (names, counts, status, parent, links).
  - The detached add path is called through the crate-internal `add(.., detached)`.
  - Not ported: "ends the inject span and rethrows when search throws" (injection searches every store, whose failures
    are logged and skipped, so its search has no error path; `MemoryManager::search` cannot be replaced) and "a span-end
    failure does not throw nor mark the save as failed" (ending a span cannot fail).
  - Rust adds the `memory.search` span parented under `memory.inject`, the extractor name on the extract span and an
    agent run whose extraction links to the span current around the invocation
    (`links_an_agent_runs_extract_span_to_the_span_current_when_its_trigger_fires`)

### `src/memory/extraction/__tests__/extraction.test.ts`

- Rust tests: `strands/src/memory/extraction/tests.rs`
- Ported / total: 42 / 42
- Gaps: The mock agent's hooks are driven on a `LocalAgent` through its hook registry. A single trigger is a one-element
  list. Rust adds `Agent::shutdown` flushing the memory manager

### `src/memory/extraction/__tests__/resolve-extraction-config.test.ts`

- Rust tests: `strands/src/memory/extraction/tests.rs`
- Ported / total: 13 / 13
- Gaps: `toBeInstanceOf(IntervalTrigger)` checks the trigger name. Rust adds the filter's wire keys

### `src/memory/extraction/__tests__/model-extractor.test.ts`

- Rust tests: `strands/src/memory/extraction/model_extractor/tests.rs`
- Ported / total: 14 / 17
- Gaps:
  - The tracer is the crate-internal `ExtractorContext` tracer the coordinator sets; the span assertions need feature
    `otel`.
  - Not ported yet: "parses the answer without JSON examples from reasoning", "joins text blocks separated by
    reasoning", "returns no entries when only reasoning contains JSON"

### `src/vended-memory-stores/file-memory-store/__tests__/file-memory-store.test.node.ts`

- Rust tests: `strands/src/vended_memory_stores/file_memory_store/tests.rs`
- Ported / total: 48 / 52
- Gaps:
  - The deprecated store-level `search` option is not ported
    ([RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis)):
    its two warning cases, "does not warn when search is not set" and "prefers the store-level search strategy".
  - Spied `InMemoryStorage.prototype.read` cases use a counting or failing `Storage`.
  - Rust adds concurrent appends to one key

### `src/vended-memory-stores/test-memory-store/__tests__/test-memory-store.test.node.ts`

- Rust tests: `strands/src/vended_memory_stores/test_memory_store/tests.rs`
- Ported / total: 36 / 36
- Gaps: The default-path case checks `default_dir` and `sanitize_name` instead of rewriting `HOME`; the recency
  tie-break reads a file with fixed timestamps instead of spying on `toISOString`. Rust adds the record key order (`id`,
  `content`, `createdAt`, `metadata`)

### `src/vended-memory-stores/bedrock-knowledge-base/__tests__/bedrock-knowledge-base-store.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: The Bedrock knowledge base store (84 cases) comes later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/mcp/__tests__/client.test.ts`

- Rust tests:
  `strands/src/mcp/tests/{client,listing,annotations,progress,elicitation,tools_changed,tool,prompts,logging,transports,lifecycle,output_schema}.rs`,
  `strands/src/mcp/error.rs`
- Ported / total: 127 / 138
- Gaps:
  - Driven against local servers (in-memory duplex, localhost streamable HTTP and SSE, OAuth metadata and token
    endpoints) instead of a mocked vendor client; `it.each` rows are one Rust test each.
  - Not ported: "still lists tools when tasksConfig is set" (MCP tasks are out of v0.1) and "accepts URL instance for
    url field" (`url` is a `String`).
  - Adapted: `Symbol.asyncDispose` is the last-clone `Drop` ending the transport; the tools-changed cases call the
    refresh directly (TS fires the vendor `onChanged`), and one more case drives a real notification through the 300 ms
    debounce; "retries a caller-supplied transport" uses a `McpTransport::from_fn` factory (a one-shot
    `McpTransport::new` fails to restart, DIVERGENCES.md); result shapes no conforming server sends (`content: null`,
    non-object items, the `-32042` data variants) go through the result translation directly; "passes scopes as
    space-separated string" checks the flow succeeds with scopes (rmcp joins them).
  - Rust adds the rs-sdk default name, null arguments, timeout validation and expiry, pending connects failing after
    `disconnect`, one-shot transports, SSE (stream, POST headers, reconnect, 404), bearer-token rejection, a missing
    stdio command, structured content, audio and resource-link fallbacks, the server-log default route, output-schema
    validation (the vendor `callTool` rules), in-order progress drained before a call returns, freeing the client after
    agent drops with pending list changes, list-changed refreshes cancelled by disconnect and reconnect,
    client-credentials re-grant after token expiry, SSE stream reopening with `Last-Event-ID` and a new endpoint, and
    the `mcp-protocol-version` header on SSE requests.
  - The startup-timeout cases of #6155 are ported under shortened names: the expiry and `continueOnError` cases
    (`fails_connect_when_the_startup_budget_expires`, `enters_failed_state_on_startup_timeout_with_continue_on_error`;
    Rust tears down by dropping the attempt, so the close assertions in the TS names have no counterpart), and the
    `rejects startupTimeout value` constructor-validation table as `rejects_an_invalid_startup_timeout_option`, which
    runs the call-timeout rules (`validate_timeout`: zero, sub-millisecond, fractional-millisecond and over-cap values;
    `Duration` already rules out negatives).
  - Rust adds `retries_after_a_startup_timeout_with_a_fresh_attempt`.
  - Not ported from the same change: "passes the startup budget as the initialize request timeout" and "still closes the
    transport when the client close fails after a startup timeout" (Rust has no separate initialize request timeout and
    no two-step close), the probe-share cases ("gives a stdio transport a quarter of the startup budget as the probe
    timeout", "gives a url-configured client no probe timeout"), "waits for the abandoned vendor connect to settle
    before failing" and "clears the startup timer after a successful connect" (rmcp runs no version-negotiation probe,
    and the Rust teardown is dropping the single timeout future).
  - Not ported yet: "passes issuer as expectedIssuer without warning", "warns once per host when auth has no issuer",
    "throws when issuer is %j".
  - The Rust client-credentials auth has no `issuer` option yet.

### `src/mcp/__tests__/client-annotations.test.ts`

- Rust tests: `strands/src/mcp/tests/annotations.rs`
- Ported / total: 4 / 4
- Gaps: The server's `ToolAnnotations` type cannot hold `futureSepKey`, so that case checks the key is dropped on decode

### `src/mcp/__tests__/client-progress.test.ts`

- Rust tests: `strands/src/mcp/tests/progress.rs`
- Ported / total: 2 / 2
- Gaps: The `resetTimeoutOnProgress` case runs without `tasksConfig` (out of v0.1), where a call's timeout is also its
  total (as in TS), so it checks all five updates arrive under a timeout covering the call;
  `times_out_a_call_without_progress` checks expiry

### `src/mcp/__tests__/client-reconnect.test.ts`

- Rust tests: `strands/src/mcp/tests/reconnect.rs`, the `decides_a_lost_session_by_the_error` table in
  `strands/src/mcp/error.rs`
- Ported / total: 35 / 39
- Gaps:
  - Not ported: "rebuilds the session for a call that runs through tasksConfig" (MCP tasks are out of v0.1); "resends
    without rebuilding when a closed connection leaves the session ready" (rmcp raises `ConnectionClosed` only once the
    transport is closed); "backs off when a call finds the server down and a new session once it is back" (the
    network-failure rule is covered by a real refused `reqwest` request in `error.rs`, not a server restart); "replaces
    a terminated session on the first call of a client that connected lazily" (a TS-only ordering fix).
  - The streamable HTTP 404 row of "replaces a session the server no longer knows" is first recovered by rmcp itself
    (DIVERGENCES.md). "restarts a caller-supplied transport in place" is every case's `McpTransport::from_fn`
    transport; "says how to reconnect when a caller-supplied transport cannot start again" is a one-shot
    `McpTransport::new`, whose rebuild fails at once without backoff.
  - Rust adds a disconnect during the backoff, a `-32000 Connection closed` reply, a streamable HTTP 500 after the tool
    ran and a custom transport send that failed in transit, none of which is resent, a first connect that failed under
    `continueOnError`, a failed manual `connect(true)` that is not rebuilt, and a second call rebuilding from the failed
    state.

### `src/mcp/__tests__/client-reconnect-stdio.test.node.ts`

- Rust tests: `strands/tests/mcp.rs`
- Ported / total: 1 / 1
- Gaps: "does not restart a stdio server that exits" is `does_not_restart_a_stdio_server_that_exits`.

### `src/mcp/__tests__/config.test.node.ts`

- Rust tests: `strands/src/mcp/tests/config.rs`, `strands/tests/mcp.rs` (file config with the stdio test server)
- Ported / total: 47 / 52
- Gaps:
  - Not ported: the 3 `tasksConfig` cases (MCP tasks are out of v0.1).
  - The environment and home directory come through `LoadEnv` (no `process.env` mutation); transports are checked as the
    resolved stdio/HTTP/SSE parameters and the client's `Debug`; the filter and prefix cases list tools through an
    in-memory server with the resolved options.
  - Rust adds typed `McpServerConfig` maps (`IndexMap` and `BTreeMap`), a client that fails to build under
    `continueOnError`, the `Unsupported transport type: <value>` failure (TS reaches it only with an untyped config),
    `allowPrivateAddresses` and `rejects_a_zero_or_over_cap_startup_timeout`.
  - "passes autoReconnect from a server entry over the defaults" is
    `passes_auto_reconnect_from_a_server_entry_over_the_defaults`.
  - "passes startupTimeout from config through to the client options" is
    `passes_startup_timeout_from_config_to_the_client_options`.
  - Not ported yet: "interpolates the auth issuer and passes it to the provider", "treats a null auth issuer as
    omitted".
  - The Rust client-credentials auth has no `issuer` option yet.

### `src/mcp/__tests__/config.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: browser-only slot error; `load_servers` exists wherever the crate builds

### `src/mcp/__tests__/{task-client,task-transport}.test.ts`, `task-client-legacy.test.node.ts`, `task-client-stdio.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: MCP tasks (SEP-2663 and the 2025-11-25 task protocol, `submitTool`/`getTask`/`updateTask`/`cancelTask`,
  `TasksConfig`; 48 cases) come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/vended-tools/__tests__/paths.test.ts`

- Rust tests: `strands/src/vended_tools/paths.rs`
- Ported / total: 7 / 7
- Gaps: Rust adds a lowercase drive letter and a drive-relative path

### `src/vended-tools/shell/__tests__/shell.test.node.ts`

- Rust tests: `strands/src/vended_tools/shell/tests.rs`
- Ported / total: 14 / 22
- Gaps:
  - Not ported: the pre-rename `BashTimeoutError`/`BashSessionError` subclass checks, the three deprecated `makeBash`
    cases and the pre-rename `bash` barrel (deprecated aliases,
    [RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis)).
  - Not ported yet: "forwards the execution-scoped signal to the %s sandbox with timeout %s", "rejects pre-aborted work
    without executing a command".
  - The partial-output timeouts use 1 s instead of 0.3 s, as the sandbox suites.
  - Unix only, as in TS.
  - Rust adds the agent-sandbox fallback, the validation text and the process-group kill on timeout

### `src/vended-tools/read/__tests__/read.test.node.ts`

- Rust tests: `strands/src/vended_tools/read/tests.rs`
- Ported / total: 35 / 37
- Gaps:
  - Not ported: "bound sandbox does not require context" and "unbound sandbox requires context" (a Rust tool always has
    a context).
  - Each `it.each` is one test looping over its rows.
  - Unix only, as in TS.
  - Rust adds integer-valued floats (`3.0`) accepted as `offset`/`limit`, as zod's `.int()` does

### `src/vended-tools/write/__tests__/write.test.node.ts`

- Rust tests: `strands/src/vended_tools/write.rs`
- Ported / total: 11 / 14
- Gaps:
  - Not ported: "bound sandbox does not require context", "unbound sandbox requires context" and "validates the path
    before requiring context" (a Rust tool always has a context).
  - The agent-sandbox checks use a recording sandbox instead of a `vi.fn` spy

### `src/vended-tools/edit/__tests__/edit.test.node.ts`

- Rust tests: `strands/src/vended_tools/edit.rs`
- Ported / total: 27 / 30
- Gaps:
  - The 14 `line endings` cases are in `host::line_endings`; Rust adds
    `steps_over_multibyte_characters_before_a_crlf_match` (the scan steps by character, not UTF-16 unit).
  - Not ported: "bound sandbox does not require context", "unbound sandbox requires context" and "validates the path
    before requiring context" (a Rust tool always has a context).
  - The exploding agent sandbox is a recording sandbox that fails every read

### `src/vended-tools/file-editor/__tests__/file-editor.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 68
- Gaps: Not ported: `fileEditor` is deprecated in TS and the Rust crates ship no deprecated items; `edit`, `read` and
  `write` cover it

### `src/vended-tools/bash/__tests__/bash.test.node.ts`

- Rust tests: `strands/src/vended_tools/bash/tests.rs`
- Ported / total: 41 / 47
- Gaps:
  - The split UTF-8 case runs real commands (`printf` with multi-byte and truncated sequences) instead of a mocked
    `spawn` feeding one byte at a time: the tool decodes each command's bytes once at the end, so chunk boundaries
    cannot split a character.
  - Not ported: "requires context for bash operations", the two module-export cases and the three process-exit cleanup
    cases (Node lifecycle events; sessions end on drop).
  - Grouped tests: `accepts_valid_execute_and_restart_commands` (2 cases), `rejects_invalid_input` (invalid mode, valid
    and negative timeout), `validates_command_is_required_for_execute_mode` (the four missing or empty command cases),
    `executes_command_and_returns_output` (also "returns empty stderr on success"),
    `handles_command_with_empty_or_whitespace_output` (2), `has_the_tool_name_description_and_spec` (3),
    `error_classes_have_correct_properties` (2).
  - Unix only, as in TS.
  - Rust adds recovery after a timeout, the process-group kill on timeout and a call dropped mid-command stopping the
    session (`ps`-based parts skip without `ps`)

### `src/vended-tools/python-repl/__tests__/python-repl.test.node.ts`

- Rust tests: `strands/src/vended_tools/python_repl/tests.rs`
- Ported / total: 11 / 12
- Gaps: Not ported: "requires a tool context". The string-thrown sandbox error row has no Rust form. The timeout uses 1
  s instead of 0.5 s; Interpreter cases skip when `python3` is missing. Rust adds the process-group kill of a subprocess
  the code started (skipped without `ps`)

### `src/vended-tools/notebook/__tests__/notebook.test.ts`

- Rust tests: `strands/src/vended_tools/notebook/tests.rs`
- Ported / total: 60 / 62
- Gaps: Not ported: "requires context" (a Rust tool always has one) and "throws when maxNotebookSizeBytes is a float"
  (`usize`). Cases are grouped into table tests by operation

### `src/vended-tools/http-request/__tests__/http-request.test.ts`

- Rust tests: `strands/src/vended_tools/http_request/tests.rs`
- Ported / total: 12 / 12
- Gaps:
  - Requests go to a local server instead of a stubbed `fetch`; the network failure is a closed port; the timeout runs
    on paused time; the cancel fires when the server receives the request.
  - Rust adds input validation and `fetch`'s client behaviour: a GET/HEAD body rejected with the `fetch` text, at most
    20 redirects, and gzip and deflate responses decompressed

### `src/vended-tools/sleep/__tests__/sleep.test.ts`

- Rust tests: `strands/src/vended_tools/sleep.rs`
- Ported / total: 14 / 19
- Gaps: Not ported: the NaN and infinite `duration` cases (JSON cannot carry them), "rejects non-numeric maxDuration"
  (typed `f64`) and "works without a context". Time is paused; the fake-timer case checks the elapsed virtual time. Rust
  adds a duration too long for a timer, which sleeps until cancelled

### `src/vended-tools/stop/__tests__/stop.test.ts`

- Rust tests: `strands/src/vended_tools/stop.rs`
- Ported / total: 17 / 18
- Gaps: Not ported: "throws when invoked without a tool context". The cancel spy is the agent's deferred cancel signal
  and its reason; the non-integer `maxMessageLength` row has no Rust form (`usize`)

### `src/vended-tools/handoff-to-user/__tests__/handoff-to-user.test.ts`

- Rust tests: `strands/src/vended_tools/handoff_to_user/tests.rs`
- Ported / total: 8 / 9
- Gaps: Not ported: "throws when invoked without a tool context"

### `src/vended-tools/web-fetch/__tests__/web-fetch.test.ts`

- Rust tests: `strands/src/vended_tools/web_fetch/tests.rs`
- Ported / total: 34 / 38
- Gaps:
  - Not ported: the two non-finite limit cases (`usize`), "aborts mid-body-read when the stream reader throws an
    AbortError" (no injectable reader; cancellation is raced with the whole fetch) and "requires a model when no context
    agent" (no Rust path).
  - Pages come from a local server and the analyst is a real agent on a `MockModel`, so results are the real markdown
    rather than the `md:` stub.
  - Each binary content `it.each` table and the out-of-range offset `it.each` table is one test.
  - Rust adds charset, decoding and content-window unit tests, including a charset after non-ASCII header text,
    ASCII-only case folding of `charset=` and every WHATWG label of Windows-1252 and UTF-16

### `src/vended-tools/web-fetch/__tests__/extract.test.ts`

- Rust tests: `strands/src/vended_tools/web_fetch/extract.rs`
- Ported / total: 24 / 25
- Gaps:
  - Not ported: "returns original input on conversion failure" with `null` (a `&str` cannot be null).
  - The line-separator `describe.each` is one test.
  - Two table rows expect htmd's output: htmd keeps the space before a link that follows a bare `Wow\!` where turndown
    collapses it, and escapes a `~` at the start of text where turndown escapes only `~~~`.
  - The invisible-prefix cases add format characters outside the BMP (tag characters, musical symbols); Rust adds the
    scheme reader on its own (tab, CR and LF inside the scheme, a zero-width space inside it, a relative path).
  - The first-title rows ([#6388](https://github.com/strands-agents/harness-sdk/pull/6388)) are in
    `escapes_text_the_title_and_links`

### `src/vended-tools/subagent/__tests__/subagent.test.ts`

- Rust tests: `strands/src/vended_tools/subagent/tests.rs`
- Ported / total: 36 / 37 (hand count, 34 call sites)
- Gaps:
  - Not ported: "rethrows child interrupts as-is when the parent has no interrupt state" (a Rust agent always has one).
  - Children are real agents on `MockModel`s built by a capturing builder instead of fake children; "a missing child
    result" has no Rust path (a finished stream always has a result).
  - "resumes the stored child turn after the parent is rebuilt" rebuilds every agent on one `InMemoryStorage` session,
    once with `ChildAgentBuilder::sync` and once with an async `ChildAgentBuilder::new`.
  - Rust adds the axis-mode rejection and the default builder's printer inheritance
    (`inherits_the_parent_printer_setting`)

### `src/multiagent/__tests__/spec.test.ts`

- Rust tests: `strands/src/multiagent/spec.rs`, `strands/src/vended_tools/subagent/tests.rs`
- Ported / total: 23 / 27
- Gaps:
  - Each `it.each` table counts once.
  - Ported in `spec.rs`: `normalized`, `valueFor`, the four invalid-`Choice` rows
    (`rejects_empty_choices_and_single_tool_choices`), preset defaults and ad-hoc instructions
    (`resolves_model_value_then_preset_then_axis_default`), unknown and prototype/null/non-string `agent_type`, preset
    tools clamped to the `Choice` (the single-agent part of "reuses a preset across agents"), and `Fixed` tools as a
    list and as `[]`.
  - Ported in `subagent/tests.rs`: the schema rendering (`derives_parameters_from_choice_axes`,
    `adds_an_agent_type_parameter_naming_the_presets_and_default`, `hides_fixed_and_inherit_axes_from_the_model`),
    clamping and `Choice` values (`maps_tools_choice_option_names_to_values_and_clamps_off_enum_tools`), `Fixed` over
    model values (`ignores_model_values_for_fixed_axes`), and the default builder (`default_builder_cases`): model, name
    and id, all tools, named tools with the unknown-tool warning, the parent's context manager tools left out, an `auto`
    context manager unless the model is stateful, the sandbox, trace attributes and printer setting, and the shared
    intervention handlers, which gate an inherited tool.
  - Handler sharing is checked through a handler's own state: the builder wraps each handler in an `Arc`, so pointer
    identity does not hold.
  - Not ported: the multi-input `_resolveSpecs` table (Graph and Swarm come later,
    [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)), "does not overwrite an explicit null
    value" (`SpecValue` has no null distinct from unset), "is frozen" (Rust values are not shared mutable) and the
    MCP-tool default builder table (MCP tools are ordinary registry tools; selection by name is the same path)

### `src/vended-tools/mcp-router/__tests__/mcp-router.test.ts`

- Rust tests: `strands/src/vended_tools/mcp_router/tests.rs`
- Ported / total: 28 / 28
- Gaps:
  - Servers are localhost streamable HTTP servers named by URL instead of stubbed `loadServers` results; a connect
    failure is a closed port, the `continueOnError` failure a lenient config on one, and "disconnect succeeds even when
    client.disconnect throws" drops the server first.
  - The garbage-collection case drops the agent and checks the next router call closes its connections.
  - Agents are `ToolAgent`s; one agent is one app-state store

### `src/vended-tools/mcp-router/__tests__/mcp-router.test.node.ts`

- Rust tests: `strands/src/vended_tools/mcp_router/tests.rs`
- Ported / total: 1 / 1
- Gaps: Both `it.each` rows, against a real server with the config's `toolFilters`

### `src/vended-tools/programmatic-tool-caller/__tests__/{monty-runtime,programmatic-tool-caller}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps:
  - Rust vends the programmatic tool caller (69 cases here) in `strands-harness`, not `strands`, because `monty` is a
    dependency of `strands-harness` only
    ([RFC: dependency features](../../team/designs/0022-rust-sdk.md#decision-dependency-features)).
  - Its Rust tests are mapped against harness-ts `tools/programmatic-tool-caller.test.ts` in
    [`harness-rs/docs/PARITY.md`](../../harness-rs/docs/PARITY.md).
  - The `Monty runtime` cases test the Node native addon and its WebAssembly fallback

### MCP stdio, `load_servers` files and the agent (no single strands-ts spec)

- Rust tests: `strands/tests/mcp.rs`
- Ported / total: Rust only
- Gaps:
  - A stdio server process (the `mcp_test_server` example): calls, reconnect on a new process, the default environment
    plus configured variables; an `mcp.json` file with `prefix_with_server_name`; agents listing MCP tools at
    initialization, mixed tool lists, `continueOnError`, connect failures, registry rejection of a client, list changes
    before the next model call and initialization retry (TS bug
    [#3710](https://github.com/strands-agents/harness-sdk/issues/3710)); the server process ends on disconnect,
    last-handle drop, reconnect and agent drops with a pending tool change, is not restarted by a list change after
    disconnect, is spawned once for concurrent lazy connects, and delivers 100 progress updates in order (`ps`-based
    cases skip without `/bin/sh` and `ps`).
  - The example is built on demand when missing or stale

### `src/telemetry/__tests__/tracer.test.node.ts`

- Rust tests: `strands/src/telemetry/tracer/tests.rs`, `strands/src/telemetry/tracer/memory/tests.rs` (memory spans,
  their "span attributes only" cases and `currentSpanContext`)
- Ported / total: 113 / 114 (+0 / 3 `it.each`) (hand count, 115 call sites)
- Gaps:
  - Spans are checked as exported `SpanData` (SDK layer and in-memory exporter) instead of mock-span calls; the opt-in
    and Langfuse environment comes through an injected lookup.
  - The five "handles null span gracefully"/"does not throw when ending null spans" cases are
    `handles_null_span_gracefully` and `records_spans_without_a_subscriber` (a disabled span stands in for `null`);
    `withSpanContext` is `executes_callback_within_span_context_when_span_is_provided`.
  - The memory span cases end `MemorySpan::none()` for "handle a null span gracefully", check the extract span's root
    with an enclosing span and its link on the exported `SpanData`; `currentSpanContext`'s "non-recording" span is one a
    filter disables and its "invalid context" span is one a subscriber without an OpenTelemetry layer records.
  - Not ported: the `it.each` "returns null when ... throws internally" (4 rows; starting a `tracing` span cannot fail).
  - Rust adds span parenting, tool definitions omitted without the opt-in, array trace attributes, block types in the
    latest parts, and local-trace nesting with concurrent tool traces and a stale handle after a new invocation.
  - Not ported yet: "leaves usage off the multi-agent and node spans" (Graph and Swarm come later), and the `it.each`
    tables "skips serialization when not recording ($spanType,
    semconv=$semconv)" and "serializes when recording ($spanType, semconv=$semconv)"

### `src/telemetry/__tests__/local-trace.test.ts`

- Rust tests: `strands/src/telemetry/tracer/tests.rs` (`local_trace`)
- Ported / total: 16 / 16
- Gaps: `new AgentTrace(name, { parent })` is `parent.add_child(..)`; `new AgentTrace(name)` and `end()` are
  `AgentTrace::start` and `end_now`

### `src/telemetry/__tests__/meter.test.ts`

- Rust tests: `strands/src/telemetry/tests/meter.rs`
- Ported / total: 61 / 62
- Gaps:
  - Durations are integer milliseconds on the paused tokio clock, so fractional tool durations become whole ones.
  - The `latestContextSize`/`projectedContextSize` pairs share one helper that checks both; the three `updateCycle`
    no-op cases (undefined, no arguments, neither field) are `update_cycle(None, None)`.
  - OTel instruments record through an SDK provider with an in-memory exporter.
  - Not ported: "returns an AgentMetrics instance" (the type system guarantees it)

### `src/telemetry/__tests__/config.test.ts`

- Rust tests: `strands/src/telemetry/tests/config.rs`
- Ported / total: 6 / 6
- Gaps: The process-wide provider slot and environment are injected; "same provider instance" compares the returned
  provider and the `registered` flag. `telemetry.sdk.language` is `rust` (DIVERGENCES.md)

### `src/telemetry/__tests__/config.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/config.rs`
- Ported / total: 17 / 20
- Gaps:
  - `NodeTracerProvider` detection is "builds an SDK provider by default"; exporter cases check the exporter kinds the
    config selects (building the OTLP exporter once).
  - "accepts a custom MeterProvider" checks the returned provider records into the custom provider's reader.
  - Baggage processor rows run `BaggageSpanProcessor` on an SDK provider.
  - Not ported: "throws when its package is absent" (no optional package in Rust).
  - Rust adds percent-decoded `OTEL_RESOURCE_ATTRIBUTES`.
  - Not ported yet: "forwards views to the MeterProvider it builds", "ignores views with a warning when a custom
    provider is passed"

### `src/telemetry/__tests__/json.test.ts`

- Rust tests: none
- Ported / total: 0 / 15
- Gaps: `jsonReplacer` handles JS values (`Date`, `BigInt`, functions, symbols, typed arrays) serde types cannot hold;
  span JSON is serde output, with guard-content image bytes written as `<replaced>`

### `src/telemetry/__tests__/telemetry-disabled.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/telemetry_disabled.rs`
- Ported / total: 4 / 5
- Gaps:
  - The environment comes through an injected lookup, and the meter cases pass the provider in place of the global
    one.
  - The `OTEL_SDK_DISABLED`/`STRANDS_OTEL_DISABLED` `it.each` table is one test
    (`keeps_host_spans_parented_and_exports_no_strands_spans_when_set`).
  - Not ported: "exports no decision span when STRANDS_OTEL_DISABLED is set" (decision models come later,
    [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/telemetry/__tests__/utils.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/utils.rs`
- Ported / total: 2 / 2
- Gaps: The env comes through an injected lookup; the `describe.each` × `it.each` table is one test
  (`parses_value_as_disabled`)

### `src/agent/__tests__/agent.tracer.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/agent.rs`
- Ported / total: 49 / 50 (+1 / 2 `it.each`) (hand count, 51 call sites)
- Gaps:
  - Real spans through the SDK layer; "defaults name" and "defaults id" are one test,
    `defaults_name_to_strands_agent_and_id_to_agent`; a per-layer filter disables one span name for the four "returns
    null" cases.
  - "closes cycle telemetry for every started cycle when the consumer breaks during tool execution": dropping the Rust
    stream stops the loop (no TS drain), so the check is every started cycle's span ended.
  - "an error is thrown after the cycle already closed" fails the end-turn `MessageAddedEvent` hook instead of
    `messages.push`.
  - Baggage: "consumer breaks early" drops the stream and the deferred `AfterInvocationEvent` runs under the next
    invocation's baggage; "consumer throws" is not ported (a Rust stream consumer cannot throw into the generator).
  - Rust adds a panicking tool, result traces, a sub-agent span under the parent's tool span, the MCP trace context in
    an agent run (`strands/src/mcp/tests/agent.rs`), every span's attribute keys and event names and the local trace
    tree against a TS run captured once (`ts_reference_spans.json`), tool-call hooks under the caller's span and baggage
    with either executor, content kept out of `fmt` span fields and concurrent tool traces in call order
    (`strands/src/telemetry/tests/agent_local.rs`), and `TracerGuard::try_init_subscriber`
    (`strands/tests/telemetry_subscriber.rs`).
  - The probe model in the two "keeps the chat span active" cases also records the current span when `Model::stream`
    creates the stream, which in TS runs lazily inside the first `next()`.
  - Not ported yet: "passes the usage of each invocation to endAgentSpan alongside the accumulated usage"

### `src/interventions/__tests__/registry.test.ts`

- Rust tests: `strands/src/interventions/registry/tests.rs`, `strands/tests/agent_interventions.rs` (agent integration)
- Ported / total: 43 / 45
- Gaps:
  - "is logged in the audit trail" asserts nothing.
  - Not ported (JS-only, `Object.prototype` keys): "pauses when the response is only inherited from Object.prototype".
  - "only registers hooks for overridden methods" checks behaviour: Rust registers every dispatch hook, and a handler
    that does not override `after_model_call` leaves `retry` unset.
  - The response `it.each` and the two `onError` `it.each` are table tests.
  - Rust adds gating of inner `ToolAgent::call_tool` calls, an inner-call approval that interrupts the outer tool and
    runs once approved on resume (or is declined, or is swallowed by the tool), a confirm resumed with an approving
    answer, duplicate names failing the agent build, and the dispatch hooks pinned between hooks at
    `INTERVENTION_INPUT ± 1` and `INTERVENTION_OUTPUT ± 1`

### `src/interventions/__tests__/handler.test.ts`

- Rust tests: `strands/src/interventions/registry/tests.rs`
- Ported / total: 1 / 2
- Gaps: "override detection works via prototype comparison" is a TS mechanism

### `src/vended-interventions/hitl/__tests__/hitl.test.ts`

- Rust tests: `strands/src/vended_interventions/hitl/tests.rs`
- Ported / total: 32 / 44
- Gaps:
  - The 8 `decision model classifier` cases: the decision-model classifier comes later
    ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)).
  - The 3 `'auto' mode` argument checks (strategy options, a second argument after a config, an unknown mode) are type
    errors: `HumanInTheLoop::auto` takes a `HumanInTheLoopAutoConfig` with only `allowed_tools` and `ask`.
  - Not ported yet: "remembers a false classifier verdict when the same tool use resumes".
  - Prompts are asserted in full.
  - The tool-call-as-data `it.each` table is one test.
  - Rust adds a failing classifier requiring approval, the inner classifier request (system prompt, tool-call text) and
    answers trimmed of JavaScript whitespace (`U+FEFF` yes, `U+0085` no)

### `src/vended-interventions/cedar/__tests__/cedar.test.node.ts`

- Rust tests: `strands/src/vended_interventions/cedar/tests.rs`
- Ported / total: 44 / 44
- Gaps:
  - Invocation-state values are typed extensions (`UserId`, `Environment`).
  - Reload tests use a temp dir instead of the fixtures dir.
  - Rust adds generated schemas equal to TS's generator output, deny and evaluation-failure texts captured from TS,
    entity uid validation, a missing `.cedarschema` file, and an empty schema, namespace or schema file treated as
    absent (TS truthiness).
  - Behind the `cedar` feature

### `src/vended-interventions/dogwood/__tests__/dogwood.test.node.ts`

- Rust tests: `strands/src/vended_interventions/dogwood/tests.rs`
- Ported / total: 72 / 72 (hand count, 61 call sites)
- Gaps:
  - The namespace and object-parameter `it.each` tables are expanded (9 and 4 rows, each asserted in a loop).
  - Invocation-state values are typed extensions (`UserId`, `Role`, `Kind`).
  - Tool instances pass their `tool_spec()` and send `{}`, the input their empty schema declares.
  - The enriched-group-on-a-generated-schema case asserts the 1.2 engine's nonconforming-request denial, and the
    enricher decision case uses a hand-written schema that declares `session` (see DIVERGENCES).
  - The clock-steps-back case swaps the handler's clock instead of fake timers.
  - Rust adds a spec without an input schema.
  - Behind the `dogwood` feature

### `src/vended-tools/subagent/__tests__/subagent.test.node.ts`

- Rust tests: `strands/src/vended_interventions/cedar/tests.rs` (`gives_a_subagent_child_its_own_call_counts`)
- Ported / total: 1 / 1
- Gaps: The tool records each caller's `ToolAgent` and the test compares ids instead of agent identity. Behind the
  `cedar` feature

### `src/models/routing/__tests__/router.test.ts`

- Rust tests: `strands/src/models/routing/router/tests.rs`
- Ported / total: 18 / 22
- Gaps:
  - Not ported: subclassed candidates (no inheritance), a non-async `select` returning a Promise, plugin attachment of a
    router (`ModelRouter` is not a `Plugin`) and `select` returning `null`.
  - Of the constructor `it.each`, only empty models has a runtime path; the rest are type errors.
  - Freezing and metadata validation are guaranteed by the types (immutable handles, `JsonObject`).
  - Tests drive the agent's `RouterAttachment` instead of a mocked agent; the `initAgent` case asserts one selection
    middleware and the `AfterModelCallEvent` hook at `HookOrder::MODEL_ROUTING` (attachment happens once, in
    `Agent::new`)

### `src/models/routing/__tests__/fallback-strategy.test.ts`

- Rust tests: `strands/src/models/routing/fallback_strategy.rs`
- Ported / total: 5 / 5

### `src/models/routing/__tests__/classifier-strategy.test.ts`

- Rust tests: `strands/src/models/routing/classifier_strategy/tests.rs`
- Ported / total: 25 / 25
- Gaps:
  - "rejects a value that is neither a Model nor a DecisionModel" passes a `ModelRouter` (other values are type errors).
  - "routes a Model the same way as an LLMDecisionModel wrapping it" asserts the request equals the TS
    `LLMDecisionModel` request (captured from TS).
  - Negative, NaN and infinite `timeoutMs` and non-integer limits are unrepresentable (`u64`, `usize`); zero is tested.
  - Rust adds usage recorded only for an answered decision and without cache counts, and a model taken by value or as an
    `Arc`

### `src/models/routing/__tests__/classifier-strategy.decision-model.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: `DecisionModel` and the decision-model classifier (21 cases) come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/agent/__tests__/agent.model-routing.test.ts`

- Rust tests: `strands/tests/agent_model_routing.rs`, `strands/src/models/routing/router/tests.rs` (agent metadata)
- Ported / total: 10 / 10
- Gaps: The plugin-rejection half of "honors maxSwitches zero and rejects plugin attachment" is a compile error. The
  agent-metadata case sets the metadata directly (no session manager on this branch). Rust adds `aux_model` and
  `set_model` rejecting a router

### `src/vended-plugins/skills/__tests__/skill.test.node.ts`

- Rust tests: `strands/src/vended_plugins/skills/skill/tests.rs`
- Ported / total: 45 / 46
- Gaps:
  - "has fromFile, fromContent, fromDirectory, and fromUrl" checks `typeof` at runtime; the compiler checks it.
  - The `fromUrl` cases swap in a crate-internal fetcher for the mocked `fetch` (no network).
  - Rust adds the colon-quoting fallback, JS `String()` of non-string frontmatter values, the closing-delimiter rule
    (three dashes and whitespace only) and lexical `..`/`.` resolution of the skill path

### `src/vended-plugins/skills/__tests__/agent-skills.test.node.ts`

- Rust tests: `strands/src/vended_plugins/skills/agent_skills/tests.rs`
- Ported / total: 39 / 39
- Gaps:
  - The mock agent is a crate-internal `LocalAgent`; hooks are fired through its registry and the tool runs on its
    `ToolAgent`.
  - "returns validation error for empty skill_name" asserts the JSON Schema validation result
    (`Error: Validation failed: ..`) where TS matches zod's `too_small` (DIVERGENCES "Input and structured output
    validation").
  - Path skills and resources are read through the agent's sandbox (`LocalAgent::sandbox()` at initialization,
    `ToolAgent::sandbox()` in the tool); `reads_path_skills_and_their_resources_through_the_agents_sandbox` (Rust-only)
    checks a configured one.
  - Rust adds the tool spec, a direct `SKILL.md` path source, the three-level resource depth, the re-append warning, the
    non-object state error, per-agent state with one shared plugin, string-to-source conversion and an agent run that
    activates a skill.
  - Rust adds path-to-source conversion (`converts_paths_to_path_sources`)

### `src/__tests__/default-slot.test.ts`

- Rust tests: none
- Ported / total: 0 / 4
- Gaps:
  - `createDefaultSlot` holds the platform defaults (the default sandbox, the MCP server loader) that the Node entry
    point fills at import.
  - Rust picks them at compile time, so no slot can be read unset; `DefaultNotConfiguredError` remains for the default
    model and a Bedrock model id without the `bedrock` feature (`model_property` in `strands/tests/agent.rs`,
    `--no-default-features`)

### `src/__tests__/index.test.ts`

- Rust tests: `strands/tests/index.rs`
- Ported / total: 9 / 10
- Gaps: A missing export is a compile error, so the cases name the exported types and build the values TS instantiates.
  Not ported: "does not export the internal ToolExecutor base" (an absent name only fails to compile; the executors are
  selected through `ToolExecutorStrategy`)

### `src/__tests__/queue.test.ts`

- Rust tests: none
- Ported / total: 0 / 10
- Gaps: `Queue` is the TS async hand-off between tool tasks and the stream. Rust uses `futures` channels, whose
  ordering, backpressure and teardown the executor ports cover (`agent.concurrent.test.ts`,
  `executor.cancel-signal.test.ts`)

### `src/logging/__tests__/logger.test.ts`

- Rust tests: none
- Ported / total: 0 / 6
- Gaps: `configureLogging` and the console logger are not ported: `tracing` subscribers replace them (design doc, v0.1.0
  scope, "Not ported"). `warn-once` is ported above

### `src/multiagent/__tests__/agent-tool-streamer.test.ts`

- Rust tests: `strands/src/agent/agent_as_tool/streamer_tests.rs`
- Ported / total: 9 / 16
- Gaps:
  - Each `it.each` table counts once; the four "stored turn is" rows are one test, and "raises the interrupts %s still
    awaits again" ports its agent row.
  - Children are real agents on `MockModel`s rather than scripted results, so the `ChildAgentAdapter` stop-reason tables
    run through a streamed child.
  - Not ported: the three `ChildMultiAgentAdapter` cases and the two multi-agent rows of the "still awaits again" table
    (Graph and Swarm come later, [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)),
    `raiseUnfinished` (only the Graph and Swarm tools set it), and "sets an error when the child does not produce a
    result" (a finished Rust stream always yields its result).
  - Not ported yet: "stores the child turn under a toolUseId that is a built-in property name", "resumes a built-in
    toolUseId with no stored turn as missing" (both guard against JS `Object.prototype` keys).
  - Agent-as-tool and subagent resumes through the streamer are covered end to end in `agent-as-tool.interrupt.test.ts`
    and `subagent.test.ts`

### `src/models/__tests__/bedrock.transport.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: browser-only: the browser fetch transport and its abort

### `src/models/__tests__/{google,vercel}.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: The Google and Vercel providers (229 cases) come later
  ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))

### `src/a2a/__tests__/a2a-agent.v1.test.ts`

- Rust tests: `strands/src/a2a/a2a_agent/tests.rs`
- Ported / total: 25 / 26
- Gaps:
  - The client talks to a scripted A2A 1.0 server on localhost instead of a mocked `@a2a-js/sdk` client.
  - "uses custom clientFactory when provided" checks the configured `headers` reach every request (no `ClientFactory`
    in Rust, DIVERGENCES.md). "sends a 1.0 user message with the text part" is `sends_correct_parts_for_each_input`.
  - Not ported: "enables the 0.3 compat layer on the card resolver and both transports" (a2a-rs speaks A2A 1.0 only,
    DIVERGENCES.md).
  - Rust adds the `SendMessage` fallback for a card without streaming, a streamed JSON-RPC error as `A2AError`, a card
    without an A2A 1.0 interface and an A2A 0.3 card

### `src/a2a/__tests__/adapters.test.ts`

- Rust tests: `strands/src/a2a/adapters.rs`, `strands/src/a2a/mod.rs` (`textFromParts`)
- Ported / total: 11 / 21
- Gaps:
  - Not ported in this PR: the 8 `extractInterruptResponses` cases of the interrupt round trip
    ([#6559](https://github.com/strands-agents/harness-sdk/pull/6559)), which landed in TS after the Rust A2A port; Rust
    ports it on top of A2A 1.0 in a later PR.
  - Not ported, TS-only: "ignores a part with no content" (an a2a-rs `Part` always holds content) and "names the
    missing Buffer when a runtime has none" (no JavaScript runtime).
  - The file parts are A2A 1.0 `raw` and `url` parts. The `application/octet-stream` row of the file-with-bytes table
    asserts the part is skipped: the document format enum has no `octet-stream` (DIVERGENCES.md).
  - Rust also ports the raw-part cases TS guards with `itRaw`, which the sweep does not count (unsupported audio,
    `audio/x-m4a` and `audio/wav` round trips, mixed text and media)

### `src/a2a/__tests__/async-lock.test.ts`

- Rust tests: none
- Ported / total: 0 / 3
- Gaps: `AsyncLock` is not ported: the executor locks each context with `tokio::sync::Mutex`, which is FIFO-fair and
  releases on drop; `serializes_requests_within_one_context` in `strands/src/a2a/executor/tests.rs` covers the
  executor's use

### `src/a2a/__tests__/events.test.ts`

- Rust tests: `strands/src/a2a/events.rs`
- Ported / total: 4 / 6
- Gaps: The two "only excludes expected fields" cases compare `toJSON` keys with the instance's; a Rust struct
  serializes exactly its fields

### `src/a2a/__tests__/executor.v1.test.ts`

- Rust tests: `strands/src/a2a/executor/tests.rs`
- Ported / total: 12 / 41
- Gaps:
  - Not ported in this PR: the 25 `interrupts` cases of the interrupt round trip
    ([#6559](https://github.com/strands-agents/harness-sdk/pull/6559)), including `behind the A2A request handler`,
    which landed in TS after the Rust A2A port; Rust ports it on top of A2A 1.0 in a later PR.
  - Not ported, deprecated API
    ([RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis)):
    the single-`agent` option is left out, so "throws when neither agent nor agentFactory is provided" and "throws when
    both .. are provided" (`agent_factory` is a required field), "isolates history across contexts via snapshot
    swapping" and "throws when a single agent has a sessionManager" have no counterpart.
  - The cases TS runs on a single `agent` (streaming, parts, invocation state, errors, `cancelTask`) run on an agent
    factory, and read the event stream the a2a-rs `AgentExecutor` returns instead of an event bus.
  - "publishes image content blocks as separate file artifacts" feeds the stream events to the executor's artifact
    publisher, as TS streams them from a stub agent (Rust providers stream no image blocks).
  - Rust adds one context serializing concurrent requests

### `src/a2a/__tests__/server.test.ts`

- Rust tests: `strands/src/a2a/server/tests.rs`
- Ported / total: 5 / 7
- Gaps:
  - Not ported, deprecated API
    ([RFC: no deprecated or Rust-only APIs](../../team/designs/0022-rust-sdk.md#decision-no-deprecated-or-rust-only-apis)):
    "throws when neither agent nor agentFactory is provided" and "throws when both agent and agentFactory are provided"
    (the single-`agent` option is left out and `agent_factory` is a required field).
  - The card cases run on an agent factory and check the A2A 1.0 card (`supportedInterfaces`). "accepts custom
    taskStore" also checks the server saves tasks to it. "fills the fields of a skill that the caller leaves out" is
    `advertises_server_skills_as_agent_skills` (`A2AServerSkill`).
  - Rust adds requests to a served `A2AServer`: `SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask` on a
    finished task, an agent failure and a message without content

### `src/a2a/__tests__/server.v1.test.ts`

- Rust tests: none
- Ported / total: 0 / 2
- Gaps:
  - One `it.each` table of 6 cases: a failing agent and a refused interrupt answer, each over a blocking send, a
    non-blocking send and a stream, end as a failed task under the task id with no JSON-RPC error.
  - Not ported: Rust ends a failing run with a JSON-RPC error and stores the failed task under the task id
    (`reports_an_agent_failure_as_an_error_and_a_failed_task` in `strands/src/a2a/server/tests.rs`); the refused-answer
    rows wait on the interrupt round trip ([#6559](https://github.com/strands-agents/harness-sdk/pull/6559)).
  - Not ported: "ends a resubscribe with the stored task, as the 0.3 handler did" parks a task on an interrupt, which
    also waits on the interrupt round trip ([#6559](https://github.com/strands-agents/harness-sdk/pull/6559))

### `src/a2a/__tests__/server-skill.test-d.ts`

- Rust tests: none
- Ported / total: 0 / 3
- Gaps: Type tests of the TS `A2AServerSkill` type. In Rust it is a struct with a builder and `Default`, so a skill
  without a description is not a compile error; `advertises_server_skills_as_agent_skills` checks the fields reach the
  card

### `src/a2a/__tests__/server.test.node.ts`

- Rust tests: `strands/src/a2a/server/tests.rs`
- Ported / total: 5 / 9
- Gaps:
  - `A2AExpressServer` is `A2AServer` in Rust, with `host`, `port`, `serve` and `router`: "builds agent card with
    default values" is `uses_default_values_when_optional_config_is_omitted`, "uses custom config values" is
    `serve_binds_the_configured_port_and_advertises_it`, "uses httpUrl override when provided" is
    `builds_agent_card_with_provided_values`, "accepts custom taskStore" is `accepts_custom_task_store` and
    "createMiddleware" is `router_mounts_beside_your_own_routes_and_under_a_path` (the 0.3 compat layer the TS case
    also checks has no Rust counterpart).
  - Not ported: "is an instance of A2AServer" (one type in Rust).
  - Not ported: the `a 0.3 message/send without blocking` cases ("waits for the answer, as 0.3 servers did", the
    "leaves %s as it is" `it.each` table and "hands the request to the configured user builder"), which test the user
    builder that sets `blocking: true` on a 0.3 request: a2a-rs speaks A2A 1.0 only (DIVERGENCES.md), and Rust has no
    user builder

### `src/a2a/__tests__/compat.test.node.ts`

- Rust tests: `strands/src/a2a/server/tests.rs`, `strands/tests/a2a.rs`
- Ported / total: 4 / 8
- Gaps:
  - "answers a 1.0 SendMessage with a 1.0 task" is `send_message_returns_the_completed_task_and_stores_it`, "serves the
    1.0 card to a peer that asks for it" is `serve_binds_the_configured_port_and_advertises_it` (the Rust card lists
    only the 1.0 interface), "refuses a 1.0 request for a version the card does not list" is
    `refuses_a_request_for_a_version_the_card_does_not_list`, and "invokes a Strands server over 1.0" is
    `an_a2a_agent_invokes_and_streams_a_strands_server`.
  - Not ported: the A2A 0.3 cases ("answers a 0.3 message/send with a 0.3 task", "serves the 0.3 card to a peer that
    sends no version ..", "lists only its 0.3 interface when it speaks 0.3 only", and the `A2AAgent with a 0.3 peer`
    table): a2a-rs speaks A2A 1.0 only (DIVERGENCES.md).
  - `refuses_a_client_that_does_not_speak_a2a_1_0` checks a 0.3 request is refused instead

### `src/a2a/__tests__/express-server.v1.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps:
  - A2A 0.3 (3 cases) through the `@a2a-js/sdk` 1.x JSON-RPC handler and its 0.3 compat layer: a 0.3 `message/send`
    without `blocking` waits for the answer, one with `blocking: false` stays non-blocking, and a 0.3
    `tasks/resubscribe` on a task parked for input ends.
  - a2a-rs speaks A2A 1.0 only (DIVERGENCES.md); `refuses_a_client_that_does_not_speak_a2a_1_0` in
    `strands/src/a2a/server/tests.rs` checks Rust refuses a 0.3 request. On 1.0, a `SendMessage` without
    `returnImmediately` waits for the answer (`send_message_returns_the_completed_task_and_stores_it`); the parked-task
    resubscribe waits on the interrupt round trip ([#6559](https://github.com/strands-agents/harness-sdk/pull/6559))

### `src/a2a/__tests__/{a2a-agent.legacy-card.v1,a2a-agent.v0_3,executor.v0_3}.test.ts`, `v0-3.test-d.ts`, `src/vended-tools/a2a-client/__tests__/a2a-client.v0_3.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps:
  - A2A 0.3 (83 cases): the `@a2a-js/sdk` 0.3 runs of `A2AAgent`, the executor and the A2A client tool, the 0.3 shape
    type tests, and a 0.2.0 card from a released Strands server read as 0.3.
  - a2a-rs speaks A2A 1.0 only (DIVERGENCES.md); `fails_on_an_a2a_0_3_agent_card` and
    `fails_when_the_card_offers_no_a2a_1_0_interface` in `strands/src/a2a/a2a_agent/tests.rs` check Rust refuses such a
    card

### `src/multiagent/__tests__/{events,graph,graph.invocation-context,graph.invocation-state,graph.tracer,interrupts,nodes,plugins,snapshot,state,swarm,swarm.invocation-context,swarm.invocation-state,swarm.tracer}.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Graph and Swarm (290 cases) come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)). `spec.test.ts` and the
  `AgentToolStreamer` cases of `agent-tool-streamer.test.ts`, which the subagent tool and agent-as-tool share, are
  ported above

### `src/vended-tools/a2a-client/__tests__/a2a-client.v1.test.ts`

- Rust tests: `strands/src/vended_tools/a2a_client/tests.rs`
- Ported / total: 16 / 16
- Gaps: Against a scripted A2A 1.0 server on localhost; task states read as their 1.0 wire names
  (`TASK_STATE_FAILED`). The three `'message'` validation cases are one test. The "wraps ..
  errors with cause" cases check the message: a tool error keeps the text, not the cause. Rust adds input validation

### `src/vended-tools/graph/__tests__/graph.test.ts`, `src/vended-tools/swarm/__tests__/swarm.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: The graph and swarm tools come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope)),
  with their `graph strict schema` and `swarm strict schema` cases

### `src/decisions/__tests__/{decision-model,http-decision-model,llm-decision-model,sagemaker}.test.ts`, `{http-decision-model,llm-decision-model.tracing,system-one-decision-models}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Decision models (153 cases) come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `src/vended-interventions/steering/__tests__/{handler,llm,tool-ledger}.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Steering (17 cases) comes in a later v0.x release

### `src/vended-plugins/goal/__tests__/plugin.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: `GoalLoop` (40 cases) comes in a later v0.x release

### `test/integ/agent.test.ts`

- Rust tests: `strands/tests/live_bedrock.rs`, `live_anthropic.rs`, `live_openai.rs`, `live_bedrock_mantle.rs`
  (`#[ignore]`)
- Ported / total: 2 / 18
- Gaps:
  - Live-model suite over every provider.
  - Ported live: "handles tool invocation" (`live_agent_tool_round_trip` and its OpenAI and Mantle forms) and "handles
    tool use with thinking model" (`live_agent_thinking_with_tool_use`, Bedrock).
  - Structured output, reasoning and image input run live at the model level in the provider files.
  - Not ported live: metadata events through the stream, multi-turn history, the media, document, video and citation
    cases, `Message[]` input and built-in code execution; their request and response shapes are unit-tested per provider
    and the agent behaviour against `MockModel` in `agent.test.ts`

### `test/integ/agent-as-tool.test.ts`, `test/integ/agent.cancel.test.ts`, `test/integ/interrupt.test.ts`, `test/integ/session-manager.test.node.ts`, `test/integ/skills/agent-skills.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 22
- Gaps:
  - Live-model suites.
  - Covered against `MockModel` by `agent-as-tool.test.ts`, `agent.cancel.test.ts`, `agent.interrupt.test.ts`,
    `session-manager.test.ts` (plus the TS-written session tree in `tests/session_interop.rs`) and
    `agent-skills.test.node.ts`.
  - The S3 session cases come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/interventions.test.ts`

- Rust tests: `strands/tests/live_interventions.rs` (`#[ignore]`)
- Ported / total: 0 / 52
- Gaps: Live-model suite. Every handler behaviour it drives (deny, confirm, guide, transform, ordering, `onError`, async
  handlers, appState policies) is ported against `MockModel` in `interventions/registry.test.ts` and
  `tests/agent_interventions.rs`; the live file runs the HITL LLM classifier instead

### `test/integ/max-tokens.test.ts`

- Rust tests: none; a port goes in `strands/tests/live_bedrock.rs` (`#[ignore]`, `live_*`)
- Ported / total: 0 / 1
- Gaps:
  - Live-model suite (Bedrock).
  - The Rust agent does not yet add the recovered partial message to history when the model hits its token limit.
  - Not ported yet: "adds the recovered partial message to history so the agent can be invoked again"

### `test/integ/models/classifier-strategy.test.ts`

- Rust tests: `strands/tests/live_interventions.rs` (`live_classifier_strategy_routes_by_request_complexity`)
- Ported / total: 1 / 1

### `test/integ/models/per-call-content-cache.test.node.ts`

- Rust tests: none; a port goes in `strands/tests/live_bedrock.rs` and `strands/tests/live_bedrock_mantle.rs`
  (`#[ignore]`, `live_*`)
- Ported / total: 0 / 2
- Gaps:
  - Live-model suite: a GPT tool loop with per-call text from a `ContextInjector`, read through the cache.
  - `live_per_call_content_stays_out_of_the_cached_prefix` in `live_bedrock.rs` checks per-call content on Claude
    without an agent, so it does not count; GPT implicit caching on Converse is unit-tested
    (`reports_an_openai_gpt_or_xai_model_as_implicitly_cached_and_sends_no_cache_point`).
  - Not ported yet: "reads the cache on a later call through the Responses API on Bedrock Mantle", "reads the cache on a
    later call through Converse"

### `test/integ/cedar.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 3
- Gaps: Live-model suite; `cedar.test.node.ts` is ported in full against `MockModel`

### `test/integ/conversation-manager/{agentic-context,context-manager-message-reduction,context-manager-summarize-tool-calls,summarizing-conversation-manager}.test.ts`

- Rust tests: none
- Ported / total: 0 / 15
- Gaps: Live-model suites; covered against `MockModel` by `agentic-context.test.ts`, `context-manager.test.ts`, the
  strategy specs and `summarizing-conversation-manager.test.ts`. Live: `live_agent_sliding_window_conversation_manager`
  (Bedrock)

### `test/integ/conversation-manager/deferred-tool-loading.test.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Gaps: Live-model scenario per provider (Bedrock, Anthropic, OpenAI) loading a deferred tool and calling it; the agent
  loop it drives is unit-tested in `deferred_tool_loading/tests.rs`

### `test/integ/models/{context-windows,model-smoke}.test.ts`

- Rust tests: none
- Ported / total: 0 / 3
- Gaps: A sweep over every catalog model (cost and scope); the context-window table is unit-tested in
  `model-info-lookup.test.ts`

### `test/integ/models/model-switch-reasoning.test.ts`

- Rust tests: none; a port goes in `strands/tests/live_bedrock.rs` (`#[ignore]`, `live_*`)
- Ported / total: 0 / 4
- Gaps:
  - Live-model suite switching `agent.model` between providers mid-conversation.
  - The reasoning filtering it drives is unit-tested: `keeps_another_vendors_signed_reasoning_out_of_a_claude_request`
    and the provider-data cases in `strands/src/models/model_proxy/tests.rs`,
    `tags_signed_reasoning_only_from_a_claude_model_id` in `strands/src/models/bedrock/tests/stream.rs`, and
    `drops_reasoning_from_another_model_provider_or_without_provider_data` in
    `strands/src/models/openai/tests/responses.rs`.
  - The Gemini rows are out of scope
    ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers)).
  - Not ported yet: "carries Claude reasoning from $name", "keeps going from $name without sending a foreign
    signature", "never sends reasoning another vendor signed to Claude", "keeps OpenAI Responses reasoning through a
    round trip via Claude"

### `test/integ/mcp/{mcp,mcp-v2}.test.node.ts`

- Rust tests: `strands/tests/mcp.rs`
- Ported / total: 0 / 14
- Gaps:
  - Live-model suites over the TS test MCP servers.
  - The same client paths (filters and prefixes through an agent, a client shared by two agents, tool errors,
    elicitation, prompts and resources) run against the Rust `mcp_test_server` example without a model in `tests/mcp.rs`
    and `mcp/client.test.ts`.
  - "negotiates protocol revision 2026-07-28" and the 2.0 transports are the TS SDK's; `rmcp` negotiates its own
    revision

### `test/integ/mcp/{mcp-connect-abort,mcp-legacy-fallback,mcp-reconnect}.test.node.ts`

- Rust tests: `strands/tests/mcp.rs`
- Ported / total: 1 / 10
- Gaps:
  - Ported: "connects again after disconnect" (`reconnects_a_stdio_server_on_a_new_process`).
  - Not ported: "recovers with connect(true) once the server becomes available" (`supports_forced_reconnection` in
    `mcp/client.test.ts` covers `connect(true)` on a live transport), the aborted-creator case (no creator callback; a
    dropped connect future drops the transport), the five legacy-fallback cases (the TS SDK 2.0 protocol revisions and
    its version probe; `rmcp` negotiates its own revision and runs no probe), "autoReconnect backs off until a stopped
    server is back and resends the call" (the Rust test HTTP server keeps open connections alive after it stops
    accepting, so it cannot simulate a server going away), and the task rerun (MCP tasks come later,
    [RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/mcp/mcp-programmatic-tool-caller.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Rust vends the programmatic tool caller in `strands-harness`, not `strands`; see the
  `src/vended-tools/programmatic-tool-caller/**` section above

### `test/integ/mcp/{mcp-sep2663,mcp-tasks}.test.node.ts`, `mcp-tasks-stdio.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: MCP tasks (20 cases) come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/telemetry.test.node.ts`

- Rust tests: `strands/src/telemetry/tests/agent.rs` (the model-spans-only case)
- Ported / total: 1 / 37
- Gaps:
  - A local OpenTelemetry pipeline on `MockModel`: span hierarchy, attributes, stop reasons, errors, timing, events,
    usage and concurrent agents.
  - The same assertions run through the SDK's layer into an in-memory exporter in `agent.tracer.test.node.ts` and
    `tracer.test.node.ts` (ported above); a one-to-one port of this file is a follow-up.
  - "counts each model call once across the trace with gen_ai_usage_on_model_spans_only" is
    `counts_each_model_call_once_across_the_trace_with_gen_ai_usage_on_model_spans_only`

### `test/integ/tools/{bash,file-editor}.test.node.ts`, `test/integ/tools/{http-request,notebook}.test.ts`

- Rust tests: none
- Ported / total: 0 / 15
- Gaps: Live-model suites; the tools are ported in full against their sandboxes in the `bash`, `file-editor`,
  `http-request` and `notebook` specs

### `test/integ/tools/programmatic-tool-caller.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Rust vends the programmatic tool caller in `strands-harness`, not `strands`; see the
  `src/vended-tools/programmatic-tool-caller/**` section above

### `test/integ/{environment.test,environment.test.node}.ts`

- Rust tests: none
- Ported / total: 0 / 5
- Gaps: JavaScript runtime checks (modern syntax, async/await, Node detection) with no Rust counterpart

### `test/integ/environment.test.browser.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: browser-only

### `test/integ/a2a/a2a-agent.test.ts`, `express-server.test.node.ts`

- Rust tests: `strands/tests/live_a2a.rs` (`#[ignore]`)
- Ported / total: 6 / 7
- Gaps:
  - Live on Bedrock against a Rust `A2AServer` on localhost: invoke with the card's name and description
    (`live_a2a_agent_invokes_a_rust_server`, which also covers "serves agent card at well-known endpoint" and the
    `createMiddleware` invoke case, as the server is mounted with `router()`), stream
    (`live_a2a_agent_streams_a_rust_server`, covering both stream cases) and an image file part
    (`live_a2a_server_reads_an_image_sent_as_a_file_part`).
  - Not ported: "answers a 0.3 peer with a live model" (a2a-rs speaks A2A 1.0 only, DIVERGENCES.md).
  - Rust adds a server started with `serve()`, a raw A2A 1.0 `SendMessage` and the `a2a_client` tool driven by a
    Bedrock agent

### `test/integ/a2a/interrupt.test.node.ts`

- Rust tests: none
- Ported / total: 0 / 1
- Gaps: The interrupt round trip ([#6559](https://github.com/strands-agents/harness-sdk/pull/6559)) is not ported in
  this PR; Rust ports it on top of A2A 1.0 in a later PR

### `test/integ/multiagent/{graph,swarm}.test.ts`, `test/integ/multiagent/{interrupt-hook,interrupt-node,interrupt-session,session-manager}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Graph and Swarm come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/agent.checkpoint.test.node.ts`, `test/integ/goal/goal.test.node.ts`, `test/integ/vended-interventions/steering/steering.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Checkpointing comes later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope));
  `GoalLoop` and steering come in a later v0.x release

### `test/integ/decisions/decision-model.test.ts`, `test/integ/decisions/system-one-decision-models.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Decision models come later ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/memory/{bedrock-knowledge-base-memory-manager,bedrock-knowledge-base-store}.test.node.ts`, `test/integ/{qmd-search-strategy,s3-vector-search-strategy}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: The Bedrock knowledge base store, QMD and vector search come later
  ([RFC: v0.1 scope](../../team/designs/0022-rust-sdk.md#decision-v01-scope))

### `test/integ/sandbox/{docker,ssh}.test.node.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Docker and SSH sandboxes come later
  ([RFC: sandbox seam](../../team/designs/0022-rust-sdk.md#decision-sandbox-seam))

### `test/integ/models/google.test.ts`

- Rust tests: none
- Ported / total: out of scope
- Gaps: Google comes later ([RFC: v0.1 providers](../../team/designs/0022-rust-sdk.md#decision-v01-providers))

## Provider texts with no Rust path

These TS provider texts have no reachable Rust path, so no Rust test asserts them; the type system or a missing option rules the case out:

| TS source | Text | Why Rust cannot reach it |
|---|---|---|
| `src/models/bedrock.ts:1658` | `guardContent must have either text or image` | `GuardContentBlock` is an enum with a text and an image variant |
| `src/models/bedrock.ts:1720` | `Invalid media source` | `ImageSource`/`VideoSource` are closed enums; serde rejects other sources |
| `src/models/bedrock.ts:1763` | `Invalid document source` | `DocumentSource` is a closed enum |
| `src/models/bedrock.ts:2384` | `requestTimeout is ignored when clientConfig.requestHandler is a handler instance` | No handler instances; `request_timeout` always applies as the per-attempt timeout |
| `src/models/anthropic.ts:874` | `unknown cache strategy, prompt caching disabled` | `CacheStrategy` is a closed enum |
| `src/models/anthropic.ts:1165` | `Unsupported image format for Anthropic: ...` | `ImageFormat` holds only the formats the provider maps |
| `src/models/anthropic.ts:1192` | `Unsupported image source for Anthropic: ...` | `ImageSource` is a closed enum; S3 sources are skipped with the TS warning |
| `src/models/anthropic.ts:1220` | `cannot decode document bytes \| TextDecoder not available` | UTF-8 decoding is always available |
| `src/models/openai/model.ts:95` | `Unsupported OpenAI API: ...` | `OpenAIApi` is an enum checked at compile time |
| `src/models/openai/model.ts:114` | `'bedrockMantleConfig' cannot be combined with a pre-built 'client'.` | No `client` option |
| `src/models/openai/model.ts:181` | `'api' is construction-only and cannot be changed via updateConfig` | `api` is not an `OpenAIModelConfig` field |
| `src/models/openai/mantle.ts:188` | `bedrockMantleConfig requires the '@aws/bedrock-token-generator' package` | The token signer is compiled in with the `mantle` feature |
