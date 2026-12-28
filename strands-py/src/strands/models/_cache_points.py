"""Cache point placement rules shared by the providers that place their own cache points.

Each provider decides when to cache and translates the points to its wire format; the rules for where a point may
go, how many a request carries and which TTL it gets live here so they stay the same across providers.
"""

import functools
import logging
import warnings
from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any, NamedTuple, TypeVar

from ..types.content import CachePoint, ContentBlock, Message, Messages, SystemContentBlock
from ._model_proxy import _latest_user_index

if TYPE_CHECKING:
    from .model import CacheConfig, CacheToolsConfig

logger = logging.getLogger(__name__)

# Anthropic, Bedrock (Converse) and Vertex AI reject a request with more cache points than this.
MAX_CACHE_POINTS = 4

_BlockT = TypeVar("_BlockT", ContentBlock, SystemContentBlock)
_PartT = TypeVar("_PartT")


# The TTLs with a known duration, ranked shortest first. A point with no TTL takes the five-minute default.
_TTL_RANK = {"5m": 0, "1h": 1}

# The cache sections, in the order providers read their checkpoints.
_SECTIONS = ("tools_ttl", "system_prompt_ttl", "messages_ttl")


class SectionTTLs(NamedTuple):
    """The TTL of each cache section, in the order providers read their checkpoints. None is the provider default."""

    tools: str | None
    system_prompt: str | None
    messages: str | None


def defaults_tools_point(
    cache_config: "CacheConfig | None", cache_tools: "str | CacheToolsConfig | None" = None
) -> bool:
    """Whether the tools are cached by default: a ``cache_config`` without ``tools_ttl`` or ``cache_tools`` set."""
    return cache_config is not None and cache_config.tools_ttl is None and not cache_tools


def section_ttls(cache_config: "CacheConfig", cache_tools: "str | CacheToolsConfig | None" = None) -> SectionTTLs:
    """The TTL of each cache section, resolved so that no checkpoint carries a longer TTL than one ahead of it.

    Checkpoints are read in the order tools, system prompt, messages, and Anthropic and Bedrock reject a longer TTL
    after a shorter one. A TTL set on a section itself is kept as written. A section that only inherits
    ``cache_config.ttl`` or the provider default bends to fit: it is raised to a longer TTL set on a later section, or
    lowered to a shorter TTL set on an earlier one, with a warning either way; a tools section the caller never
    configured bends with a debug log instead. TTLs other than ``"5m"`` and ``"1h"`` take no part in the ordering. A
    disabled section takes no part either, and keeps the TTL it would inherit.

    Args:
        cache_config: The caller's cache configuration.
        cache_tools: The deprecated model-level ``cache_tools``, standing in for an unset ``tools_ttl``.

    Returns:
        The TTL of each section.

    Raises:
        ValueError: When TTLs set on two sections put a longer one after a shorter one.
    """
    tools_ttl = cache_config.tools_ttl
    from_cache_tools = tools_ttl is None and bool(cache_tools)
    tools_defaulted = defaults_tools_point(cache_config, cache_tools)
    if tools_ttl is None and cache_tools:
        tools_ttl = (None if isinstance(cache_tools, str) else cache_tools.ttl) or True
    elif tools_defaulted:
        tools_ttl = True
    # The setting a caller wrote, so an error names the field they can change.
    fields = (
        "cache_tools" if from_cache_tools else "cache_config.tools_ttl",
        *(f"cache_config.{n}" for n in _SECTIONS[1:]),
    )
    values = (tools_ttl, cache_config.system_prompt_ttl, cache_config.messages_ttl)
    enabled = (tools_ttl not in (None, False), values[1] is not False, values[2] is not False)
    # An empty string is no TTL of the section's own, so it inherits like an unset one.
    own = [isinstance(value, str) and value != "" for value in values]
    ttls = [value if isinstance(value, str) and value else (cache_config.ttl or None) for value in values]
    ranks = [_TTL_RANK.get(ttl or "5m") if on else None for ttl, on in zip(ttls, enabled, strict=True)]
    ranked = [(index, rank) for index, rank in enumerate(ranks) if own[index] and rank is not None]

    for position, (later, later_rank) in enumerate(ranked):
        earlier = next((index for index, rank in ranked[:position] if rank < later_rank), None)
        if earlier is not None:
            raise ValueError(
                f"{fields[earlier]}=<{ttls[earlier]}> is shorter than {fields[later]}=<{ttls[later]}> | cache"
                " checkpoints are read as tools, system prompt, messages, and a longer ttl may not follow a shorter one"
            )

    for index, rank in enumerate(ranks):
        if own[index] or rank is None:
            continue
        floor = next((other for other, other_rank in ranked if other > index and other_rank > rank), None)
        cap = next((other for other, other_rank in reversed(ranked) if other < index and other_rank < rank), None)
        # Caller depth varies, so stacklevel=1 pins dedup to these lines (once per distinct config shape).
        if floor is not None:
            message = (
                f"section=<{_SECTIONS[index]}>, ttl=<{ttls[index] or 'default'}>, {_SECTIONS[floor]}=<{ttls[floor]}> |"
                " raised the inherited cache ttl, a longer ttl may not follow a shorter one"
            )
            # A tools section the caller never configured is only logged: there is nothing for them to change.
            if index == 0 and tools_defaulted:
                logger.debug(message)
            else:
                warnings.warn(message, stacklevel=1)
            ttls[index] = ttls[floor]
        elif cap is not None:
            warnings.warn(
                f"section=<{_SECTIONS[index]}>, ttl=<{ttls[index]}>, {_SECTIONS[cap]}=<{ttls[cap]}> | lowered the"
                " inherited cache ttl, a longer ttl may not follow a shorter one",
                stacklevel=1,
            )
            ttls[index] = ttls[cap]

    return SectionTTLs(*ttls)


