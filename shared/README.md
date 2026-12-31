# Shared

What the SDKs and the harness must agree on: data, constants and lists that exist in Python and TypeScript alike.
Anything in this folder has a copy or loader in each SDK and a parity test that fails when a copy drifts.

## `model-info.json`

What the SDKs know about models: context windows, output ceilings, which models take cache points, which models Strands
forces to call the structured output tool, which have native structured output, which accept temporary messages, which
can defer tool schemas, which take tools on the OpenAI Chat Completions API, which need the system prompt sent as a
message, which cannot call tools on their provider, which media types each model takes, and the id rules that map a
provider's model id to the entry that describes it. Each entry is a `ModelInfo`, the same type the SDK exposes, plus the
few fields that type does not carry (`capabilities.defaultEffort` for the harness, `capabilities.chatCompletionsTools`
for the OpenAI Chat Completions provider, `capabilities.systemPromptPlacement` for the OpenAI Responses provider, and
`capabilities.toolUse`, which no consumer reads yet); every field is optional, and a field left out is unknown. An
entry still states every value its family has (see `families`); a family fills in only for a model with no entry.

Edit the file; each SDK copies it into its own package when it installs and builds, and does not commit the copy:

- `strands-ts`: the `prepare` (any `npm ci` / `npm install`) and `prebuild` scripts `cp` it to
  `strands-ts/src/models/model-info.json` (git-ignored). Run `npm run prepare -w strands-ts` after editing to refresh
  it. `model-info.test.node.ts` asserts the copy equals this file.
- `strands-py`: the `hatch_build.py` build hook copies it to `strands-py/src/strands/models/model_info.json`
  (git-ignored). `test__model_info.py` asserts the copy equals this file.
- `harness-ts`: `prepare` / `prebuild` copy it to `harness-ts/src/model-info.json` (git-ignored);
  `test/model-info.test.ts` asserts the copy equals this file.
- `harness-py`: `hatch_build.py` copies it to `harness-py/src/strands_harness/model_info.json` (git-ignored);
  `tests/test__model_info.py` asserts the copy equals this file.

Each consumer reads only the fields it uses and skips the rest, so a field one consumer needs (the harness's
`capabilities.defaultEffort`) needs no change in the others.

### Format

