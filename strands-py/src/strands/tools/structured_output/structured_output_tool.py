"""Deprecated: StructuredOutputTool is internal. Pass structured_output_model to the agent instead."""

import warnings
from typing import Any

from . import _structured_output_tool

_DEPRECATED_NAMES = ("StructuredOutputTool", "_TOOL_SPEC_CACHE")


def __getattr__(name: str) -> Any:
    if name in _DEPRECATED_NAMES:
        warnings.warn(
            f"{name} is internal and will be removed from {__name__} in v2.0.0. "
            "Pass structured_output_model to the agent instead.",
            DeprecationWarning,
            stacklevel=2,
        )
        return getattr(_structured_output_tool, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__: list[str] = []
