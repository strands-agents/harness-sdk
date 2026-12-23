//! Tests for the provider-specific Bedrock model facts.

use super::*;

#[test]
fn resolves_only_sonnet_4_6_ids_and_inference_profiles() {
    let cases = [
        ("claude-sonnet-4-6", Some(64_000)),
        ("global.anthropic.claude-sonnet-4-6", Some(64_000)),
        ("anthropic.claude-sonnet-4-6-v1:0", Some(64_000)),
        (
            "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6",
            Some(64_000),
        ),
        ("claude-sonnet-4-60", None),
        ("my-claude-sonnet-4-6", None),
        (
            "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123",
            None,
        ),
    ];

    for (model_id, expected) in cases {
        let limit = bedrock_model_info(model_id).and_then(|info| info.limits.max_output_tokens);
        assert_eq!(limit, expected, "{model_id}");
    }
}
