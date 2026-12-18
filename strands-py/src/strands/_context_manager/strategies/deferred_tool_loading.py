"""Deferred tool loading: keeps tools' input schemas out of the model's context until the model loads them.

Users build it with ``Offload.defer``. The whole feature is experimental, so its shape and behavior may change in future
versions.
"""

from __future__ import annotations

import dataclasses
import json
import logging
import warnings
import weakref
from collections.abc import AsyncGenerator, Callable
from typing import TYPE_CHECKING, Any, Literal, Protocol, TypeAlias, runtime_checkable

from typing_extensions import TypedDict

from ...background_tasks._background_tasks import _is_manage_tool
from ...middleware.stages import ExecuteToolContext, ExecuteToolStage, InvokeModelContext, InvokeModelStage
from ...models._defaults import DEFAULT_CONTEXT_WINDOW_LIMIT
from ...models._model_info import DeferredToolLoading, lookup_model
from ...models._model_proxy import _CallTools
from ...models._provider_name import _model_key
from ...models.model import _heuristic_estimate_json
from ...tools._load_tools import LOAD_TOOLS_TOOL_NAME, is_load_tools
from ...tools.executors._executor import _lookup_tool
from ...types._events import ToolResultEvent
from ...types.content import Messages
from ...types.tools import AgentTool, ToolSpec
from ..retrieval_tool import RETRIEVAL_TOOL_NAME
from ..types import ContextState, ContextStrategy
from .offload.conditions import ParsedCondition, parse_condition
from .offload.target import OffloadTargetMatcher

if TYPE_CHECKING:
    from ...agent.agent import Agent
    from ...models.model import Model
    from ...types._events import TypedEvent
    from ...types.agent import LocalAgent

logger = logging.getLogger(__name__)

_PROTECTED_TOOL_NAMES = frozenset(
    {
        RETRIEVAL_TOOL_NAME,
        # ContextOffloader's and AgentSkills' tools, named here since the core doesn't import the vended plugins.
        "retrieve_offloaded_content",
        "skills",
    }
)
"""SDK tools that are never deferred, since SDK-injected text tells the model to call them.

``load_tools``, the background-tasks manage tool and the structured output tool are never deferred either; they are
recognized by identity or type.
"""

_CONDITION_NAMES = ("tool_count", "schema_tokens")

_ANNOTATION_KEYWORDS = frozenset({"$schema", "type", "title", "description"})
"""Input schema keywords that describe no parameter."""

_strategies: weakref.WeakKeyDictionary[LocalAgent, DeferredToolLoadingStrategy] = weakref.WeakKeyDictionary()
"""The ``Offload.defer`` strategy each agent was initialized with."""

DeferTarget: TypeAlias = Literal["tool_specs"] | list[str]
"""Which tools ``Offload.defer`` defers: ``"tool_specs"`` for every one, or tool names as in other offload targets.

Names to defer may be prefixed with ``tool::``, and names prefixed with ``!`` are kept in full. A list of only
exclusions defers every other tool. Experimental.
"""


class DeferConditions(TypedDict, total=False):
    """When ``Offload.defer`` defers tools, checked on every model call against that call's tools. Experimental.

    Either condition is enough; with none, it defers at any tool count. The same tools and conditions always defer the
    same tools, so the tools list stays the same from call to call and after a session restore. A tool change that meets
    a condition mid-conversation defers from the next call on, so the model then loads tools it was calling directly.

    Attributes:
        tool_count: Tools in the call at or above which it defers: a whole number above 0. The SDK's own tools count,
            but not the structured output tool, so an invocation with structured output defers the same tools as one
            without.
        schema_tokens: Estimated tokens of the input schemas it would defer, at or above which it defers: a whole
            number above 0, or ``"5%"`` of the context window.
    """

    tool_count: int
    schema_tokens: int | str


@runtime_checkable
class DeferStrategy(ContextStrategy, Protocol):
    """Keeps tools' input schemas out of the model's context until the model loads them with ``load_tools``.

    The model still sees each deferred tool's name and description. A call to a deferred tool made before its load
    doesn't run: the model gets the tool's schema and calls it again. It never changes the messages. Experimental.
    """

    def when(self, *, tool_count: int | None = None, schema_tokens: int | str | None = None) -> DeferStrategy:
        """Return a copy of this strategy with these conditions in place of its current ones."""
        ...


