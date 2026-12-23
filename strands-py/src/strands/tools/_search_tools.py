"""The ``search_tools`` tool a model calls to find deferred tools and load their input schemas.

Mirrors ``search-tools.ts`` in TypeScript. Deferred tool loading is experimental and may change in future versions.
"""

import json
import logging
import math
import re
import threading
import unicodedata
import warnings
import weakref
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Protocol, TypeAlias

from ..storage.search.keyword import STOP_WORDS
from ..types.tools import AgentTool, ToolContext, ToolResult, ToolSpec
from ._load_tools import LOAD_TOOLS_TOOL_NAME, loadable_names
from .decorator import DecoratedFunctionTool, tool

if TYPE_CHECKING:
    from ..agent.invocation_context import InvocationContext
    from ..types.agent import LocalAgent

logger = logging.getLogger(__name__)

ToolSearchMode: TypeAlias = Literal["auto", "client", "server"]
"""Who searches the deferred tools for the model; see ``Offload.defer``'s ``search``. Experimental."""

SEARCH_TOOLS_TOOL_NAME = "search_tools"
"""Name of the tool a model calls to find deferred tools and load their input schemas."""

_DEFAULT_LIMIT = 5
"""How many tools a query loads when the call sets no ``limit``."""

_MAX_LIMIT = 20
"""The most tools one query may load, so a single search can't load the whole catalog."""

_SENTENCE_LIMIT = 120
"""Length past which a tool's first sentence is cut in the listing."""

_BM25_K1 = 1.2
_BM25_B = 0.75
_NAME_WEIGHT = 2
"""How many times a word in a tool's name counts, against once in its description."""

_LISTING_SHARE = 0.01
"""Share of the context window a listing of the deferred tools may take, in characters at 4 per token."""

_FIRST_SENTENCE = re.compile(r"^.*?(?<!\be\.g)(?<!\bi\.e)(?<!\betc)(?<!\bvs)[.!?](?=\s|$)", re.IGNORECASE)

_SEARCH_TOOLS: weakref.WeakSet[AgentTool] = weakref.WeakSet()
"""The search tools :func:`create_search_tools` made, told apart from a user's tool of the same name by identity."""


@dataclass(frozen=True)
class ToolSearchContext:
    """What a :class:`ToolSearchStrategy` gets for one search. Experimental.

    Attributes:
        query: What the model searched for.
        tools: The deferred tools the search may return, in tool order.
        limit: How many tools to return at most.
        agent: The agent searching.
        cancel_signal: The search's cancellation signal.
        invocation_context: The request the search runs in; pass it to a side model call so its usage adds to the
            request.
    """

    query: str
    tools: Sequence[AgentTool]
    limit: int
    agent: "LocalAgent"
    cancel_signal: threading.Event = field(default_factory=threading.Event, repr=False, compare=False)
    invocation_context: "InvocationContext | None" = field(default=None, repr=False, compare=False)


class ToolSearchStrategy(Protocol):
    """Picks the deferred tools that match the model's query for ``search_tools``. Experimental.

    The SDK loads the tools it picks: it drops any that isn't one of ``context.tools`` and keeps at most
    ``context.limit``, then sends each load the way the model's provider takes it.
    """

    async def search(self, context: ToolSearchContext) -> Sequence[AgentTool] | None:
        """The tools that match the query, best first, picked from ``context.tools``.

        Returns:
            The matching tools, none when no tool matches; or None to decline, so a
            :class:`KeywordToolSearchStrategy` searches instead.
        """
        ...


class KeywordToolSearchStrategy:
    """The search strategy ``search_tools`` uses unless ``Offload.defer`` names another, and when it declines.

    A tool named exactly as the query comes first, then the rest by BM25 score over the tool's name and description, in
    tool order on a tie. A word in the name counts twice, a word few tools have counts for more, and a long description
    dilutes each match. Common words such as ``the`` and ``in`` don't count. There are no embeddings, so the same query
    and tools always give the same result. Experimental.
    """

    async def search(self, context: ToolSearchContext) -> list[AgentTool]:
        """At most ``context.limit`` tools that match the query, best first."""
        return _keyword_search(context.query, context.tools, context.limit)


def is_search_tools(tool_instance: AgentTool | None) -> bool:
    """Whether a tool is the SDK's ``search_tools``, rather than a user's tool with that name."""
    return tool_instance is not None and tool_instance in _SEARCH_TOOLS


