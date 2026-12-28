//! What the SDK knows about models: [`ModelInfo`] and the shared model info data.
//!
//! Every field is optional, and `None` means unknown. The same shape is used for the shared data
//! file, the `model_info` config override and the resolved [`Model::model_info`]. A known
//! `Unsupported` disables a feature; unknown leaves the SDK's existing default in place.
//!
//! The data is `shared/model-info.json` at the repository root, the source of truth for every
//! Strands SDK, embedded by the build script.
//!
//! [`Model::model_info`]: crate::models::Model::model_info

use std::collections::HashMap;
use std::sync::LazyLock;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

/// How a model supports prompt caching (`PromptCaching`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum PromptCaching {
    /// The model does not cache prompts.
    Unsupported,
    /// The provider caches automatically.
    Auto,
    /// The request places explicit cache points.
    CachePoints,
}

/// How a model keeps deferred tool schemas out of its context until it loads them
/// (`DeferredToolLoading`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum DeferredToolLoading {
    /// Every tool goes with its full input schema.
    Unsupported,
    /// Deferred tools go with the API's own deferral flag.
    Native,
    /// Each deferred tool goes as its name and description with an open schema.
    Stubs,
}

/// What the model can do (`ModelCapabilities`). `None` is unknown.
///
/// Fields are added as the SDK learns to read more facts, so build values with the builder or
/// `ModelCapabilities { stateful: Some(true), ..Default::default() }` rather than listing every
/// field. The same holds for [`ModelLimits`] and [`ModelInfo`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, bon::Builder)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilities {
    /// Whether the model keeps conversation state server-side; [`Model::stateful`] reads it.
    ///
    /// [`Model::stateful`]: crate::models::Model::stateful
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stateful: Option<bool>,
    /// Whether and how the model caches prompts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_caching: Option<PromptCaching>,
    /// Whether the Bedrock and Anthropic providers force the structured output tool (`Any` or a
    /// named tool) on the structured output retry. False when the model rejects forcing, or when a
    /// forced call degrades the response (for example, it skips thinking).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forced_tool_choice: Option<bool>,
    /// Whether the provider can make the model's text output conform to a JSON schema.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_structured_output: Option<bool>,
    /// Whether the model summarizes history server-side through [`Model::summarize`]; set
    /// `Some(false)` in `model_info` to summarize client-side.
    ///
    /// [`Model::summarize`]: crate::models::Model::summarize
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_side_summary: Option<bool>,
    /// Whether the model and provider take temporary messages: injected text the model reads only
    /// until the next user message. When `true`, the provider receives each `InjectedBlock` as
    /// stored; otherwise it receives only the latest user message's injected text, as text. The
    /// default [`Model::model_info`] reports `false` unless the provider can send them.
    ///
    /// [`Model::model_info`]: crate::models::Model::model_info
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporary_messages: Option<bool>,
    /// How the model and provider defer tool schemas. In the shared data, `Native` is the path on
    /// the model vendor's own API and `Unsupported` marks a model that cannot fill in a stub's
    /// parameters, such as one that constrains its tool calls to the stub's open schema. The
    /// default [`Model::model_info`] reports `Stubs` for every other model; `Native` comes only
    /// from a provider that sends the deferral flag (`AnthropicModel`), and `Unsupported` from one
    /// that needs each tool's full input schema (`BedrockModel` with `strict_tools`). A
    /// `model_info` override that sets `Unsupported` sends every full spec to a model that handles
    /// stubs badly. On a provider without the flag, an override that sets `Native` sends every full
    /// spec and only changes the `load_tools` result: `BedrockModel` names each loaded tool and
    /// other providers leave it out.
    ///
    /// [`Model::model_info`]: crate::models::Model::model_info
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deferred_tool_loading: Option<DeferredToolLoading>,
    /// MIME types the model and provider take in the media blocks of a user message; an empty list
    /// when they take only text, `None` for every type. An entry matches a type exactly
    /// (`image/png`) or by its `type/*`; case and `; parameters` are ignored. A wildcard can also
    /// mean the kind isn't verified. Tool results can take fewer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_mime_types: Option<Vec<String>>,
    /// The [`ReasoningProviderData::provider`] tag of the reasoning the model takes back from
    /// history, such as `openai_responses`. Reasoning tagged otherwise does not reach the model.
    ///
    /// [`ReasoningProviderData::provider`]: crate::types::ReasoningProviderData::provider
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_provider: Option<String>,
}

impl ModelCapabilities {
    /// Whether nothing is known.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn overlay(&mut self, other: &Self) {
        self.stateful = other.stateful.or(self.stateful);
        self.prompt_caching = other.prompt_caching.or(self.prompt_caching);
        self.forced_tool_choice = other.forced_tool_choice.or(self.forced_tool_choice);
        self.native_structured_output = other.native_structured_output.or(self.native_structured_output);
        self.server_side_summary = other.server_side_summary.or(self.server_side_summary);
        self.temporary_messages = other.temporary_messages.or(self.temporary_messages);
        self.deferred_tool_loading = other.deferred_tool_loading.or(self.deferred_tool_loading);
        if other.accepted_mime_types.is_some() {
            self.accepted_mime_types.clone_from(&other.accepted_mime_types);
        }
        if other.reasoning_provider.is_some() {
            self.reasoning_provider.clone_from(&other.reasoning_provider);
        }
    }
}

/// Size limits of the model (`ModelLimits`). `None` is unknown.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, bon::Builder)]
#[serde(rename_all = "camelCase")]
pub struct ModelLimits {
    /// Context window size in tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Largest `max_tokens` the model accepts. Providers that need a default `max_tokens` use it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
}

impl ModelLimits {
    /// Whether nothing is known.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn overlay(&mut self, other: &Self) {
        self.context_window = other.context_window.or(self.context_window);
        self.max_output_tokens = other.max_output_tokens.or(self.max_output_tokens);
    }
}

/// Everything the SDK knows about a model (`ModelInfo`). Read it from [`Model::model_info`].
///
/// [`Model::model_info`]: crate::models::Model::model_info
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, bon::Builder)]
pub struct ModelInfo {
    /// What the model can do.
    #[serde(default, skip_serializing_if = "ModelCapabilities::is_empty")]
    #[builder(default)]
    pub capabilities: ModelCapabilities,
    /// Size limits of the model.
    #[serde(default, skip_serializing_if = "ModelLimits::is_empty")]
    #[builder(default)]
    pub limits: ModelLimits,
}

