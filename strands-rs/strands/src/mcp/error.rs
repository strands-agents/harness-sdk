//! [`McpError`], the failures of an MCP client: protocol errors, MCP SDK errors and the plain
//! errors `McpClient` throws.

use rmcp::ServiceError;
use rmcp::model::ErrorData;
use rmcp::transport::streamable_http_client::StreamableHttpError;

use crate::types::JsonValue;

/// The JSON-RPC code a server uses when a request needs URL elicitation first
/// (`ProtocolErrorCode.UrlElicitationRequired`).
pub const URL_ELICITATION_REQUIRED: i32 = -32042;

/// Why an MCP SDK operation failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum McpSdkErrorCode {
    /// The connection closed, or the client disconnected while the operation waited
    /// (`ConnectionClosed`).
    ConnectionClosed,
    /// The operation is not possible before connecting (`NotConnected`).
    NotConnected,
    /// The request did not complete in time (`RequestTimeout`).
    RequestTimeout,
    /// The server paged past the list cap (`ListPaginationExceeded`).
    ListPaginationExceeded,
    /// The transport failed to start, send or receive (`SendFailed`).
    SendFailed,
    /// The server sent a response of the wrong shape (`InvalidResult`).
    InvalidResult,
    /// The server answered a streamable HTTP request with an error status
    /// (`ClientHttpNotImplemented`).
    ClientHttpNotImplemented,
    /// The server answered a streamable HTTP request with a body the client cannot read
    /// (`ClientHttpUnexpectedContent`).
    ClientHttpUnexpectedContent,
}

/// A failure of an MCP client operation.
///
/// [`McpError::name`] gives the error's class name.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[non_exhaustive]
pub enum McpError {
    /// The server answered with a JSON-RPC error (`ProtocolError`).
    #[error("{message}")]
    #[non_exhaustive]
    Protocol {
        /// The JSON-RPC error code.
        code: i32,
        /// The server's message.
        message: String,
        /// The server's error data.
        data: Option<JsonValue>,
    },
    /// The MCP SDK failed (`SdkError`).
    #[error("{message}")]
    #[non_exhaustive]
    Sdk {
        /// What failed.
        code: McpSdkErrorCode,
        /// What happened.
        message: String,
    },
    /// The server did not finish starting within the startup timeout (`McpStartupTimeoutError`).
    #[error("MCP client '{client_name}' did not start in {timeout_ms} ms (startup_timeout)")]
    #[non_exhaustive]
    StartupTimeout {
        /// The name of the client whose startup timed out, since an agent connects several
        /// concurrently.
        client_name: String,
        /// The startup budget in milliseconds that was exceeded.
        timeout_ms: u64,
    },
    /// Any other failure.
    #[error("{0}")]
    Other(String),
}

impl McpError {
    /// A protocol error with the given code, message and data.
    pub fn protocol(code: i32, message: impl Into<String>, data: Option<JsonValue>) -> Self {
        Self::Protocol {
            code,
            message: message.into(),
            data,
        }
    }

    /// An MCP SDK error.
    pub fn sdk(code: McpSdkErrorCode, message: impl Into<String>) -> Self {
        Self::Sdk {
            code,
            message: message.into(),
        }
    }

    /// A plain error.
    pub fn other(message: impl Into<String>) -> Self {
        Self::Other(message.into())
    }

    /// The error's class name: `"ProtocolError"`, `"SdkError"`, `"McpStartupTimeoutError"` or
    /// `"Error"`.
    #[must_use]
    pub fn name(&self) -> &'static str {
        match self {
            Self::Protocol { .. } => "ProtocolError",
            Self::Sdk { .. } => "SdkError",
            Self::StartupTimeout { .. } => "McpStartupTimeoutError",
            Self::Other(_) => "Error",
        }
    }

    /// The `<name>: <message>` form.
    #[must_use]
    pub fn to_js_string(&self) -> String {
        format!("{}: {self}", self.name())
    }

    pub(crate) fn disconnected() -> Self {
        Self::sdk(McpSdkErrorCode::ConnectionClosed, "MCP client disconnected")
    }

    pub(crate) fn transport(error: impl std::fmt::Display) -> Self {
        Self::sdk(McpSdkErrorCode::SendFailed, error.to_string())
    }

    /// A startup timeout for the named client and budget.
    pub fn startup_timeout(client_name: impl Into<String>, timeout: std::time::Duration) -> Self {
        Self::StartupTimeout {
            client_name: client_name.into(),
            timeout_ms: u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
        }
    }

    /// Whether a failed tool call points at a dropped session rather than at the tool itself.
    pub(crate) fn is_session_lost(&self) -> bool {
        let closed = matches!(
            self,
            Self::Sdk {
                code: McpSdkErrorCode::ConnectionClosed | McpSdkErrorCode::NotConnected,
                ..
            }
        );
        closed || self.is_session_terminated() || self.is_network_failure()
    }

    /// Whether a streamable HTTP request failed on the network: refused, reset or cut off.
    pub(crate) fn is_network_failure(&self) -> bool {
        matches!(
            self,
            Self::Sdk { code: McpSdkErrorCode::SendFailed, message } if message.starts_with(NETWORK_FAILURE)
        )
    }

    /// Whether the server rejected the call because it no longer knows the session, whose
    /// transport is still alive.
    pub(crate) fn is_session_terminated(&self) -> bool {
        match self {
            Self::Sdk {
                code: McpSdkErrorCode::ClientHttpNotImplemented,
                message,
            } => message == SESSION_EXPIRED,
            Self::Protocol { code, message, .. } => {
                let message = message.to_lowercase();
                SESSION_LOST_ERROR_CODES.contains(code)
                    && SESSION_LOST_ERROR_PATTERNS
                        .iter()
                        .any(|pattern| message.contains(pattern))
            }
            _ => false,
        }
    }
}