def check_section_ttls(config: Mapping[str, Any]) -> None:
    """Raise when a model config's ``cache_config`` and deprecated ``cache_tools`` put TTLs out of order.

    ``CacheConfig`` checks its own fields when it is built, but cannot see a model-level ``cache_tools``.

    Args:
        config: The model config, with any pending update merged in.

    Raises:
        ValueError: When TTLs set on two sections put a longer one after a shorter one.
    """
    if (cache_config := config.get("cache_config")) is not None:
        section_ttls(cache_config, config.get("cache_tools"))


def limit_cache_points(
    sections: Sequence[list[_PartT]],
    conversation_start: int,
    is_point: Callable[[_PartT], bool],
    point_ttl: Callable[[_PartT], str | None],
    without_point: Callable[[_PartT], _PartT | None],
    *,
    default_tools_point: bool = False,
) -> list[list[_PartT]] | None:
    """The sections with the cache points over ``MAX_CACHE_POINTS`` dropped, the earliest first.

    A point caches everything ahead of it, so a dropped point's content stays in the prefix a later point caches.
    The last point ahead of the conversation (covering tools and system, which every call reads) and the last point
    in the conversation are always kept. So is the last ``"1h"`` point, which is often the earliest, so that a 1h TTL
    the caller set still caches its prefix for an hour. Dropping points keeps the TTLs of the rest in order. Parts are
    never changed.

    Args:
        sections: The request's parts in request order: tools, then system, then each message.
        conversation_start: The index of the first section that belongs to the conversation.
        is_point: Whether a part carries a cache point.
        point_ttl: The TTL of a part's cache point, or None when it has none.
        without_point: The part without its cache point, or None to drop the whole part.
        default_tools_point: Whether the provider placed the last point in the tools section for a caller who never
            configured tool caching. Dropping it is logged at debug level, not warned. Points the caller placed on
            earlier tools are still warned about.

    Returns:
        The sections with the extra points dropped, or None when the request is within the limit.
    """
    points = [
        (index, part_index)
        for index, parts in enumerate(sections)
        for part_index, part in enumerate(parts)
        if is_point(part)
    ]
    excess = len(points) - MAX_CACHE_POINTS
    if excess <= 0:
        return None
    prefix = [point for point in points if point[0] < conversation_start]
    conversation = [point for point in points if point[0] >= conversation_start]
    long_lived = [(index, part_index) for index, part_index in points if point_ttl(sections[index][part_index]) == "1h"]
    kept = {*prefix[-1:], *conversation[-1:], *long_lived[-1:]}
    dropped = {point for point in points if point not in kept}
    dropped = set(sorted(dropped)[:excess])
    # The provider places its default tools point after every tool the caller could mark, so it is the last one there.
    default = next((point for point in reversed(points) if point[0] == 0), None) if default_tools_point else None
    if default in dropped:
        logger.debug("limit=<%s> | dropped the default tools cache point over the limit", MAX_CACHE_POINTS)
    reported = len(dropped) - (default in dropped)
    if reported:
        # The same request shape repeats every turn, so stacklevel=1 pins dedup to this line (once per count).
        warnings.warn(
            f"count=<{reported}>, limit=<{MAX_CACHE_POINTS}> | dropped the earliest cache points over the limit, a"
            " later point caches their content",
            stacklevel=1,
        )
    limited: list[list[_PartT]] = []
    for index, parts in enumerate(sections):
        kept_parts: list[_PartT] = []
        for part_index, part in enumerate(parts):
            if (index, part_index) in dropped:
                if (stripped := without_point(part)) is None:
                    continue
                part = stripped
            kept_parts.append(part)
        limited.append(kept_parts)
    return limited


def cache_point(ttl: str | None) -> CachePoint:
    """A default cache point, carrying ``ttl`` when one is given."""
    return CachePoint(type="default", ttl=ttl) if ttl else CachePoint(type="default")


def cache_control(ttl: str | None) -> dict[str, Any]:
    """An Anthropic ``cache_control`` value, carrying ``ttl`` when one is given; ``ephemeral`` is its only type."""
    return {"type": "ephemeral", "ttl": ttl} if ttl else {"type": "ephemeral"}


