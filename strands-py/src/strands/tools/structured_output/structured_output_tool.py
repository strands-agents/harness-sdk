"""Deprecated: StructuredOutputTool is internal. Pass structured_output_model to the agent instead."""

import warnings
from typing import Any

from . import _structured_output_tool


def __getattr__(name: str) -> Any:
    obj = getattr(_structured_output_tool, name, None)
    if obj is not None:
        warnings.warn(
            f"{name} is internal and will be removed from {__name__} in v2.0.0. "
            "Pass structured_output_model to the agent instead.",
            DeprecationWarning,
            stacklevel=2,
        )
        return obj
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__: list[str] = []
