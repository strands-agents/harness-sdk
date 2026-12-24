import pytest

from strands.models._structured_output import _repeated_json_document


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        ('{"a":1}{"a":1}', ('{"a":1}', 2)),
        (' \n{"a": 1}\t{"a":1}\r\n{"a":1} ', ('{"a": 1}', 3)),
        ("1 1 1", ("1", 3)),
        ('{"a":1}', None),
        ('{"a":1}{"a":2}', None),
        ('{"a":1}{"a":1} junk', None),
        ('{"a":1}{"a":1', None),
        ("", None),
        ("   ", None),
        ('{"a":1}\n' + "[" * 100_000 + "]" * 100_000, None),
    ],
)
def test_repeated_json_document(content, expected):
    assert _repeated_json_document(content) == expected


def test_repeated_json_document_is_linear():
    # one megabyte of "1 1 1 ..." took ~12s when the remainder was re-sliced per document
    assert _repeated_json_document(" ".join(["1"] * 500_000)) == ("1", 500_000)