// Errors a server sends when it no longer knows the session: INVALID_REQUEST (also with the sign
// dropped), -32001 from TypeScript SDK servers, and -32004 from AWS AgentCore Gateway. -32001 is
// also a request timeout, whose message matches no pattern.
const SESSION_LOST_ERROR_CODES: [i32; 4] = [-32600, 32600, -32001, -32004];
const SESSION_LOST_ERROR_PATTERNS: [&str; 2] = ["session terminated", "session not found"];
// The message given to a 404 for a request that carried a session id, so the check above does not
// depend on how `rmcp` words it.
const SESSION_EXPIRED: &str = "Session expired (HTTP 404)";
// The prefix given to a streamable HTTP request that failed on the network.
const NETWORK_FAILURE: &str = "Streamable HTTP request failed: ";

impl From<ErrorData> for McpError {
    fn from(error: ErrorData) -> Self {
        Self::protocol(error.code.0, error.message.into_owned(), error.data)
    }
}

impl From<ServiceError> for McpError {
    fn from(error: ServiceError) -> Self {
        match error {
            ServiceError::McpError(data) => data.into(),
            ServiceError::TransportClosed => Self::sdk(McpSdkErrorCode::ConnectionClosed, "Connection closed"),
            ServiceError::Timeout { timeout } => Self::sdk(
                McpSdkErrorCode::RequestTimeout,
                format!("Request timed out after {}ms", timeout.as_millis()),
            ),
            ServiceError::UnexpectedResponse => Self::sdk(McpSdkErrorCode::InvalidResult, "Unexpected response type"),
            other => match streamable_http_send_failure(&other) {
                Some((code, true)) => Self::sdk(code, SESSION_EXPIRED),
                Some((code, false)) => Self::sdk(code, other.to_string()),
                None if is_streamable_http_network_failure(&other) => {
                    Self::sdk(McpSdkErrorCode::SendFailed, format!("{NETWORK_FAILURE}{other}"))
                }
                None => Self::transport(other),
            },
        }
    }
}

