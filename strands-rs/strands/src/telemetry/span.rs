//! Recording attributes, events and status on the SDK's `tracing` spans.
//!
//! Attributes with a field the span declares (names, ids, token counts) are recorded as `tracing`
//! fields, which every subscriber sees and `tracing-opentelemetry` exports under the same name.
//! Other keys (message content, custom trace attributes), span events and exception records need
//! the `otel` feature: they go to the OpenTelemetry span through `tracing-opentelemetry`, and are
//! dropped without it. Content is built only for a span an OpenTelemetry layer [`exports`].

use std::pin::Pin;
use std::task::{Context as TaskContext, Poll};

use futures::Stream;
use indexmap::IndexMap;
#[cfg(feature = "otel")]
use opentelemetry::KeyValue;
#[cfg(feature = "otel")]
use opentelemetry::trace::TraceContextExt;
use tracing::Span;
#[cfg(feature = "otel")]
use tracing_opentelemetry::OpenTelemetrySpanExt;

use super::types::AttributeValue;
use crate::agent::CancelledError;
use crate::background_tasks::BackgroundTaskNotFoundError;
use crate::clock::iso_timestamp;
use crate::memory::AggregateError;
use crate::vended_tools::bash::{BashSessionError, BashTimeoutError};
use crate::vended_tools::python_repl::{PythonReplError, PythonReplTimeoutError};
use crate::vended_tools::shell::{ShellExecutionError, ShellTimeoutError};
use crate::{
    ContextWindowOverflowError, DefaultNotConfiguredError, Error, JsonValidationError, MaxTokensError, ModelError,
    ModelNetworkError, ModelThrottledError, SandboxAbortError, SandboxIsADirectoryError, SandboxPathNotFoundError,
    SandboxPermissionError, SandboxTimeoutError, SessionError, StorageError, StructuredOutputError, ToolNotFoundError,
    ToolValidationError,
};

/// Span attributes in insertion order; a later insert of the same key replaces the value in
/// place.
#[derive(Debug, Default, Clone)]
pub(crate) struct Attributes(IndexMap<String, AttributeValue>);

impl Attributes {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn set(&mut self, key: &str, value: impl Into<AttributeValue>) {
        self.0.insert(key.to_owned(), value.into());
    }

    pub(crate) fn extend<'a>(&mut self, attributes: impl IntoIterator<Item = &'a (String, AttributeValue)>) {
        for (key, value) in attributes {
            self.0.insert(key.clone(), value.clone());
        }
    }
}

/// Whether an OpenTelemetry layer records `span` (it has a valid OpenTelemetry span context), so
/// its content attributes and events are worth building.
#[cfg(feature = "otel")]
pub(crate) fn exports(span: &Span) -> bool {
    !span.is_disabled() && span.context().span().span_context().is_valid()
}

/// Without the `otel` feature nothing records content.
#[cfg(not(feature = "otel"))]
pub(crate) fn exports(_span: &Span) -> bool {
    false
}

/// Records attributes on a span, each once.
pub(crate) fn record_attributes(span: &Span, attributes: Attributes) {
    for (key, value) in attributes.0 {
        record_attribute(span, &key, value);
    }
}

fn record_attribute(span: &Span, key: &str, value: AttributeValue) {
    if !span.has_field(key) {
        set_otel_attribute(span, key, value);
        return;
    }
    match value {
        AttributeValue::String(value) => {
            span.record(key, value.as_str());
        }
        AttributeValue::Bool(value) => {
            span.record(key, value);
        }
        AttributeValue::I64(value) => {
            span.record(key, value);
        }
        AttributeValue::F64(value) => {
            span.record(key, value);
        }
        array => set_otel_attribute(span, key, array),
    }
}

#[cfg(feature = "otel")]
fn set_otel_attribute(span: &Span, key: &str, value: AttributeValue) {
    span.set_attribute(key.to_owned(), opentelemetry::Value::from(value));
}

#[cfg(not(feature = "otel"))]
fn set_otel_attribute(_span: &Span, _key: &str, _value: AttributeValue) {}

/// Records the start attributes and `gen_ai.event.start_time`.
pub(crate) fn start_span(span: &Span, mut attributes: Attributes) {
    attributes.set("gen_ai.event.start_time", iso_timestamp());
    record_attributes(span, attributes);
}

/// The error a span ends with: its type name (TS `error.name`) and message.
#[derive(Debug, Clone)]
pub(crate) struct SpanError {
    pub(crate) name: &'static str,
    pub(crate) message: String,
}

/// A boxed error's target, as a tool result or [`Error::Other`] holds it.
type DynError = dyn std::error::Error + Send + Sync + 'static;

impl From<&DynError> for SpanError {
    fn from(error: &DynError) -> Self {
        Self {
            name: error_name(error),
            message: error.to_string(),
        }
    }
}

impl From<&Error> for SpanError {
    fn from(error: &Error) -> Self {
        Self::from(error as &DynError)
    }
}

impl From<&AggregateError> for SpanError {
    fn from(error: &AggregateError) -> Self {
        Self::from(error as &DynError)
    }
}

/// Returns the `NAME` of the first listed type that `$error` is.
macro_rules! return_name_if {
    ($error:ident: $($named:ty),+ $(,)?) => {
        $(if $error.is::<$named>() { return <$named>::NAME; })+
    };
}

