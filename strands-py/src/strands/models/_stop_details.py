"""Parse a provider's ``stop_details`` object."""

from typing import Any

from ..types.event_loop import StopDetails


def to_stop_details(raw: Any) -> StopDetails | None:
    """Read Anthropic's ``stop_details`` object into ``StopDetails``.

    Args:
        raw: The ``stop_details`` value from an Anthropic response or Bedrock ``additionalModelResponseFields``.

    Returns:
        The details, or None when ``raw`` is absent or not a dict with a string ``type``.
    """
    if not isinstance(raw, dict):
        return None
    detail_type = raw.get("type")
    if not isinstance(detail_type, str):
        return None
    details: StopDetails = {"type": detail_type}
    category = raw.get("category")
    if "category" in raw and (category is None or isinstance(category, str)):
        details["category"] = category
    explanation = raw.get("explanation")
    if "explanation" in raw and (explanation is None or isinstance(explanation, str)):
        details["explanation"] = explanation
    return details