/// The code of a streamable HTTP send that failed for a reason other than delivery: the transport
/// had closed, or the server answered with an error status or an unreadable body. The flag marks an
/// expired session.
fn streamable_http_send_failure(error: &ServiceError) -> Option<(McpSdkErrorCode, bool)> {
    let ServiceError::TransportSend(error) = error else {
        return None;
    };
    std::iter::successors(Some(error as &(dyn std::error::Error + 'static)), |error| {
        error.source()
    })
    .find_map(
        |error| match error.downcast_ref::<StreamableHttpError<reqwest::Error>>()? {
            StreamableHttpError::TransportChannelClosed => Some((McpSdkErrorCode::ConnectionClosed, false)),
            StreamableHttpError::HttpStatus(_) => Some((McpSdkErrorCode::ClientHttpNotImplemented, false)),
            StreamableHttpError::SessionExpired => Some((McpSdkErrorCode::ClientHttpNotImplemented, true)),
            StreamableHttpError::UnexpectedServerResponse(_)
            | StreamableHttpError::UnexpectedContentType(_)
            | StreamableHttpError::ResponseBodyTooLarge { .. } => {
                Some((McpSdkErrorCode::ClientHttpUnexpectedContent, false))
            }
            _ => None,
        },
    )
}

/// Whether a streamable HTTP send failed on the network rather than on the request itself.
fn is_streamable_http_network_failure(error: &ServiceError) -> bool {
    let ServiceError::TransportSend(error) = error else {
        return false;
    };
    std::iter::successors(Some(error as &(dyn std::error::Error + 'static)), |error| {
        error.source()
    })
    .any(
        |error| match error.downcast_ref::<StreamableHttpError<reqwest::Error>>() {
            Some(StreamableHttpError::Client(error)) => error.is_connect() || error.is_request(),
            Some(StreamableHttpError::Io(_)) => true,
            _ => false,
        },
    )
}

impl From<McpError> for crate::Error {
    fn from(error: McpError) -> Self {
        Self::Mcp(error)
    }
}

/// Unit tests for the translation of `rmcp` service errors into MCP error codes and texts, and for
/// which errors count as a lost session.
#[cfg(test)]
mod tests {
    use std::any::TypeId;

    use rmcp::transport::DynamicTransportError;
    use rmcp::transport::streamable_http_client::HttpStatusError;

    use super::*;

    #[test]
    fn maps_a_closed_transport_to_connection_closed() {
        assert_eq!(
            McpError::from(ServiceError::TransportClosed),
            McpError::sdk(McpSdkErrorCode::ConnectionClosed, "Connection closed")
        );
    }

    #[test]
    fn reports_a_disconnect_during_an_operation_as_connection_closed() {
        let McpError::Sdk { code, message } = McpError::disconnected() else {
            panic!("expected an SDK error");
        };
        assert_eq!(
            (code, message.as_str()),
            (McpSdkErrorCode::ConnectionClosed, "MCP client disconnected")
        );
    }

    fn send_failure(error: StreamableHttpError<reqwest::Error>) -> McpError {
        let error = DynamicTransportError::from_parts("streamable-http", TypeId::of::<()>(), Box::new(error));
        McpError::from(ServiceError::TransportSend(error))
    }

    #[test]
    fn decides_a_lost_session_by_the_error() {
        let cases = [
            // rmcp reports a local close as `ConnectionClosed`; a -32000 reply came from a server that got the call.
            (McpError::protocol(-32000, "Connection closed", None), false, false),
            (McpError::protocol(-32600, "Session terminated", None), true, true),
            (McpError::protocol(32600, "Session terminated", None), true, true),
            (McpError::protocol(-32001, "Session not found", None), true, true),
            (McpError::protocol(-32004, "Session not found or expired", None), true, true),
            (
                McpError::sdk(McpSdkErrorCode::NotConnected, "Not connected"),
                true,
                false,
            ),
            (McpError::from(ServiceError::TransportClosed), true, false),
            (send_failure(StreamableHttpError::TransportChannelClosed), true, false),
            (send_failure(StreamableHttpError::SessionExpired), true, true),
            // Like Python, a request that failed on the network is resent, even if it may have reached the server.
            (
                send_failure(StreamableHttpError::Io(std::io::ErrorKind::ConnectionReset.into())),
                true,
                false,
            ),
            (
                send_failure(StreamableHttpError::Client(
                    reqwest::Client::new().get("not a url").build().unwrap_err(),
                )),
                false,
                false,
            ),
            (send_failure(StreamableHttpError::SessionRecoveryTimeout), false, false),
            (McpError::transport("connection reset"), false, false),
            (
                send_failure(StreamableHttpError::HttpStatus(HttpStatusError::new(500, None))),
                false,
                false,
            ),
            (
                send_failure(StreamableHttpError::UnexpectedServerResponse("HTTP 400: bad".into())),
                false,
                false,
            ),
            (McpError::protocol(-32001, "Request timed out", None), false, false),
            (McpError::protocol(-32000, "tool failed", None), false, false),
            (
                McpError::protocol(-32603, "browser session not found", None),
                false,
                false,
            ),
            (
                McpError::sdk(McpSdkErrorCode::RequestTimeout, "Request timed out after 5ms"),
                false,
                false,
            ),
            (McpError::other("tool raised"), false, false),
        ];
        for (error, lost, terminated) in cases {
            assert_eq!(
                (error.is_session_lost(), error.is_session_terminated()),
                (lost, terminated),
                "{error:?}"
            );
        }
    }

    #[tokio::test]
    async fn treats_a_refused_streamable_http_request_as_a_lost_session() {
        let refused = reqwest::Client::new()
            .post("http://127.0.0.1:1/mcp")
            .send()
            .await
            .unwrap_err();
        let error = send_failure(StreamableHttpError::Client(refused));
        assert!(error.is_session_lost() && error.is_network_failure(), "{error:?}");
        assert!(matches!(
            error,
            McpError::Sdk {
                code: McpSdkErrorCode::SendFailed,
                ..
            }
        ));
    }

    #[test]
    fn reports_an_http_error_status_by_its_code() {
        let cases = [
            (
                StreamableHttpError::HttpStatus(HttpStatusError::new(500, None)),
                "HTTP 500",
            ),
            (StreamableHttpError::SessionExpired, "Session expired (HTTP 404)"),
        ];
        for (error, text) in cases {
            let McpError::Sdk { code, message } = send_failure(error) else {
                panic!("expected an SDK error");
            };
            assert_eq!(code, McpSdkErrorCode::ClientHttpNotImplemented, "{message}");
            assert!(message.ends_with(text), "{message}");
        }
    }

    #[test]
    fn reports_a_send_on_a_closed_streamable_http_transport_as_connection_closed() {
        let McpError::Sdk { code, .. } = send_failure(StreamableHttpError::TransportChannelClosed) else {
            panic!("expected an SDK error");
        };
        assert_eq!(code, McpSdkErrorCode::ConnectionClosed);
    }

    #[test]
    fn reports_a_transport_failure_as_send_failed() {
        let McpError::Sdk { code, .. } = McpError::transport("broken pipe") else {
            panic!("expected an SDK error");
        };
        assert_eq!(code, McpSdkErrorCode::SendFailed);
    }
}
