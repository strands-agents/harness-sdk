import pytest

from strands.models._strict_schema import ensure_strict_json_schema, find_unsupported_strict_keywords


def test_basic_object():
    schema = {
        "type": "object",
        "properties": {"x": {"type": "string"}},
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {"x": {"type": "string"}},
        "additionalProperties": False,
    }
    assert "additionalProperties" not in schema


def test_nested_objects():
    schema = {
        "type": "object",
        "properties": {
            "outer": {
                "type": "object",
                "properties": {"inner": {"type": "integer"}},
            }
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {
            "outer": {
                "type": "object",
                "properties": {"inner": {"type": "integer"}},
                "additionalProperties": False,
            }
        },
        "additionalProperties": False,
    }


def test_defs():
    schema = {
        "type": "object",
        "properties": {"item": {"$ref": "#/$defs/MyItem"}},
        "$defs": {
            "MyItem": {
                "type": "object",
                "properties": {"name": {"type": "string"}},
            }
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result["additionalProperties"] is False
    assert result["$defs"]["MyItem"] == {
        "type": "object",
        "properties": {"name": {"type": "string"}},
        "additionalProperties": False,
    }


def test_definitions():
    schema = {
        "type": "object",
        "properties": {"item": {"$ref": "#/definitions/MyItem"}},
        "definitions": {
            "MyItem": {
                "type": "object",
                "properties": {"name": {"type": "string"}},
            }
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result["additionalProperties"] is False
    assert result["definitions"]["MyItem"] == {
        "type": "object",
        "properties": {"name": {"type": "string"}},
        "additionalProperties": False,
    }


def test_ref_inline():
    schema = {
        "type": "object",
        "properties": {
            "item": {
                "$ref": "#/$defs/MyItem",
                "description": "An item",
            }
        },
        "$defs": {
            "MyItem": {
                "type": "object",
                "properties": {"name": {"type": "string"}},
            }
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result["properties"]["item"] == {
        "type": "object",
        "properties": {"name": {"type": "string"}},
        "description": "An item",
        "additionalProperties": False,
    }


def test_ref_inline_uses_deep_copy():
    """Two properties referencing the same $def get independent copies."""
    schema = {
        "type": "object",
        "properties": {
            "a": {"$ref": "#/$defs/Shared", "description": "first"},
            "b": {"$ref": "#/$defs/Shared", "description": "second"},
        },
        "$defs": {
            "Shared": {
                "type": "object",
                "properties": {"val": {"type": "string"}},
            }
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result["properties"]["a"]["description"] == "first"
    assert result["properties"]["b"]["description"] == "second"
    assert result["properties"]["a"] is not result["properties"]["b"]


def test_arrays_anyof_allof():
    schema = {
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {"type": "object", "properties": {"a": {"type": "string"}}},
            },
            "union": {
                "anyOf": [
                    {"type": "object", "properties": {"b": {"type": "string"}}},
                    {"type": "null"},
                ]
            },
            "intersection": {
                "allOf": [
                    {"type": "object", "properties": {"c": {"type": "string"}}},
                ]
            },
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {"a": {"type": "string"}},
                    "additionalProperties": False,
                },
            },
            "union": {
                "anyOf": [
                    {
                        "type": "object",
                        "properties": {"b": {"type": "string"}},
                        "additionalProperties": False,
                    },
                    {"type": "null"},
                ]
            },
            "intersection": {
                "allOf": [
                    {
                        "type": "object",
                        "properties": {"c": {"type": "string"}},
                        "additionalProperties": False,
                    },
                ]
            },
        },
        "additionalProperties": False,
    }


def test_oneof():
    schema = {
        "type": "object",
        "properties": {
            "value": {
                "oneOf": [
                    {"type": "object", "properties": {"a": {"type": "string"}}},
                    {"type": "object", "properties": {"b": {"type": "integer"}}},
                ]
            }
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {
            "value": {
                "oneOf": [
                    {"type": "object", "properties": {"a": {"type": "string"}}, "additionalProperties": False},
                    {"type": "object", "properties": {"b": {"type": "integer"}}, "additionalProperties": False},
                ]
            }
        },
        "additionalProperties": False,
    }


def test_require_all_properties():
    schema = {
        "type": "object",
        "properties": {
            "required_field": {"type": "string"},
            "optional_field": {"type": "string"},
        },
        "required": ["required_field"],
    }

    without = ensure_strict_json_schema(schema)
    assert without["required"] == ["required_field"]

    with_all = ensure_strict_json_schema(schema, require_all_properties=True)
    assert set(with_all["required"]) == {"required_field", "optional_field"}


def test_preserves_additional_properties_true():
    schema = {
        "type": "object",
        "properties": {"x": {"type": "string"}},
        "additionalProperties": True,
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {"x": {"type": "string"}},
        "additionalProperties": True,
    }


def test_preserves_additional_properties_false():
    schema = {
        "type": "object",
        "properties": {"x": {"type": "string"}},
        "additionalProperties": False,
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {"x": {"type": "string"}},
        "additionalProperties": False,
    }


def test_non_object_type_unchanged():
    schema = {"type": "string"}
    result = ensure_strict_json_schema(schema)

    assert result == {"type": "string"}


def test_ref_with_invalid_format_is_ignored():
    """A $ref that doesn't start with #/ is silently skipped."""
    schema = {
        "type": "object",
        "properties": {
            "item": {"$ref": "external.json#/Foo", "description": "ext"},
        },
    }
    result = ensure_strict_json_schema(schema)

    # $ref is not resolved, but additionalProperties is still added to root
    assert result["additionalProperties"] is False
    assert result["properties"]["item"]["$ref"] == "external.json#/Foo"


def test_recursive_ref_with_sibling_keys_terminates(caplog):
    """A recursive $ref with sibling keys is left unresolved at the cycle point instead of recursing forever (#5042)."""
    schema = {
        "type": "object",
        "properties": {"n": {"$ref": "#/$defs/Node", "description": "d"}},
        "$defs": {
            "Node": {
                "type": "object",
                "properties": {"child": {"$ref": "#/$defs/Node", "description": "c"}},
            }
        },
    }
    with caplog.at_level("WARNING", logger="strands.models._strict_schema"):
        result = ensure_strict_json_schema(schema)

    inlined_child = {
        "type": "object",
        "properties": {"child": {"$ref": "#/$defs/Node", "description": "c"}},
        "additionalProperties": False,
        "description": "c",
    }
    assert result == {
        "type": "object",
        "properties": {
            "n": {
                "type": "object",
                "properties": {"child": inlined_child},
                "additionalProperties": False,
                "description": "d",
            }
        },
        "$defs": {"Node": {"type": "object", "properties": {"child": inlined_child}, "additionalProperties": False}},
        "additionalProperties": False,
    }
    assert "recursive $ref cannot be inlined" in caplog.text


def test_union_type_including_object_is_closed():
    """An object in a union type (e.g. Optional[Model]) still gets additionalProperties: false (#5042)."""
    schema = {"type": ["object", "null"], "properties": {"a": {"type": "string"}}}
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": ["object", "null"],
        "properties": {"a": {"type": "string"}},
        "additionalProperties": False,
    }


def test_schema_valued_additional_properties_is_closed():
    """Objects nested under a schema-valued additionalProperties are recursed into (#5042)."""
    schema = {
        "type": "object",
        "additionalProperties": {"type": "object", "properties": {"x": {"type": "string"}}},
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "additionalProperties": {
            "type": "object",
            "properties": {"x": {"type": "string"}},
            "additionalProperties": False,
        },
    }


def test_ref_target_additional_properties_is_preserved():
    """Inlining a $ref keeps the target's own additionalProperties instead of overwriting it with false (#5042)."""
    schema = {
        "type": "object",
        "properties": {"m": {"$ref": "#/$defs/M", "type": "object", "description": "d"}},
        "$defs": {"M": {"type": "object", "additionalProperties": {"type": "string"}}},
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {
            "m": {"type": "object", "additionalProperties": {"type": "string"}, "description": "d"},
        },
        "$defs": {"M": {"type": "object", "additionalProperties": {"type": "string"}}},
        "additionalProperties": False,
    }


def test_ref_with_missing_path_is_ignored():
    """A $ref pointing to a non-existent path is silently skipped."""
    schema = {
        "type": "object",
        "properties": {
            "item": {"$ref": "#/$defs/Missing", "description": "gone"},
        },
        "$defs": {},
    }
    result = ensure_strict_json_schema(schema)

    assert result["additionalProperties"] is False
    # $ref stays because resolution failed
    assert "$ref" in result["properties"]["item"]


def test_moves_every_bound_into_the_description_in_schema_order():
    schema = {
        "type": "object",
        "properties": {
            "start": {"type": "integer", "minimum": 1, "maximum": 100},
            "ratio": {"type": "number", "exclusiveMinimum": 0, "exclusiveMaximum": 1, "multipleOf": 0.5},
            "name": {"type": "string", "minLength": 1, "maxLength": 64},
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {
            "start": {"type": "integer", "description": "{minimum: 1, maximum: 100}"},
            "ratio": {"type": "number", "description": "{exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.5}"},
            "name": {"type": "string", "description": "{minLength: 1, maxLength: 64}"},
        },
        "additionalProperties": False,
    }
    assert schema["properties"]["start"] == {"type": "integer", "minimum": 1, "maximum": 100}  # input untouched
    assert ensure_strict_json_schema(result) == result  # a second pass changes nothing


def test_bounds_are_appended_to_an_existing_description():
    schema = {"type": "integer", "description": "First line to return (1-indexed).", "minimum": 1}
    result = ensure_strict_json_schema(schema)

    assert result == {"type": "integer", "description": "First line to return (1-indexed).\n\n{minimum: 1}"}


@pytest.mark.parametrize(
    ("schema", "exp_schema"),
    [
        (
            {"type": "integer", "minimum": -(2**53 - 1), "maximum": 2**53 - 1, "description": "Page"},
            {"type": "integer", "description": "Page"},
        ),
        ({"type": "integer", "minimum": -(2**53 - 1), "maximum": 2**53 - 1}, {"type": "integer"}),
        (
            {"type": "integer", "minimum": -(2**53 - 1), "maximum": 50},
            {"type": "integer", "description": "{maximum: 50}"},
        ),
        (
            {"type": "integer", "minimum": 2**53 - 1, "maximum": -(2**53 - 1)},
            {"type": "integer", "description": f"{{minimum: {2**53 - 1}, maximum: {-(2**53 - 1)}}}"},
        ),
    ],
    ids=["defaults_with_description", "defaults_without_description", "default_beside_a_bound", "swapped_values"],
)
def test_safe_integer_defaults_are_dropped_and_other_bounds_moved(schema, exp_schema):
    tru_schema = ensure_strict_json_schema(schema)

    assert tru_schema == exp_schema


def test_bounds_inside_nested_objects_array_items_any_of_and_defs():
    schema = {
        "type": "object",
        "properties": {
            "lines": {"type": "object", "properties": {"end": {"type": "integer", "minimum": 1}}},
            "indices": {"type": "array", "items": {"type": "integer", "minimum": 0}},
            "last": {"anyOf": [{"type": "integer", "minimum": 1}, {"type": "null"}]},
            "step": {"$ref": "#/$defs/Step"},
            "by_name": {"type": "object", "additionalProperties": {"type": "integer", "maximum": 9}},
        },
        "$defs": {"Step": {"type": "number", "multipleOf": 2}},
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "object",
        "properties": {
            "lines": {
                "type": "object",
                "properties": {"end": {"type": "integer", "description": "{minimum: 1}"}},
                "additionalProperties": False,
            },
            "indices": {"type": "array", "items": {"type": "integer", "description": "{minimum: 0}"}},
            "last": {"anyOf": [{"type": "integer", "description": "{minimum: 1}"}, {"type": "null"}]},
            "step": {"$ref": "#/$defs/Step"},
            "by_name": {"type": "object", "additionalProperties": {"type": "integer", "description": "{maximum: 9}"}},
        },
        "$defs": {"Step": {"type": "number", "description": "{multipleOf: 2}"}},
        "additionalProperties": False,
    }


def test_a_ref_with_its_own_description_keeps_the_targets_bounds():
    schema = {
        "type": "object",
        "properties": {"start": {"$ref": "#/$defs/Line", "description": "Start line."}},
        "$defs": {"Line": {"type": "integer", "minimum": 1}},
    }
    result = ensure_strict_json_schema(schema)

    assert result["properties"]["start"] == {"type": "integer", "description": "Start line.\n\n{minimum: 1}"}


def test_bounds_inside_tuple_prefix_items():
    schema = {
        "type": "array",
        "prefixItems": [{"type": "integer", "minimum": 3}, {"type": "string", "maxLength": 8}],
        "items": False,
    }
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "array",
        "prefixItems": [
            {"type": "integer", "description": "{minimum: 3}"},
            {"type": "string", "description": "{maxLength: 8}"},
        ],
        "items": False,
    }


def test_a_moved_bound_is_written_as_json():
    schema = {"type": "number", "minimum": 0, "exclusiveMinimum": True, "description": "Draft-4 exclusive bound"}
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "number",
        "description": "Draft-4 exclusive bound\n\n{minimum: 0, exclusiveMinimum: true}",
    }


def test_object_inside_tuple_prefix_items_is_closed():
    schema = {"type": "array", "prefixItems": [{"type": "object", "properties": {"a": {"type": "string"}}}]}
    result = ensure_strict_json_schema(schema)

    assert result == {
        "type": "array",
        "prefixItems": [{"type": "object", "properties": {"a": {"type": "string"}}, "additionalProperties": False}],
    }


def test_max_items_and_min_items_above_one_are_moved_while_zero_and_one_stay():
    schema = {
        "type": "object",
        "properties": {
            "nodes": {"type": "array", "items": {"type": "string"}, "minItems": 2, "maxItems": 5},
            "tags": {"type": "array", "items": {"type": "string"}, "minItems": 1},
            "edges": {"type": "array", "items": {"type": "string"}, "minItems": 0, "maxItems": 3},
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result["properties"] == {
        "nodes": {"type": "array", "items": {"type": "string"}, "description": "{minItems: 2, maxItems: 5}"},
        "tags": {"type": "array", "items": {"type": "string"}, "minItems": 1},
        "edges": {"type": "array", "items": {"type": "string"}, "minItems": 0, "description": "{maxItems: 3}"},
    }


def test_a_property_named_like_a_bound_is_a_property():
    schema = {
        "type": "object",
        "properties": {"minimum": {"type": "number"}, "maxItems": {"type": "integer", "minimum": 2}},
    }
    result = ensure_strict_json_schema(schema)

    assert result["properties"] == {
        "minimum": {"type": "number"},
        "maxItems": {"type": "integer", "description": "{minimum: 2}"},
    }


def test_find_unsupported_keywords_reports_open_additional_properties_and_prefix_items_once():
    schema = {
        "type": "object",
        "properties": {
            "by_name": {"type": "object", "additionalProperties": {"type": "string"}},
            "range": {"type": "array", "prefixItems": [{"type": "number"}, {"type": "number"}], "items": False},
        },
        "$defs": {"Map": {"type": "object", "additionalProperties": True}, "Step": {"type": "number", "minimum": 1}},
    }

    assert find_unsupported_strict_keywords(ensure_strict_json_schema(schema)) == [
        "additionalProperties",
        "prefixItems",
    ]


@pytest.mark.parametrize(
    "additional_properties",
    [{"type": "string"}, True],
    ids=["schema_valued", "true"],
)
def test_find_unsupported_keywords_reports_each_open_additional_properties(additional_properties):
    schema = {"type": "object", "additionalProperties": additional_properties}

    assert find_unsupported_strict_keywords(ensure_strict_json_schema(schema)) == ["additionalProperties"]


def test_find_unsupported_keywords_ignores_bounds_and_closed_objects():
    schema = {"type": "object", "properties": {"n": {"type": "integer", "minimum": 1}}}

    assert find_unsupported_strict_keywords(ensure_strict_json_schema(schema)) == []


def test_find_unsupported_keywords_reports_a_tuple_prefix_items_after_its_item_count_bounds_move():
    schema = {
        "type": "object",
        "properties": {
            "range": {
                "type": "array",
                "prefixItems": [{"type": "number"}, {"type": "number"}],
                "items": False,
                "minItems": 2,
                "maxItems": 2,
            }
        },
    }

    assert find_unsupported_strict_keywords(ensure_strict_json_schema(schema)) == ["prefixItems"]


def test_unique_items_true_moves_to_description_and_false_is_dropped():
    schema = {
        "type": "object",
        "properties": {
            "tags": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Unique tags",
                "uniqueItems": True,
            },
            "ids": {
                "type": "array",
                "items": {"type": "integer"},
                "minItems": 2,
                "uniqueItems": True,
            },
            "items": {
                "type": "array",
                "items": {"type": "string"},
                "uniqueItems": False,
            },
        },
    }
    result = ensure_strict_json_schema(schema)

    assert result["properties"] == {
        "tags": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Unique tags\n\n{uniqueItems: true}",
        },
        "ids": {
            "type": "array",
            "items": {"type": "integer"},
            "description": "{minItems: 2, uniqueItems: true}",
        },
        "items": {"type": "array", "items": {"type": "string"}},
    }
    assert find_unsupported_strict_keywords(result) == []
    assert schema["properties"]["tags"]["uniqueItems"] is True
