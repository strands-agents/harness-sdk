"""Line splitting shared across sandbox-routed file tools."""

from __future__ import annotations


def split_lines(content: str) -> list[str]:
    """Split text into lines the way ``cat -n`` counts them, so a trailing newline ends the last line."""
    lines = content.split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines
