//! Recovery for replayed thinking blocks that a history edit invalidated.
//!
//! Preserved-thinking Claude models bind each thinking block to the content before it. When that
//! content changes, enforcing accounts reject the request unless it asks the API to drop the stale
//! blocks.

#![cfg_attr(
    not(any(feature = "bedrock", feature = "anthropic")),
    allow(dead_code, reason = "the providers that replay thinking use these helpers")
)]

use std::sync::{Mutex, PoisonError};

use indexmap::IndexSet;

use crate::types::{JsonObject, JsonValue};

/// Beta that lets a request drop thinking blocks invalidated by an edit to the history before
/// them (`THINKING_BINDING_BETA`).
pub(crate) const THINKING_BINDING_BETA: &str = "thinking-binding-controls-2026-08-01";

const THINKING_BINDING_ERROR: &str = "bound to a different conversation";

/// Caps a model's stale thinking keys; past it the oldest go first, costing their conversation
/// one rejected request.
const MAX_STALE_THINKING: usize = 4096;

/// Whether the provider rejected a replayed thinking block because history before it changed.
pub(crate) fn is_thinking_binding_error(message: &str) -> bool {
    message.contains(THINKING_BINDING_ERROR)
}

/// The thinking config with stale blocks dropped, or `None` if it cannot or should not change.
/// A caller-set `block_binding` is left as written. Without a config, adaptive thinking is added,
/// since these models think adaptively by default and some reject a config without a type; a
/// forced tool rules thinking out.
pub(crate) fn thinking_with_drop_block(thinking: Option<&JsonValue>, tool_forced: bool) -> Option<JsonObject> {
    let mut thinking = match thinking.filter(|thinking| !thinking.is_null()) {
        Some(thinking) => thinking.as_object()?.clone(),
        None if tool_forced => return None,
        None => serde_json::Map::from_iter([("type".to_owned(), serde_json::json!("adaptive"))]),
    };
    if thinking.contains_key("block_binding") {
        return None;
    }
    thinking.insert(
        "block_binding".to_owned(),
        serde_json::json!({"prefix_mismatch_behavior": "drop_block"}),
    );
    Some(thinking)
}

/// A key per thinking block a formatted request replays: its signature, or a redacted block's
/// data (`replayedThinkingKeys`). Reads Bedrock Converse and Anthropic Messages content.
///
/// Signatures are unique per generation, so keys recorded after one conversation's retry match only
/// requests that replay the same blocks: that conversation's later turns and summaries, or a fork of
/// it.
pub(crate) fn replayed_thinking_keys(model_id: &str, messages: Option<&JsonValue>) -> Vec<String> {
    let blocks = messages
        .and_then(JsonValue::as_array)
        .into_iter()
        .flatten()
        .filter_map(|message| message.get("content").and_then(JsonValue::as_array))
        .flatten();
    blocks
        .filter_map(|block| {
            let key = match block.get("reasoningContent") {
                Some(reasoning) => reasoning
                    .pointer("/reasoningText/signature")
                    .or_else(|| reasoning.get("redactedContent")),
                None => match block.get("type").and_then(JsonValue::as_str) {
                    Some("thinking") => block.get("signature"),
                    Some("redacted_thinking") => block.get("data"),
                    _ => None,
                },
            };
            key.and_then(JsonValue::as_str)
                .filter(|key| !key.is_empty())
                .map(|key| format!("{model_id} {key}"))
        })
        .collect()
}

/// The thinking blocks a binding error showed to be stale, as [`replayed_thinking_keys`] keys,
/// oldest first.
#[derive(Debug, Default)]
pub(crate) struct StaleThinking(Mutex<IndexSet<String>>);

impl StaleThinking {
    /// Whether `messages` replay a block recorded as stale for `model_id`.
    pub(crate) fn replayed_by(&self, model_id: &str, messages: Option<&JsonValue>) -> bool {
        let stale = self.lock();
        !stale.is_empty()
            && replayed_thinking_keys(model_id, messages)
                .iter()
                .any(|key| stale.contains(key))
    }

