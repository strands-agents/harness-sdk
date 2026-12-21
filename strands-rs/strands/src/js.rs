//! JavaScript number formatting, for error messages that match the TypeScript SDK's text.

/// A number as JavaScript prints it (`Infinity`, not `inf`).
pub(crate) fn js_number(number: f64) -> String {
    if number.is_infinite() {
        return if number > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    number.to_string()
}
