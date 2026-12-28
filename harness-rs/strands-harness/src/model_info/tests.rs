use super::*;
use crate::types::Effort;

#[test]
fn reads_data_equal_to_the_shared_file() {
    let shared = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../shared/model-info.json")).unwrap();
    assert_eq!(MODEL_INFO_JSON, shared);
}

#[test]
fn resolves_each_id_form_to_its_entry() {
    for model_id in [
        "claude-opus-5-5",
        "global.anthropic.claude-opus-5-5",
        "us.anthropic.claude-opus-5-5-20260401-v1:0",
        "arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-opus-5-5",
    ] {
        let entry = lookup_model(model_id);
        assert_eq!(entry, lookup_model("claude-opus-5-5"), "{model_id}");
        assert_eq!(entry.limits.max_output_tokens, Some(128_000), "{model_id}");
        assert_eq!(
            entry.capabilities.default_effort.as_deref(),
            Some("medium"),
            "{model_id}"
        );
    }
}

#[test]
fn resolves_a_dated_snapshot_to_its_model() {
    for model_id in ["gpt-5.4-2026-03-05", "openai.gpt-5.4-2026-03-05"] {
        let entry = lookup_model(model_id);
        assert_eq!(entry, lookup_model("gpt-5.4"), "{model_id}");
        assert_eq!(
            entry.capabilities.default_effort.as_deref(),
            Some("medium"),
            "{model_id}"
        );
    }
}

#[test]
fn has_an_empty_entry_for_an_unknown_model() {
    assert_eq!(lookup_model("unknown-model"), ModelEntry::default());
    assert_eq!(lookup_model("toString"), ModelEntry::default());
}

#[test]
fn gives_every_default_effort_as_an_effort_level() {
    for (id, entry) in DATA.families.iter().chain(&DATA.models) {
        let Some(level) = &entry.capabilities.default_effort else {
            continue;
        };
        let effort: Effort = level.parse().unwrap_or_else(|_| panic!("{id}: {level}"));
        assert!(!matches!(effort, Effort::Auto | Effort::Off), "{id}: {level}");
    }
}

#[cfg(feature = "anthropic")]
#[test]
fn matches_each_id_to_the_same_entry_as_the_sdk() {
    use strands::models::{AnthropicModel, AnthropicModelOptions, Model};

    for model_id in [
        "claude-opus-5-5",
        "us.anthropic.claude-opus-5-5-20260401-v1:0",
        "arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-haiku-4-5-20251001-v1:0",
        "claude-haiku-4-5@20251001",
        "gpt-5.4-2026-03-05",
        "anthropic.claude-3-5-haiku-20241022-v2:0",
        "openai.gpt-6.1-sol",
        "global.openai.gpt-6-astra",
        "amazon.nova-pro-v1:0",
        "us.amazon.ergo-1.0",
        "gemini-3.5-flash",
        "unknown-model",
    ] {
        let sdk = AnthropicModel::new(AnthropicModelOptions {
            model_id: Some(model_id.to_owned()),
            api_key: Some("test".to_owned()),
            ..Default::default()
        })
        .unwrap()
        .model_info();
        assert_eq!(
            lookup_model(model_id).limits.max_output_tokens,
            sdk.limits.max_output_tokens,
            "{model_id}"
        );
    }
}

fn entry(max_output_tokens: Option<u64>, default_effort: Option<&str>) -> ModelEntry {
    ModelEntry {
        limits: ModelLimits { max_output_tokens },
        capabilities: ModelCapabilities {
            default_effort: default_effort.map(str::to_owned),
        },
    }
}

#[test]
fn gives_an_unlisted_model_its_family_facts() {
    for model_id in ["gpt-6.4-astra", "us.openai.gpt-6.9-sol-v1:0"] {
        assert_eq!(lookup_model(model_id), entry(None, Some("low")), "{model_id}");
    }
}

#[test]
fn gives_an_unlisted_claude_model_its_family_max_output_tokens() {
    for model_id in ["claude-opus-5-7", "us.anthropic.claude-sonnet-5-7-v1:0"] {
        assert_eq!(lookup_model(model_id), entry(Some(128_000), None), "{model_id}");
    }
}

#[test]
fn lets_entries_override_the_family() {
    assert_eq!(lookup_model("gpt-6-luna"), entry(None, Some("medium")));
    assert_eq!(lookup_model("gpt-6.2-sol"), entry(Some(128_000), Some("low")));
}

#[test]
fn leaves_ids_no_family_fully_matches_unknown() {
    for model_id in ["gpt-5.9", "my-gpt-6.4"] {
        assert_eq!(lookup_model(model_id), ModelEntry::default(), "{model_id}");
    }
}

#[test]
fn matches_a_glob_in_full_with_star_as_any_run_of_characters() {
    let cases = [
        ("gpt-6*", "gpt-6", true),
        ("gpt-6*", "gpt-6.4-astra", true),
        ("gpt-6*", "my-gpt-6", false),
        ("gpt-*-sol", "gpt-6.1-sol", true),
        ("gpt-*-sol", "gpt-6.1-sol-x", false),
        ("a*a", "a", false),
        ("gpt-6", "gpt-6.1", false),
    ];
    for (pattern, text, matches) in cases {
        assert_eq!(glob_matches(pattern, text), matches, "{pattern} {text}");
    }
}

#[test]
fn orders_matching_families_by_literal_characters() {
    let patterns = ["gpt-7.1*", "gpt-*", "claude-*", "*"];
    assert_eq!(
        matching_families(patterns.into_iter(), &["us.gpt-7.1-x", "gpt-7.1-x"]),
        ["*", "gpt-*", "gpt-7.1*"]
    );
}

#[test]
fn changes_no_listed_model_beyond_what_it_is_known_to_inherit() {
    let mut changed: Vec<&str> = DATA
        .models
        .iter()
        .filter(|(id, own)| lookup_model(id) != **own)
        .map(|(id, _)| id.as_str())
        .collect();
    changed.sort_unstable();
    // gpt-6-cyber inherits the family's defaultEffort; nothing else the harness reads changes.
    assert_eq!(changed, ["gpt-6-cyber"]);
    assert_eq!(lookup_model("gpt-6-cyber"), entry(None, Some("low")));
}
