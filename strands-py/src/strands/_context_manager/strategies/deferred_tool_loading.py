"""Deferred tool loading: keeps tools' input schemas out of the model's context until the model loads them.

Users build it with ``Offload.defer``. The whole feature is experimental, so its shape and behavior may change in future
versions.
"""

from __future__ import annotations

import dataclasses
import inspect
import json
import logging
import math
import warnings
import weakref
from collections.abc import AsyncGenerator, Callable
from typing import TYPE_CHECKING, Any, Literal, Protocol, TypeAlias

from typing_extensions import TypedDict

from ...background_tasks._background_tasks import _is_manage_tool
from ...hooks import BeforeToolsEvent
from ...middleware.stages import ExecuteToolContext, ExecuteToolStage, InvokeModelContext, InvokeModelStage
from ...models._defaults import DEFAULT_CONTEXT_WINDOW_LIMIT
from ...models._model_info import DeferredToolLoading, lookup_model
from ...models._model_proxy import _call_tools_resolvers, _CallTools
from ...models._provider_name import _model_key
from ...models._tool_references import owns_server_tool
from ...tools._load_tools import create_load_tools, is_load_tools
from ...tools._search_tools import (
    SEARCH_TOOLS_TOOL_NAME,
    ToolSearchMode,
    ToolSearchStrategy,
    _utf16_length,
    create_search_tools,
    is_search_tools,
    loader_for,
    tool_listing,
    with_tool_listing,
)
from ...tools.executors._executor import _lookup_tool
from ...types._events import ToolResultEvent
from ...types.content import ContentBlock, Message, Messages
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

The loaders, which load the rest, the background-tasks manage tool and the structured output tool are never deferred
either; they are recognized by identity or type.
"""

_CONDITION_NAMES = ("tool_count", "schema_tokens")

_CONFIG_NAMES = ("search", "search_strategy")

_SEARCH_VALUES = ("auto", "client", "server")

_ANNOTATION_KEYWORDS = frozenset({"$schema", "type", "title", "description"})
"""Input schema keywords that describe no parameter."""

DeferTarget: TypeAlias = Literal["tool_specs"] | list[str]
"""Which tools ``Offload.defer`` defers: ``"tool_specs"`` for every one, or tool names as in other offload targets.