def create_search_tools(
    deferred_tools: Callable[["LocalAgent"], Sequence[str]], search_strategy: ToolSearchStrategy | None = None
) -> DecoratedFunctionTool:
    """Create the tool a model calls to load deferred tools, by name or by a search that loads the best matches.

    It returns one ``toolReference`` per tool and nothing else, since the Claude API rejects a tool result that mixes
    tool references with other content. A name that isn't a deferred tool fails the whole call, so the model can call
    again with the right names.

    Args:
        deferred_tools: Returns the names of the agent's deferred tools, in tool order.
        search_strategy: Picks the tools that match a query; a :class:`KeywordToolSearchStrategy` unless set.

    Returns:
        The ``search_tools`` tool.
    """
    strategy = search_strategy or KeywordToolSearchStrategy()

    @tool(
        name=SEARCH_TOOLS_TOOL_NAME,
        description="Load tools whose parameters are not shown yet, so you can call them: name them, or search their "
        "names and descriptions and load the best matches. Load every tool you need in one call.",
        context=True,
    )
    async def search_tools(
        tool_context: ToolContext,
        query: str | None = None,
        names: list[str] | None = None,
        limit: int | None = None,
    ) -> ToolResult:
        """Load deferred tools by name or by a search.

        Args:
            tool_context: Injected by the framework. Not user-facing.
            query: Words to search the tools for.
            names: Exact names of tools to load.
            limit: Most tools a query loads; 5 by default, 20 at most.
        """
        _check_input(tool_context.tool_use["input"])
        agent = tool_context.agent
        deferred = list(deferred_tools(agent))
        loaded = loadable_names(agent, deferred, names or [])
        search_query = (query or "").strip()
        if not loaded and not search_query:
            raise ValueError("Nothing loaded: name the tools to load, or search for them with a query.")
        candidates = [
            agent.tool_registry.registry[name]
            for name in deferred
            if name not in loaded and name in agent.tool_registry.registry
        ]
        search_context = ToolSearchContext(
            query=search_query,
            tools=candidates,
            limit=limit if limit is not None else _DEFAULT_LIMIT,
            agent=agent,
            cancel_signal=tool_context.cancel_signal,
            invocation_context=tool_context.invocation_context,
        )
        found = await _searched(strategy, search_context) if search_query else []
        if not loaded and not found:
            raise ValueError(
                f'Nothing loaded: no tool matches "{search_query}". Search with other words, or name the tools.'
            )
        return {
            "toolUseId": tool_context.tool_use["toolUseId"],
            "status": "success",
            "content": [{"toolReference": {"name": name}} for name in [*loaded, *found]],
        }

    properties = search_tools.tool_spec["inputSchema"]["json"]["properties"]
    properties["limit"].update(minimum=1, maximum=_MAX_LIMIT)  # the decorator can't express it
    for schema in properties.values():
        schema.pop("default", None)  # a null default invites the null the tool rejects
    _SEARCH_TOOLS.add(search_tools)
    return search_tools


def _check_input(tool_input: dict[str, Any]) -> None:
    """Reject input strands-ts's schema rejects and the decorator's coercion would let through.

    That is a ``null`` field, or a ``limit`` that isn't a whole number from 1 to 20, such as ``"2"`` or ``true``.

    Raises:
        ValueError: Naming the field and the value the model sent.
    """
    for name in ("query", "names"):
        if name in tool_input and tool_input[name] is None:
            raise ValueError(f"{name}=null is invalid: leave it out instead")
    if "limit" not in tool_input:
        return
    limit = tool_input["limit"]
    whole = isinstance(limit, int | float) and not isinstance(limit, bool) and float(limit).is_integer()
    if not whole or not 1 <= limit <= _MAX_LIMIT:
        shown = json.dumps(limit, default=repr)
        raise ValueError(f"limit={shown} is invalid: expected a whole number from 1 to {_MAX_LIMIT}")


async def _searched(strategy: ToolSearchStrategy, context: ToolSearchContext) -> list[str]:
    """The names of the tools the strategy picked that the search may return, each once, at most ``limit`` of them.

    A strategy that declines leaves the search to the keywords.
    """
    picked = await strategy.search(context)
    if picked is None:
        picked = _keyword_search(context.query, context.tools, context.limit)
    picked = list(picked)
    offered = {id(tool) for tool in context.tools}
    seen: set[int] = set()
    found = []
    for candidate in picked:
        if id(candidate) in offered and id(candidate) not in seen:
            seen.add(id(candidate))
            found.append(candidate)
    if len(found) < len(picked):
        warnings.warn(
            f"search_strategy=<{type(strategy).__name__}> | search strategy returned tools it was not given or "
            "repeated a tool | loading the others",
            stacklevel=1,
        )
    return [candidate.tool_name for candidate in found[: context.limit]]


def tool_listing(tools: Sequence[ToolSpec], context_window: int) -> str:
    """A listing of the deferred tools for a model whose API hides them, in tool order.

    Each name with the first sentence of its description when they all fit the budget, names alone when only those
    fit, and otherwise the names that fit followed by a count of the rest. The budget is 1% of the context window, so
    the same tools and model always give the same listing.
    """
    budget = math.floor(context_window * _LISTING_SHARE * 4)
    described = "\n".join(f"- {spec['name']}{_first_sentence(spec.get('description'))}" for spec in tools)
    if _utf16_length(described) <= budget:
        return described
    names = [spec["name"] for spec in tools]
    if _utf16_length(", ".join(names)) <= budget:
        return ", ".join(names)
    shown: list[str] = []
    for name in names:
        if _utf16_length(_names_and_more([*shown, name], len(names))) > budget:
            break
        shown.append(name)
    return _names_and_more(shown, len(names))


