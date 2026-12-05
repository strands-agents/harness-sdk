import pytest

from strands.models._stop_details import to_stop_details


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (
            {"type": "refusal", "category": "cyber", "explanation": "why"},
            {"type": "refusal", "category": "cyber", "explanation": "why"},
        ),
        (
            {"type": "refusal", "category": None, "explanation": None},
            {"type": "refusal", "category": None, "explanation": None},
        ),
        ({"type": "refusal", "category": 7}, {"type": "refusal"}),
        ({"type": "refusal"}, {"type": "refusal"}),
        ({"category": "cyber"}, None),
        ({"type": 1}, None),
        (None, None),
        ("refusal", None),
        (["refusal"], None),
    ],
)
def test_to_stop_details_reads_only_well_formed_fields_when_given_raw_value(raw, expected):
    assert to_stop_details(raw) == expected
