Context management for strategy-driven context reduction.

The :class:`ContextManager` is a first-class agent component that reduces context through an ordered pipeline of strategies, built with the :class:`Offload` builders. Pass a manager, a config dict, or a preset name to the Agent’s `context_manager` parameter; the Agent registers it, and it owns overflow recovery and proactive compression.

**Example**:

```python
from strands import Agent
from strands.context_manager import ContextManager, Offload

strategy = Offload.truncate("tool_results").when(block_threshold=1500)
agent = Agent(context_manager=ContextManager(strategies=[strategy]))
```

## TruncateConfig

```python
class TruncateConfig(TypedDict)
```

Defined in: [src/strands/\_context\_manager/methods/truncate.py:27](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/methods/truncate.py#L27)

Configuration for the truncate method.

**Attributes**:

-   `preview_tokens` - Tokens of preview to keep, or, for `Offload.truncate("*")`, of whole messages kept at the head and the tail. Defaults to 1,000. Content that already fits is left unchanged.
-   `preview` - Which portion to keep. Defaults to `"head_tail"`; for `Offload.truncate("*")`, `"head"` keeps the oldest messages and `"tail"` the newest.

## ContextState

```python
@dataclass
class ContextState()
```

Defined in: [src/strands/\_context\_manager/types.py:35](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L35)

State passed to strategies during apply().

**Attributes**:

-   `messages` - The agent’s current message list (mutable in place).
-   `agent` - The agent instance.
-   `utilization` - Current context utilization ratio (0-1+). Above 1.0 means overflow.
-   `overflow` - Set when running in response to a ContextWindowOverflowException. Strategies should bypass utilization gates when True.
-   `archive` - L1 archive for persisting offloaded content. Present when storage is configured.
-   `invocation_context` - The request this reduction runs for, if any; a nested call that joins it adds to the request’s usage, but the request’s limits don’t apply.

#### stash

```python
@property
@deprecated(
    "ContextState.stash is deprecated and will be removed in v1.68.0. Use ContextState.archive instead."
)
def stash() -> Archive | None
```

Defined in: [src/strands/\_context\_manager/types.py:58](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L58)

Deprecated name for :attr:`archive`. Removed in v1.68.0.

#### stash

```python
@stash.setter
@deprecated(
    "ContextState.stash is deprecated and will be removed in v1.68.0. Use ContextState.archive instead."
)
def stash(archive: Archive | None) -> None
```

Defined in: [src/strands/\_context\_manager/types.py:64](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L64)

Deprecated name for :attr:`archive`. Removed in v1.68.0.

## ContextStrategy

```python
@runtime_checkable
class ContextStrategy(Protocol)
```

Defined in: [src/strands/\_context\_manager/types.py:70](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L70)

A context reduction strategy.

Strategies are applied in order during the pipeline. Each decides whether to act based on the current context state.

#### name

```python
@property
def name() -> str
```

Defined in: [src/strands/\_context\_manager/types.py:78](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L78)

Stable identifier for logging and observability.

#### apply

```python
async def apply(context: ContextState) -> bool
```

Defined in: [src/strands/\_context\_manager/types.py:82](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L82)

Attempt to reduce context. Returns True if it made changes.

## ArchiveConfig

```python
class ArchiveConfig(TypedDict)
```

Defined in: [src/strands/\_context\_manager/types.py:87](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L87)

Configuration for the L1 archive.

Each agent archives under `context/<session_id>/scopes/agent/<agent_id>/`. The prefix is dropped only when a namespaced view is passed as this config’s `storage`; that view becomes the exact archive root, so agents given the same view share one archive. Deleting a session leaves a shared archive in place.

**Attributes**:

-   `storage` - Storage backend. Defaults to InMemoryStorage when omitted.
-   `retrieval_tool` - Whether to register the retrieve\_context tool. Defaults to True.

**Example**:

```python
storage = S3Storage(bucket="my-bucket")

# Namespaced view passed to the archive: archives at "team/" (prefix dropped, shared).
ContextManager(archive=\{"storage": storage.namespace("team")})

# Plain storage passed to the archive:
# archives at "context/<session_id>/scopes/agent/<agent_id>/".
ContextManager(archive=\{"storage": storage})

# Namespaced view passed as agent-level storage: prefix still applies, under the view:
# archives at "team/context/<session_id>/scopes/agent/<agent_id>/".
Agent(storage=storage.namespace("team"), context_manager=ContextManager())
```

## ContextManagerConfig

```python
class ContextManagerConfig(TypedDict)
```

Defined in: [src/strands/\_context\_manager/types.py:120](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/types.py#L120)

Full configuration for a ContextManager instance.

**Attributes**:

-   `strategies` - Strategies for context reduction, applied as an ordered pipeline.
-   `archive` - L1 archive configuration. Omit or True for defaults; False to disable.
-   `stash` - Deprecated name for `archive`, honored when `archive` is omitted. Removed in v1.68.0.

## ContextManager

```python
class ContextManager(Plugin)
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:81](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L81)

Manages context reduction for an agent’s conversation.

On context overflow, runs the strategy pipeline (offload, summarize, emergency truncate). The emergency truncation is always appended as the final strategy — it fires only if the window is still overflowing after the user strategies have run.

Configured through the Agent’s `context_manager` parameter — pass a preset string (`'auto'`, or the experimental `'agentic'`) or a :class:`ContextManagerConfig`; the Agent constructs and registers the manager. When present, it owns overflow recovery and proactive compression — no separate ConversationManager is needed.

#### name

```python
@property
def name() -> str
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:95](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L95)

Plugin name.

#### \_\_init\_\_

```python
def __init__(*,
             strategies: list[ContextStrategy | str] | None = None,
             archive: ArchiveConfig | bool | None = None,
             stash: ArchiveConfig | bool | None = None) -> None
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:99](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L99)

Initialize with an optional ordered list of strategies (defaults provided).

**Arguments**:

-   `strategies` - Ordered pipeline of context reduction strategies. Accepts concrete strategies and/or preset name strings.
-   `archive` - L1 archive configuration. Omit or True for defaults (InMemoryStorage); False to disable; dict for custom storage/options.
-   `stash` - Deprecated name for `archive`, honored when `archive` is omitted. Removed in v1.68.0.

#### archive

```python
@property
def archive() -> Archive | None
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:149](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L149)

