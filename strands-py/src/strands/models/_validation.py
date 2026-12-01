"""Configuration validation utilities for model providers."""

import dataclasses
import logging
import re
import warnings
from collections import Counter
from collections.abc import Collection, Mapping
from typing import Any

from typing_extensions import get_type_hints

from ..types.citations import SearchResultBlock
from ..types.content import ContentBlock, Messages
from ..types.tools import ToolChoice, ToolResultContent
from .model import CacheConfig

# Matches AWS region identifiers such as us-east-1, ap-southeast-1, and us-gov-east-1.
# ``\A``/``\Z`` anchor the whole string (``$`` would allow a trailing newline) and ``[0-9]``
# keeps digits ASCII (``\d`` also matches Unicode digits), so the pattern is self-anchored
# and safe regardless of which match method a caller uses.
_VALID_REGION = re.compile(r"\A[a-z]{2}(-[a-z]+)+-[0-9]+\Z")


def validate_region(region: str) -> str:
    """Validate an AWS region before it is interpolated into a service endpoint URL.

    Providers that build an endpoint URL by interpolating a region (e.g.
    ``https://bedrock-mantle.{region}.api.aws``) must call this first. Without it, a
    malformed region containing URL control characters (``@``, ``:``, ``/``, ``#``) can
    re-point a signed request to a non-AWS host, exfiltrating credentials.

    Args:
        region: The AWS region identifier to validate.

    Returns:
        The validated region, so callers can validate and assign in one expression.

    Raises:
        ValueError: If ``region`` is not a well-formed AWS region identifier.
    """
    if not isinstance(region, str) or not _VALID_REGION.fullmatch(region):
        raise ValueError(f"invalid AWS region: {region!r}")
    return region


def validate_config_keys(config_dict: Mapping[str, Any], config_class: type) -> None:
    """Validate that config keys match the TypedDict fields.

    Args:
        config_dict: Dictionary of configuration parameters
        config_class: TypedDict class to validate against
    """
    valid_keys = set(get_type_hints(config_class).keys())
    provided_keys = set(config_dict.keys())
    invalid_keys = provided_keys - valid_keys

    if invalid_keys:
        warnings.warn(
            f"Invalid configuration parameters: {sorted(invalid_keys)}."
            f"\nValid parameters are: {sorted(valid_keys)}."
            f"\n"
            f"\nSee https://github.com/strands-agents/harness-sdk/issues/815",
            stacklevel=4,
        )


def warn_on_tool_choice_not_supported(tool_choice: ToolChoice | None) -> None:
    """Emits a warning if a tool choice is provided but not supported by the provider.

    Args:
        tool_choice: the tool_choice provided to the provider
    """
    if tool_choice:
        warnings.warn(
            "A ToolChoice was provided to this provider but is not supported and will be ignored",
            stacklevel=4,
        )


def _cache_config_fields_set(cache_config: CacheConfig) -> set[str]:
    """Return the names of cache_config fields the caller set to a non-default value."""
    return {
        field.name for field in dataclasses.fields(cache_config) if getattr(cache_config, field.name) != field.default
    }


def warn_on_cache_config_not_supported(
    cache_config: CacheConfig | None,
    provider: str,
    *,
    supported: Collection[str],
    stacklevel: int = 4,
) -> None:
    """Warn once about supplied cache_config fields a provider does not support.

    Args:
        cache_config: The provider's configured cache settings, if any. ``None`` is a no-op, so callers
            can pass an unset config directly without guarding it.
        provider: Human-readable provider name for the warning message.
        supported: Names of ``CacheConfig`` fields the provider applies; the rest are the no-ops.
        stacklevel: Frames to skip so the warning points at the caller. Defaults to 4, correct when a
            mapper one frame below ``format_request`` invokes this.
    """
    if cache_config is None:
        return
    unsupported = sorted(field for field in _cache_config_fields_set(cache_config) if field not in supported)
    if unsupported:
        warnings.warn(
            f"cache_config fields {unsupported} have no effect on {provider}, which does not support them; "
            "they will be ignored.",
            stacklevel=stacklevel,
        )


def _warn_on_deprecated_cache_tools(config_dict: Mapping[str, Any], *, stacklevel: int = 4) -> None:
    """Warn that the model-level ``cache_tools`` option is deprecated.

    Args:
        config_dict: The model configuration being set.
        stacklevel: Frames to skip so the warning points at the caller rather than the SDK internals.
            Providers pass the depth for their own call site, which differs by how deeply the warning
            is nested below the public entry point.
    """
    if config_dict.get("cache_tools"):
        warnings.warn(
            "cache_tools is deprecated. Use CacheConfig(tools_ttl=...) instead.",
            DeprecationWarning,
            stacklevel=stacklevel,
        )


def _log_skipped_blocks(logger: logging.Logger, skipped: Counter[str]) -> None:
    """Log each skip notice once with the number of blocks it covers.

    Formatters re-format the full history on every request, so a notice logged per skipped block repeats
    for every earlier message on every request. Formatters count notices while they format and call this
    once at the end instead.

    Args:
        logger: The provider module's logger, so records keep the provider's logger name.
        skipped: Count of skipped blocks per notice message.
    """
    for message, count in skipped.items():
        logger.warning("count=<%d> | %s", count, message)


def _has_location_source(content: ContentBlock) -> bool:
    """Check if a content block contains a location source.

    Providers need to explicitly define an implementation to support content locations.

    Args:
        content: Content block to check.

    Returns:
        True if the content block contains an location source, False otherwise.
    """
    if "image" in content:
        return "location" in content["image"].get("source", {})
    if "document" in content:
        return "location" in content["document"].get("source", {})
    if "video" in content:
        return "location" in content["video"].get("source", {})
    if "audio" in content:
        return "location" in content["audio"].get("source", {})
    return False


def _search_result_text(search_result: SearchResultBlock) -> str:
    """Render a search result as text: its source, its title, then its passages."""
    passages = [block["text"] for block in search_result["content"]]
    return "\n".join([f"Source: {search_result['source']}", f"Title: {search_result['title']}", *passages])


def _has_search_result(block: ContentBlock) -> bool:
    """Whether the block is a search result or a tool result that holds one."""
    if "toolResult" in block:
        return any("searchResult" in item for item in block["toolResult"]["content"])
    return "searchResult" in block


def _with_search_results_as_text(block: ContentBlock) -> ContentBlock:
    """The block with a search result, its own or any in its tool result, replaced by a text block."""
    if "searchResult" in block:
        return {"text": _search_result_text(block["searchResult"])}
    if "toolResult" not in block:
        return block
    tool_result = block["toolResult"]
    content: list[ToolResultContent] = [
        {"text": _search_result_text(item["searchResult"])} if "searchResult" in item else item
        for item in tool_result["content"]
    ]
    return {**block, "toolResult": {**tool_result, "content": content}}


def _search_results_as_text(messages: Messages) -> Messages:
    """The messages with each search result, in a message or in a tool result, replaced by a text block.

    For providers whose API has no search result block: the model still reads the source, title, and passages, but
    cannot cite them.

    Args:
        messages: The messages to send. They are never changed.

    Returns:
        The messages to format.
    """
    if not any(_has_search_result(block) for message in messages for block in message["content"]):
        return messages
    return [
        {**message, "content": [_with_search_results_as_text(block) for block in message["content"]]}
        for message in messages
    ]