/// [`Error::name`], looking inside [`Error::Other`] for the SDK's named error types as TS reports
/// their class name; anything else is `"Error"`.
fn error_name(error: &DynError) -> &'static str {
    match error.downcast_ref::<Error>() {
        Some(Error::Other(other)) => return error_name(other.as_ref()),
        Some(error) => return error.name(),
        None => {}
    }
    return_name_if!(error:
        AggregateError, CancelledError, ModelError, ContextWindowOverflowError, MaxTokensError,
        ModelThrottledError, ModelNetworkError, JsonValidationError, ToolValidationError,
        ToolNotFoundError, StructuredOutputError, DefaultNotConfiguredError, StorageError,
        SessionError, SandboxTimeoutError, SandboxAbortError, SandboxPathNotFoundError,
        SandboxIsADirectoryError, SandboxPermissionError, BashTimeoutError, BashSessionError,
        PythonReplError, PythonReplTimeoutError, ShellTimeoutError, ShellExecutionError,
        BackgroundTaskNotFoundError,
    );
    #[cfg(feature = "mcp")]
    {
        return_name_if!(error: crate::vended_tools::mcp_router::McpRouterToolError);
        if let Some(error) = error.downcast_ref::<crate::mcp::McpError>() {
            return error.name();
        }
    }
    "Error"
}

/// Records the end attributes, the status, `error.type` and an exception for `error`.
pub(crate) fn end_span(span: &Span, attributes: Attributes, error: Option<SpanError>) {
    let mut end = Attributes::new();
    end.set("gen_ai.event.end_time", iso_timestamp());
    end.0.extend(attributes.0);
    if let Some(error) = &error {
        end.set("error.type", error.name);
    }
    record_attributes(span, end);
    let Some(SpanError { message, .. }) = error else {
        span.record("otel.status_code", "ok");
        return;
    };
    span.record("otel.status_code", "error");
    span.record("otel.status_description", message.as_str());
    add_otel_event(span, "exception", vec![("exception.message", message)]);
}

/// Adds an event, or records its attributes on the span instead when `to_span_attributes` is set.
pub(crate) fn add_event(
    span: &Span,
    name: &'static str,
    attributes: Vec<(&'static str, String)>,
    to_span_attributes: bool,
) {
    if !to_span_attributes {
        add_otel_event(span, name, attributes);
        return;
    }
    let mut recorded = Attributes::new();
    for (key, value) in attributes {
        recorded.set(key, value);
    }
    record_attributes(span, recorded);
}

#[cfg(feature = "otel")]
fn add_otel_event(span: &Span, name: &'static str, attributes: Vec<(&'static str, String)>) {
    let attributes = attributes
        .into_iter()
        .map(|(key, value)| KeyValue::new(key, value))
        .collect();
    span.add_event(name, attributes);
}

#[cfg(not(feature = "otel"))]
fn add_otel_event(_span: &Span, _name: &'static str, _attributes: Vec<(&'static str, String)>) {}

/// A stream polled inside a span, so code it runs sees the span as current.
pub(crate) struct InSpan<S> {
    stream: S,
    span: Span,
}

impl<S> InSpan<S> {
    pub(crate) fn new(stream: S, span: Span) -> Self {
        Self { stream, span }
    }
}

impl<S: Stream + Unpin> Stream for InSpan<S> {
    type Item = S::Item;

    fn poll_next(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        let _entered = this.span.enter();
        Pin::new(&mut this.stream).poll_next(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name_of(error: &DynError) -> &'static str {
        SpanError::from(error).name
    }

    #[test]
    fn names_an_error_variant_by_its_type() {
        let error = SpanError::from(&Error::from(ModelThrottledError::new("slow down")));
        assert_eq!(
            (error.name, error.message.as_str()),
            ("ModelThrottledError", "slow down")
        );
    }

    #[test]
    fn names_an_error_inside_error_other_by_its_type() {
        let error = Error::other(Error::from(SandboxTimeoutError::new(1.0)));
        assert_eq!(SpanError::from(&error).name, "SandboxTimeoutError");
    }

    #[test]
    fn names_an_aggregate_error() {
        let error = AggregateError::new(vec![], "2 writes failed");
        assert_eq!(SpanError::from(&error).name, "AggregateError");
        assert_eq!(SpanError::from(&Error::other(error)).name, "AggregateError");
    }

    #[test]
    fn names_a_bare_named_error_struct() {
        assert_eq!(name_of(&SandboxTimeoutError::new(1.0)), "SandboxTimeoutError");
        assert_eq!(name_of(&BashTimeoutError::new("timed out")), "BashTimeoutError");
        assert_eq!(SpanError::from(&crate::agent::cancelled_error()).name, "CancelledError");
    }

    #[cfg(feature = "mcp")]
    #[test]
    fn names_a_bare_mcp_error_as_error_name_does() {
        let error = crate::mcp::McpError::protocol(-32600, "bad request", None);
        assert_eq!(name_of(&error), Error::Mcp(error.clone()).name());
        assert_eq!(name_of(&error), "ProtocolError");
    }

    #[test]
    fn names_a_foreign_error_as_error() {
        assert_eq!(name_of(&std::fmt::Error), "Error");
        assert_eq!(
            SpanError::from(&Error::from(std::io::Error::other("disk"))).name,
            "Error"
        );
    }
}
