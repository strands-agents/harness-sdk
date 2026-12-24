"""Offload strategies — reduce content in the context window."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .base import OffloadStrategy
from .conditions import OffloadConditions
from .drop import DropStrategy
from .summarize import SummarizeStrategy
from .target import OffloadTarget
from .truncate import TruncateStrategy

if TYPE_CHECKING:
    from ...methods.truncate import TruncateConfig
    from ..deferred_tool_loading import DeferConditions, DeferConfig, DeferStrategy, DeferTarget, ToolSearchMode
    from .summarize import SummarizeConfig

_DEFER_NAMES = frozenset({"DeferConditions", "DeferConfig", "DeferStrategy", "DeferTarget", "ToolSearchMode"})


def __getattr__(name: str) -> Any:
    """Resolve the deferral names on first use, since the deferral module imports this package's conditions."""
    if name not in _DEFER_NAMES:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    from .. import deferred_tool_loading

    return getattr(deferred_tool_loading, name)


__all__ = [
    "DeferConditions",
    "DeferConfig",
    "DeferStrategy",
    "DeferTarget",
    "Offload",
    "OffloadConditions",
    "OffloadStrategy",
    "OffloadTarget",
    "ToolSearchMode",
]


class _OffloadNamespace:
    """Offload strategies — reduce content in the context window.

    Target ``"*"`` acts on whole messages; any other target acts on each block. ``block_threshold`` measures
    whichever the target acts on, and ``context_utilization`` only gates when the strategy fires. Targets ``"*"`` and
    ``"media"`` need conditions from ``.when()``; any other target without them acts on each matching block as it
    arrives, before the model reads it. ``Offload.defer`` acts on tool specs instead, and either of its conditions is
    enough; the other strategies apply all of their conditions together.

    Example:
        ```python
        # Per-block, eager: truncate each tool result over 1500 tokens to a 750-token preview
        Offload.truncate("tool_results", {"preview_tokens": 750}).when(block_threshold=1500)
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
        # Tool specs: from 20 tools, or once their schemas reach 5% of the context window, defer every one but
        # shell's. Checked on every call, so the same tools give the same tools list
        Offload.defer(["!shell"]).when(tool_count=20, schema_tokens="5%")
        # Tool specs: the same, and the model searches for them: with the provider's tool search where the model has
        # one ("server" raises where it doesn't), or with search_tools ("client" on every model)
        Offload.defer(["!shell"], {"search": "auto"}).when(tool_count=20, schema_tokens="5%")
        # Tool specs: search_tools on every model, ranking with your own ToolSearchStrategy instead of keywords
        Offload.defer(["!shell"], {"search": "client", "search_strategy": search_strategy}).when(tool_count=20)
        ```
    """

    def drop(self, target: OffloadTarget) -> OffloadStrategy:
        """Drop matching content from the context window entirely.

        Args:
            target: Content to drop.

        Returns:
            The strategy. Without ``.when()`` conditions, it drops each matching block on arrival.
        """
        return DropStrategy(target)

    def truncate(self, target: OffloadTarget, config: TruncateConfig | None = None) -> OffloadStrategy:
        """Replace oversized content with a preview.

        Args:
            target: Content to truncate.
            config: Preview budget and which portion of the content to keep.

        Returns:
            The strategy. Without ``.when()`` conditions, it truncates each matching block on arrival.
        """
        return TruncateStrategy(target, config)

    def summarize(self, target: OffloadTarget, config: SummarizeConfig | None = None) -> OffloadStrategy:
        """Replace content with a summary the model writes.

        Args:
            target: Content to summarize.
            config: The model that summarizes, and the instructions it is given.

        Returns:
            The strategy. Without ``.when()`` conditions, it summarizes each matching block on arrival.
        """
        return SummarizeStrategy(target, config)

    def defer(self, target: DeferTarget, config: DeferConfig | None = None) -> DeferStrategy:
        """Keep tools' input schemas out of the context until the model loads them. Experimental.

        The model loads them by name with ``load_tools``, or with ``config["search"]`` set, searches for them. Without
        search, the model still sees each deferred tool's name and description. With it, the model may see less:
        ``search_tools`` lists each tool's name and the first sentence of its description, cut at 120 characters, or
        only names past 1% of the context window, and the provider's tool search lists none. One per agent, the
        ``deferred_tool_loading`` preset included.

        Args:
            target: Which tools to defer.
            config: How the model gets them back. ``search`` is who searches the deferred tools: ``"server"`` the
                provider's tool search, ``"client"`` the SDK's ``search_tools``, which returns the tools that best
                match the model's query, and ``"auto"`` the provider's tool search where the call's model has one and
                ``search_tools`` elsewhere. The provider's tool search runs on a model whose ``deferred_tool_loading``
                is ``"native"`` (Claude 4.5 and later through ``AnthropicModel``, GPT-5.4 and later through
                ``OpenAIResponsesModel`` on the OpenAI API), and ``"server"`` raises on any other. A model that can't
                take stubs gets every spec under ``"auto"``; under ``"client"`` it gets only ``search_tools`` and each
                tool that returns, in full from then on, so its tools list changes with each load.
                ``search_strategy`` picks what ``search_tools`` loads, as ``DeferConfig`` describes.

        Returns:
            The strategy. Without ``.when()`` conditions, it defers at any tool count.

        Raises:
            ValueError: When the target is neither ``"tool_specs"`` nor a list of tool names, or the config is
                invalid: an unknown key or ``search``, or a ``search_strategy`` without an async ``search`` method or
                that never runs.
        """
        from ..deferred_tool_loading import DeferredToolLoadingStrategy

        return DeferredToolLoadingStrategy(target, config=config)


Offload = _OffloadNamespace()