impl ModelInfo {
    /// Merges partial records, later known fields winning; unknown fields inherit, and `None`
    /// parts are skipped.
    ///
    /// A provider that overrides [`Model::model_info`] layers its facts over
    /// [`base_model_info`](crate::models::base_model_info) and puts the user's `model_info`
    /// override on top:
    ///
    /// ```
    /// use strands::models::{BaseModelConfig, ModelCapabilities, ModelInfo, PromptCaching, base_model_info};
    ///
    /// let config = BaseModelConfig::builder().model_id("claude-sonnet-4-6").build();
    /// let facts = ModelInfo {
    ///     capabilities: ModelCapabilities { prompt_caching: Some(PromptCaching::Auto), ..Default::default() },
    ///     ..Default::default()
    /// };
    /// let info = ModelInfo::merge([Some(&base_model_info(&config)), Some(&facts), config.model_info.as_ref()]);
    /// assert_eq!(info.capabilities.prompt_caching, Some(PromptCaching::Auto));
    /// ```
    ///
    /// [`Model::model_info`]: crate::models::Model::model_info
    #[must_use]
    pub fn merge<'a>(parts: impl IntoIterator<Item = Option<&'a ModelInfo>>) -> ModelInfo {
        let mut merged = ModelInfo::default();
        for part in parts.into_iter().flatten() {
            merged.overlay(part);
        }
        merged
    }

    fn overlay(&mut self, other: &Self) {
        self.capabilities.overlay(&other.capabilities);
        self.limits.overlay(&other.limits);
    }
}

/// Turns `server_side_summary` off, for providers that serve a model the shared data lists it for
/// but have no server-side summary of their own (`SERVER_SIDE_SUMMARY_OFF`).
#[allow(
    dead_code,
    reason = "providers without a server-side summary layer it over the shared data"
)]
pub(crate) fn server_side_summary_off() -> ModelInfo {
    ModelInfo {
        capabilities: ModelCapabilities {
            server_side_summary: Some(false),
            ..ModelCapabilities::default()
        },
        limits: ModelLimits::default(),
    }
}

#[derive(Deserialize)]
struct DefaultLimits {
    #[serde(rename = "contextWindow")]
    context_window: u64,
}

#[derive(Deserialize)]
struct Defaults {
    limits: DefaultLimits,
}

#[derive(Deserialize)]
struct ModelInfoData {
    defaults: Defaults,
    families: IndexMap<String, ModelInfo>,
    models: HashMap<String, ModelInfo>,
}

const MODEL_INFO_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/model-info.json"));

const FALLBACK_CONTEXT_WINDOW_LIMIT: u64 = 200_000;

static DATA: LazyLock<ModelInfoData> = LazyLock::new(|| {
    serde_json::from_str(MODEL_INFO_JSON).unwrap_or_else(|error| {
        tracing::error!("error=<{error}> | embedded model info data is invalid | using no model info");
        ModelInfoData {
            defaults: Defaults {
                limits: DefaultLimits {
                    context_window: FALLBACK_CONTEXT_WINDOW_LIMIT,
                },
            },
            families: IndexMap::new(),
            models: HashMap::new(),
        }
    })
});

/// Context window limit in tokens assumed for a model whose window is unknown
/// (`DEFAULT_CONTEXT_WINDOW_LIMIT`).
pub(crate) fn default_context_window_limit() -> u64 {
    DATA.defaults.limits.context_window
}

fn all_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// Strips a trailing Bedrock version suffix (`-v1:0`, `-v2`, `-1:0`).
fn strip_version_suffix(model_id: &str) -> &str {
    let Some((head, tail)) = model_id.rsplit_once('-') else {
        return model_id;
    };
    let is_version = match tail.strip_prefix('v') {
        Some(version) => match version.split_once(':') {
            Some((major, minor)) => all_digits(major) && all_digits(minor),
            None => all_digits(version),
        },
        None => tail
            .split_once(':')
            .is_some_and(|(major, minor)| all_digits(major) && all_digits(minor)),
    };
    if is_version { head } else { model_id }
}

/// Strips a trailing snapshot date (`-20260401`, `@20251001`, `-2026-03-05`).
fn strip_date_suffix(model_id: &str) -> &str {
    let bytes = model_id.as_bytes();
    // `d` is one ASCII digit.
    for shape in [&b"dddddddd"[..], b"dddd-dd-dd"] {
        let Some(start) = bytes.len().checked_sub(shape.len() + 1) else {
            continue;
        };
        let dated = matches!(bytes[start], b'-' | b'@')
            && bytes[start + 1..].iter().zip(shape).all(|(byte, want)| {
                if *want == b'd' {
                    byte.is_ascii_digit()
                } else {
                    byte == want
                }
            });
        if dated {
            return &model_id[..start];
        }
    }
    model_id
}

/// Finds the entry for a model id.
///
/// Tries the id as given, then without a trailing Bedrock version suffix, then without a trailing
/// date, then with each leading `provider/` segment removed in turn (`openai/gpt-5.6`, `gpt-5.6`),
/// then with each leading dot-separated segment removed in turn
/// (`us.anthropic.claude-x`, `anthropic.claude-x`, `claude-x`), the rule the Python SDK applies.
/// Every family pattern (`gpt-6*`) and entry that matches one of those ids is merged, the more
/// specific winning: families by literal characters, then entries from the shortest id to the id
/// as given.
pub(crate) fn lookup_model(model_id: &str) -> Option<ModelInfo> {
    let keys = lookup_keys(model_id);
    let entries = keys
        .iter()
        .map(|key| DATA.families.get(*key).or_else(|| DATA.models.get(*key)));
    (!keys.is_empty()).then(|| ModelInfo::merge(entries))
}

/// Whether the data has an entry of its own for `model_id`, not just a family pattern that matches it.
pub(crate) fn is_listed(model_id: &str) -> bool {
    lookup_keys(model_id).iter().any(|key| !key.contains('*'))
}

