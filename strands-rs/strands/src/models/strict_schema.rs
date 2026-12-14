//! Strict JSON schema transformation for tool definitions.
//!
//! Strict tool use requires `additionalProperties: false` on every object type. This applies it
//! recursively, and moves numeric, length and array size bounds into the field description, after
//! OpenAI's `_ensure_strict_json_schema`.

#![allow(dead_code, reason = "providers that send strict tool schemas use these helpers")]

use std::collections::{BTreeSet, HashSet};

use crate::logging::warn_once;
use crate::types::{JsonObject, JsonSchema, JsonValue};

/// Keywords whose value is a map of subschemas.
const SCHEMA_MAP_KEYWORDS: [&str; 3] = ["$defs", "definitions", "properties"];
/// Keywords whose value is a list of subschemas.
const SCHEMA_LIST_KEYWORDS: [&str; 4] = ["anyOf", "allOf", "oneOf", "prefixItems"];
/// Keywords whose value is a single subschema.
const SCHEMA_VALUE_KEYWORDS: [&str; 2] = ["items", "additionalProperties"];

/// Keywords outside Bedrock's strict-mode subset that the transform moves into the description.
const UNSUPPORTED_STRICT_KEYWORDS: [&str; 8] = [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "maxItems",
];

/// `Number.MAX_SAFE_INTEGER`, the bound zod adds to every `.int()`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// One step from a schema node to a child.
#[derive(Debug, Clone)]
enum Segment {
    Key(String),
    Index(usize),
}

/// The direct subschemas of `schema`, including `$defs`/`definitions` entries.
pub(crate) fn child_schemas(schema: &JsonObject) -> Vec<&JsonObject> {
    let maps = SCHEMA_MAP_KEYWORDS
        .iter()
        .filter_map(|keyword| schema.get(*keyword)?.as_object())
        .flat_map(|map| map.values());
    let lists = SCHEMA_LIST_KEYWORDS
        .iter()
        .filter_map(|keyword| schema.get(*keyword)?.as_array())
        .flatten();
    let values = SCHEMA_VALUE_KEYWORDS.iter().filter_map(|keyword| schema.get(*keyword));
    maps.chain(lists)
        .chain(values)
        .filter_map(JsonValue::as_object)
        .collect()
}

/// Paths of the direct subschemas of `schema`, in [`child_schemas`] order.
fn child_paths(schema: &JsonObject) -> Vec<Vec<Segment>> {
    let mut paths = Vec::new();
    for keyword in SCHEMA_MAP_KEYWORDS {
        let Some(map) = schema.get(keyword).and_then(JsonValue::as_object) else {
            continue;
        };
        for (key, value) in map {
            if value.is_object() {
                paths.push(vec![Segment::Key(keyword.to_owned()), Segment::Key(key.clone())]);
            }
        }
    }
    for keyword in SCHEMA_LIST_KEYWORDS {
        let Some(list) = schema.get(keyword).and_then(JsonValue::as_array) else {
            continue;
        };
        for (index, value) in list.iter().enumerate() {
            if value.is_object() {
                paths.push(vec![Segment::Key(keyword.to_owned()), Segment::Index(index)]);
            }
        }
    }
    for keyword in SCHEMA_VALUE_KEYWORDS {
        if schema.get(keyword).is_some_and(JsonValue::is_object) {
            paths.push(vec![Segment::Key(keyword.to_owned())]);
        }
    }
    paths
}

fn node_at<'a>(root: &'a mut JsonValue, path: &[Segment]) -> Option<&'a mut JsonObject> {
    let mut current = root;
    for segment in path {
        current = match segment {
            Segment::Key(key) => current.as_object_mut()?.get_mut(key)?,
            Segment::Index(index) => current.as_array_mut()?.get_mut(*index)?,
        };
    }
    current.as_object_mut()
}

