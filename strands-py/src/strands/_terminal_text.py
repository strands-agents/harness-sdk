"""Removal of terminal control characters from untrusted text."""

import re

# Every C0 control except tab and newline, plus DEL and C1. Without ESC and C1 no escape sequence can run.
_CONTROL_CHARACTERS = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


def sanitize_terminal_text(text: str) -> str:
    """Remove control characters from text before it reaches a terminal, so it cannot carry escape sequences.

    Newlines and tabs are kept. The printable payload of a removed sequence stays visible.

    Args:
        text: Text that may come from an untrusted source such as a model provider or MCP server.

    Returns:
        The text without control characters.
    """
    return _CONTROL_CHARACTERS.sub("", text)


def sanitize_terminal_label(text: str) -> str:
    """Sanitize text for a single-line label such as a tool name, so it cannot add lines to terminal output.

    Args:
        text: Text that may come from an untrusted source such as a model provider or MCP server.

    Returns:
        The sanitized text with newlines and tabs replaced by spaces.
    """
    return sanitize_terminal_text(text).replace("\n", " ").replace("\t", " ")
