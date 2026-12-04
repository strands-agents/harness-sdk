//! Reading Anthropic's `stop_details` object (`toStopDetails`).

use crate::types::{JsonValue, StopDetails};

/// Reads a `stop_details` value from an Anthropic response or Bedrock
/// `additionalModelResponseFields`. `None` unless it is an object with a string `type`; a category
/// or explanation that is not a string is dropped.
pub(crate) fn to_stop_details(raw: &JsonValue) -> Option<StopDetails> {
    let raw = raw.as_object()?;
    let kind = raw.get("type")?.as_str()?;
    let text = |key: &str| raw.get(key).and_then(JsonValue::as_str).map(str::to_owned);
    let mut details = StopDetails::new(kind);
    details.category = text("category");
    details.explanation = text("explanation");
    Some(details)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn reads_raw_as_stop_details() {
        let cases = [
            (
                json!({"type": "refusal", "category": "cyber", "explanation": "why"}),
                Some(
                    StopDetails::new("refusal")
                        .with_category("cyber")
                        .with_explanation("why"),
                ),
            ),
            (
                json!({"type": "refusal", "category": null, "explanation": null}),
                Some(StopDetails::new("refusal")),
            ),
            (
                json!({"type": "refusal", "category": 7}),
                Some(StopDetails::new("refusal")),
            ),
            (json!({"category": "cyber"}), None),
            (json!(null), None),
            (json!("refusal"), None),
            (json!(["refusal"]), None),
        ];
        for (raw, expected) in cases {
            assert_eq!(to_stop_details(&raw), expected, "{raw}");
        }
    }
}
