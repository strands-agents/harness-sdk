//! The multi-agent spans: `invoke_<type> <id>` for an orchestrator run and `node <id>` for each
//! node execution under it.

use tracing::Span;
use tracing::field::Empty;

use super::{TARGET, Tracer};
use crate::models::streaming::Usage;
use crate::telemetry::span::{Attributes, end_span, start_span};

/// Options for [`Tracer::start_multi_agent_span`] (`StartMultiAgentSpanOptions`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct StartMultiAgentSpanOptions<'a> {
    pub(crate) orchestrator_id: &'a str,
    /// `graph` or `swarm`.
    pub(crate) orchestrator_type: &'a str,
    /// The invocation input as JSON (`JSON.stringify(input)`); `None` for an empty text input.
    pub(crate) input: Option<&'a str>,
}

/// Options for [`Tracer::end_multi_agent_span`] (`EndMultiAgentSpanOptions`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct EndMultiAgentSpanOptions<'a> {
    pub(crate) duration: Option<u64>,
    pub(crate) usage: Option<&'a Usage>,
    pub(crate) error: Option<&'a str>,
}

/// Options for [`Tracer::start_node_span`] (`StartNodeSpanOptions`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct StartNodeSpanOptions<'a> {
    pub(crate) node_id: &'a str,
    pub(crate) node_type: &'a str,
}

/// Options for [`Tracer::end_node_span`] (`EndNodeSpanOptions`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct EndNodeSpanOptions<'a> {
    pub(crate) status: Option<&'a str>,
    pub(crate) duration: Option<u64>,
    pub(crate) usage: Option<&'a Usage>,
    pub(crate) error: Option<&'a str>,
}

macro_rules! multi_agent_span {
    ($parent:expr, $name:literal $(, $field:literal)* $(,)?) => {
        match $parent {
            Some(parent) => tracing::info_span!(
                target: TARGET, parent: parent, $name,
                "otel.name" = Empty, "otel.status_code" = Empty, "otel.status_description" = Empty,
                "gen_ai.event.start_time" = Empty, "gen_ai.event.end_time" = Empty,
                "gen_ai.operation.name" = Empty, "gen_ai.system" = Empty, "gen_ai.provider.name" = Empty,
                "gen_ai.agent.id" = Empty, "name" = Empty, "gen_ai.agent.execution_time" = Empty,
                "gen_ai.usage.prompt_tokens" = Empty, "gen_ai.usage.input_tokens" = Empty,
                "gen_ai.usage.completion_tokens" = Empty, "gen_ai.usage.output_tokens" = Empty,
                "gen_ai.usage.total_tokens" = Empty,
                $($field = Empty),*
            ),
            None => tracing::info_span!(
                target: TARGET, $name,
                "otel.name" = Empty, "otel.status_code" = Empty, "otel.status_description" = Empty,
                "gen_ai.event.start_time" = Empty, "gen_ai.event.end_time" = Empty,
                "gen_ai.operation.name" = Empty, "gen_ai.system" = Empty, "gen_ai.provider.name" = Empty,
                "gen_ai.agent.id" = Empty, "name" = Empty, "gen_ai.agent.execution_time" = Empty,
                "gen_ai.usage.prompt_tokens" = Empty, "gen_ai.usage.input_tokens" = Empty,
                "gen_ai.usage.completion_tokens" = Empty, "gen_ai.usage.output_tokens" = Empty,
                "gen_ai.usage.total_tokens" = Empty,
                $($field = Empty),*
            ),
        }
    };
}

impl Tracer {
    /// Starts the `invoke_<type> <id>` span of an orchestrator run, parented to the current span.
    pub(crate) fn start_multi_agent_span(&self, options: StartMultiAgentSpanOptions<'_>) -> Span {
        let span = multi_agent_span!(
            None::<&Span>,
            "invoke_multiagent",
            "gen_ai.agent.name",
            "gen_ai.agent.input"
        );
        if span.is_disabled() {
            return span;
        }
        let operation = format!("invoke_{}", options.orchestrator_type);
        let span_name = format!("{operation} {}", options.orchestrator_id);
        span.record("otel.name", span_name.as_str());
        let mut attributes = self.common_attributes(&operation);
        attributes.set("gen_ai.agent.name", options.orchestrator_type);
        attributes.set("gen_ai.agent.id", options.orchestrator_id);
        attributes.set("name", span_name);
        if let Some(input) = options.input {
            attributes.set("gen_ai.agent.input", input);
        }
        attributes.extend(&self.trace_attributes);
        start_span(&span, attributes);
        span
    }

    /// Ends an orchestrator span with the run's duration and usage, or its error.
    pub(crate) fn end_multi_agent_span(&self, span: &Span, options: EndMultiAgentSpanOptions<'_>) {
        if span.is_disabled() {
            return;
        }
        let mut attributes = Attributes::new();
        if let Some(duration) = options.duration {
            attributes.set("gen_ai.agent.execution_time", duration);
        }
        if let Some(usage) = options.usage {
            self.usage_attributes(&mut attributes, usage);
        }
        end_span(span, attributes, options.error);
    }

    /// Starts the `node <id>` span of a node execution under the orchestrator span `parent`.
    pub(crate) fn start_node_span(&self, parent: &Span, options: StartNodeSpanOptions<'_>) -> Span {
        let parent = (!parent.is_disabled()).then_some(parent);
        let span = multi_agent_span!(parent, "node", "gen_ai.agent.node_type", "gen_ai.agent.status");
        if span.is_disabled() {
            return span;
        }
        let span_name = format!("node {}", options.node_id);
        span.record("otel.name", span_name.as_str());
        let mut attributes = self.common_attributes("execute_node");
        attributes.set("gen_ai.agent.id", options.node_id);
        attributes.set("gen_ai.agent.node_type", options.node_type);
        attributes.set("name", span_name);
        attributes.extend(&self.trace_attributes);
        start_span(&span, attributes);
        span
    }

    /// Ends a node span with the node's status, duration and usage, or its error.
    pub(crate) fn end_node_span(&self, span: &Span, options: EndNodeSpanOptions<'_>) {
        if span.is_disabled() {
            return;
        }
        let mut attributes = Attributes::new();
        if let Some(status) = options.status {
            attributes.set("gen_ai.agent.status", status);
        }
        if let Some(duration) = options.duration {
            attributes.set("gen_ai.agent.execution_time", duration);
        }
        if let Some(usage) = options.usage {
            self.usage_attributes(&mut attributes, usage);
        }
        end_span(span, attributes, options.error);
    }
}
