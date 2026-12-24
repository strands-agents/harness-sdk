//! The shared model info (`shared/model-info.json`), read directly for the fields the harness
//! uses: the output-token ceiling and the vendor's default reasoning level. `build.rs` embeds it.

use std::collections::HashMap;
use std::sync::LazyLock;

use indexmap::IndexMap;
use serde::Deserialize;

const MODEL_INFO_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/model-info.json"));

/// The `limits` fields the harness reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelLimits {
    pub(crate) max_output_tokens: Option<u64>,
}

/// The `capabilities` fields the harness reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelCapabilities {
    pub(crate) default_effort: Option<String>,
}

/// One model's entry (`ModelEntry`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub(crate) struct ModelEntry {
    #[serde(default)]
    pub(crate) limits: ModelLimits,
    #[serde(default)]
    pub(crate) capabilities: ModelCapabilities,
}

#[derive(Default, Deserialize)]
struct ModelInfoData {
    families: IndexMap<String, ModelEntry>,
    models: HashMap<String, ModelEntry>,
}

static DATA: LazyLock<ModelInfoData> = LazyLock::new(|| {
    serde_json::from_str(MODEL_INFO_JSON).unwrap_or_else(|error| {
        tracing::error!("error=<{error}> | embedded model info data is invalid | using no model info");
        ModelInfoData::default()
    })
});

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

/// The model's entry by the SDK's rule (version suffix, date, leading segments, families); empty
/// when unknown. Every matching family and entry is merged, the more specific winning, as the SDK
/// does.
pub(crate) fn lookup_model(model_id: &str) -> ModelEntry {
    let mut candidates = Vec::new();
    let mut candidate = model_id;
    loop {
        let unversioned = strip_version_suffix(candidate);
        candidates.extend([candidate, unversioned, strip_date_suffix(unversioned)]);
        let Some((_, rest)) = candidate.split_once('.') else {
            break;
        };
        candidate = rest;
    }
    let families = matching_families(DATA.families.keys().map(String::as_str), &candidates);
    let mut exact: Vec<&str> = Vec::new();
    for id in candidates.iter().rev() {
        if DATA.models.contains_key(*id) && !exact.contains(id) {
            exact.push(id);
        }
    }
    let entries = families
        .iter()
        .filter_map(|key| DATA.families.get(*key))
        .chain(exact.iter().filter_map(|key| DATA.models.get(*key)));
    let mut merged = ModelEntry::default();
    for entry in entries {
        if entry.limits.max_output_tokens.is_some() {
            merged.limits.max_output_tokens = entry.limits.max_output_tokens;
        }
        if entry.capabilities.default_effort.is_some() {
            merged
                .capabilities
                .default_effort
                .clone_from(&entry.capabilities.default_effort);
        }
    }
    merged
}

#[cfg(test)]
mod tests;
