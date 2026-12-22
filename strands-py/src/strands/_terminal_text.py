"""Removal of terminal control sequences from untrusted text."""

from typing import Literal

_ScanState = Literal["text", "escape", "csi", "string", "string_escape"]

_BEL = "\x07"
_ESC = "\x1b"
_C1_CSI = 0x9B
_C1_STRING_TERMINATOR = 0x9C
_C1_STRING_OPENERS = frozenset({0x90, 0x9D, 0x9E, 0x9F})
_STRING_INTRODUCERS = frozenset({"]", "P", "^", "_"})


def sanitize_terminal_text(text: str) -> str:
    """Remove terminal control sequences and control characters from text before it reaches a terminal.

    Drops ``ESC`` together with the CSI sequence or OSC/DCS/PM/APC string it opens, the C1 equivalents,
    and any other C0/C1 control character. Newlines and tabs are kept.

    Args:
        text: Text that may come from an untrusted source such as a model provider or MCP server.

    Returns:
        The text with every terminal control sequence removed.
    """
    state: _ScanState = "text"
    result: list[str] = []

    for character in text:
        code = ord(character)
        if state == "csi":
            if 0x40 <= code <= 0x7E:
                state = "text"
            continue
        if state == "string":
            if character == _BEL or code == _C1_STRING_TERMINATOR:
                state = "text"
            elif character == _ESC:
                state = "string_escape"
            continue
        if state == "string_escape":
            state = "text" if character == "\\" or code == _C1_STRING_TERMINATOR else "string"
            continue
        if state == "escape":
            state = "csi" if character == "[" else "string" if character in _STRING_INTRODUCERS else "text"
            continue

        if character == _ESC:
            state = "escape"
        elif code == _C1_CSI:
            state = "csi"
        elif code in _C1_STRING_OPENERS:
            state = "string"
        elif character in "\n\t" or (code >= 0x20 and (code < 0x7F or code > 0x9F)):
            result.append(character)

    return "".join(result)


def sanitize_terminal_label(text: str) -> str:
    """Sanitize text for a single-line label such as a tool name, so it cannot add lines to terminal output.

    Args:
        text: Text that may come from an untrusted source such as a model provider or MCP server.

    Returns:
        The sanitized text with newlines and tabs replaced by spaces.
    """
    return sanitize_terminal_text(text).replace("\n", " ").replace("\t", " ")