def _utf16_length(text: str) -> int:
    """Length in UTF-16 code units, as TypeScript measures the listing budget."""
    return len(text.encode("utf-16-le")) // 2


def loader_for(tool_search: str | None) -> str:
    """The loader a call carries: ``search_tools`` when it searches, ``load_tools`` otherwise."""
    return SEARCH_TOOLS_TOOL_NAME if tool_search else LOAD_TOOLS_TOOL_NAME


def loader_listing(tool_search: str | None, deferred: Sequence[ToolSpec], context_window: int) -> str:
    """The listing a call's loader shows of the deferred tools, for a model whose API hides them.

    ``load_tools`` takes only names, so it lists every deferred tool with its description; ``search_tools`` lists them
    as :func:`tool_listing` does.
    """
    if tool_search:
        return tool_listing(deferred, context_window)
    return "\n".join(f"- {spec['name']}: {spec['description']}" for spec in deferred)


def with_tool_listing(description: str, listing: str) -> str:
    """A loader's description with a listing of the deferred tools after it, for a model whose API hides them."""
    return f"{description}\n\nTools you can load:\n{listing}"


def _keyword_search(query: str, tools: Sequence[AgentTool], limit: int) -> list[AgentTool]:
    """At most ``limit`` tools that match a query, best first, as :class:`KeywordToolSearchStrategy` describes."""
    fields = [(_words(candidate.tool_name), _words(candidate.tool_spec.get("description", ""))) for candidate in tools]
    lengths = [_NAME_WEIGHT * len(names) + len(description) for names, description in fields]
    average_length = sum(lengths) / max(len(tools), 1) or 1
    scores = [math.inf if candidate.tool_name.lower() == query.lower() else 0.0 for candidate in tools]
    for word in dict.fromkeys(word for word in _words(query) if word not in STOP_WORDS):
        frequencies = [
            _NAME_WEIGHT * _occurrences(names, word) + _occurrences(description, word) for names, description in fields
        ]
        matching = sum(1 for frequency in frequencies if frequency > 0)
        if matching == 0:
            continue
        idf = math.log((len(tools) - matching + 0.5) / (matching + 0.5) + 1)
        for index, frequency in enumerate(frequencies):
            norm = _BM25_K1 * (1 - _BM25_B + _BM25_B * lengths[index] / average_length)
            scores[index] += idf * frequency * (_BM25_K1 + 1) / (frequency + norm)
    ranked = sorted((index for index, score in enumerate(scores) if score > 0), key=lambda index: -scores[index])
    return [tools[index] for index in ranked[:limit]]


def _words(text: str) -> list[str]:
    """The lowercase words of a text, with ``snake_case``, ``kebab-case`` and ``camelCase`` names split into theirs."""
    spaced = "".join(
        f" {char}" if index > 0 and _starts_word(text[index - 1], char) else char for index, char in enumerate(text)
    )
    return [word for word in re.split(r"[\W_]+", spaced.lower()) if len(word) > 1]


def _starts_word(previous: str, char: str) -> bool:
    """Whether an uppercase letter after a lowercase letter or a number starts a ``camelCase`` word."""
    return unicodedata.category(char) == "Lu" and (
        unicodedata.category(previous) == "Ll" or unicodedata.category(previous)[0] == "N"
    )


def _occurrences(field_words: Sequence[str], word: str) -> int:
    """How many of the words are this one, a plural ``s`` aside, or begin with it when it has at least 3 letters."""
    stem = _singular(word)
    return sum(
        1
        for field_word in field_words
        if _singular(field_word) == stem or (len(word) >= 3 and field_word.startswith(word))
    )


def _singular(word: str) -> str:
    return word[:-1] if len(word) > 3 and word.endswith("s") else word


def _names_and_more(shown: Sequence[str], total: int) -> str:
    """Some of the names, and how many of the rest a search finds."""
    if not shown:
        return f"{total} tools; search to find them"
    return f"{', '.join(shown)}, and {total - len(shown)} more; search to find them"


def _first_sentence(description: str | None) -> str:
    """``: `` and the first sentence of a description, cut at 120 characters; empty without one.

    A period after ``e.g.``, ``i.e.``, ``etc.`` or ``vs.`` doesn't end the sentence.
    """
    text = " ".join((description or "").split())
    if not text:
        return ""
    match = _FIRST_SENTENCE.match(text)
    sentence = match.group(0) if match else text
    return f": {sentence if len(sentence) <= _SENTENCE_LIMIT else sentence[: _SENTENCE_LIMIT - 1] + '…'}"
