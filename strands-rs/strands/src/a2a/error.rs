//! [`A2AError`], a JSON-RPC error of the A2A protocol.

use crate::types::JsonValue;

/// JSON-RPC: the request body is not JSON.
pub const PARSE_ERROR: i32 = -32700;
/// JSON-RPC: the request is not a valid JSON-RPC request.
pub const INVALID_REQUEST: i32 = -32600;
/// JSON-RPC: the method does not exist.
pub const METHOD_NOT_FOUND: i32 = -32601;
/// JSON-RPC: the method parameters are invalid.
pub const INVALID_PARAMS: i32 = -32602;
/// JSON-RPC: the server failed.
pub const INTERNAL_ERROR: i32 = -32603;
/// A2A: no task has the id.
pub const TASK_NOT_FOUND: i32 = -32001;
/// A2A: the task cannot be cancelled.
pub const TASK_NOT_CANCELABLE: i32 = -32002;
/// A2A: the agent does not send push notifications.
pub const PUSH_NOTIFICATION_NOT_SUPPORTED: i32 = -32003;
/// A2A: the agent does not support the operation.
pub const UNSUPPORTED_OPERATION: i32 = -32004;
/// A2A: the authenticated extended card is not configured.
pub const AUTHENTICATED_EXTENDED_CARD_NOT_CONFIGURED: i32 = -32007;

/// A JSON-RPC error of the A2A protocol (`A2AError`): what an A2A server answers when a request
/// fails, and what [`A2AAgent`](super::A2AAgent) returns when a server answers with one.
///
/// The constructors match the `@a2a-js/sdk` factories, messages included.
///
/// ```
/// use strands::a2a::A2AError;
///
/// let error = A2AError::task_not_found("t-1");
/// assert_eq!(error.code, -32001);
/// assert_eq!(error.to_string(), "Task not found: t-1");
/// ```
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{message}")]
#[non_exhaustive]
pub struct A2AError {
    /// The JSON-RPC error code.
    pub code: i32,
    /// The error message.
    pub message: String,
    /// Structured error data.
    pub data: Option<JsonValue>,
}

impl A2AError {
    /// The type name [`Error::name`](crate::Error::name) reports.
    pub const NAME: &'static str = "A2AError";

    /// An error with a code, a message and optional data.
    pub fn new(code: i32, message: impl Into<String>, data: Option<JsonValue>) -> Self {
        Self {
            code,
            message: message.into(),
            data,
        }
    }

    /// `-32700`.
    pub fn parse_error(message: impl Into<String>) -> Self {
        Self::new(PARSE_ERROR, message, None)
    }

    /// `-32600`.
    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(INVALID_REQUEST, message, None)
    }

    /// `-32601`, `Method not found: <method>`.
    pub fn method_not_found(method: &str) -> Self {
        Self::new(METHOD_NOT_FOUND, format!("Method not found: {method}"), None)
    }

    /// `-32602`.
    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(INVALID_PARAMS, message, None)
    }

    /// `-32603`.
    pub fn internal_error(message: impl Into<String>) -> Self {
        Self::new(INTERNAL_ERROR, message, None)
    }

    /// `-32001`, `Task not found: <id>`.
    pub fn task_not_found(task_id: &str) -> Self {
        Self::new(TASK_NOT_FOUND, format!("Task not found: {task_id}"), None)
    }

    /// `-32002`, `Task not cancelable: <id>`.
    pub fn task_not_cancelable(task_id: &str) -> Self {
        Self::new(TASK_NOT_CANCELABLE, format!("Task not cancelable: {task_id}"), None)
    }

    /// `-32003`, `Push Notification is not supported`.
    #[must_use]
    pub fn push_notification_not_supported() -> Self {
        Self::new(
            PUSH_NOTIFICATION_NOT_SUPPORTED,
            "Push Notification is not supported",
            None,
        )
    }

    /// `-32004`, `Unsupported operation: <operation>`.
    pub fn unsupported_operation(operation: &str) -> Self {
        Self::new(
            UNSUPPORTED_OPERATION,
            format!("Unsupported operation: {operation}"),
            None,
        )
    }

    /// The JSON-RPC `error` object: `code`, `message` and, when set, `data`.
    #[must_use]
    pub fn to_json_rpc_error(&self) -> JsonValue {
        let mut error = serde_json::json!({"code": self.code, "message": self.message});
        if let (Some(data), Some(object)) = (&self.data, error.as_object_mut()) {
            object.insert("data".to_owned(), data.clone());
        }
        error
    }

    /// Reads a JSON-RPC `error` object; a missing code reads as an internal error.
    pub(crate) fn from_json_rpc_error(error: &JsonValue) -> Self {
        let code = error
            .get("code")
            .and_then(JsonValue::as_i64)
            .and_then(|code| i32::try_from(code).ok())
            .unwrap_or(INTERNAL_ERROR);
        let message = error
            .get("message")
            .and_then(JsonValue::as_str)
            .unwrap_or("Unknown error");
        Self::new(code, message, error.get("data").cloned())
    }
}

/// The JSON-RPC error shape.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn writes_data_only_when_set() {
        assert_eq!(
            A2AError::method_not_found("x/y").to_json_rpc_error(),
            json!({"code": -32601, "message": "Method not found: x/y"})
        );
        let error = A2AError::new(-1, "m", Some(json!({"k": 1})));
        assert_eq!(
            error.to_json_rpc_error(),
            json!({"code": -1, "message": "m", "data": {"k": 1}})
        );
        assert_eq!(A2AError::from_json_rpc_error(&error.to_json_rpc_error()), error);
    }

    #[test]
    fn is_an_sdk_error() {
        let error = crate::Error::from(A2AError::unsupported_operation("x"));
        assert_eq!(error.name(), "A2AError");
        assert_eq!(error.to_string(), "Unsupported operation: x");
    }
}
