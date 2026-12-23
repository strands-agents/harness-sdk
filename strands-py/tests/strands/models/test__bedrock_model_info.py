import pytest

from strands.models._bedrock_model_info import bedrock_model_info


@pytest.mark.parametrize(
    ("model_id", "exp_max_output_tokens"),
    [
        ("claude-sonnet-4-6", 64_000),
        ("global.anthropic.claude-sonnet-4-6", 64_000),
        ("anthropic.claude-sonnet-4-6-v1:0", 64_000),
        (
            "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6",
            64_000,
        ),
        ("claude-sonnet-4-60", None),
        ("my-claude-sonnet-4-6", None),
        ("arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123", None),
        (None, None),
    ],
)
def test_bedrock_model_info_resolves_only_sonnet_4_6_ids_and_inference_profiles(model_id, exp_max_output_tokens):
    info = bedrock_model_info(model_id)
    tru_max_output_tokens = info.limits.max_output_tokens if info else None

    assert tru_max_output_tokens == exp_max_output_tokens
