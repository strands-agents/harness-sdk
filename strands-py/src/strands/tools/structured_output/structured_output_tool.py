"""Deprecated: StructuredOutputTool is internal. Pass structured_output_model to the agent instead."""

import warnings
from typing import Any

from . import _structured_output_tool


def __getattr__(name: str) -> Any:
    if not hasattr(_structured_output_tool, name):
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    warnings.warn(
        f"{__name__} is internal and will be removed in v2.0.0. Pass structured_output_model to the agent instead.",
        DeprecationWarning,
        stacklevel=2,
    )
    return getattr(_structured_output_tool, name)


__all__: list[str] = []