The L1 archive instance, if archive is enabled and the agent has been initialized.

Each agent initialized with this manager gets its own archive; this returns the most recently initialized agent’s.

#### archive\_is\_durable

```python
@property
def archive_is_durable() -> bool
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:159](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L159)

Whether the archive is backed by durable storage that survives process restarts.

When True, archive data does not need to be embedded in session snapshots.

#### from\_strategy

```python
@staticmethod
def from_strategy(
    strategy: ContextManagerStrategy | ContextManagerConfig | ContextManager
    | Literal[False] | None
) -> ContextManager | None
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:237](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L237)

Resolve a `context_manager` parameter value into a ContextManager instance.

**Arguments**:

-   `strategy` - A preset string, config dict, ContextManager instance, False, or None.

**Returns**:

A ContextManager for preset strings and configs; the instance itself if already a ContextManager; None for False/None.

**Raises**:

-   `ValueError` - If strategy is an unknown string.

#### resolve\_conversation\_manager

```python
@staticmethod
def resolve_conversation_manager(
        context_manager: ContextManagerStrategy | ContextManagerConfig
    | ContextManager | Literal[False] | None,
        conversation_manager: ConversationManager | None
) -> ConversationManager
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:291](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L291)

Resolve the conversation manager given the context\_manager facade value.

When context\_manager is None, falls back to the default SlidingWindowConversationManager. When context\_manager is set, the ContextManager owns all context reduction and the conversation manager is set to a no-op internally.

A user-provided conversation manager is deprecated, so this is where the notice is raised: the parameter is the only place an explicit manager can be told apart from the internal default.

**Arguments**:

-   `context_manager` - The facade value.
-   `conversation_manager` - User-provided conversation manager.

**Returns**:

The resolved conversation manager.

#### init\_agent

```python
def init_agent(agent: Agent) -> None
```

Defined in: [src/strands/\_context\_manager/context\_manager.py:334](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py#L334)

Register strategy hooks for proactive compression and overflow recovery.

## Offload

Defined in: [src/strands/\_context\_manager/strategies/offload/**init**.py:26](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/__init__.py#L26)

Offload strategies — reduce content in the context window.

Target `"*"` acts on whole messages; any other target acts on each block. `block_threshold` measures whichever the target acts on, and `context_utilization` only gates when the strategy fires. Targets `"*"` and `"media"` need conditions from `.when()`; any other target without them acts on each matching block as it arrives, before the model reads it.

**Example**:

```python
# Per-block, eager: truncate each tool result over 1500 tokens to a 750-token preview
Offload.truncate("tool_results", \{"preview_tokens": 750}).when(block_threshold=1500)
# Per-block, eager: truncate specific tools' results over 5% of the context window
Offload.truncate(["tool::bash", "tool::read_file"]).when(block_threshold="5%")
# Messages: summarize the oldest messages at 70% context utilization, keeping the newest 4
Offload.summarize("*").when(context_utilization="70%", preserve_recent=4)
# Per-block, eager: with no conditions, drop each failed tool result as it arrives. Warns on init, since a
# strategy without conditions acts on content the model has not read yet
Offload.drop("tool_result_errors")
# Per-block, gated: at 80% context utilization, drop tool results outside the newest 5 messages that hold one
Offload.drop("tool_results").when(context_utilization="80%", preserve_recent=5)
# Per-block, gated: at 80% context utilization, drop media outside the newest message that holds any
Offload.drop("media").when(context_utilization="80%", preserve_recent=1)
# Messages: once the window is full, drop the oldest messages, keeping the newest 70%
Offload.drop("*").when(context_utilization="100%", preserve_recent="70%")
# Messages: at 90% context utilization, summarize messages over 2000 tokens, keeping the newest 4
Offload.summarize("*").when(context_utilization="90%", block_threshold=2000, preserve_recent=4)
```

#### drop

```python
def drop(target: OffloadTarget) -> OffloadStrategy
```

Defined in: [src/strands/\_context\_manager/strategies/offload/**init**.py:56](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/__init__.py#L56)

Drop matching content from the context window entirely.

**Arguments**:

-   `target` - Content to drop.

**Returns**:

The strategy. Without `.when()` conditions, it drops each matching block on arrival.

#### truncate

```python
def truncate(target: OffloadTarget,
             config: TruncateConfig | None = None) -> OffloadStrategy
