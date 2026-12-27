//! Ports `telemetry/__tests__/utils.test.node.ts`: the telemetry disable env vars.

use std::collections::BTreeMap;

use crate::telemetry::utils::telemetry_disabled_from;

fn disabled(env: &[(&str, &str)]) -> bool {
    let env: BTreeMap<&str, &str> = env.iter().copied().collect();
    telemetry_disabled_from(&|key| env.get(key).map(|value| (*value).to_owned()))
}

#[test]
fn parses_value_as_disabled() {
    let cases = [
        ("true", true),
        ("True", true),
        ("TRUE", true),
        ("  true  ", true),
        ("false", false),
        ("", false),
        ("1", false),
        ("yes", false),
    ];
    for name in ["OTEL_SDK_DISABLED", "STRANDS_OTEL_DISABLED"] {
        for (value, expected) in cases {
            assert_eq!(disabled(&[(name, value)]), expected, "{name}={value:?}");
        }
    }
}

#[test]
fn defaults_to_enabled_when_no_disable_var_is_set() {
    assert!(!disabled(&[]));
}
