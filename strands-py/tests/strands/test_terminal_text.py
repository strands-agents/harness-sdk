import pytest

from strands._terminal_text import sanitize_terminal_label, sanitize_terminal_text


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("a\x1b]52;c;Y3VybA==\x07b", "ab"),
        ("a\x1b]0;title\x1b\\b", "ab"),
        ("a\x1b[2K\x1b[1Gb", "ab"),
        ("a\x1b[201~b", "ab"),
        ("a\x9b2Kb", "ab"),
        ("a\x9d52;c;eA==\x9cb", "ab"),
        ("a\x00\x08\x7f\x85b", "ab"),
        ("a\x1b]52;c;never-ends", "a"),
    ],
)
def test_removes_control_sequences(raw, expected):
    assert sanitize_terminal_text(raw) == expected


def test_keeps_newlines_tabs_and_non_ascii_text():
    assert sanitize_terminal_text("line\n\tcafé 🐸") == "line\n\tcafé 🐸"


def test_label_replaces_newlines_and_tabs_with_spaces():
    assert sanitize_terminal_label("calc\n✓ done\t\x1b[2Kx") == "calc ✓ done x"