/// Whether `text` matches `pattern` in full, where `*` matches any run of characters.
fn glob_matches(pattern: &str, text: &str) -> bool {
    let mut parts = pattern.split('*');
    let Some(mut rest) = text.strip_prefix(parts.next().unwrap_or_default()) else {
        return false;
    };
    let mut parts: Vec<&str> = parts.collect();
    let Some(last) = parts.pop() else {
        return rest.is_empty();
    };
    for part in parts {
        let Some(index) = rest.find(part) else {
            return false;
        };
        rest = &rest[index + part.len()..];
    }
    rest.ends_with(last)
}

/// The family patterns that match any of the candidate ids, fewest literal characters first.
fn matching_families<'a>(patterns: impl Iterator<Item = &'a str>, candidates: &[&str]) -> Vec<&'a str> {
    let mut matching: Vec<&str> = patterns
        .filter(|pattern| candidates.iter().any(|id| glob_matches(pattern, id)))
        .collect();
    matching.sort_by_key(|pattern| pattern.chars().filter(|&c| c != '*').count());
    matching
}

/// Finds the keys of the entries for a model id, broadest first, by the rule [`lookup_model`]
/// documents.
fn lookup_keys(model_id: &str) -> Vec<&'static str> {
    let mut candidates = Vec::new();
    let mut candidate = model_id;
    loop {
        let unversioned = strip_version_suffix(candidate);
        candidates.extend([candidate, unversioned, strip_date_suffix(unversioned)]);
        // A `provider/` prefix goes before any dot, so the dot in `openai/gpt-5.6` does not split the model name.
        let Some((_, rest)) = candidate.split_once('/').or_else(|| candidate.split_once('.')) else {
            break;
        };
        candidate = rest;
    }
    let mut keys = matching_families(DATA.families.keys().map(String::as_str), &candidates);
    for id in candidates.iter().rev() {
        if let Some((key, _)) = DATA.models.get_key_value(*id)
            && !keys.contains(&key.as_str())
        {
            keys.push(key.as_str());
        }
    }
    keys
}

/// The values of `capabilities.chatCompletionsTools` in the data (`ChatCompletionsTools`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ChatCompletionsTools {
    /// The model accepts tools only with `reasoning_effort: "none"`.
    ReasoningOff,
    /// The model accepts no tools.
    Unsupported,
}

/// The values of `capabilities.systemPromptPlacement` in the data (`SystemPromptPlacement`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SystemPromptPlacement {
    /// The system prompt goes at the start of the messages.
    Message,
}

/// The `capabilities` fields of the shared data that [`ModelCapabilities`] does not carry, which
/// a single provider reads.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderCapabilities {
    chat_completions_tools: Option<ChatCompletionsTools>,
    system_prompt_placement: Option<SystemPromptPlacement>,
}

#[derive(Deserialize)]
struct ProviderEntry {
    #[serde(default)]
    capabilities: ProviderCapabilities,
}

#[derive(Deserialize)]
struct ProviderData {
    families: HashMap<String, ProviderEntry>,
    models: HashMap<String, ProviderEntry>,
}

/// [`ProviderCapabilities`] by model key.
static PROVIDER_CAPABILITIES: LazyLock<HashMap<String, ProviderCapabilities>> = LazyLock::new(|| {
    let data: ProviderData = serde_json::from_str(MODEL_INFO_JSON).unwrap_or_else(|error| {
        tracing::error!("error=<{error}> | embedded model info data is invalid | using no provider capabilities");
        ProviderData {
            families: HashMap::new(),
            models: HashMap::new(),
        }
    });
    // Family patterns share the map with exact ids; `*` never appears in a real model id.
    data.families
        .into_iter()
        .chain(data.models)
        .map(|(key, entry)| (key, entry.capabilities))
        .collect()
});

/// The provider capabilities of the entries for a model id, most specific first.
fn provider_capabilities(model_id: &str) -> impl Iterator<Item = &'static ProviderCapabilities> {
    lookup_keys(model_id)
        .into_iter()
        .rev()
        .filter_map(|key| PROVIDER_CAPABILITIES.get(key))
}

/// Whether OpenAI's Chat Completions API accepts tools for a model: `ReasoningOff` when only with
/// reasoning off, `Unsupported` when not at all, `None` when the data does not say.
#[allow(dead_code, reason = "the OpenAI Chat Completions provider reads it")]
pub(crate) fn lookup_chat_completions_tools(model_id: &str) -> Option<ChatCompletionsTools> {
    provider_capabilities(model_id).find_map(|capabilities| capabilities.chat_completions_tools)
}

/// Where a model's system prompt goes when not in the provider's system prompt field: `Message`
/// at the start of the messages, `None` when the data does not say.
#[allow(dead_code, reason = "the OpenAI Responses provider reads it")]
pub(crate) fn lookup_system_prompt_placement(model_id: &str) -> Option<SystemPromptPlacement> {
    provider_capabilities(model_id).find_map(|capabilities| capabilities.system_prompt_placement)
}

/// Whether a model takes a MIME type in a user message, by its `accepted_mime_types`: true when
/// the list names the type or its `type/*`, or when the model has no list. Parameters
/// (`; charset=utf-8`) are ignored.
pub(crate) fn accepts_mime_type(info: &ModelInfo, mime_type: &str) -> bool {
    let Some(accepted) = &info.capabilities.accepted_mime_types else {
        return true;
    };
    let essence = mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let wildcard = format!("{}/*", essence.split('/').next().unwrap_or_default());
    accepted.iter().any(|entry| {
        let entry = entry.to_ascii_lowercase();
        entry == essence || entry == wildcard
    })
}

/// What the shared model info data knows about a model; empty when it knows nothing.
pub(crate) fn lookup_model_info(model_id: &str) -> ModelInfo {
    lookup_model(model_id).unwrap_or_default()
}

/// The context window limit the shared data lists for a model id.
#[allow(dead_code, reason = "providers fill `context_window_limit` from it")]
pub(crate) fn get_context_window_limit(model_id: &str) -> Option<u64> {
    lookup_model_info(model_id).limits.context_window
}