class DeferredToolLoadingStrategy:
    """The strategy behind ``Offload.defer``.

    On every model call it picks the tools to defer from that call's tools and passes their names on the call as its
    ``deferred_tools``. The call's model decides how a deferred tool reaches it
    (``model_info.capabilities.deferred_tool_loading``); a model that can't defer tools gets every spec. The model
    loads a schema with ``load_tools``, which the context manager registers, and a call to a deferred tool before its
    load gets the schema back instead of running. SDK tools such as ``load_tools`` and ``retrieve_context`` are never
    deferred, nor is a tool that takes no parameters, since its stub would leave nothing out.
    """

    name = "offload:defer"

    def __init__(self, target: DeferTarget = "tool_specs", conditions: DeferConditions | None = None) -> None:
        """Build the strategy.

        Args:
            target: Which tools to defer.
            conditions: When to defer; with none, at any tool count.

        Raises:
            ValueError: When the target is neither ``"tool_specs"`` nor a list of tool names, is an empty list, lists
                ``"tool_specs"``, or excludes every tool it includes, or when a condition is invalid.
        """
        _check_target(target)
        self._target = target
        self._matcher = OffloadTargetMatcher(target) if isinstance(target, list) else None
        conditions = conditions or DeferConditions()
        for condition in conditions:
            if condition not in _CONDITION_NAMES:
                raise ValueError(f'unknown condition "{condition}": expected {" or ".join(_CONDITION_NAMES)}')
        self._tool_count = _parse_tool_count(conditions.get("tool_count"))
        self._schema_tokens: ParsedCondition | None = parse_condition(
            "block_threshold", conditions.get("schema_tokens"), "schema_tokens"
        )
        self._deferred: weakref.WeakKeyDictionary[LocalAgent, frozenset[str]] = weakref.WeakKeyDictionary()
        """The tools each agent's latest model call deferred."""

    def when(self, *, tool_count: int | None = None, schema_tokens: int | str | None = None) -> DeferStrategy:
        """Return a copy of this strategy, with the same target, under these conditions.

        Args:
            tool_count: Tools in the call at or above which it defers.
            schema_tokens: Estimated tokens of the input schemas it would defer, at or above which it defers.

        Returns:
            The strategy with these conditions.

        Raises:
            ValueError: When a condition value is invalid.
        """
        conditions = DeferConditions()
        if tool_count is not None:
            conditions["tool_count"] = tool_count
        if schema_tokens is not None:
            conditions["schema_tokens"] = schema_tokens
        return DeferredToolLoadingStrategy(self._target, conditions)

    def init(self, agent: Agent) -> None:
        """Defer the tools of each model call, and answer a call to a tool made before its load."""
        if self._unconditioned:
            # Caller depth varies, so stacklevel=1 pins dedup to this line (once per process).
            warnings.warn(
                f"strategy=<{self.name}>, target=<{json.dumps(self._target)}> | strategy has no conditions, so it "
                "defers every tool it targets at any tool count | use .when() to set tool_count or schema_tokens",
                stacklevel=1,
            )
        _strategies[agent] = self
        # Wrap, so the call's tools are final: every Input handler, such as background tasks' schema change, has run.
        agent.add_middleware(InvokeModelStage, self._render)
        agent.add_middleware(ExecuteToolStage, self._guard_unloaded)

    async def apply(self, context: ContextState) -> bool:
        """Never change the messages; the tools list is rendered on each model call."""
        return False

    def deferred_tools(self, agent: LocalAgent) -> list[str]:
        """The tools ``load_tools`` loads: the ones the agent's latest model call deferred.

        Before the agent's first call, as when an interrupted load resumes on a restored agent, every registered tool
        the target covers, since which of them the next call defers depends on that call's tools and model.
        """
        recorded = self._deferred.get(agent)
        if recorded is not None:
            return list(recorded)
        return [spec["name"] for spec in agent.tool_registry.get_all_tool_specs() if self._targets(agent, spec)]

    def call_tools(self, agent: LocalAgent, tool_specs: list[ToolSpec], model: Model) -> _CallTools:
        """The tools an agent's model call with these tool specs on this model sends.

        Every spec and the names of the ones it defers, or every spec but ``load_tools`` when it defers none.
        """
        deferred = self._to_defer(agent, tool_specs, model)
        if not deferred or _deferred_tool_loading(model) == "unsupported":
            return _CallTools([spec for spec in tool_specs if spec["name"] != LOAD_TOOLS_TOOL_NAME])
        return _CallTools(list(tool_specs), deferred)

    async def _render(
        self, context: InvokeModelContext, next_fn: Callable[[InvokeModelContext], AsyncGenerator[TypedEvent, None]]
    ) -> AsyncGenerator[TypedEvent, None]:
        """Defer this call's tools, or send every spec without the loader when the call defers none."""
        agent, model = context.agent, context.model
        tools = self.call_tools(agent, context.tool_specs, model)
        self._record(agent, tools.deferred_tools, model)
        model_id = _model_key(model)[1]
        if _deferred_tool_loading(model) == "unsupported" and self._to_defer(agent, context.tool_specs, model):
            warnings.warn(
                f"model_id=<{model_id}> | model or its config can not defer tool schemas | sending every tool spec",
                stacklevel=1,
            )
        if tools.deferred_tools and _takes_stubs_by_default(model):
            warnings.warn(
                f"model_id=<{model_id}> | model is not in the shared model info | sending deferred tools as stubs, "
                "set model_info.capabilities.deferred_tool_loading to unsupported if it calls them badly",
                stacklevel=1,
            )
        rendered = dataclasses.replace(context, tool_specs=tools.tool_specs, deferred_tools=tools.deferred_tools)
        async for event in next_fn(rendered):
            yield event

    def _record(self, agent: LocalAgent, deferred: frozenset[str], model: Model) -> None:
        """Record the tools an agent's call defers, and log when they differ from its previous call's."""
        if deferred != self._deferred.get(agent, frozenset()):
            logger.debug("model_id=<%s>, deferred=<%d> | deferred tools changed", _model_key(model)[1], len(deferred))
        self._deferred[agent] = deferred

    def _to_defer(self, agent: LocalAgent, tool_specs: list[ToolSpec], model: Model) -> frozenset[str]:
        """The tools among these specs the target covers, when either condition is met; none otherwise."""
        candidates = [spec for spec in tool_specs if self._targets(agent, spec)]
        if not self._conditions_met(agent, candidates, tool_specs, model):
            return frozenset()
        return frozenset(spec["name"] for spec in candidates)

    def _targets(self, agent: LocalAgent, spec: ToolSpec) -> bool:
        """Whether the target covers the agent's tool and the tool may be deferred."""
        tool = _lookup_tool(agent, spec["name"])
        return (
            spec["name"] not in _PROTECTED_TOOL_NAMES
            and not _is_structured_output(tool)
            and not is_load_tools(tool)
            and not _is_manage_tool(tool)
            # The tool's own schema, since background tasks add a parameter to every schema in the call.
            and _takes_parameters(tool.tool_spec if tool is not None else spec)
            and (self._matcher is None or self._matcher.matches_tool(spec["name"]))
        )

    def _conditions_met(
        self, agent: LocalAgent, candidates: list[ToolSpec], tool_specs: list[ToolSpec], model: Model
    ) -> bool:
        """Whether either condition is met, or there are none.

        ``tool_count`` counts every tool in the call but the structured output tool, the SDK's own and those kept in
        full included; ``schema_tokens`` measures what deferring saves.
        """
        if self._unconditioned:
            return True
        tool_count = sum(1 for spec in tool_specs if not _is_structured_output(_lookup_tool(agent, spec["name"])))
        if self._tool_count is not None and tool_count >= self._tool_count:
            return True
        if self._schema_tokens is None:
            return False
        context_window = model.model_info.limits.context_window or DEFAULT_CONTEXT_WINDOW_LIMIT
        schema_tokens = sum(_heuristic_estimate_json(_input_schema(spec)) for spec in candidates)
        return schema_tokens >= self._schema_tokens.of(context_window)

    @property
    def _unconditioned(self) -> bool:
        """Whether the strategy has no conditions, so it defers at any tool count."""
        return self._tool_count is None and self._schema_tokens is None

    async def _guard_unloaded(
        self, context: ExecuteToolContext, next_fn: Callable[[ExecuteToolContext], AsyncGenerator[TypedEvent, None]]
    ) -> AsyncGenerator[TypedEvent, None]:
        """Answer a call to a tool the latest model call deferred, made before its load, with the schema.

        A stub takes any input, and once a summary removes a load the model can call a deferred tool from memory.
        Loads are read from the messages, so a load that was summarized away is delivered again. Before the agent's
        first model call, as when an interrupted call resumes on a restored agent, the guard uses the tools a model call
        would defer with the agent's tools and model, so an approved call to a tool that wouldn't be deferred runs.
        """
        agent = context.agent
        name = context.tool_use["name"]
        deferred = self._deferred.get(agent)
        if deferred is None:
            deferred = self.call_tools(agent, agent.tool_registry.get_all_tool_specs(), agent.model).deferred_tools
        if context.tool is None or name not in deferred or name in _loaded_tools(agent.messages):
            async for event in next_fn(context):
                yield event
            return
        yield ToolResultEvent(
            {
                "toolUseId": context.tool_use["toolUseId"],
                "status": "error",
                "content": [
                    {
                        "text": f"Not run: {name} was called before its parameters were loaded. They are loaded now; "
                        "call it again."
                    },
                    {"toolReference": {"name": name}},
                ],
            }
        )