fn is_object_type(schema: &JsonObject) -> bool {
    match schema.get("type") {
        Some(JsonValue::String(kind)) => kind == "object",
        Some(JsonValue::Array(kinds)) => kinds.iter().any(|kind| kind == "object"),
        _ => false,
    }
}

/// A deep copy of `schema` with `additionalProperties: false` applied recursively to object types,
/// and numeric, length and array size bounds (`maxItems`, `minItems` above 1) moved into each
/// field's `description`, where the model can still follow them. A `minimum` of
/// `-(2^53 - 1)` or a `maximum` of `2^53 - 1` (zod's `.int()` bounds) is dropped. The original is
/// not changed.
pub(crate) fn ensure_strict_json_schema(schema: &JsonSchema) -> JsonSchema {
    let mut copy = schema.clone();
    apply_strict(&mut copy, &mut Vec::new(), &HashSet::new());
    move_bounds_to_description(&mut copy, &mut Vec::new());
    copy
}

/// Applies strict-mode constraints to the node at `path` in place. `$ref`s resolve against `root`
/// as it stands, and `inlining` holds the refs being inlined on the current path so recursive refs
/// terminate.
fn apply_strict(root: &mut JsonValue, path: &mut Vec<Segment>, inlining: &HashSet<String>) {
    let Some(schema) = node_at(root, path) else {
        return;
    };
    // A node still carrying a $ref is left for the inline below, so the target's own value wins.
    if is_object_type(schema) && !schema.contains_key("additionalProperties") && !schema.contains_key("$ref") {
        schema.insert("additionalProperties".to_owned(), JsonValue::Bool(false));
    }
    let children = child_paths(schema);
    for child in children {
        let depth = path.len();
        path.extend(child);
        apply_strict(root, path, inlining);
        path.truncate(depth);
    }

    let Some(schema) = node_at(root, path) else {
        return;
    };
    let Some(reference) = schema.get("$ref").and_then(JsonValue::as_str).map(str::to_owned) else {
        return;
    };
    if schema.len() <= 1 {
        return;
    }
    if inlining.contains(&reference) {
        warn_once(&format!(
            "ref=<{reference}> | recursive $ref cannot be inlined, leaving it unresolved"
        ));
        return;
    }
    let Some(mut merged) = resolve_ref(root, &reference) else {
        return;
    };
    let Some(schema) = node_at(root, path) else {
        return;
    };
    for (key, value) in std::mem::take(schema) {
        merged.insert(key, value);
    }
    merged.shift_remove("$ref");
    *schema = merged;
    let mut inlining = inlining.clone();
    inlining.insert(reference);
    apply_strict(root, path, &inlining);
}