def with_point_ttls(blocks: list[_BlockT] | None, ttl: str | None) -> list[_BlockT] | None:
    """The blocks with each cache point that carries no TTL given ``ttl``; a TTL the caller wrote is kept.

    Filling in one TTL keeps every point on one lifetime, since the providers reject a longer TTL after a shorter one.
    """
    if not ttl or blocks is None or not any(_lacks_ttl(block) for block in blocks):
        return blocks
    return [_with_ttl(block, ttl) if _lacks_ttl(block) else block for block in blocks]


def step_back_over_documents(content: Sequence[Mapping[str, Any]], index: int) -> int:
    """Step a cache point index back over the adjacent run of non-PDF documents directly ahead of it.

    Claude on Bedrock only rejects a cache point *directly* preceded by a non-PDF document; moving further would
    evict durable content - usually the document itself, the expensive part - from the cached prefix for no reason.
    """
    while index > 0 and "document" in content[index - 1] and content[index - 1]["document"].get("format", "") != "pdf":
        index -= 1
    return index


def system_with_cache_point(
    system_prompt: str | None, system_prompt_content: list[SystemContentBlock] | None, point: CachePoint
) -> list[SystemContentBlock] | None:
    """The system prompt content ending in ``point``, unless it is empty or already has a cache point."""
    content = system_prompt_content if system_prompt_content is not None else []
    if system_prompt_content is None and system_prompt:
        content = [SystemContentBlock(text=system_prompt)]
    if not content or any("cachePoint" in block for block in content):
        return system_prompt_content
    return [*content, SystemContentBlock(cachePoint=point)]


def messages_with_cache_point(
    messages: Messages,
    dynamic_trailing_blocks: int,
    point: CachePoint,
    boundary_rule: Callable[[list[ContentBlock], int], int] | None = None,
) -> Messages:
    """The messages with ``point`` in the latest user message ahead of its rebuilt trailing blocks.

    ``boundary_rule`` moves the point earlier where the backend rejects it. The latest user message is unchanged
    when it already has a cache point or the point would come first, and the input is never changed.
    """
    latest_user = _latest_user_index(messages)
    if latest_user == -1:
        return messages
    content = messages[latest_user]["content"]
    boundary = len(content) - dynamic_trailing_blocks
    if boundary_rule is not None:
        boundary = boundary_rule(content, boundary)
    if boundary <= 0 or any("cachePoint" in block for block in content):
        return messages
    marked: Message = {
        **messages[latest_user],
        "content": [*content[:boundary], ContentBlock(cachePoint=point), *content[boundary:]],
    }
    return [*messages[:latest_user], marked, *messages[latest_user + 1 :]]


def with_placed_points_normalized(messages: Messages, ttl: str | None, *, step_back: bool, align_ttl: bool) -> Messages:
    """The messages with each caller-placed cache point moved back over documents where asked, and its TTL aligned.

    With ``align_ttl`` every message point takes ``ttl``, the messages section's TTL, as the automatic point does:
    the providers reject a longer TTL after a shorter one, and the automatic points ahead of it carry the section
    TTLs. Without it the caller's TTL is kept. With ``step_back`` a point moves back over the non-PDF documents
    directly ahead of it; one with nothing ahead of it is dropped, since there is no prefix to cache. The input is
    never changed.
    """
    if not any("cachePoint" in block for message in messages for block in message["content"]):
        return messages
    normalize = functools.partial(_normalized_points, ttl=ttl, step_back=step_back, align_ttl=align_ttl)
    return [{**message, "content": normalize(message["content"])} for message in messages]


def _normalized_points(
    content: list[ContentBlock], *, ttl: str | None, step_back: bool, align_ttl: bool
) -> list[ContentBlock]:
    """``content`` with its cache points normalized as :func:`with_placed_points_normalized` describes."""
    result: list[ContentBlock] = []
    for block in content:
        if "cachePoint" not in block:
            result.append(block)
            continue
        index = step_back_over_documents(result, len(result)) if step_back else len(result)
        if index == 0:
            logger.warning("removed a cache point with no content ahead of it")
            continue
        result.insert(
            index, ContentBlock(cachePoint=_aligned(block["cachePoint"], ttl) if align_ttl else block["cachePoint"])
        )
    return result


def _aligned(point: CachePoint, ttl: str | None) -> CachePoint:
    """``point`` with the TTL ``ttl``, logging when that replaces the TTL the caller wrote."""
    if point.get("ttl") != ttl:
        logger.debug("ttl=<%s>, placed_ttl=<%s> | replaced the cache point ttl", ttl, point.get("ttl"))
    return cache_point(ttl)


def _lacks_ttl(block: Mapping[str, Any]) -> bool:
    return "cachePoint" in block and not block["cachePoint"].get("ttl")


def _with_ttl(block: _BlockT, ttl: str) -> _BlockT:
    return {**block, "cachePoint": {**block["cachePoint"], "ttl": ttl}}
