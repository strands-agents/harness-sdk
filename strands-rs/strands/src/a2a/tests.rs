use serde_json::json;

use super::*;

#[test]
fn joins_the_text_parts_and_ignores_every_other_part() {
    let parts = [
        types::Part::text("one"),
        types::Part::data(json!({"a": 1})),
        types::Part::url("https://example.com/x"),
        types::Part::text("two"),
    ];
    assert_eq!(text_from_parts(&parts), "one\ntwo");
}

#[test]
fn returns_an_empty_string_when_no_part_has_text() {
    assert_eq!(text_from_parts(&[types::Part::data(json!({"a": 1}))]), "");
}
