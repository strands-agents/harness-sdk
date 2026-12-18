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
