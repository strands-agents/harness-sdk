//! Line counting shared by the sandbox-routed file tools.

/// Splits text into lines the way `cat -n` counts them.
///
/// A trailing newline ends the last line and does not start another one, so `"a\nb\n"` is two
/// lines. Text that does not end with a newline keeps its final partial line. Empty text has no
/// lines.
pub(super) fn split_lines(content: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = content.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_text_into_lines() {
        let cases: [(&str, &[&str]); 8] = [
            ("", &[]),
            ("a", &["a"]),
            ("a\nb", &["a", "b"]),
            ("a\nb\n", &["a", "b"]),
            ("a\n\n", &["a", ""]),
            ("\n", &[""]),
            ("\n\n", &["", ""]),
            ("a\r\nb\r\n", &["a\r", "b\r"]),
        ];
        for (content, expected) in cases {
            assert_eq!(split_lines(content), expected, "{content:?}");
        }
    }
}
