"""Tests for the shared line splitter used by the read and write vended tools."""

import pytest

from strands.vended_tools._lines import split_lines


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        ("", []),
        ("a", ["a"]),
        ("a\nb", ["a", "b"]),
        ("a\nb\n", ["a", "b"]),
        ("a\n\n", ["a", ""]),
        ("\n", [""]),
        ("\n\n", ["", ""]),
        ("a\r\nb\r\n", ["a\r", "b\r"]),
    ],
)
def test_split_lines(content, expected):
    assert split_lines(content) == expected