Names to defer may be prefixed with ``tool::``, and names prefixed with ``!`` are kept in full. A list of only
exclusions defers every other tool. Experimental.
"""


class DeferConfig(TypedDict, total=False):
    """How the model gets the tools ``Offload.defer`` defers back; unset, it loads them by name with ``load_tools``.

    Experimental.

    Attributes:
        search: Who searches the deferred tools, as ``Offload.defer`` describes.
        search_strategy: Picks what ``search_tools`` loads; a ``KeywordToolSearchStrategy`` unless set. Under
            ``search="auto"`` it runs only on calls whose model takes stubs; use ``"client"`` to run it on every model.
    """

    search: ToolSearchMode
    search_strategy: ToolSearchStrategy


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


class DeferStrategy(ContextStrategy, Protocol):
    """Keeps tools' input schemas out of the model's context until the model loads them.

    The model loads them with ``load_tools`` or, with ``search`` set, by searching them. A call to a deferred tool made
    before its load doesn't run: the model gets the tool's schema and calls it again. It never changes the messages.
    Experimental.
    """

    def when(self, *, tool_count: int | None = None, schema_tokens: int | str | None = None) -> DeferStrategy:
        """Return a copy of this strategy that keeps its config and takes these conditions in place of its own."""
        ...


class DeferredToolLoadingStrategy:
    """The strategy behind ``Offload.defer``.

    On every model call it picks the tools to defer from that call's tools and passes their names on the call as its
    ``deferred_tools``. The call's model decides how a deferred tool reaches it
    (``model_info.capabilities.deferred_tool_loading``); a model that can't defer tools gets every spec, or with
    ``search="client"``, only the tools it searched for. The model loads a schema with the loader the context manager
    registers, ``load_tools`` or with ``search`` set ``search_tools``, or with the provider's tool search; the call
    passes ``search`` on as its ``tool_search``. A call to a deferred tool before its load gets the schema back instead
    of running. SDK tools such as the loaders and ``retrieve_context`` are never deferred, nor is a tool that takes no
    parameters, since its stub would leave nothing out.
    """

    name = "offload:defer"

    def __init__(
        self,
        target: DeferTarget = "tool_specs",
        conditions: DeferConditions | None = None,
        config: DeferConfig | None = None,
    ) -> None:
        """Build the strategy.

        Args:
            target: Which tools to defer.
            conditions: When to defer; with none, at any tool count.
            config: How the model gets the deferred tools back; unset, it loads them by name with ``load_tools``.

        Raises:
            ValueError: When the target is neither ``"tool_specs"`` nor a list of tool names, is an empty list, lists
                ``"tool_specs"``, or excludes every tool it includes, or when the config or a condition is invalid.
        """
        _check_target(target)
        config = config or DeferConfig()
        _check_config(config)
        search, search_strategy = config.get("search"), config.get("search_strategy")
        self._target = target
        self._config = config
        self._search = search
        self._search_strategy = search_strategy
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
        self._models: weakref.WeakKeyDictionary[LocalAgent, Model] = weakref.WeakKeyDictionary()
        """The model each agent's latest model call went to, whose tool calls the guard checks."""
        self._running: weakref.WeakKeyDictionary[LocalAgent, Message] = weakref.WeakKeyDictionary()
        """The assistant message whose tool calls each agent runs, whose loads count before it is in the messages."""

    def when(self, *, tool_count: int | None = None, schema_tokens: int | str | None = None) -> DeferStrategy:
        """Return a copy of this strategy, with the same target and config, under these conditions.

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
        return DeferredToolLoadingStrategy(self._target, conditions, self._config)

    def loader(self) -> AgentTool:
        """The tool the model loads the deferred tools with: ``search_tools`` with ``search`` set, else ``load_tools``.

        It loads the tools :meth:`deferred_tools` names.
        """
        if self._search:
            return create_search_tools(self.deferred_tools, self._search_strategy)
        return create_load_tools(self.deferred_tools)

    def init(self, agent: Agent) -> None:
        """Defer the tools of each model call, and answer a call to a tool made before its load."""
        if self._unconditioned:
            # Caller depth varies, so stacklevel=1 pins dedup to this line (once per process).
            warnings.warn(
                f"strategy=<{self.name}>, target=<{json.dumps(self._target)}> | strategy has no conditions, so it "
                "defers every tool it targets at any tool count | use .when() to set tool_count or schema_tokens",
                stacklevel=1,
            )
        _call_tools_resolvers[agent] = self.call_tools
        # Wrap, so the call's tools are final: every Input handler, such as background tasks' schema change, has run.
        agent.add_middleware(InvokeModelStage, self._render)

        def track_running(event: BeforeToolsEvent) -> None:
            self._running[agent] = event.message

        agent.add_hook(track_running, BeforeToolsEvent)
        agent.add_middleware(ExecuteToolStage, self._guard_unloaded)

    async def apply(self, context: ContextState) -> bool:
        """Never change the messages; the tools list is rendered on each model call."""
        return False

    def deferred_tools(self, agent: LocalAgent) -> list[str]:
        """The tools the loader loads: the ones the agent's latest model call deferred, in the agent's tool order.

        Before the agent's first call, as when an interrupted load resumes on a restored agent, every registered tool
        the target covers, since which of them the next call defers depends on that call's tools and model.
        """
        recorded = self._deferred.get(agent)
        if recorded is not None:
            return [spec["name"] for spec in agent.tool_registry.get_all_tool_specs() if spec["name"] in recorded]
        return [spec["name"] for spec in agent.tool_registry.get_all_tool_specs() if self._targets(agent, spec)]

    def call_tools(
        self, agent: LocalAgent, tool_specs: list[ToolSpec], model: Model, messages: Messages | None = None
    ) -> _CallTools:
        """The tools an agent's model call with these tool specs on this model sends.

        Every spec, the names of the ones it defers and the config's ``search``; only the ones it searched for on a
        model that can't take stubs under ``search="client"``, whose loads it reads from ``messages`` (the agent's
        when unset); or every spec but the loader when it defers none.
        """
        messages = agent.messages if messages is None else messages
        return self._plan(tool_specs, model, messages, self._to_defer(agent, tool_specs, model))[0]

    def _plan(
        self, tool_specs: list[ToolSpec], model: Model, messages: Messages, deferred: frozenset[str]
    ) -> tuple[_CallTools, frozenset[str]]:
        """The tools a call sends, and the ones it leaves for the model to load."""
        delivery = _deferred_tool_loading(model)
        if not deferred or (delivery == "unsupported" and self._search != "client"):
            loader = loader_for(self._search)
            return _CallTools([spec for spec in tool_specs if spec["name"] != loader]), frozenset()
        if delivery == "unsupported":
            return _searched_only(tool_specs, deferred, messages, model)
        return _CallTools(list(tool_specs), deferred, self._search), deferred

    async def _render(
        self, context: InvokeModelContext, next_fn: Callable[[InvokeModelContext], AsyncGenerator[TypedEvent, None]]
    ) -> AsyncGenerator[TypedEvent, None]:
        """Defer this call's tools, or send every spec without the loader when the call defers none.

        Raises:
            ValueError: Under ``search="server"``, when the call's model has no provider tool search.
        """
        agent, model = context.agent, context.model
        _check_server_search(self._search, model)
        to_defer = self._to_defer(agent, context.tool_specs, model)
        tools, deferred = self._plan(context.tool_specs, model, context.messages, to_defer)
        self._record(agent, deferred, model)
        model_id = _model_key(model)[1]
        if self._search != "client" and _deferred_tool_loading(model) == "unsupported" and to_defer:
            warnings.warn(
                f"model_id=<{model_id}> | model or its config can not defer tool schemas | sending every tool spec",
                stacklevel=1,
            )
        if tools.deferred_tools:
            self._warn_unused_search_strategy(model)
        if tools.deferred_tools and _takes_stubs_by_default(model):
            warnings.warn(
                f"model_id=<{model_id}> | model is not in the shared model info | sending deferred tools as stubs, "
                "set model_info.capabilities.deferred_tool_loading to unsupported if it calls them badly",
                stacklevel=1,
            )
        rendered = dataclasses.replace(
            context, tool_specs=tools.tool_specs, _deferred_tools=tools.deferred_tools, _tool_search=tools.tool_search
        )
        async for event in next_fn(rendered):
            yield event

    def _record(self, agent: LocalAgent, deferred: frozenset[str], model: Model) -> None:
        """Record the tools an agent's call defers, and log when they differ from its previous call's."""
        if deferred != self._deferred.get(agent, frozenset()):
            logger.debug("model_id=<%s>, deferred=<%d> | deferred tools changed", _model_key(model)[1], len(deferred))
        self._deferred[agent] = deferred
        self._models[agent] = model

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
            and not is_search_tools(tool)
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
        schema_tokens = sum(_heuristic_json(_input_schema(spec)) for spec in candidates)
        return schema_tokens >= self._schema_tokens.of(context_window)

    @property
    def _unconditioned(self) -> bool:
        """Whether the strategy has no conditions, so it defers at any tool count."""
        return self._tool_count is None and self._schema_tokens is None

    def _warn_unused_search_strategy(self, model: Model) -> None:
        """Warn once per model when the search strategy won't run: ``search="auto"`` on a model with its own search.

        It can't be rejected up front, since the same config runs the search strategy on a model that takes stubs.
        """
        if self._search != "auto" or self._search_strategy is None or _deferred_tool_loading(model) != "native":
            return
        warnings.warn(
            f"model_id=<{_model_key(model)[1]}> | search_strategy does not run under search 'auto' on a model with its "
            "own tool search | use search 'client' to run it on every model",
            stacklevel=1,
        )

    def _loads(self, agent: LocalAgent, model: Model) -> set[str]:
        """The tools the agent's conversation loaded for this model, those of the running batch's response included.

        A load by the provider's tool search in the messages counts for a model that owns its block, and for a model
        that doesn't defer natively, which gets the load as text; a native model of another provider loads the tool only
        through a reference, so it doesn't count there. One in the running batch's response always counts: the model
        that loaded the tool made its calls.
        """
        model_info = model.model_info

        def counts(block: ContentBlock) -> bool:
            return (
                "serverTool" not in block
                or owns_server_tool(block["serverTool"], model_info)
                or model_info.capabilities.deferred_tool_loading != "native"
            )

        running = self._running.get(agent)
        return {
            name
            for message in agent.messages
            for block in message["content"]
            if counts(block)
            for name in _block_loads(block)
        } | {name for block in (running["content"] if running else []) for name in _block_loads(block)}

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
        model = self._models.get(agent) or agent.model
        deferred = self._deferred.get(agent)
        if deferred is None:
            specs = agent.tool_registry.get_all_tool_specs()
            deferred = self._plan(specs, model, agent.messages, self._to_defer(agent, specs, model))[1]
        running = self._running.get(agent)
        # A direct call (agent.tool.name(...)) isn't in the model's message, so it runs as in TS.
        from_model = running is not None and any(
            block["toolUse"]["toolUseId"] == context.tool_use["toolUseId"]
            for block in running["content"]
            if "toolUse" in block
        )
        if not from_model or context.tool is None or name not in deferred or name in self._loads(agent, model):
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


def _check_target(target: Any) -> None:
    """Reject a target ``Offload.defer`` can't act on, such as another offload target, or ``"tool_specs"`` in a list.

    Raises:
        ValueError: When the target is invalid.
    """
    if target == "tool_specs":
        return
    shown = json.dumps(target, default=repr)
    if not isinstance(target, list):
        raise ValueError(f"Offload.defer target {shown} is invalid: expected 'tool_specs' or a list of tool names")
    if "tool_specs" in target or "!tool_specs" in target:
        raise ValueError(
            f"Offload.defer target {shown} lists 'tool_specs', which is not a tool name: use 'tool_specs' alone, "
            "or list only the tools to keep in full, such as ['!shell']"
        )


def _check_config(config: DeferConfig) -> None:
    """Reject a config ``Offload.defer`` can't act on.

    Raises:
        ValueError: When the config has a key it doesn't know, or its search or search strategy is invalid.
    """
    for key in config:
        if key not in _CONFIG_NAMES:
            raise ValueError(f'unknown config "{key}": expected {" or ".join(_CONFIG_NAMES)}')
    search = config.get("search")
    if search is not None and search not in _SEARCH_VALUES:
        raise ValueError(f"search={json.dumps(search, default=repr)} is invalid: expected 'auto', 'client' or 'server'")
    _check_search_strategy(search, config.get("search_strategy"))


def _check_search_strategy(search: Any, search_strategy: Any) -> None:
    """Reject a search strategy that never runs, since only ``search_tools`` runs one.

    Raises:
        ValueError: When the search strategy has no async ``search`` method, or the config's search never runs it.
    """
    if search_strategy is None:
        return
    if isinstance(search_strategy, type) or not inspect.iscoroutinefunction(getattr(search_strategy, "search", None)):
        raise ValueError("Offload.defer search_strategy is invalid: expected an object with an async search method")
    if search in ("auto", "client"):
        return
    shown = "no search, where the model loads by name" if search is None else "search 'server'"
    raise ValueError(f"Offload.defer search_strategy never runs with {shown}: set search to 'auto' or 'client'")


def _check_server_search(search: ToolSearchMode | None, model: Model) -> None:
    """Reject a call whose model has no provider tool search, under ``search="server"``.

    Raises:
        ValueError: When the model has no provider tool search.
    """
    if search != "server" or _deferred_tool_loading(model) == "native":
        return
    raise ValueError(
        f"Offload.defer search 'server' needs the provider's tool search, which model {_model_key(model)[1]} doesn't "
        "have: set search to 'auto' or 'client'"
    )


def _searched_only(
    tool_specs: list[ToolSpec], deferred: frozenset[str], messages: Messages, model: Model
) -> tuple[_CallTools, frozenset[str]]:
    """The tools a call to a model that can't take stubs sends under ``search="client"``.

    Every tool it doesn't defer, then each deferred one the conversation loaded, in load order, with its full spec.
    ``search_tools`` lists the deferred tools not loaded yet, since the model sees none of them until it loads them.
    """
    # Each loaded tool once, in the order it was first loaded.
    loads = dict.fromkeys(name for message in messages for block in message["content"] for name in _block_loads(block))
    loaded = [name for name in loads if name in deferred]
    specs = {spec["name"]: spec for spec in tool_specs}
    listing = tool_listing(
        [spec for spec in tool_specs if spec["name"] in deferred and spec["name"] not in loaded],
        model.model_info.limits.context_window or DEFAULT_CONTEXT_WINDOW_LIMIT,
    )
    kept: list[ToolSpec] = [
        {**spec, "description": with_tool_listing(spec["description"], listing)}
        if spec["name"] == SEARCH_TOOLS_TOOL_NAME
        else spec
        for spec in tool_specs
        if spec["name"] not in deferred
    ]
    return _CallTools([*kept, *(specs[name] for name in loaded if name in specs)]), deferred - set(loaded)


def _block_loads(block: ContentBlock) -> list[str]:
    """The tools one content block loads: with a ``toolReference`` in a tool result, or with a ``serverTool`` block."""
    if "serverTool" in block:
        return block["serverTool"]["loadedTools"]
    if "toolResult" not in block:
        return []
    return [
        content["toolReference"]["name"] for content in block["toolResult"]["content"] if "toolReference" in content
    ]


def _parse_tool_count(raw: Any) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, int) and not isinstance(raw, bool) and raw >= 1:
        return raw
    shown = f'"{raw}"' if isinstance(raw, str) else raw
    raise ValueError(f"tool_count={shown} is invalid: expected a whole tool count above 0")


def _heuristic_json(obj: Any) -> int:
    """Estimated tokens of a JSON value, as strands-ts estimates them: half its compact JSON's UTF-16 length."""
    try:
        text = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
    except (TypeError, ValueError):
        return 0
    return math.ceil(_utf16_length(text) / 2)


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