/// Tests model info, its lookup and the provider defaults.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::types::JsonValue;

    const CLAUDE_MIME_TYPES: [&str; 13] = [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "application/pdf",
        "text/csv",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "text/html",
        "text/plain",
        "text/markdown",
    ];
    const NOVA_VIDEO_MIME_TYPES: [&str; 8] = [
        "video/x-flv",
        "video/x-matroska",
        "video/quicktime",
        "video/mpeg",
        "video/mp4",
        "video/3gpp",
        "video/webm",
        "video/x-ms-wmv",
    ];

    fn base() -> ModelInfo {
        ModelInfo {
            capabilities: ModelCapabilities {
                stateful: Some(false),
                prompt_caching: Some(PromptCaching::CachePoints),
                ..Default::default()
            },
            limits: ModelLimits {
                context_window: Some(200_000),
                ..Default::default()
            },
        }
    }

    fn limits(context_window: u64) -> ModelInfo {
        ModelInfo::builder()
            .limits(ModelLimits::builder().context_window(context_window).build())
            .build()
    }

    fn window(model_id: &str) -> Option<u64> {
        get_context_window_limit(model_id)
    }

    #[test]
    fn returns_the_base_when_nothing_else_is_given() {
        assert_eq!(ModelInfo::merge([Some(&base())]), base());
    }

    #[test]
    fn inherits_fields_a_later_record_leaves_out_or_sets_to_undefined() {
        let merged = ModelInfo::merge([
            Some(&base()),
            Some(&limits(1_000_000)),
            Some(&ModelInfo::builder().capabilities(ModelCapabilities::default()).build()),
        ]);
        assert_eq!(merged.capabilities, base().capabilities);
        assert_eq!(merged.limits.context_window, Some(1_000_000));
    }

    #[test]
    fn lets_a_later_record_win_over_an_earlier_one() {
        let later = ModelInfo {
            capabilities: ModelCapabilities::builder()
                .prompt_caching(PromptCaching::Unsupported)
                .build(),
            limits: ModelLimits::builder().context_window(2).build(),
        };
        let merged = ModelInfo::merge([Some(&base()), Some(&limits(1)), None, Some(&later)]);
        assert_eq!(
            serde_json::to_value(&merged.capabilities).unwrap(),
            json!({"stateful": false, "promptCaching": "unsupported"})
        );
        assert_eq!(merged.limits.context_window, Some(2));
    }

    #[test]
    fn keeps_an_empty_accepted_list_as_known() {
        let first = ModelInfo::builder()
            .capabilities(
                ModelCapabilities::builder()
                    .accepted_mime_types(vec!["image/png".to_owned()])
                    .build(),
            )
            .build();
        let second = ModelInfo::builder()
            .capabilities(ModelCapabilities::builder().accepted_mime_types(Vec::new()).build())
            .build();
        let merged = ModelInfo::merge([Some(&first), Some(&second)]);
        assert_eq!(merged.capabilities.accepted_mime_types, Some(Vec::new()));
    }

    #[test]
    fn accepts_mime_types_by_the_accepted_list() {
        let cases: [(Option<&[&str]>, &str, bool); 9] = [
            (None, "application/x-anything", true),
            (Some(&[]), "image/png", false),
            (Some(&["image/png"]), "image/png", true),
            (Some(&["image/png"]), "IMAGE/PNG", true),
            (Some(&["Image/PNG"]), "image/png", true),
            (Some(&["text/plain"]), "text/plain; charset=utf-8", true),
            (Some(&["image/png"]), "image/jpeg", false),
            (Some(&["video/*"]), "video/mp4", true),
            (Some(&["video/*"]), "audio/mp4", false),
        ];
        for (accepted, mime_type, expected) in cases {
            let info = ModelInfo {
                capabilities: ModelCapabilities {
                    accepted_mime_types: accepted.map(|types| types.iter().map(|&t| t.to_owned()).collect()),
                    ..Default::default()
                },
                ..Default::default()
            };
            assert_eq!(
                accepts_mime_type(&info, mime_type),
                expected,
                "{accepted:?} {mime_type}"
            );
        }
    }

    fn assert_mime_type_list(value: &JsonValue, label: &str) {
        let types: Vec<&str> = value.as_array().unwrap().iter().map(|t| t.as_str().unwrap()).collect();
        let unique: std::collections::HashSet<&str> = types.iter().copied().collect();
        assert_eq!(unique.len(), types.len(), "{label}");
        for mime_type in types {
            let (kind, subtype) = mime_type.split_once('/').unwrap_or_default();
            assert!(
                ["image", "video", "audio", "application", "text"].contains(&kind),
                "{label}: {mime_type}"
            );
            let subtype_ok = subtype == "*"
                || (!subtype.is_empty()
                    && subtype
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || ".+-".contains(c)));
            assert!(subtype_ok, "{label}: {mime_type}");
        }
    }

    #[test]
    fn leaves_out_sections_with_nothing_known() {
        let merged = ModelInfo::merge([Some(&ModelInfo::default()), None, Some(&ModelInfo::default())]);
        assert_eq!(serde_json::to_value(merged).unwrap(), json!({}));
    }

    #[test]
    fn resolves_every_spelling_of_a_model_to_its_one_entry() {
        let entry = lookup_model("claude-opus-5-5").unwrap();
        assert_eq!(entry.limits.context_window, Some(1_000_000));
        for id in [
            "anthropic.claude-opus-5-5",
            "us.anthropic.claude-opus-5-5",
            "arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-opus-5-5",
        ] {
            assert_eq!(lookup_model(id).as_ref(), Some(&entry), "{id}");
        }
    }

    #[test]
    fn resolves_a_dated_snapshot_to_the_undated_model() {
        assert_eq!(
            lookup_model("anthropic.claude-opus-5-5-20260401-v1:0"),
            lookup_model("claude-opus-5-5")
        );
        assert_eq!(
            lookup_model("claude-haiku-4-5@20251001"),
            lookup_model("claude-haiku-4-5")
        );
        assert!(lookup_model("claude-haiku-4-5").is_some());
        assert_eq!(
            lookup_model("claude-3-5-haiku-20241022").unwrap().limits.context_window,
            Some(200_000)
        );
        assert_eq!(lookup_model("gpt-5.4-2026-03-05"), lookup_model("gpt-5.4"));
        assert!(lookup_model("gpt-5.4").is_some());
        assert_eq!(lookup_model("gpt-4o-mini-2024-07-18"), lookup_model("gpt-4o-mini"));
        assert!(lookup_model("gpt-4o-mini").is_some());
    }

    // Regression test for https://github.com/strands-agents/harness-sdk/issues/6347.
    #[test]
    fn drops_a_leading_provider_segment() {
        let cases = [
            ("openai/gpt-5.6", "gpt-5.6"),
            ("openai/gpt-5.6-2026-04-23", "gpt-5.6"),
            ("anthropic/claude-3-7-sonnet-20250219", "claude-3-7-sonnet-20250219"),
            ("openrouter/openai/gpt-4o", "gpt-4o"),
            ("bedrock/openai.gpt-6.1-sol", "openai.gpt-6.1-sol"),
        ];
        for (model_id, key) in cases {
            let entry = lookup_model(key).unwrap_or_else(|| panic!("{key}"));
            assert_eq!(lookup_model(model_id), Some(entry), "{model_id}");
        }
    }

    #[test]
    fn reads_the_chat_completions_tools_fact_from_the_entry_the_id_resolves_to() {
        let cases = [
            ("gpt-6-sol", Some(ChatCompletionsTools::ReasoningOff)),
            ("us.openai.gpt-6-luna", Some(ChatCompletionsTools::ReasoningOff)),
            ("gpt-6-astra", Some(ChatCompletionsTools::Unsupported)),
            ("openai.gpt-6.1-sol", Some(ChatCompletionsTools::Unsupported)),
            ("openai.gpt-6.2-sol", Some(ChatCompletionsTools::Unsupported)),
            ("gpt-5.4", None),
            ("unknown-model", None),
        ];
        for (model_id, support) in cases {
            assert_eq!(lookup_chat_completions_tools(model_id), support, "{model_id}");
        }
    }

    #[test]
    fn reads_the_system_prompt_placement_fact_from_the_entry_the_id_resolves_to() {
        let cases = [
            ("gpt-6.2-sol", Some(SystemPromptPlacement::Message)),
            ("openai.gpt-6.2-astra", Some(SystemPromptPlacement::Message)),
            ("gpt-6.1-sol", Some(SystemPromptPlacement::Message)),
            ("gpt-5.4", None),
            ("unknown-model", None),
        ];
        for (model_id, placement) in cases {
            assert_eq!(lookup_system_prompt_placement(model_id), placement, "{model_id}");
        }
    }

    #[test]
    fn does_not_read_inherited_object_keys() {
        assert_eq!(lookup_model("toString"), None);
        assert_eq!(lookup_model("x.constructor"), None);
    }

    #[test]
    fn ignores_a_trailing_bedrock_version_suffix() {
        assert_eq!(
            lookup_model("anthropic.claude-3-5-haiku-20241022-v1:0"),
            lookup_model("claude-3-5-haiku-20241022")
        );
        assert_eq!(
            lookup_model("us.anthropic.claude-3-5-sonnet-20241022-v2:0")
                .unwrap()
                .limits
                .context_window,
            Some(200_000)
        );
    }

    #[test]
    fn returns_undefined_for_unknown_ids() {
        assert_eq!(lookup_model("unknown-model"), None);
        assert_eq!(lookup_model(""), None);
    }

    #[test]
    fn keeps_the_typed_fields_and_skips_the_rest() {
        // The data entry also carries defaultEffort, which the SDK does not type.
        assert_eq!(
            serde_json::to_value(lookup_model_info("claude-opus-5-5")).unwrap(),
            json!({
                "capabilities": {
                    "promptCaching": "cachePoints",
                    "forcedToolChoice": false,
                    "nativeStructuredOutput": true,
                    "serverSideSummary": true,
                    "temporaryMessages": true,
                    "deferredToolLoading": "native",
                    "acceptedMimeTypes": CLAUDE_MIME_TYPES,
                },
                "limits": {"contextWindow": 1_000_000, "maxOutputTokens": 128_000},
            })
        );
    }

    #[test]
    fn returns_the_entry_facts_and_nothing_for_unknown_ids() {
        assert_eq!(
            serde_json::to_value(lookup_model_info("eu.anthropic.claude-sonnet-4-6")).unwrap(),
            json!({
                "capabilities": {
                    "promptCaching": "cachePoints",
                    "deferredToolLoading": "native",
                    "acceptedMimeTypes": CLAUDE_MIME_TYPES,
                },
                "limits": {"contextWindow": 1_000_000, "maxOutputTokens": 128_000},
            })
        );
        for model_id in [
            "anthropic.claude-opus-5-5",
            "global.anthropic.claude-fable-5-2",
            "claude-mythos-5-2",
            "global.anthropic.claude-opus-5-6",
            "global.anthropic.claude-sonnet-5-6",
        ] {
            assert_eq!(
                serde_json::to_value(lookup_model_info(model_id)).unwrap(),
                json!({
                    "capabilities": {
                        "promptCaching": "cachePoints",
                        "forcedToolChoice": false,
                        "nativeStructuredOutput": true,
                        "serverSideSummary": true,
                        "temporaryMessages": true,
                        "deferredToolLoading": "native",
                        "acceptedMimeTypes": CLAUDE_MIME_TYPES,
                    },
                    "limits": {"contextWindow": 1_000_000, "maxOutputTokens": 128_000},
                }),
                "{model_id}"
            );
        }
        assert_eq!(
            serde_json::to_value(lookup_model_info("amazon.nova-pro-v1:0")).unwrap(),
            json!({
                "capabilities": {
                    "forcedToolChoice": true,
                    "nativeStructuredOutput": false,
                    "deferredToolLoading": "unsupported",
                    "acceptedMimeTypes": ([CLAUDE_MIME_TYPES.as_slice(), NOVA_VIDEO_MIME_TYPES.as_slice()].concat()),
                },
                "limits": {"contextWindow": 300_000},
            })
        );
        assert_eq!(lookup_model_info("claude-future-9"), ModelInfo::default());
        assert_eq!(lookup_model_info(""), ModelInfo::default());
    }

    #[test]
    fn keeps_get_context_window_limit_working_for_ids_the_python_table_already_knew() {
        assert_eq!(window("mistral-large-latest"), Some(1_048_576));
        assert_eq!(window("o3"), Some(200_000));
    }

    #[test]
    fn exposes_the_context_window_default_from_the_data() {
        assert_eq!(default_context_window_limit(), 200_000);
    }

    #[test]
    fn has_only_the_fields_model_info_defines_with_the_right_types_in_every_entry() {
        let data: JsonValue = serde_json::from_str(MODEL_INFO_JSON).unwrap();
        let mut keys: Vec<_> = data.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["$comment", "defaults", "families", "models"]);
        assert!(data["defaults"]["limits"]["contextWindow"].is_u64());
        assert_eq!(data["defaults"].as_object().unwrap().len(), 1);
        assert_eq!(data["defaults"]["limits"].as_object().unwrap().len(), 1);
        let families = data["families"].as_object().unwrap();
        for (id, entry) in families.iter().chain(data["models"].as_object().unwrap()) {
            // Family patterns are model ids with `*` in them.
            let wildcard = if families.contains_key(id) { "*" } else { "" };
            assert!(families.contains_key(id) == id.contains('*'), "{id}");
            let mut chars = id.chars();
            assert!(
                chars
                    .next()
                    .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || wildcard.contains(c))
                    && chars.all(|c| c.is_ascii_lowercase()
                        || c.is_ascii_digit()
                        || ".:@-".contains(c)
                        || wildcard.contains(c)),
                "{id}"
            );
            let entry = entry.as_object().unwrap();
            assert!(entry.keys().all(|key| key == "limits" || key == "capabilities"), "{id}");
            for (key, value) in entry.get("limits").and_then(JsonValue::as_object).into_iter().flatten() {
                assert!(
                    ["contextWindow", "maxOutputTokens"].contains(&key.as_str()),
                    "{id}.limits.{key}"
                );
                assert!(value.as_u64().is_some_and(|n| n > 0), "{id}.limits.{key}");
            }
            for (key, value) in entry
                .get("capabilities")
                .and_then(JsonValue::as_object)
                .into_iter()
                .flatten()
            {
                match key.as_str() {
                    "promptCaching" => assert!(
                        ["unsupported", "auto", "cachePoints"].contains(&value.as_str().unwrap()),
                        "{id}.{key}"
                    ),
                    "forcedToolChoice" | "nativeStructuredOutput" | "serverSideSummary" | "temporaryMessages" => {
                        assert!(value.is_boolean(), "{id}.{key}");
                    }
                    "deferredToolLoading" => assert!(
                        ["unsupported", "native"].contains(&value.as_str().unwrap()),
                        "{id}.{key}"
                    ),
                    "acceptedMimeTypes" => assert_mime_type_list(value, &format!("{id}.{key}")),
                    // Fields the shared file carries for other readers, which `ModelInfo` skips.
                    "defaultEffort" => assert!(
                        ["minimal", "low", "medium", "high", "xhigh", "max"].contains(&value.as_str().unwrap()),
                        "{id}.{key}"
                    ),
                    "chatCompletionsTools" => assert!(
                        ["reasoningOff", "unsupported"].contains(&value.as_str().unwrap()),
                        "{id}.{key}"
                    ),
                    "systemPromptPlacement" => assert_eq!(value, "message", "{id}.{key}"),
                    "toolUse" => assert!(value.is_boolean(), "{id}.{key}"),
                    other => panic!("{id}.capabilities.{other} is not a ModelCapabilities field"),
                }
            }
        }
        assert_eq!(DATA.models.len(), data["models"].as_object().unwrap().len());
        assert_eq!(DATA.families.len(), families.len());
    }

    fn gpt_6_family() -> ModelInfo {
        ModelInfo {
            capabilities: ModelCapabilities {
                prompt_caching: Some(PromptCaching::CachePoints),
                ..Default::default()
            },
            limits: ModelLimits {
                context_window: Some(1_000_000),
                ..Default::default()
            },
        }
    }

    #[test]
    fn gives_an_unlisted_model_its_family_limits_caching_and_tool_deferral() {
        for (id, window, max_output, caching, deferral) in [
            (
                "claude-opus-5-7",
                1_000_000,
                Some(128_000),
                Some(PromptCaching::CachePoints),
                Some(DeferredToolLoading::Native),
            ),
            (
                "us.anthropic.claude-sonnet-5-7-v1:0",
                1_000_000,
                Some(128_000),
                Some(PromptCaching::CachePoints),
                Some(DeferredToolLoading::Native),
            ),
            (
                "claude-haiku-5-6",
                1_000_000,
                Some(128_000),
                Some(PromptCaching::CachePoints),
                Some(DeferredToolLoading::Native),
            ),
            (
                "claude-fable-5-3",
                1_000_000,
                Some(128_000),
                Some(PromptCaching::CachePoints),
                Some(DeferredToolLoading::Native),
            ),
            (
                "claude-mythos-5-3",
                1_000_000,
                Some(128_000),
                Some(PromptCaching::CachePoints),
                Some(DeferredToolLoading::Native),
            ),
            ("gemini-3.9-flash", 1_048_576, None, None, None),
            ("gemini-4-xenon", 1_048_576, None, None, None),
            (
                "xai.grok-4.8",
                500_000,
                None,
                None,
                Some(DeferredToolLoading::Unsupported),
            ),
            (
                "us.amazon.nova-2-max-v1:0",
                1_000_000,
                None,
                None,
                Some(DeferredToolLoading::Unsupported),
            ),
        ] {
            let info = lookup_model(id).unwrap_or_else(|| panic!("{id}"));
            assert_eq!(info.limits.context_window, Some(window), "{id}");
            assert_eq!(info.limits.max_output_tokens, max_output, "{id}");
            assert_eq!(info.capabilities.prompt_caching, caching, "{id}");
            assert_eq!(info.capabilities.deferred_tool_loading, deferral, "{id}");
        }
    }

    #[test]
    fn gives_an_unlisted_model_its_family_facts() {
        for id in [
            "gpt-6.4-astra",
            "us.openai.gpt-6.9-sol-v1:0",
            "gpt-6.4-luna-20270101",
            "openai/gpt-6.4-luna-2027-01-01",
        ] {
            assert_eq!(lookup_model(id), Some(gpt_6_family()), "{id}");
            assert_eq!(
                lookup_system_prompt_placement(id),
                Some(SystemPromptPlacement::Message),
                "{id}"
            );
            assert_eq!(lookup_chat_completions_tools(id), None, "{id}");
        }
    }

    #[test]
    fn lets_entries_override_the_family_and_the_shorter_id() {
        let sol = lookup_model_info("openai.gpt-6.1-sol");
        assert_eq!(sol.limits.context_window, Some(1_000_000));
        assert_eq!(
            sol.capabilities.accepted_mime_types,
            Some(vec![
                "image/*".to_owned(),
                "application/*".to_owned(),
                "text/*".to_owned()
            ])
        );
        assert_eq!(
            lookup_chat_completions_tools("gpt-6-luna"),
            Some(ChatCompletionsTools::ReasoningOff)
        );
    }

    #[test]
    fn leaves_ids_no_family_fully_matches_unknown() {
        for id in [
            "gpt-5.9",
            "my-gpt-6.4",
            "unknown-model",
            "gemini-2.6-flash",
            "amazon.nova-3-lite-v1:0",
            "claude-opus-4-9",
            "xai.grok-5",
        ] {
            assert_eq!(lookup_model(id), None, "{id}");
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
            ("*-sol*", "gpt-6-sol-healthcare", true),
            ("a*a", "a", false),
            ("gpt-6", "gpt-6", true),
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

    /// The facts a lookup reports, by field name.
    fn facts(
        info: &ModelInfo,
        tools: Option<ChatCompletionsTools>,
        placement: Option<SystemPromptPlacement>,
    ) -> JsonValue {
        let mut facts = serde_json::to_value(&info.capabilities).unwrap();
        let facts_map = facts.as_object_mut().unwrap();
        facts_map.extend(serde_json::to_value(&info.limits).unwrap().as_object().unwrap().clone());
        facts_map.insert("chatCompletionsTools".to_owned(), json!(format!("{tools:?}")));
        facts_map.insert("systemPromptPlacement".to_owned(), json!(format!("{placement:?}")));
        facts
    }

    #[test]
    fn changes_no_listed_model_beyond_what_it_is_known_to_inherit() {
        let mut inherited: Vec<(&str, String)> = [
            "gpt-6-astra",
            "gpt-6.1-sol",
            "openai.gpt-6.1-sol",
            "gpt-6.1-terra",
            "openai.gpt-6.1-terra",
            "gpt-6-sol",
            "gpt-6-luna",
            "gpt-6-cyber",
        ]
        .into_iter()
        .map(|id| (id, "systemPromptPlacement".to_owned()))
        .chain([
            ("openai.gpt-6.1-terra", "promptCaching".to_owned()),
            ("gpt-6-cyber", "promptCaching".to_owned()),
            ("openai.gpt-6.1-sol", "deferredToolLoading".to_owned()),
            ("openai.gpt-6.1-terra", "deferredToolLoading".to_owned()),
        ])
        .collect();
        inherited.sort();
        let mut changed = Vec::new();
        for (id, own) in &DATA.models {
            let own_capabilities = &PROVIDER_CAPABILITIES[id.as_str()];
            let own = facts(
                own,
                own_capabilities.chat_completions_tools,
                own_capabilities.system_prompt_placement,
            );
            let resolved = facts(
                &lookup_model_info(id),
                lookup_chat_completions_tools(id),
                lookup_system_prompt_placement(id),
            );
            for (key, value) in resolved.as_object().unwrap() {
                if own.get(key) != Some(value) {
                    changed.push((id.as_str(), key.clone()));
                }
            }
            assert!(
                own.as_object().unwrap().keys().all(|key| resolved.get(key).is_some()),
                "{id}"
            );
        }
        changed.sort();
        assert_eq!(changed, inherited);
    }

    #[test]
    fn returns_the_context_window_limit_for_known_model_ids_across_all_providers() {
        let cases = [
            ("claude-sonnet-4-6", 1_000_000),
            ("claude-opus-4-6", 1_000_000),
            ("claude-opus-4-5", 200_000),
            ("claude-haiku-4-5", 200_000),
            ("claude-sonnet-4-20250514", 200_000),
            ("anthropic.claude-sonnet-4-6", 1_000_000),
            ("amazon.nova-pro-v1:0", 300_000),
            ("amazon.nova-micro-v1:0", 128_000),
            ("amazon.ergo-1.0", 1_048_568),
            ("us.amazon.ergo-1.0", 1_048_568),
            ("zai.glm-4.7", 203_000),
            ("zai.glm-4.7-flash", 203_000),
            ("zai.glm-5", 200_000),
            ("zai.glm-5.3", 1_000_000),
            ("us.zai.glm-5.3", 1_000_000),
            ("global.zai.glm-5.3", 1_000_000),
            ("zai.glm-5.4", 1_000_000),
            ("us.zai.glm-5.4", 1_000_000),
            ("global.zai.glm-5.4", 1_000_000),
            ("mistral.mistral-large-3-675b-instruct", 256_000),
            ("mistral.ministral-3-14b-instruct", 128_000),
            ("mistral.ministral-3-8b-instruct", 128_000),
            ("mistral.ministral-3-3b-instruct", 128_000),
            ("mistral.magistral-small-2509", 128_000),
            ("mistral.pixtral-large-2502-v1:0", 128_000),
            ("mistral.mistral-small-2402-v1:0", 32_000),
            ("mistral.mistral-large-2402-v1:0", 32_000),
            ("us.mistral.mistral-large-3-675b-instruct", 256_000),
            ("global.mistral.mistral-large-3-675b-instruct", 256_000),
            ("google.gemma-4-31b", 256_000),
            ("google.gemma-4-26b-a4b", 256_000),
            ("google.gemma-4-e2b", 128_000),
            ("us.google.gemma-4-31b", 256_000),
            ("xai.grok-4.7", 524_288),
            ("xai.grok-4.6", 500_000),
            ("xai.grok-4.3", 1_000_000),
            ("us.xai.grok-4.7", 524_288),
            ("global.xai.grok-4.7", 524_288),
            ("chat-latest", 272_000),
            ("gpt-6.2-astra", 1_050_000),
            ("gpt-6.2-sol", 1_050_000),
            ("gpt-6-astra", 1_050_000),
            ("gpt-6.1-sol", 1_050_000),
            ("gpt-6.1-terra", 1_050_000),
            ("gpt-6-sol", 1_050_000),
            ("gpt-6-luna", 1_050_000),
            ("gpt-6-cyber", 1_050_000),
            ("gpt-5.4", 1_050_000),
            ("gpt-4o", 128_000),
            ("o3", 200_000),
            ("o4-mini", 200_000),
            ("gpt-oss-120b", 131_072),
            ("gpt-oss-20b", 131_072),
            ("gemini-4-argon", 1_048_576),
            ("gemini-4-neon", 1_048_576),
            ("gemini-4-hydrogen", 1_048_576),
            ("gemini-3.8-flash", 1_048_576),
            ("gemini-3.7-flash", 1_048_576),
            ("gemini-2.5-flash", 1_048_576),
            ("gemini-2.5-pro", 1_048_576),
        ];
        for (model_id, expected) in cases {
            assert_eq!(window(model_id), Some(expected), "{model_id}");
        }
    }

    #[test]
    fn returns_1m_for_the_current_generation_anthropic_models() {
        for model_id in [
            "claude-opus-5-6",
            "claude-sonnet-5-6",
            "claude-sonnet-5-5",
            "claude-opus-5-5",
            "claude-fable-5-1",
            "anthropic.claude-sonnet-5-5",
            "anthropic.claude-opus-5-5",
            "anthropic.claude-fable-5-1",
            "global.anthropic.claude-opus-5-5",
            "us.anthropic.claude-fable-5-1",
            "claude-haiku-5-5",
            "anthropic.claude-haiku-5-5",
            "eu.anthropic.claude-haiku-5-5",
            "global.anthropic.claude-haiku-5-5",
            "claude-fable-5-2",
            "global.anthropic.claude-fable-5-2",
            "claude-mythos-5-2",
            "us.anthropic.claude-mythos-5-2",
        ] {
            assert_eq!(window(model_id), Some(1_000_000), "{model_id}");
        }
    }

    #[test]
    fn returns_the_bedrock_window_for_gpt_oss_not_the_openai_hosted_one() {
        for model_id in [
            "openai.gpt-oss-120b",
            "openai.gpt-oss-120b-1:0",
            "openai.gpt-oss-20b",
            "openai.gpt-oss-20b-1:0",
            "openai.gpt-oss-safeguard-120b",
            "openai.gpt-oss-safeguard-20b",
            "us.openai.gpt-oss-120b-1:0",
            "global.openai.gpt-oss-120b",
        ] {
            assert_eq!(window(model_id), Some(128_000), "{model_id}");
        }
    }

    #[test]
    fn resolves_bedrock_gpt_ids_which_are_not_derivable_from_the_openai_hosted_rows() {
        let cases = [
            ("openai.gpt-6-astra", 1_050_000),
            ("openai.gpt-6.1-sol", 1_000_000),
            ("openai.gpt-6.1-terra", 1_050_000),
            ("openai.gpt-6-sol", 1_050_000),
            ("openai.gpt-6-luna", 1_050_000),
            ("openai.gpt-5.6-sol", 1_050_000),
            ("openai.gpt-5.6-terra", 1_050_000),
            ("openai.gpt-5.6-luna", 1_050_000),
            ("openai.gpt-5.6-cyber", 1_050_000),
            ("openai.gpt-daybreak-blue-5.6-sol", 1_050_000),
            ("openai.gpt-daybreak-blue-6-sol", 1_050_000),
            ("us.openai.gpt-daybreak-blue-6-luna", 1_050_000),
            ("openai.gpt-5.5", 1_050_000),
            ("openai.gpt-5.4", 1_050_000),
            ("us.openai.gpt-5.5", 1_050_000),
            ("global.openai.gpt-6.1-sol", 1_000_000),
            ("us.openai.gpt-6.1-terra", 1_050_000),
            ("us.openai.gpt-6.2-astra", 1_050_000),
            ("global.openai.gpt-6.2-sol", 1_050_000),
            ("in.openai.gpt-5.6-luna", 1_050_000),
        ];
        for (model_id, expected) in cases {
            assert_eq!(window(model_id), Some(expected), "{model_id}");
        }
    }

    #[test]
    fn strips_bedrock_cross_region_prefix_before_lookup() {
        assert_eq!(window("us.anthropic.claude-sonnet-4-6"), Some(1_000_000));
        assert_eq!(window("global.anthropic.claude-sonnet-4-6"), Some(1_000_000));
    }

    #[test]
    fn strips_leading_segments_one_at_a_time_like_the_python_sdk_so_unknown_prefixes_and_arns_resolve() {
        assert_eq!(window("custom.gpt-5.4"), window("gpt-5.4"));
        assert_eq!(
            window("arn:aws:bedrock:us-west-2:123:inference-profile/us.anthropic.claude-sonnet-4-6"),
            Some(1_000_000)
        );
    }

    #[test]
    fn returns_undefined_for_unknown_model_ids() {
        assert_eq!(window("unknown-model-xyz"), None);
        assert_eq!(window("us.unknown.model-v1:0"), None);
    }

    #[test]
    fn version_and_date_suffixes_strip_only_their_exact_forms() {
        assert_eq!(strip_version_suffix("model-v1:0"), "model");
        assert_eq!(strip_version_suffix("model-v2"), "model");
        assert_eq!(strip_version_suffix("model-1:0"), "model");
        assert_eq!(strip_version_suffix("model-1"), "model-1");
        assert_eq!(strip_version_suffix("model-v"), "model-v");
        assert_eq!(strip_version_suffix("model-v1:"), "model-v1:");
        assert_eq!(strip_date_suffix("model-20260401"), "model");
        assert_eq!(strip_date_suffix("model@20251001"), "model");
        assert_eq!(strip_date_suffix("model-2026040"), "model-2026040");
        assert_eq!(strip_date_suffix("model_20260401"), "model_20260401");
        assert_eq!(strip_date_suffix("é20260401"), "é20260401");
        assert_eq!(strip_date_suffix("model-2026-03-05"), "model");
        assert_eq!(strip_date_suffix("model@2026-03-05"), "model");
        assert_eq!(strip_date_suffix("model-2026-0305"), "model-2026-0305");
        assert_eq!(strip_date_suffix("model-202603-05"), "model-202603-05");
        assert_eq!(strip_date_suffix("model_2026-03-05"), "model_2026-03-05");
        assert_eq!(strip_date_suffix("é2026-03-05"), "é2026-03-05");
    }
}
