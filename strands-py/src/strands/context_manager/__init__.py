"""Context management for strategy-driven context reduction.

The :class:`ContextManager` is a first-class agent component that reduces context through an ordered
pipeline of strategies, built with the :class:`Offload` builders. Pass a manager, a config dict, or a
preset name to the Agent's ``context_manager`` parameter; the Agent registers it, and it owns overflow
recovery and proactive compression.

Deferred tool loading is experimental and may change in future versions: ``Offload.defer``, its types and its tool
search. Everything else here is stable. Preset names are stable too, ``'deferred_tool_loading'`` included, though what
that preset does follows ``Offload.defer``.

Example:
    ```python
    from strands import Agent
    from strands.context_manager import ContextManager, Offload

    strategy = Offload.truncate("tool_results").when(block_threshold=1500)
    agent = Agent(context_manager=ContextManager(strategies=[strategy]))
    ```
"""

from .._context_manager.context_manager import ContextManager
from .._context_manager.methods.truncate import TruncateConfig
from .._context_manager.presets import STRATEGY_PRESET_NAMES, StrategyPresetName
from .._context_manager.strategies.offload import (
    DeferConditions,
    DeferConfig,
    DeferStrategy,
    DeferTarget,
    Offload,
    OffloadConditions,
    OffloadStrategy,
    OffloadTarget,
    ToolSearchMode,
)
from .._context_manager.strategies.offload.summarize import SummarizeConfig
from .._context_manager.types import ArchiveConfig, ContextManagerConfig, ContextState, ContextStrategy
from ..tools._search_tools import KeywordToolSearchStrategy, ToolSearchContext, ToolSearchStrategy

__all__ = [
    "ArchiveConfig",
    "ContextManager",
    "ContextManagerConfig",
    "ContextState",
    "ContextStrategy",
    "DeferConditions",
    "DeferConfig",
    "DeferStrategy",
    "DeferTarget",
    "KeywordToolSearchStrategy",
    "Offload",
    "OffloadConditions",
    "OffloadStrategy",
    "OffloadTarget",
    "STRATEGY_PRESET_NAMES",
    "StrategyPresetName",
    "SummarizeConfig",
    "ToolSearchContext",
    "ToolSearchMode",
    "ToolSearchStrategy",
    "TruncateConfig",
]
