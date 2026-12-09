"""Line counting shared across sandbox-routed file tools."""

from __future__ import annotations


def split_lines(content: str) -> list[str]:
    r"""Split text into lines the way ``cat -n`` counts them.

    A trailing newline terminates the last line rather than starting a new one, so
    ``"a\nb\n"`` is two lines. Text that does not end with a newline keeps its
    final partial line. Empty text has no lines at all.

    Args:
        content: The text to split.

    Returns:
        The lines of ``content``, without a trailing empty element.
    """
    if not content:
        return []

    lines = content.split("\n")
    if lines[-1] == "":
        lines.pop()

    return lines