    /// The keys of `keys` not yet recorded.
    pub(crate) fn unrecorded(&self, keys: &[String]) -> Vec<String> {
        let stale = self.lock();
        keys.iter().filter(|key| !stale.contains(*key)).cloned().collect()
    }

    /// Records `keys` as stale (`recordStaleThinking`).
    pub(crate) fn record(&self, keys: &[String]) {
        self.record_capped(keys, MAX_STALE_THINKING);
    }

    /// Records `keys`, evicting the oldest keys once there are more than `max`.
    fn record_capped(&self, keys: &[String], max: usize) {
        let mut stale = self.lock();
        stale.extend(keys.iter().cloned());
        while stale.len() > max {
            stale.shift_remove_index(0);
        }
    }

    /// Forgets `keys`, recorded for a retry that was rejected.
    pub(crate) fn forget(&self, keys: &[String]) {
        let mut stale = self.lock();
        for key in keys {
            stale.shift_remove(key);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, IndexSet<String>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn adds_drop_block_to_a_thinking_object() {
        let thinking = json!({"type": "enabled", "budget_tokens": 1024});
        assert_eq!(
            JsonValue::Object(thinking_with_drop_block(Some(&thinking), false).unwrap()),
            json!({
                "type": "enabled",
                "budget_tokens": 1024,
                "block_binding": {"prefix_mismatch_behavior": "drop_block"}
            })
        );
    }

    #[test]
    fn leaves_a_caller_set_block_binding_and_non_objects_unchanged() {
        let bound = json!({"type": "enabled", "block_binding": {"prefix_mismatch_behavior": "error"}});
        assert_eq!(thinking_with_drop_block(Some(&bound), false), None);
        assert_eq!(thinking_with_drop_block(Some(&json!("enabled")), false), None);
        assert_eq!(thinking_with_drop_block(Some(&json!([1])), false), None);
    }

    #[test]
    fn adds_adaptive_thinking_without_a_config_unless_a_tool_is_forced() {
        let adaptive = json!({"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "drop_block"}});
        assert_eq!(
            thinking_with_drop_block(None, false).map(JsonValue::Object),
            Some(adaptive.clone())
        );
        assert_eq!(
            thinking_with_drop_block(Some(&JsonValue::Null), false).map(JsonValue::Object),
            Some(adaptive)
        );
        assert_eq!(thinking_with_drop_block(None, true), None);
    }

    #[test]
    fn detects_the_binding_error_text() {
        assert!(is_thinking_binding_error(
            "thinking block is bound to a different conversation prefix"
        ));
        assert!(!is_thinking_binding_error("some other validation error"));
    }

    #[test]
    fn reads_anthropic_and_bedrock_thinking_blocks() {
        let messages = json!([
            {"role": "user", "content": "hi"},
            {"role": "user", "content": [{"text": "hi"}]},
            {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "t", "signature": "anthropic-sig"},
                    {"type": "redacted_thinking", "data": "anthropic-data"},
                    {"reasoningContent": {"reasoningText": {"text": "t", "signature": "bedrock-sig"}}},
                    {"reasoningContent": {"redactedContent": "AQID"}},
                    {"reasoningContent": {"reasoningText": {"text": "unsigned"}}}
                ]
            }
        ]);

        assert_eq!(
            replayed_thinking_keys("m1", Some(&messages)),
            ["m1 anthropic-sig", "m1 anthropic-data", "m1 bedrock-sig", "m1 AQID"]
        );
        assert!(replayed_thinking_keys("m1", None).is_empty());
    }

    #[test]
    fn evicts_the_oldest_keys_past_the_cap() {
        let stale = StaleThinking::default();

        stale.record_capped(&["a".to_owned(), "b".to_owned()], 2);
        stale.record_capped(&["c".to_owned()], 2);

        assert_eq!(stale.lock().iter().collect::<Vec<_>>(), ["b", "c"]);
    }
}