```

Defined in: [src/strands/\_context\_manager/strategies/offload/**init**.py:67](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/__init__.py#L67)

Replace oversized content with a preview.

**Arguments**:

-   `target` - Content to truncate.
-   `config` - Preview budget and which portion of the content to keep.

**Returns**:

The strategy. Without `.when()` conditions, it truncates each matching block on arrival.

#### summarize

```python
def summarize(target: OffloadTarget,
              config: SummarizeConfig | None = None) -> OffloadStrategy
```

Defined in: [src/strands/\_context\_manager/strategies/offload/**init**.py:79](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/__init__.py#L79)

Replace content with a summary the model writes.

**Arguments**:

-   `target` - Content to summarize.
-   `config` - The model that summarizes, and the instructions it is given.

**Returns**:

The strategy. Without `.when()` conditions, it summarizes each matching block on arrival.

## SummarizeConfig

```python
class SummarizeConfig(TypedDict)
```

Defined in: [src/strands/\_context\_manager/strategies/offload/summarize.py:63](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/summarize.py#L63)

Configuration for the summarize strategy.

**Attributes**:

-   `model` - Model used for summarization. Resolution order: this `model` > `agent.model`.
-   `system_prompt` - Summarization instructions closing each summary request, replacing the default ones.

#### OffloadTarget

What a strategy acts on.

-   `"*"` — whole messages
-   `"tool_results"` / `"tool_result_errors"` — successful / failed tool result blocks
-   `"assistant_text"` / `"user_text"` — text blocks in assistant / user messages, never tool results
-   `"media"` — image, document, video, and audio blocks outside tool results
-   `list[str]` — tool results from these tools (`["bash"]` or `["tool::bash"]`), with `!` to exclude one; a list of only exclusions acts on every other tool

## OffloadStrategy

```python
@runtime_checkable
class OffloadStrategy(ContextStrategy, Protocol)
```

Defined in: [src/strands/\_context\_manager/strategies/offload/base.py:38](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/base.py#L38)

Strategy returned by `Offload.drop`, `Offload.truncate`, and `Offload.summarize`.

Without conditions it acts on each matching block as it arrives, including the one the model answers next; targets `"*"` and `"media"` need conditions from :meth:`when`. A strategy keeps per-agent state, so give each agent its own.

#### when

```python
def when(*,
         context_utilization: int | float | str | None = None,
         block_threshold: int | str | None = None,
         preserve_recent: int | str | None = None) -> OffloadStrategy
```

Defined in: [src/strands/\_context\_manager/strategies/offload/base.py:46](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/base.py#L46)

Return a copy of this strategy with these conditions in place of its current ones.

## OffloadConditions

```python
class OffloadConditions(TypedDict)
```

Defined in: [src/strands/\_context\_manager/strategies/offload/conditions.py:23](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/conditions.py#L23)

Conditions that determine when and how an offload strategy fires.

Target `"*"` acts on whole messages, so `block_threshold` measures each message; any other target acts on each block. With no `context_utilization`, the strategy runs before every model call, or on each message as it arrives when the target isn’t `"*"` and `preserve_recent` is unset or 0.

**Attributes**:

-   `context_utilization` - Context usage at or above which the strategy fires: `0.8` or `"80%"` of the context window, or a whole number of 1,000 or more input tokens, at most the model’s context window.
-   `block_threshold` - Size above which a message (target `"*"`) or block is offloaded: a whole number of tokens above 0, or `"5%"` of the context window. Unset, there is no size check. Media the token count measures as 0 always passes, except in a strategy acting on arrival, which leaves it alone.
-   `preserve_recent` - Newest matching messages never touched: a count, or `"70%"` of the matches, rounded up so a share above 0 keeps at least one.

#### StrategyPresetName

Known preset name strings accepted in the strategies array.

Preset names are the stable contract. The strategies they resolve to may change between releases.

-   `'proactive_summarization'` — batch summarize the oldest 30% of messages at 70% utilization
-   `'large_tool_offloading'` — truncate tool results over 2500 tokens to a 1000-token preview
-   `'overflow_protection'` — drop the oldest messages when the context window is full
-   `'stale_tool_cleanup'` — drop tool results outside the newest 5 tool-result messages

#### STRATEGY\_PRESET\_NAMES

Every preset name accepted in the strategies array.