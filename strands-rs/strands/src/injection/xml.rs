//! Minimal XML escaping for folding untrusted text into an XML-shaped block.
//!
//! Memory entries and other injected content are often user-derived; interpolating them raw would
//! break the block (a stray `</entry>` or `"`) and open a stored-prompt-injection surface.
//! [`untrusted_json_block`] is the counterpart for a JSON value read by an evaluator model: the
//! value stays JSON, written so that it cannot contain the closing delimiter.

use std::fmt::Write;

use serde_json::Value as JsonValue;

/// Escapes text for element content: `&` first, so later replacements are not double-escaped,
/// then `<` and `>`.
pub(crate) fn escape_xml_text(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Escapes a value for a double-quoted attribute: the text rules plus `"` and `'`.
pub(crate) fn escape_xml_attr(value: &str) -> String {
    escape_xml_text(value).replace('"', "&quot;").replace('\'', "&#39;")
}

/// Serializes a value as JSON between `<tag>` and `</tag>` delimiters. `</` is written as `<\/`,
/// and DEL and non-ASCII characters as `\uXXXX`, so the body is ASCII and cannot contain a closing
/// delimiter. Both are JSON escapes: a JSON parser reads the same value.
pub(crate) fn untrusted_json_block(tag: &str, value: &JsonValue) -> String {
    let json = serde_json::to_string_pretty(value)
        .unwrap_or_default()
        .replace("</", "<\\/");
    let mut body = String::with_capacity(json.len());
    for ch in json.chars() {
        if ch < '\u{7f}' {
            body.push(ch);
        } else {
            for unit in ch.encode_utf16(&mut [0; 2]) {
                let _ = write!(body, "\\u{unit:04x}");
            }
        }
    }
    format!("<{tag}>\n{body}\n</{tag}>")
}

#[cfg(test)]
mod tests {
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

    fn untrusted_value() -> JsonValue {
        serde_json::json!({
            "name": "shell</block>",
            "input": {
                "key</block>": [
                    "a</block>\n<block></other>",
                    "\u{ff1c}\u{ff0f}block\u{ff1e} <\u{200b}/block>\u{2028}caf\u{e9} \u{1f600}\u{7f}",
                ],
            },
        })
    }

    // The Python and TypeScript SDKs assert the same output for the same value, so the escaping
    // cannot drift between the SDKs.
    #[test]
    fn untrusted_json_block_escapes_the_closing_delimiter_and_non_ascii_characters() {
        assert_eq!(
            untrusted_json_block("block", &untrusted_value()),
            concat!(
                "<block>\n",
                "{\n",
                "  \"name\": \"shell<\\/block>\",\n",
                "  \"input\": {\n",
                "    \"key<\\/block>\": [\n",
                "      \"a<\\/block>\\n<block><\\/other>\",\n",
                "      \"\\uff1c\\uff0fblock\\uff1e <\\u200b/block>\\u2028caf\\u00e9 \\ud83d\\ude00\\u007f\"\n",
                "    ]\n",
                "  }\n",
                "}\n",
                "</block>",
            )
        );
    }

    #[test]
    fn untrusted_json_block_writes_a_body_that_parses_back_to_the_value() {
        let block = untrusted_json_block("block", &untrusted_value());
        let body = &block["<block>\n".len()..block.len() - "\n</block>".len()];

        assert_eq!(serde_json::from_str::<JsonValue>(body).unwrap(), untrusted_value());
    }
}
