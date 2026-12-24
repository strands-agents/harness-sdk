import pytest

from strands._terminal_text import sanitize_terminal_label, sanitize_terminal_text


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("shell", "shell"),
        ("a\x1b]52;c;eA==\x07b", "a]52;c;eA==b"),
        ("a\x1b[2Kb", "a[2Kb"),
        ("a\x1b[201~b", "a[201~b"),
        ("a\x9b2Kb", "a2Kb"),
        ("a\x9d52;c;x\x9cb", "a52;c;xb"),
        ("a\x00\r\x08\x7f\x85b", "ab"),
    ],
)
def test_removes_control_characters(raw, expected):
    assert sanitize_terminal_text(raw) == expected


def test_keeps_newlines_tabs_and_non_ascii_text():
    assert sanitize_terminal_text("line\n\tcafé 🐸") == "line\n\tcafé 🐸"


def test_label_replaces_newlines_and_tabs_with_spaces():
    assert sanitize_terminal_label("calc\n✓ done\t\x1b[2Kx") == "calc ✓ done [2Kx"
