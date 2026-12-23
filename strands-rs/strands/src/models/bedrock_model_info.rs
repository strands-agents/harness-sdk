//! Model facts specific to Amazon Bedrock routes.

use super::model_info::{ModelInfo, ModelLimits};

/// Bedrock caps Sonnet 4.6 at 64K output tokens while the Claude API accepts 128K.
/// <https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-6.html>
const BEDROCK_OUTPUT_LIMITS: [(&str, u64); 1] = [("claude-sonnet-4-6", 64_000)];

/// Facts that differ between Amazon Bedrock and the model's other providers.
pub(crate) fn bedrock_model_info(model_id: &str) -> Option<ModelInfo> {
    let normalized = model_id.to_lowercase();
    BEDROCK_OUTPUT_LIMITS
        .iter()
        .find(|(model_name, _)| matches_model(&normalized, model_name))
        .map(|(_, max_output_tokens)| ModelInfo {
            limits: ModelLimits {
                max_output_tokens: Some(*max_output_tokens),
                ..ModelLimits::default()
            },
            ..ModelInfo::default()
        })
}

/// Whether an ID or inference-profile ARN names this model without matching a longer model name.
fn matches_model(model_id: &str, model_name: &str) -> bool {
    model_id.split(['.', '/']).any(|segment| {
        segment == model_name
            || segment
                .strip_prefix(model_name)
                .is_some_and(|suffix| matches!(suffix.as_bytes().first(), Some(b'-' | b'@' | b':')))
    })
}

#[cfg(test)]
mod tests;
