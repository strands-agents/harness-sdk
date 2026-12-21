# Divergences from strands-ts

User-visible differences between the Python SDK and strands-ts that are kept on purpose. Each entry says, briefly, what
differs, why it is kept, how to get the strands-ts behavior if there is a way, and whether a cross-SDK wire or persisted
format changes. Link the PR or issue for history. A PR that removes one of these differences is a behavior change: say
so in the PR, and remove the entry in the same change.

Python-native differences that the porting rules call for are in [PORTING.md](./PORTING.md), not here.

## Snapshots

### `session` preset

- Difference: The preset leaves out `system_prompt`, so loading a `session` snapshot keeps the agent's current prompt.
  strands-ts and strands-rs include it. Pass `include=["system_prompt"]` to capture it
- Reason: Python has left it out since snapshots were added
  ([#1948](https://github.com/strands-agents/harness-sdk/pull/1948)). Adding it would replace or clear the prompt of
  agents that load a saved snapshot after upgrading ([#5808](https://github.com/strands-agents/harness-sdk/issues/5808))
- Wire impact: None

### Interrupt payload

- Difference: A snapshot taken between turns loads in any SDK, but one taken mid-interrupt does not cross into or out of
  Python. strands-ts and strands-rs carry a `source` on every interrupt, which `Interrupt` has no field for, and spell
  the pending tool execution `pendingToolExecution` where Python writes `pending_tool_execution`, so each side drops the
  other's in-flight execution. Resume in the SDK that captured the interrupt
- Reason: Reading the other SDKs' envelope and `data` keys made a between-turns snapshot portable
  ([#6804](https://github.com/strands-agents/harness-sdk/issues/6804)). Carrying an in-flight interrupt needs a `source`
  field on `Interrupt` and a translation of the nested pending-execution payload — an API change, not a key rename
- Wire impact: None

### `conversation_manager_state`

- Difference: Python captures the conversation manager's state; strands-ts and strands-rs have no equivalent field, so
  it is missing from the snapshots they write and a manager loading one keeps the state it already has. A
  `SummarizingConversationManager` therefore loses its `summary_message`
- Reason: The field is Python-only. Loading a foreign snapshot leaves the manager unchanged rather than resetting it,
  which is the same thing `load_snapshot` does for any field a snapshot omits
- Wire impact: None

### `multiAgent` scope

- Difference: Only the `agent` scope is portable across SDKs. A Graph or Swarm snapshot stays in the SDK that wrote it:
  Python serializes `completed_nodes`, `next_nodes_to_execute` and `execution_order`, where strands-ts and strands-rs
  serialize `steps`, `results` and per-node state. Loading a foreign one fails on the orchestrator id, which is spelled
  `orchestrator_id` here and `orchestratorId` there
- Reason: The two `state` payloads are different shapes, not different spellings, so the id is deliberately left out of
  the keys `Snapshot.from_dict` reads ([#6804](https://github.com/strands-agents/harness-sdk/issues/6804)) — reading
  it would carry a snapshot past the id check into a payload `deserialize_state` cannot restore, and a Graph would
  silently re-run from the start
- Wire impact: None

### Default scope folder

- Difference: An agent that sets no id gets the id `default` here and `agent` in strands-ts and strands-rs, so one
  session id addresses `scopes/agent/default/` in Python and `scopes/agent/agent/` there. All three also read the other
  default's folder and keep writing to whichever one they restored from, so a session started in any SDK resumes in the
  others; which folder a new session creates still depends on the SDK that created it. An explicit agent id is never
  substituted
- Reason: Changing either default would orphan every session already written under the old folder. Reading both and
  adopting the folder found makes a session portable without a migration
  ([#6809](https://github.com/strands-agents/harness-sdk/issues/6809))
- Wire impact: Persisted path: a session's scope folder is `default` or `agent` depending on which SDK created it

### Per-message tracking id

- Difference: Each message carries `tracking_id`; strands-ts and strands-rs spell it `trackingId` and neither side reads
  the other's, so a message restored across SDKs is given a fresh id and the archived blocks keyed to its old one no
  longer resolve. An agent using `context_manager` offload should stay in the SDK that started the session
- Reason: Unlike the envelope and `data` keys, a tracking id is referenced from other persisted records —
  `_context_manager/archive.py` keys stored blocks by it — so aliasing the key alone would leave those references
  pointing at ids no message holds ([#6809](https://github.com/strands-agents/harness-sdk/issues/6809))
- Wire impact: Persisted per-message `tracking_id` against `trackingId`

### `system_prompt` shape

- Difference: A captured `system_prompt` is always the content-block form (`[{"text": ...}]`), even for an agent given a
  plain string, because Python snapshots `system_prompt_content`. strands-ts and strands-rs write the string they were
  given
- Reason: All three load either shape, so the prompt itself survives in both directions; only the written form differs
- Wire impact: Persisted `system_prompt` is an array here and a string there

## Conversation managers

### `SlidingWindowConversationManager` truncation

- Difference: Truncated tool-result text uses a `... [truncated: N chars removed] ...` marker, and only images get a
  placeholder (`[image: png, N bytes]`). strands-ts uses `<truncated chars="N"/>` and typed placeholders for images,
  videos, documents and large JSON
- Reason: The class is deprecated for removal in v2.0.0
  ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)), and Python tool results cannot hold video
  ([#3157](https://github.com/strands-agents/harness-sdk/issues/3157)). Use `context_manager` instead
- Wire impact: None: model-facing text

### `SlidingWindowConversationManager` `per_turn`

- Difference: `per_turn` applies the window before every model call or every Nth one, and saves its call count in the
  session. strands-ts has no such option
- Reason:
  - The class is deprecated for removal in v2.0.0 ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)),
    and strands-ts conversation managers have no saved state for the count
    ([#3167](https://github.com/strands-agents/harness-sdk/issues/3167)).
  - `context_manager` checks its strategies before every model call in both SDKs
- Wire impact: Python-only `model_call_count` in the conversation manager's session state

### `SummarizingConversationManager` `summarization_agent`

- Difference: A full `Agent` can write the summary. The strands-ts `SummarizingConversationManager` takes only a `model`
- Reason:
  - The class is deprecated for removal in v2.0.0 ([#6847](https://github.com/strands-agents/harness-sdk/pull/6847)),
    and the port needs a new public `LocalAgent` invoke contract
    ([#3164](https://github.com/strands-agents/harness-sdk/issues/3164)).
  - To summarize with a different model in both SDKs, pass `model` to the context manager's `Offload.summarize`, which
    defaults to the agent's model
- Wire impact: None

## Decision models

### `HttpDecisionModel` `auth` and `AWSSigV4Auth`

- Difference: `auth` takes only an `httpx.Auth`, custom or pre-built (including multi-step flows such as
  `httpx.DigestAuth`), and SigV4 is the `AWSSigV4Auth` class, an `httpx.Auth` that an httpx client calling a standard
  SigV4 service can use too. Without `auth`, the `http_client`'s own `auth` runs. The model checks the endpoint at
  construction but not the requests an auth flow sends, so a flow may send to plain http or set a header value that
  httpx then quotes in its error. strands-ts takes a function over a `Request`, named `HttpDecisionModelAuth`, checks
  the request it returns, and has a `sigV4Auth` function
- Reason: `httpx.Auth` is how httpx clients authenticate, so a custom scheme is a small subclass and a pre-built one,
  or SigV4 for another httpx client, needs no adapter. The caller writes or picks the auth, so the model leaves what
  it sends to it ([#7313](https://github.com/strands-agents/harness-sdk/pull/7313))
- Wire impact: None

## Errors

### No `ModelError` base class

- Difference: strands-ts has a `ModelError` base that every provider-related error inherits from, so `except ModelError`
  catches every provider-side failure uniformly. Python has no such base — vendor exceptions (`httpx.HTTPStatusError`,
  `botocore.ClientError`, provider-SDK errors) propagate as-is, and the SDK's own typed exceptions
  (`ContextWindowOverflowException`, `ModelThrottledException`, `ModelNetworkException`,
  `DecisionProviderResponseException`) are siblings with no shared parent. For the HTTP decision providers (TypeSafe,
  Decisions API, `HttpDecisionModel`), catch every failure in one clause with `except (DecisionProviderResponseException,
  ModelThrottledException, ContextWindowOverflowException, httpx.HTTPError)`; `SageMakerDecisionModel` additionally
  propagates `botocore.exceptions.ClientError` and `BotoCoreError` (see its error table)
- Reason: Python chose to let vendor exceptions propagate from day one; retro-fitting a base would either reparent live
  classes (breaking existing `isinstance`/`except` ladders) or apply only to new throws. Belongs in a v2 design, not a
  drive-by. Added in [#7229](https://github.com/strands-agents/harness-sdk/pull/7229)
- Wire impact: None

## Tools

### `load_tools_from_directory`

- Difference: `Agent(load_tools_from_directory=True)` loads every `./tools/*.py` at startup and reloads a file when it
  changes. strands-ts has no such option: the application imports its tools
- Reason:
  - We'd rather this be a plugin or a separate tool than part of the core agent, and few users use it
    ([usage](https://github.com/strands-agents/harness-sdk/issues/3163#issuecomment-7783009298)).
  - If a plugin can't do it today, the plugin interface should fill that gap
    ([#3163](https://github.com/strands-agents/harness-sdk/issues/3163#issuecomment-7783032737))
- Wire impact: None

## MCP

### Tool-list refresh during a direct tool call

- Difference: `agent.tool.X()` holds MCP tool-list refreshes until it returns, so `agent.tool_names` read during the
  call (from the tool or another thread) shows the list the call started with. The refresh applies when the call ends
  if the agent is idle; if an invocation is running, at its next model call after the direct call returns, or when the
  invocation ends. strands-ts applies a refresh at once while idle, including during a direct tool call
- Reason: Python resolves the tool name and the executor then looks the tool up again, so a refresh between the two
  could make the call fail with an unknown tool ([#7146](https://github.com/strands-agents/harness-sdk/pull/7146)).
  strands-ts resolves the tool object once. No way to get the strands-ts behavior
- Wire impact: None

## A2A

### Interrupt reason in the `input-required` text

- Difference: The text part of an `input-required` message writes each reason with `str()` (`- approve: Need approval`)
  and leaves out any falsy reason. strands-ts writes it with `JSON.stringify` (`- approve: "Need approval"`) and leaves
  out only a `null` reason. Read the `interrupts` data part to get the same value from both servers
- Reason: `JSON.stringify` is the usual way the strands-ts SDK turns a value into text. The strands-ts reason is a JSON
  value, not `Any`, so the text has to show which JSON type it is, such as `"5"` for a string and `5` for a number
  ([#6559](https://github.com/strands-agents/harness-sdk/pull/6559),
  [#7083](https://github.com/strands-agents/harness-sdk/issues/7083))
- Wire impact: The A2A text part differs. The `interrupts` data part is the same
