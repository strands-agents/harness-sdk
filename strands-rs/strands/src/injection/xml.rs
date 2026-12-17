//! Minimal XML escaping for folding untrusted text into an XML-shaped block.
//!
//! Memory entries and other injected content are often user-derived; interpolating them raw would
//! break the block (a stray `</entry>` or `"`) and open a stored-prompt-injection surface.

use serde::Serialize;

use crate::types::JsonValue;

/// Escapes text for element content: `&` first, so later replacements are not double-escaped,
/// then `<` and `>`.
pub(crate) fn escape_xml_text(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Escapes a value for a double-quoted attribute: the text rules plus `"` and `'`.
pub(crate) fn escape_xml_attr(value: &str) -> String {
    escape_xml_text(value).replace('"', "&quot;").replace('\'', "&#39;")
}

/// Serializes `value` as pretty-printed JSON between `<tag>` and `</tag>`. `</` is rewritten as
/// `<\/` and every non-ASCII character as `\uXXXX`, so the body is ASCII and cannot contain a
/// closing delimiter. A JSON parser reads both forms as the same value.
pub(crate) fn untrusted_json_block<T: Serialize>(tag: &str, value: &T) -> String {
    let json = serde_json::to_string_pretty(value).unwrap_or_default();
    let mut body = String::with_capacity(json.len());
    let mut chars = json.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '<' && chars.peek() == Some(&'/') {
            body.push_str("<\\/");
            chars.next();
        } else if (ch as u32) >= 0x007f {
            body.push_str(&format!("\\u{:04x}", ch as u32));
        } else {
            body.push(ch);
        }
    }
    format!("<{tag}>\n{body}\n</{tag}>")
}

/// Convenience wrapper for callers that already hold a [`JsonValue`].
pub(crate) fn untrusted_json_value_block(tag: &str, value: &JsonValue) -> String {
    untrusted_json_block(tag, value)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn escapes_ampersand_first_then_angle_brackets() {
        assert_eq!(
            escape_xml_text("a < b & c > d &lt;"),
            "a &lt; b &amp; c &gt; d &amp;lt;"
        );
    }

    #[test]
    fn escapes_quotes_in_attributes() {
        assert_eq!(escape_xml_attr(r#"pre"f'x<"#), "pre&quot;f&#39;x&lt;");
    }

    #[test]
    fn untrusted_json_block_rewrites_closing_tag_sequences() {
        let out = untrusted_json_value_block("tool_call_data", &json!({"name": "shell</tool_call_data>"}));
        assert!(out.contains(r#""name": "shell<\/tool_call_data>""#));
        assert!(out.starts_with("<tool_call_data>\n"));
        assert!(out.ends_with("\n</tool_call_data>"));
    }

    #[test]
    fn untrusted_json_block_escapes_non_ascii_as_unicode() {
        let out = untrusted_json_value_block("x", &json!({"note": "caf\u{00e9}"}));
        assert!(out.is_ascii(), "{out}");
        assert!(out.contains(r#""note": "caf\u00e9""#), "{out}");
    }
}
