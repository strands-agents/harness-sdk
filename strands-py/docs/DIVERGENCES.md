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

### `search_tools` keyword search and MCP server names

- Difference: `KeywordToolSearchStrategy` matches a query against a tool's name and description. strands-ts also
  matches an MCP tool's server name. Set `search_strategy` in `Offload.defer`'s config to search on more
- Reason: `MCPClient` does not keep the server name from the MCP handshake
  ([#6404](https://github.com/strands-agents/harness-sdk/pull/6404))
- Wire impact: None

### Token counts of deferred tools

- Difference: When the context manager counts a request that defers tools, `ModelProxy` passes the model's
  `count_tokens` each deferred tool as its stub or its name and description. strands-ts passes the deferred tools to the
  provider, so a native count (`AnthropicModel` with `use_native_token_count`) includes `defer_loading` and the
  provider's tool search, and `OpenAIModel` on Responses counts its stubs on a call that loads by name. A native
  Python count leaves the provider's own tool search blocks out of history and counts each tool they loaded once, as
  its full spec
- Reason: `Model.count_tokens` takes no deferred tools, and adding them changes every provider's signature
  ([#6404](https://github.com/strands-agents/harness-sdk/pull/6404))
- Wire impact: None

### Where deferral renders, and its search strategy

- Difference: `Offload.defer` renders the deferred tools in `InvokeModelStage`'s Wrap phase, where strands-ts renders
  them before every Wrap middleware, so a Wrap middleware registered ahead of it sees the call before rendering. Its
  `search_strategy.search` must be `async def`, where strands-ts awaits whatever `search` returns
- Reason: background tasks change the call's tool schemas in an Input handler that registers after the context
  manager, and the rendering must see the final tools; an `async` protocol keeps the contract typed
  ([#6404](https://github.com/strands-agents/harness-sdk/pull/6404))
- Wire impact: None

### A `"native"` `deferred_tool_loading` override on other providers

- Difference: On a provider without the deferral flag, a `model_info` override of `deferred_tool_loading="native"`
  makes `GeminiModel`, `OllamaModel`, `LlamaCppModel`, `LlamaAPIModel` and `WriterModel` raise `TypeError` on a
  loader's tool reference, where strands-ts leaves the reference out
- Reason: these providers already reject content they can't send; the override is a misconfiguration either way
  ([#5699](https://github.com/strands-agents/harness-sdk/pull/5699))
- Wire impact: None

## Interrupts

### Interrupt id format

- Difference: SDK-generated interrupt ids start with a `v1:` version prefix and use snake_case names, often with a
  uuid5 (for example `v1:before_tool_call:<toolUseId>:<uuid5>`). strands-ts and strands-rs use camelCase names and the
  raw interrupt name with no version prefix (`hook:beforeToolCall:<toolUseId>:<name>`). This includes the namespaces
  that sub-agent tools add to a child's interrupts on the parent: `v1:agent_as_tool`, `v1:subagent`, `v1:swarm` and
  `v1:graph` here; `agent_as_tool`, `subagent`, `swarm` and `graph` in strands-ts. The swarm and graph tools' child
  ids differ the same way (`v1:swarm:<toolUseId>` here, `swarm:<toolUseId>` in strands-ts)
- Reason: Each SDK shipped its own id scheme, and the ids are stored in sessions. Changing either side leaves
  interrupts saved by existing sessions unmatched on resume
  ([#5578](https://github.com/strands-agents/harness-sdk/issues/5578)). No way to get the strands-ts ids
- Wire impact: Interrupt ids in saved sessions and in `AgentResult.interrupts` differ, so a session saved at an
  interrupt by one SDK cannot be resumed by the other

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

## Multi-agent

### Graph `max_concurrency`

- Difference: The limit applies to how many nodes of one batch run at once; the next batch starts only after the whole
  batch finishes. strands-ts launches each node as soon as it is ready, up to `maxConcurrency`
- Reason: Python keeps its batch/OR-join scheduler ([#3156](https://github.com/strands-agents/harness-sdk/issues/3156),
  [#7287](https://github.com/strands-agents/harness-sdk/pull/7287))
- Wire impact: None
