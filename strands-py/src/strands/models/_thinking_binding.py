"""Recovery for replayed thinking blocks that a history edit invalidated.

Preserved-thinking Claude models bind each thinking block to the content before it. When that content
changes, enforcing accounts reject the request unless it asks the API to drop the stale blocks.
"""

import threading
from collections.abc import Iterable
from typing import Any

THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01"
_THINKING_BINDING_ERROR = "bound to a different conversation"
# Caps a model's stale thinking keys; past it the oldest go first, costing their conversation one rejected request.
_MAX_STALE_THINKING = 4096
# Agents on one model can send from different threads (synchronous calls, Bedrock's worker thread).
_stale_thinking_lock = threading.Lock()

StaleThinking = dict[tuple[str, str | bytes], None]


def is_thinking_binding_error(error: BaseException) -> bool:
    """Whether the provider rejected a replayed thinking block because history before it changed."""
    return _THINKING_BINDING_ERROR in str(error)


def thinking_with_drop_block(thinking: Any, tool_forced: bool = False) -> dict[str, Any] | None:
    """Return the thinking config with stale blocks dropped, or None if it cannot or should not change.

    A caller-set ``block_binding`` is left as written. Without a config, adaptive thinking is added, since these models
    think adaptively by default and some reject a config without a type; a forced tool rules thinking out.
    """
    if thinking is None and not tool_forced:
        thinking = {"type": "adaptive"}
    if not isinstance(thinking, dict) or "block_binding" in thinking:
        return None
    return {**thinking, "block_binding": {"prefix_mismatch_behavior": "drop_block"}}


def replayed_thinking_keys(model_id: str, messages: list[dict[str, Any]]) -> set[tuple[str, str | bytes]]:
    """Return a key per thinking block a formatted request replays: its signature, or a redacted block's data.

    Signatures are unique per generation, so keys recorded after one conversation's retry match only requests
    that replay the same blocks: that conversation's later turns and summaries, or a fork of it.
    """
    keys: set[tuple[str, str | bytes]] = set()
    for message in messages:
        for block in message["content"]:
            if reasoning := block.get("reasoningContent"):
                key = (reasoning.get("reasoningText") or {}).get("signature") or reasoning.get("redactedContent")
            elif block.get("type") in ("thinking", "redacted_thinking"):
                key = block.get("signature") or block.get("data")
            else:
                continue
            if key:
                keys.add((model_id, key))
    return keys


def record_stale_thinking(stale: StaleThinking, keys: Iterable[tuple[str, str | bytes]]) -> None:
    """Record ``keys`` as stale, evicting the oldest keys once there are more than the cap."""
    with _stale_thinking_lock:
        stale.update(dict.fromkeys(keys))
        while len(stale) > _MAX_STALE_THINKING:
            del stale[next(iter(stale))]


def forget_stale_thinking(stale: StaleThinking, keys: Iterable[tuple[str, str | bytes]]) -> None:
    """Remove ``keys``, so a rejected retry leaves the recorded keys as they were."""
    with _stale_thinking_lock:
        for key in keys:
            stale.pop(key, None)