def _call_tools(agent: LocalAgent, tool_specs: list[ToolSpec], model: Model) -> _CallTools:
    """The tools an agent's model call with these tool specs sends; every spec without an ``Offload.defer`` strategy.

    A count or a summary replay of the request then carries the same tools.
    """
    strategy = _strategies.get(agent)
    return strategy.call_tools(agent, tool_specs, model) if strategy is not None else _CallTools(list(tool_specs))


def _check_target(target: Any) -> None:
    """Reject a target ``Offload.defer`` can't act on, such as another offload target, or ``"tool_specs"`` in a list.

    Raises:
        ValueError: When the target is invalid.
    """
    if target == "tool_specs":
        return
    shown = json.dumps(target)
    if not isinstance(target, list):
        raise ValueError(f"Offload.defer target {shown} is invalid: expected 'tool_specs' or a list of tool names")
    if "tool_specs" in target or "!tool_specs" in target:
        raise ValueError(
            f"Offload.defer target {shown} lists 'tool_specs', which is not a tool name: use 'tool_specs' alone, "
            "or list only the tools to keep in full, such as ['!shell']"
        )


def _loaded_tools(messages: Messages) -> set[str]:
    """The tools a tool result in these messages loaded with a ``toolReference``."""
    return {
        content["toolReference"]["name"]
        for message in messages
        for block in message["content"]
        if "toolResult" in block
        for content in block["toolResult"]["content"]
        if "toolReference" in content
    }