Keys and multi-word values are camelCase, matching the TypeScript `ModelInfo` type (`cachePoints`); the Python loader
re-cases both on read (`cache_points`). There is no version field: the shape is the SDK's `ModelInfo` type, each SDK's
tests validate every entry strictly against it and those few extra fields, and a shape change updates the loaders in the
same PR. `capabilities.stateful` is owned by the provider and is not read from this file.
`capabilities.temporaryMessages` says which models accept temporary messages and use their text; only a provider that
can send them acts on it. Claude Haiku 5.5 accepts them but rarely uses the text, and Claude Fable 5.1 often ignores it,
so both are `false`. `capabilities.forcedToolChoice` is also `false` for Claude Haiku 5.5, although the model accepts a
forced tool choice: a forced call skips thinking, so its structured output uses native output instead. That makes the
entry a choice, not a fact about the model; #6236 has the measurements and what would let it go back to `true`.
`capabilities.deferredToolLoading` is `native` where the model vendor's own API defers tool schemas, which only a
provider that sends the deferral flag acts on (for OpenAI models, the Responses API's tool search, which the SDKs'
OpenAI provider uses only on `api.openai.com`, where it was measured; GPT-5.4 nano rejects it), and `unsupported` for a
model that can't take a deferred tool as a stub
(name and description with an open schema), such as one that constrains its tool calls to the stub's schema and sends
`{}`; every other model gets stubs. Mark a model `unsupported` after a live run shows stubs fail where full specs work.
A model that can't be run is marked with its family when other models in the family failed that way.
`capabilities.chatCompletionsTools` records a model OpenAI's Chat Completions API limits tools for: `reasoningOff` when
it accepts them only with `reasoning_effort: "none"`, `unsupported` when it accepts none. It is not part of `ModelInfo`;
the SDKs' OpenAI Chat Completions provider reads it, and acts on it only for `api.openai.com` and Bedrock Mantle, where
it was measured. `capabilities.systemPromptPlacement` is `message` for a model whose system prompt goes at the start of
the messages rather than in the provider's system prompt field, and is left out otherwise. The `gpt-6*` family has it:
GPT-6.2 and later append the `instructions` field of OpenAI's Responses API after `input`, past every cache breakpoint,
so it is billed uncached on every request (per OpenAI's prompt caching guide), and the earlier GPT-6 models cache a
developer message too. It is not part of `ModelInfo`; only the SDKs' OpenAI Responses provider reads it, and sends the
system prompt as a leading developer message. `capabilities.toolUse` is `false` for a model measured as unable to call
tools on Bedrock (Converse, ConverseStream, InvokeModel), and is left out otherwise. Only `mistral.magistral-small-2509`
has it: Bedrock accepts the tools but returns the model's tool call as text (`[TOOL_CALLS]echo{"value": "pineapple"}`),
so no tool runs and structured output through a tool fails;
[#6241](https://github.com/strands-agents/harness-sdk/issues/6241#issuecomment-6969381418) has the measurements. It is
not part of `ModelInfo` and the SDKs do not act on it. TODO: measure again and remove it once Bedrock returns the call
as a tool use. `capabilities.acceptedMimeTypes` lists the MIME types the model takes in the media blocks of a user
message: `image/png`, or `video/*` for every type of a kind. A model without the field takes every type, as before the
field existed; `[]` means text only. A type is listed only when a current vendor page names the model (or a family that
names it), except Claude's documents, which use Bedrock Converse's document types; audio is only ever `audio/*` or
absent. A kind the docs leave unknown, or source only weakly, gets its wildcard (`image/*`, `video/*`, `audio/*`, and
`application/*` plus `text/*` for documents), so the list only ever narrows what was verified. Entries with nothing
verified leave the field out. Each list is the model's widest documented route; a provider that sends fewer narrows it
in its `modelInfo` getter, as `AnthropicModel` does: it keeps only the image, PDF and plain-text types its formatter
sends, dropping the Office types (`doc`, `docx`, `xls`, `xlsx`) that Bedrock Converse takes and the Anthropic API does
not. A provider that reaches the model through a gateway (`OpenAIModel`, `VercelModel` or `LiteLLMModel` serving Claude)
does not narrow, because what the gateway takes is not documented, so it can report types the backend rejects. Tool
results can take fewer types than user messages. Each SDK's `ModelProxy` sends a text such as
`[image omitted: this model can't read image/gif]` in place of each media block, in a message of any role or a tool
result, whose type the resolved `modelInfo` leaves out. Through a gateway that means a type the gateway would convert,
such as a JSON document `AnthropicModel` sends as text, gets the placeholder too.

- `defaults`: what the SDK assumes when a model's entry does not say, today `limits.contextWindow`. Defaults are the
  SDK's policy, not a fact about any model, so they live apart from `models`.
- `families`: entries keyed by a glob pattern, where `*` matches any run of characters (no other wildcard; not a regex),
  such as `gpt-6*`. A pattern applies when it matches the whole of any id the lookup below tries. A family is a stopgap
  for a model released before it gets an entry: without one the SDK assumes a 200,000-token window, which costs the
  harness badly on today's 1M-token models. So there is one family per product line and major version (`gpt-6*`,
  `claude-opus-5*`, `gemini-3*`, `grok-4*`, `nova-2*`, ...), and it holds only what every current member shares: the
  smallest limit any member has, so a new member is underestimated rather than overflowed, and the prompt caching, tool
  deferral and media types they all state (`gpt-6*` also carries the measured placement and effort below). Flags where a
  wrong guess breaks a request (forced tool choice, native structured output, server-side summary, temporary messages)
  stay on the models. A pattern can match more than the line it is for (`gpt-6*` also matches a `gpt-60`); give such a
  model its own entry. A new major version needs its own family, since more changes between majors. Families are not a
  way to share values between entries: every entry states all of its own values, even ones its family also has, and a
  test in each SDK checks that a listed model resolves to exactly its own entry. The `gpt-6*` values were measured on
  api.openai.com in 2026-12 on every GPT-6 id except the gated `gpt-6-cyber`, which states them unmeasured since it uses
  the same API shape: cache hits with the system prompt as a developer message, and `low` effort accepted.
- `models`: one entry per model, keyed by the shortest id that names it (`claude-opus-5-5`, `gpt-5.4`,
  `amazon.nova-pro-v1:0`). A lookup tries the id as given, then without a trailing Bedrock version suffix (`-v1:0`),
  then without a trailing date (`-20260401`, `@20251001`, `-2026-03-05`), then with leading `provider/` segments removed
  one at a time, then with leading dot-separated segments removed one at a time. So
  `us.anthropic.claude-opus-5-5-20260401-v1:0`, an ARN, `anthropic/claude-opus-5-5` and `claude-opus-5-5` all resolve to
  the one `claude-opus-5-5` entry. Add a separate entry only when the same model differs between providers
  (`openai.gpt-6.1-sol` on Bedrock). Fields: `limits.contextWindow` and `limits.maxOutputTokens` in tokens;
  `capabilities` as in `ModelInfo`. Every family and entry that matches is merged field by field, the more specific
  winning; a list such as `acceptedMimeTypes` is replaced, not joined. The merge only changes the result for a model
  with no entry of its own; a provider's entry such as `openai.gpt-6.1-sol` states every value itself rather than
  relying on `gpt-6.1-sol`. The order, broadest first: families by their number of literal (non-`*`) characters, then
  entries from the last id tried to the first, so `openai.gpt-6.1-sol` wins over `gpt-6.1-sol`, which wins over
  `gpt-6*`. Families with as many literal characters keep their order in the file. A model nothing matches is unknown:
  the SDK uses its defaults for it, so a new id needs an entry or a family.
- `capabilities.defaultEffort`: the effort the vendor's own agent harness runs the model at by default (Claude Code,
  Codex, Gemini CLI), in the vendor's level names; the vendor's documented API default when it has no harness or the
  harness does not cover the model. Leave it out when neither is documented. Sources as of 2026-11:
  [Claude Code model config](https://code.claude.com/docs/en/model-config) (`high`, except `medium` for the 5.5 models
  and, as of 2026-12, the 5.6 models, and `xhigh` for Opus 4.7), Codex's bundled
  `codex-rs/models-manager/models.json` (`default_reasoning_level`), and
  Gemini CLI's `packages/core/src/config/defaultModelConfigs.ts` (`thinkingLevel: HIGH` for the Gemini 3.x models it
  lists). It is for the harness, which reads its own copy of this file to resolve `effort="auto"` (#4683); the SDKs skip
  it. Values are the harness effort levels: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. A family may instead set
  a conservative level every member is known to accept: `gpt-6*` sets `low`, which every measured GPT-6 model accepts,
  and the entries for the models Codex runs at `medium` (`gpt-6-sol`, `gpt-6-luna`) override it.
