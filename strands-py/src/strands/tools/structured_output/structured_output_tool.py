"""Deprecated: StructuredOutputTool is internal. Pass structured_output_model to the agent instead."""

import warnings
from typing import Any

from . import _structured_output_tool


def __getattr__(name: str) -> Any:
    if name != "StructuredOutputTool":
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    warnings.warn(
        f"{name} is internal and will be removed from {__name__} in v2.0.0. "
        "Pass structured_output_model to the agent instead.",
        DeprecationWarning,
        stacklevel=2,
    )
    return _structured_output_tool.StructuredOutputTool


__all__: list[str] = []