def _parse_tool_count(raw: Any) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, int) and not isinstance(raw, bool) and raw >= 1:
        return raw
    shown = f'"{raw}"' if isinstance(raw, str) else raw
    raise ValueError(f"tool_count={shown} is invalid: expected a whole tool count above 0")


def _input_schema(spec: ToolSpec) -> dict[str, Any]:
    """The spec's JSON schema, wrapped under ``json`` as the registry stores it or bare as a tool may declare it."""
    schema: dict[str, Any] = spec.get("inputSchema") or {}
    return schema["json"] if "json" in schema else schema


def _takes_parameters(spec: ToolSpec) -> bool:
    """Whether a tool's input schema describes parameters, which its stub leaves out."""
    schema = _input_schema(spec)
    return (
        bool(schema.get("properties"))
        or bool(schema.get("required"))
        or isinstance(schema.get("additionalProperties"), dict)
        or any(
            keyword not in _ANNOTATION_KEYWORDS
            for keyword in schema
            if keyword not in ("properties", "required", "additionalProperties")
        )
    )


def _is_structured_output(tool: AgentTool | None) -> bool:
    return tool is not None and tool.tool_type == "structured_output"


def _takes_stubs_by_default(model: Model) -> bool:
    """Whether the model gets stubs only because nothing says otherwise: not the shared model info, not its config."""
    config = model.get_config()
    override = config.get("model_info") if isinstance(config, dict) else getattr(config, "model_info", None)
    model_id = _model_key(model)[1]
    return (
        model.model_info.capabilities.deferred_tool_loading == "stubs"
        and (override is None or override.capabilities.deferred_tool_loading is None)
        and (model_id is None or lookup_model(model_id) is None)
    )


def _deferred_tool_loading(model: Model) -> DeferredToolLoading:
    """How the model takes deferred tools."""
    return model.model_info.capabilities.deferred_tool_loading or "unsupported"