fn move_bounds_to_description(root: &mut JsonValue, path: &mut Vec<Segment>) {
    let Some(schema) = node_at(root, path) else {
        return;
    };
    // Strict mode accepts `minItems` of 0 or 1 only.
    let bounds: JsonObject = schema
        .iter()
        .filter(|(key, value)| {
            UNSUPPORTED_STRICT_KEYWORDS.contains(&key.as_str())
                || (key.as_str() == "minItems" && !matches!(value.as_f64(), Some(0.0 | 1.0)))
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    for key in bounds.keys() {
        schema.shift_remove(key);
    }
    let meaningful: JsonObject = bounds
        .into_iter()
        .filter(|(key, value)| !is_safe_integer_default(key, value))
        .collect();
    if !meaningful.is_empty() {
        append_to_description(schema, &meaningful);
    }

    for child in child_paths(schema) {
        let depth = path.len();
        path.extend(child);
        move_bounds_to_description(root, path);
        path.truncate(depth);
    }
}

fn is_safe_integer_default(keyword: &str, value: &JsonValue) -> bool {
    match keyword {
        "minimum" => value.as_f64() == Some(-MAX_SAFE_INTEGER),
        "maximum" => value.as_f64() == Some(MAX_SAFE_INTEGER),
        _ => false,
    }
}

/// Appends `{key: value, ...}` for each entry to the node's `description`, after a blank line.
/// Values are written as `JSON.stringify` writes them, so an integral float is `1`, not `1.0`.
pub(crate) fn append_to_description(schema: &mut JsonObject, entries: &JsonObject) {
    let moved = entries
        .iter()
        .map(|(key, value)| format!("{key}: {}", js_stringify(value)))
        .collect::<Vec<_>>()
        .join(", ");
    let moved = format!("{{{moved}}}");
    let description = match schema.get("description") {
        Some(description) => {
            let description = description
                .as_str()
                .map_or_else(|| description.to_string(), str::to_owned);
            format!("{description}\n\n{moved}")
        }
        None => moved,
    };
    schema.insert("description".to_owned(), JsonValue::String(description));
}

fn js_stringify(value: &JsonValue) -> String {
    let join = |items: Vec<String>| items.join(",");
    match value {
        JsonValue::Number(number) => match number.as_f64() {
            Some(float) if number.is_f64() && float.fract() == 0.0 && float.abs() < 1e21 => format!("{float:.0}"),
            _ => number.to_string(),
        },
        JsonValue::Array(items) => format!("[{}]", join(items.iter().map(js_stringify).collect())),
        JsonValue::Object(map) => format!(
            "{{{}}}",
            join(
                map.iter()
                    .map(|(key, item)| format!("{}:{}", JsonValue::from(key.as_str()), js_stringify(item)))
                    .collect()
            )
        ),
        _ => value.to_string(),
    }
}

/// The keywords in `schema` that Bedrock's strict mode rejects and the transform leaves in place,
/// sorted: any `additionalProperties` other than `false`, and tuple `prefixItems`.
pub(crate) fn find_unsupported_strict_keywords(schema: &JsonSchema) -> Vec<String> {
    let mut found = BTreeSet::new();
    if let Some(schema) = schema.as_object() {
        collect_unsupported_keywords(schema, &mut found);
    }
    found.into_iter().map(str::to_owned).collect()
}

fn collect_unsupported_keywords(schema: &JsonObject, found: &mut BTreeSet<&'static str>) {
    if schema
        .get("additionalProperties")
        .is_some_and(|value| *value != JsonValue::Bool(false))
    {
        found.insert("additionalProperties");
    }
    if schema.contains_key("prefixItems") {
        found.insert("prefixItems");
    }
    for child in child_schemas(schema) {
        collect_unsupported_keywords(child, found);
    }
}

/// Resolves a `#/`-rooted `$ref` against `root` to a copy of its object, or `None`.
fn resolve_ref(root: &JsonValue, reference: &str) -> Option<JsonObject> {
    let Some(pointer) = reference.strip_prefix("#/") else {
        tracing::warn!("ref=<{reference}> | unexpected $ref format, skipping resolution");
        return None;
    };
    let mut current = root;
    for key in pointer.split('/') {
        let Some(next) = current.as_object().and_then(|object| object.get(key)) else {
            tracing::warn!("ref=<{reference}> | failed to resolve $ref path");
            return None;
        };
        current = next;
    }
    let Some(object) = current.as_object() else {
        tracing::warn!("ref=<{reference}> | resolved to non-dict value");
        return None;
    };
    Some(object.clone())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::test_support::capture_logs;

    #[test]
    fn adds_additional_properties_false_to_a_basic_object_and_does_not_mutate_the_original() {
        let original = json!({"type": "object", "properties": {"x": {"type": "string"}}});
        let result = ensure_strict_json_schema(&original);
        assert_eq!(
            result,
            json!({"type": "object", "properties": {"x": {"type": "string"}}, "additionalProperties": false})
        );
        assert!(original.get("additionalProperties").is_none());
    }

    #[test]
    fn recurses_into_nested_objects() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"outer": {"type": "object", "properties": {"inner": {"type": "integer"}}}},
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {
                    "outer": {"type": "object", "properties": {"inner": {"type": "integer"}}, "additionalProperties": false},
                },
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn processes_defs_blocks() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"item": {"$ref": "#/$defs/MyItem"}},
            "$defs": {"MyItem": {"type": "object", "properties": {"name": {"type": "string"}}}},
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {"item": {"$ref": "#/$defs/MyItem"}},
                "$defs": {"MyItem": {"type": "object", "properties": {"name": {"type": "string"}}, "additionalProperties": false}},
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn processes_definitions_blocks() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"item": {"$ref": "#/definitions/MyItem"}},
            "definitions": {"MyItem": {"type": "object", "properties": {"name": {"type": "string"}}}},
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {"item": {"$ref": "#/definitions/MyItem"}},
                "definitions": {
                    "MyItem": {"type": "object", "properties": {"name": {"type": "string"}}, "additionalProperties": false},
                },
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn inlines_a_ref_that_has_sibling_keys_existing_keys_winning() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"item": {"$ref": "#/$defs/MyItem", "description": "An item"}},
            "$defs": {"MyItem": {"type": "object", "description": "from $defs", "properties": {"name": {"type": "string"}}}},
        }));
        let item = &result["properties"]["item"];
        assert_eq!(
            *item,
            json!({
                "type": "object",
                "description": "An item",
                "properties": {"name": {"type": "string"}},
                "additionalProperties": false,
            })
        );
        let keys: Vec<_> = item.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["type", "description", "properties", "additionalProperties"]);
    }

    #[test]
    fn deep_copies_on_inline_so_repeated_refs_are_independent() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {
                "a": {"$ref": "#/$defs/Shared", "description": "first"},
                "b": {"$ref": "#/$defs/Shared", "description": "second"},
            },
            "$defs": {"Shared": {"type": "object", "properties": {"val": {"type": "string"}}}},
        }));
        assert_eq!(result["properties"]["a"]["description"], "first");
        assert_eq!(result["properties"]["b"]["description"], "second");
    }

    #[test]
    fn recurses_into_array_items_any_of_and_all_of() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {
                "items": {"type": "array", "items": {"type": "object", "properties": {"a": {"type": "string"}}}},
                "union": {"anyOf": [{"type": "object", "properties": {"b": {"type": "string"}}}, {"type": "null"}]},
                "intersection": {"allOf": [{"type": "object", "properties": {"c": {"type": "string"}}}]},
            },
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {"type": "object", "properties": {"a": {"type": "string"}}, "additionalProperties": false},
                    },
                    "union": {
                        "anyOf": [
                            {"type": "object", "properties": {"b": {"type": "string"}}, "additionalProperties": false},
                            {"type": "null"},
                        ],
                    },
                    "intersection": {
                        "allOf": [{"type": "object", "properties": {"c": {"type": "string"}}, "additionalProperties": false}],
                    },
                },
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn recurses_into_one_of() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {
                "value": {
                    "oneOf": [
                        {"type": "object", "properties": {"a": {"type": "string"}}},
                        {"type": "object", "properties": {"b": {"type": "integer"}}},
                    ],
                },
            },
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {
                    "value": {
                        "oneOf": [
                            {"type": "object", "properties": {"a": {"type": "string"}}, "additionalProperties": false},
                            {"type": "object", "properties": {"b": {"type": "integer"}}, "additionalProperties": false},
                        ],
                    },
                },
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn leaves_required_unchanged() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"required_field": {"type": "string"}, "optional_field": {"type": "string"}},
            "required": ["required_field"],
        }));
        assert_eq!(result["required"], json!(["required_field"]));
    }

    #[test]
    fn preserves_an_existing_additional_properties_true() {
        let schema = json!({"type": "object", "properties": {"x": {"type": "string"}}, "additionalProperties": true});
        assert_eq!(ensure_strict_json_schema(&schema), schema);
    }

    #[test]
    fn preserves_an_existing_additional_properties_false() {
        let schema = json!({"type": "object", "properties": {"x": {"type": "string"}}, "additionalProperties": false});
        assert_eq!(ensure_strict_json_schema(&schema), schema);
    }

    #[test]
    fn leaves_a_non_object_type_unchanged() {
        assert_eq!(
            ensure_strict_json_schema(&json!({"type": "string"})),
            json!({"type": "string"})
        );
    }

    #[test]
    fn ignores_a_ref_that_does_not_start_with_hash_slash_but_still_closes_the_root() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"item": {"$ref": "external.json#/Foo", "description": "ext"}},
        }));
        assert_eq!(result["additionalProperties"], false);
        assert_eq!(result["properties"]["item"]["$ref"], "external.json#/Foo");
    }

    #[test]
    fn ignores_a_ref_pointing_at_a_missing_path_but_still_closes_the_root() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"item": {"$ref": "#/$defs/Missing", "description": "gone"}},
            "$defs": {},
        }));
        assert_eq!(result["additionalProperties"], false);
        assert!(result["properties"]["item"].get("$ref").is_some());
    }

    #[test]
    fn terminates_on_a_recursive_ref_with_sibling_keys_leaving_the_cycle_point_unresolved() {
        let (result, logs) = capture_logs(|| {
            ensure_strict_json_schema(&json!({
                "type": "object",
                "properties": {"filter": {"$ref": "#/definitions/Filter", "description": "root filter"}},
                "definitions": {
                    "Filter": {
                        "type": "object",
                        "properties": {"and": {"type": "array", "items": {"$ref": "#/definitions/Filter", "description": "sub"}}},
                    },
                },
            }))
        });
        let filter = &result["properties"]["filter"];
        assert_eq!(filter["description"], "root filter");
        assert_eq!(filter["additionalProperties"], false);
        let mut node = filter;
        while node.get("$ref").is_none() {
            node = &node["properties"]["and"]["items"];
        }
        assert_eq!(*node, json!({"$ref": "#/definitions/Filter", "description": "sub"}));
        assert!(logs.contains("ref=<#/definitions/Filter> | recursive $ref"), "{logs}");
    }

    #[test]
    fn does_not_mutate_nested_objects_or_defs_of_the_original() {
        let original = json!({
            "type": "object",
            "properties": {
                "outer": {"type": "object", "properties": {"inner": {"type": "string"}}},
                "item": {"$ref": "#/$defs/Item", "description": "an item"},
            },
            "$defs": {"Item": {"type": "object", "properties": {"name": {"type": "string"}}}},
        });
        let snapshot = original.clone();
        ensure_strict_json_schema(&original);
        assert_eq!(original, snapshot);
    }

    #[test]
    fn closes_an_object_whose_type_is_a_union_including_object() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"addr": {"type": ["object", "null"], "properties": {"city": {"type": "string"}}}},
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {
                    "addr": {"type": ["object", "null"], "properties": {"city": {"type": "string"}}, "additionalProperties": false},
                },
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn closes_objects_inside_a_schema_valued_additional_properties() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "additionalProperties": {"type": "object", "properties": {"v": {"type": "string"}}},
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "additionalProperties": {"type": "object", "properties": {"v": {"type": "string"}}, "additionalProperties": false},
            })
        );
    }

    #[test]
    fn keeps_a_ref_targets_additional_properties_when_the_ref_node_also_declares_type_object() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"m": {"$ref": "#/$defs/Map", "type": "object"}},
            "$defs": {"Map": {"type": "object", "additionalProperties": {"type": "string"}}},
        }));
        assert_eq!(
            result["properties"]["m"],
            json!({"type": "object", "additionalProperties": {"type": "string"}})
        );
    }

    #[test]
    fn does_not_resolve_a_ref_through_the_prototype_chain() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"x": {"$ref": "#/$defs/__proto__", "description": "d"}},
            "$defs": {},
        }));
        assert_eq!(
            result["properties"]["x"],
            json!({"$ref": "#/$defs/__proto__", "description": "d"})
        );
    }

    #[test]
    fn keeps_an_inlined_proto_key_as_an_own_property_and_still_closes_the_node() {
        let schema: JsonValue = serde_json::from_str(
            r##"{"type":"object","properties":{"x":{"$ref":"#/$defs/Item","description":"d"}},"$defs":{"Item":{"type":"object","__proto__":{"additionalProperties":true}}}}"##,
        )
        .unwrap();
        let result = ensure_strict_json_schema(&schema);
        let x = &result["properties"]["x"];
        assert_eq!(x["additionalProperties"], false);
        assert_eq!(x["__proto__"], json!({"additionalProperties": true}));
    }

    #[test]
    fn drops_zods_safe_integer_bounds_from_an_integer_only_field() {
        let result = ensure_strict_json_schema(&json!({
            "type": "integer",
            "minimum": -9_007_199_254_740_991_i64,
            "maximum": 9_007_199_254_740_991_i64,
        }));
        assert_eq!(result, json!({"type": "integer"}));
    }

    #[test]
    fn moves_every_other_bound_into_the_description_in_schema_order_keeping_a_safe_integer_default_out() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {
                "start": {"type": "integer", "minimum": 1, "maximum": 9_007_199_254_740_991_i64},
                "small": {"type": "integer", "minimum": -2_147_483_648_i64, "maximum": 2_147_483_647},
                "ratio": {"type": "number", "exclusiveMinimum": 0, "exclusiveMaximum": 1, "multipleOf": 0.5},
                "name": {"type": "string", "minLength": 1, "maxLength": 64},
            },
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {
                    "start": {"type": "integer", "description": "{minimum: 1}"},
                    "small": {"type": "integer", "description": "{minimum: -2147483648, maximum: 2147483647}"},
                    "ratio": {"type": "number", "description": "{exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.5}"},
                    "name": {"type": "string", "description": "{minLength: 1, maxLength: 64}"},
                },
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn appends_to_an_existing_description() {
        let result = ensure_strict_json_schema(&json!({
            "type": "integer",
            "description": "First line to return (1-indexed).",
            "minimum": 1,
        }));
        assert_eq!(
            result,
            json!({"type": "integer", "description": "First line to return (1-indexed).\n\n{minimum: 1}"})
        );
    }

    #[test]
    fn moves_bounds_inside_nested_objects_array_items_any_of_and_defs() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {
                "lines": {"type": "object", "properties": {"end": {"type": "integer", "minimum": 1}}},
                "indices": {"type": "array", "items": {"type": "integer", "minimum": 0}},
                "last": {"anyOf": [{"type": "integer", "minimum": 1}, {"type": "null"}]},
                "step": {"$ref": "#/$defs/Step"},
            },
            "$defs": {"Step": {"type": "number", "multipleOf": 2}},
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {
                    "lines": {
                        "type": "object",
                        "properties": {"end": {"type": "integer", "description": "{minimum: 1}"}},
                        "additionalProperties": false,
                    },
                    "indices": {"type": "array", "items": {"type": "integer", "description": "{minimum: 0}"}},
                    "last": {"anyOf": [{"type": "integer", "description": "{minimum: 1}"}, {"type": "null"}]},
                    "step": {"$ref": "#/$defs/Step"},
                },
                "$defs": {"Step": {"type": "number", "description": "{multipleOf: 2}"}},
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn keeps_a_ref_targets_bounds_when_the_ref_node_carries_its_own_description() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"start": {"$ref": "#/$defs/Line", "description": "Start line."}},
            "$defs": {"Line": {"type": "integer", "minimum": 1}},
        }));
        assert_eq!(
            result["properties"],
            json!({"start": {"type": "integer", "description": "Start line.\n\n{minimum: 1}"}})
        );
    }

    #[test]
    fn moves_bounds_inside_tuple_prefix_items() {
        let result = ensure_strict_json_schema(&json!({
            "type": "array",
            "prefixItems": [{"type": "integer", "minimum": 3, "maximum": 9_007_199_254_740_991_i64}, {"type": "object"}],
            "items": false,
        }));
        assert_eq!(
            result,
            json!({
                "type": "array",
                "prefixItems": [
                    {"type": "integer", "description": "{minimum: 3}"},
                    {"type": "object", "additionalProperties": false},
                ],
                "items": false,
            })
        );
    }

    #[test]
    fn moves_max_items_and_a_min_items_above_1_into_the_description_keeping_a_min_items_of_0_or_1() {
        let result = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {
                "nodes": {"type": "array", "items": {"type": "string"}, "minItems": 2, "maxItems": 5},
                "tags": {"type": "array", "items": {"type": "string"}, "minItems": 1},
                "edges": {"type": "array", "items": {"type": "string"}, "minItems": 0, "maxItems": 3},
            },
        }));
        assert_eq!(
            result,
            json!({
                "type": "object",
                "properties": {
                    "nodes": {"type": "array", "items": {"type": "string"}, "description": "{minItems: 2, maxItems: 5}"},
                    "tags": {"type": "array", "items": {"type": "string"}, "minItems": 1},
                    "edges": {"type": "array", "items": {"type": "string"}, "minItems": 0, "description": "{maxItems: 3}"},
                },
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn treats_a_property_named_like_a_bound_as_a_property() {
        let result =
            ensure_strict_json_schema(&json!({"type": "object", "properties": {"minimum": {"type": "number"}}}));
        assert_eq!(
            result,
            json!({"type": "object", "properties": {"minimum": {"type": "number"}}, "additionalProperties": false})
        );
    }

    #[test]
    fn writes_an_integral_float_bound_without_a_fraction() {
        let result = ensure_strict_json_schema(&json!({"type": "number", "minimum": 1.0, "maximum": 2.5}));
        assert_eq!(
            result,
            json!({"type": "number", "description": "{minimum: 1, maximum: 2.5}"})
        );
    }

    #[test]
    fn returns_nothing_for_a_closed_schema_without_bounds() {
        let strict = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {"a": {"type": "string"}, "b": {"type": "array", "items": {"type": "integer"}}},
        }));
        assert!(find_unsupported_strict_keywords(&strict).is_empty());
    }

    #[test]
    fn reports_open_additional_properties_anywhere_in_the_schema_deduplicated_and_not_bounds() {
        let keywords = find_unsupported_strict_keywords(&json!({
            "type": "object",
            "properties": {
                "headers": {"type": "object", "additionalProperties": {"type": "string", "maxLength": 10}},
                "count": {"type": "integer", "minimum": 0, "maximum": 100},
                "timeout": {"type": "number", "exclusiveMinimum": 0, "exclusiveMaximum": 60},
                "tags": {"type": "array", "items": {"type": "string", "minLength": 1}},
            },
            "$defs": {
                "Map": {"type": "object", "additionalProperties": true},
                "Step": {"type": "number", "multipleOf": 2, "minimum": 1},
            },
            "additionalProperties": false,
        }));
        assert_eq!(keywords, ["additionalProperties"]);
    }

    #[test]
    fn reports_a_tuple_prefix_items_after_its_item_count_bounds_move() {
        let strict = ensure_strict_json_schema(&json!({
            "type": "object",
            "properties": {
                "range": {
                    "type": "array",
                    "prefixItems": [{"type": "number"}, {"type": "number"}],
                    "items": false,
                    "minItems": 2,
                    "maxItems": 2,
                },
            },
        }));
        assert_eq!(find_unsupported_strict_keywords(&strict), ["prefixItems"]);
    }

    #[test]
    fn does_not_treat_property_names_as_keywords() {
        let keywords = find_unsupported_strict_keywords(&json!({
            "type": "object",
            "properties": {"minimum": {"type": "number"}},
            "additionalProperties": false,
        }));
        assert!(keywords.is_empty());
    }
}
