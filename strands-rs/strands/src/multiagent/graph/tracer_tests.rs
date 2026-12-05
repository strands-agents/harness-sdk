//! Ports `strands-ts/src/multiagent/__tests__/graph.tracer.test.ts`.
//!
//! TS mocks the tracer and checks its calls; here the spans export through the SDK's layer to an
//! in-memory exporter and the checks read the finished spans. A filtered-out span stands in for a
//! span whose start returned `null`.

use opentelemetry::trace::Status as SpanStatus;
use opentelemetry_sdk::trace::SpanData;

use super::*;
use crate::agent::Agent;
use crate::models::streaming::Usage;
use crate::multiagent::test_support::{agent_with, make_agent};
use crate::telemetry::test_support::{attr_i64, attr_str, capture_spans, capture_spans_except, exceptions};
use crate::testing::{MockModel, MockTurn};

fn agent_with_usage(id: &str) -> Agent {
    agent_with(
        id,
        MockModel::new().with_turn(MockTurn::text("reply").with_usage(Usage::new(10, 5, 15))),
    )
}

async fn invoke(graph: &Graph) -> Result<MultiAgentResult> {
    graph.invoke("Hello".into(), MultiAgentInvokeOptions::default()).await
}

fn usage_of(span: &SpanData) -> (Option<i64>, Option<i64>, Option<i64>) {
    (
        attr_i64(span, "gen_ai.usage.input_tokens"),
        attr_i64(span, "gen_ai.usage.output_tokens"),
        attr_i64(span, "gen_ai.usage.total_tokens"),
    )
}

fn node_spans(capture: &crate::telemetry::test_support::SpanCapture) -> Vec<SpanData> {
    capture
        .spans()
        .into_iter()
        .filter(|span| span.name.starts_with("node "))
        .collect()
}

// --- multi-agent span lifecycle -----------------------------------------------------------------

#[tokio::test]
async fn starts_and_ends_multi_agent_span_on_successful_invocation() {
    let capture = capture_spans();
    let graph = Graph::builder()
        .id("test-graph")
        .node(make_agent("a", "reply"))
        .build()
        .unwrap();
    invoke(&graph).await.unwrap();
    let span = capture.span("invoke_graph test-graph");
    assert_eq!(
        attr_str(&span, "gen_ai.operation.name").as_deref(),
        Some("invoke_graph")
    );
    assert_eq!(attr_str(&span, "gen_ai.agent.name").as_deref(), Some("graph"));
    assert_eq!(attr_str(&span, "gen_ai.agent.id").as_deref(), Some("test-graph"));
    assert_eq!(attr_str(&span, "name").as_deref(), Some("invoke_graph test-graph"));
    assert_eq!(attr_str(&span, "gen_ai.agent.input").as_deref(), Some(r#""Hello""#));
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (Some(0), Some(0), Some(0)));
    assert_eq!(span.status, SpanStatus::Ok);
}

#[tokio::test]
async fn passes_exact_usage_from_result_to_end_multi_agent_span() {
    let capture = capture_spans();
    let graph = Graph::builder()
        .id("test-graph")
        .node(agent_with_usage("a"))
        .build()
        .unwrap();
    invoke(&graph).await.unwrap();
    let span = capture.span("invoke_graph test-graph");
    assert_eq!(usage_of(&span), (Some(10), Some(5), Some(15)));
}

#[tokio::test]
async fn ends_multi_agent_span_with_error_when_max_steps_exceeded() {
    let capture = capture_spans();
    let graph = Graph::builder()
        .nodes([make_agent("a", "reply"), make_agent("b", "reply")])
        .edge("a", "b")
        .max_steps(1)
        .build()
        .unwrap();
    invoke(&graph).await.unwrap_err();
    let span = capture.span("invoke_graph graph");
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (None, None, None));
    assert_eq!(exceptions(&span), ["steps=<1> | max steps reached"]);
    assert!(matches!(&span.status, SpanStatus::Error { description } if description.contains("max steps reached")));
}

// --- node span lifecycle ------------------------------------------------------------------------

#[tokio::test]
async fn starts_and_ends_node_span_for_each_node_execution() {
    let capture = capture_spans();
    let graph = Graph::builder()
        .nodes([make_agent("a", "reply"), make_agent("b", "reply")])
        .edge("a", "b")
        .build()
        .unwrap();
    invoke(&graph).await.unwrap();
    let spans = node_spans(&capture);
    let started: Vec<(String, String)> = spans
        .iter()
        .map(|span| {
            (
                attr_str(span, "gen_ai.agent.id").unwrap(),
                attr_str(span, "gen_ai.agent.node_type").unwrap(),
            )
        })
        .collect();
    assert_eq!(
        started,
        [
            ("a".to_owned(), "agentNode".to_owned()),
            ("b".to_owned(), "agentNode".to_owned())
        ]
    );
    for span in &spans {
        assert_eq!(attr_str(span, "gen_ai.operation.name").as_deref(), Some("execute_node"));
        assert_eq!(attr_str(span, "name").as_deref(), Some(span.name.as_ref()));
    }
}

#[tokio::test]
async fn ends_node_span_with_completed_status_duration_and_zero_usage_on_success() {
    let capture = capture_spans();
    let graph = Graph::builder().node(make_agent("a", "reply")).build().unwrap();
    invoke(&graph).await.unwrap();
    let span = capture.span("node a");
    assert_eq!(attr_str(&span, "gen_ai.agent.status").as_deref(), Some("COMPLETED"));
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (Some(0), Some(0), Some(0)));
}

#[tokio::test]
async fn passes_exact_usage_from_node_result_to_end_node_span() {
    let capture = capture_spans();
    let graph = Graph::builder().node(agent_with_usage("a")).build().unwrap();
    invoke(&graph).await.unwrap();
    let span = capture.span("node a");
    assert_eq!(attr_str(&span, "gen_ai.agent.status").as_deref(), Some("COMPLETED"));
    assert_eq!(usage_of(&span), (Some(10), Some(5), Some(15)));
}

#[tokio::test]
async fn ends_node_span_with_failed_status_when_node_agent_throws() {
    let capture = capture_spans();
    let model = MockModel::new().with_turn(MockTurn::error(|| Error::other("agent exploded")));
    let graph = Graph::builder().node(agent_with("a", model)).build().unwrap();
    let result = invoke(&graph).await.unwrap();
    assert_eq!(result.status, Status::Failed);
    let span = capture.span("node a");
    assert_eq!(attr_str(&span, "gen_ai.agent.status").as_deref(), Some("FAILED"));
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (None, None, None));
}

#[tokio::test]
async fn ends_node_span_with_cancelled_status_and_zero_duration_when_cancelled_by_hook() {
    let capture = capture_spans();
    let graph = Graph::builder().node(make_agent("a", "reply")).build().unwrap();
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| event.set_cancel("cancelled by test"));
    invoke(&graph).await.unwrap();
    let spans = node_spans(&capture);
    assert_eq!(spans.len(), 1);
    assert_eq!(attr_str(&spans[0], "gen_ai.agent.status").as_deref(), Some("CANCELLED"));
    assert_eq!(attr_i64(&spans[0], "gen_ai.agent.execution_time"), Some(0));
    assert_eq!(usage_of(&spans[0]), (None, None, None));
}

#[tokio::test]
async fn ends_node_span_with_interrupted_status_when_a_hook_raises_an_interrupt() {
    let capture = capture_spans();
    let graph = Graph::builder().node(make_agent("a", "reply")).build().unwrap();
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        let _ = event.interrupt(crate::types::InterruptParams::new("gate").with_reason("approve?"));
    });
    let result = invoke(&graph).await.unwrap();
    assert_eq!(result.status, Status::Interrupted);
    let spans = node_spans(&capture);
    assert_eq!(spans.len(), 1);
    assert_eq!(
        attr_str(&spans[0], "gen_ai.agent.status").as_deref(),
        Some("INTERRUPTED")
    );
    assert!(attr_i64(&spans[0], "gen_ai.agent.execution_time").is_some());
}

// --- disabled spans -----------------------------------------------------------------------------

#[tokio::test]
async fn completes_successfully_when_start_multi_agent_span_returns_null() {
    let capture = capture_spans_except(|metadata| metadata.name() != "invoke_multiagent");
    let graph = Graph::builder().node(make_agent("a", "reply")).build().unwrap();
    let result = invoke(&graph).await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert!(capture.named("invoke_graph graph").is_empty());
    assert_eq!(node_spans(&capture).len(), 1);
}

#[tokio::test]
async fn completes_successfully_when_start_node_span_returns_null() {
    let capture = capture_spans_except(|metadata| metadata.name() != "node");
    let graph = Graph::builder().node(make_agent("a", "reply")).build().unwrap();
    let result = invoke(&graph).await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert!(node_spans(&capture).is_empty());
    let orchestrator = capture.span("invoke_graph graph");
    let agent = capture.span("invoke_agent Strands Agent");
    assert_eq!(agent.parent_span_id, orchestrator.span_context.span_id());
}

// --- span context propagation -------------------------------------------------------------------

#[tokio::test]
async fn passes_node_span_to_every_span_opened_during_node_execution() {
    let capture = capture_spans();
    let graph = Graph::builder().node(make_agent("a", "reply")).build().unwrap();
    invoke(&graph).await.unwrap();
    let orchestrator = capture.span("invoke_graph graph");
    let node = capture.span("node a");
    let agent = capture.span("invoke_agent Strands Agent");
    assert_eq!(node.parent_span_id, orchestrator.span_context.span_id());
    assert_eq!(agent.parent_span_id, node.span_context.span_id());
    assert_eq!(agent.span_context.trace_id(), orchestrator.span_context.trace_id());
}

#[tokio::test]
async fn nests_a_nested_graph_span_under_its_node_span() {
    let capture = capture_spans();
    let inner = Graph::builder()
        .id("inner")
        .node(make_agent("x", "reply"))
        .build()
        .unwrap();
    let graph = Graph::builder().node(inner).build().unwrap();
    invoke(&graph).await.unwrap();
    let node = capture.span("node inner");
    assert_eq!(
        attr_str(&node, "gen_ai.agent.node_type").as_deref(),
        Some("multiAgentNode")
    );
    let nested = capture.span("invoke_graph inner");
    assert_eq!(nested.parent_span_id, node.span_context.span_id());
    assert_eq!(capture.span("node x").parent_span_id, nested.span_context.span_id());
}

// --- parallel node execution --------------------------------------------------------------------

#[tokio::test]
async fn creates_separate_node_spans_for_parallel_source_nodes() {
    let capture = capture_spans();
    let graph = Graph::builder()
        .nodes([
            make_agent("a", "reply"),
            make_agent("b", "reply"),
            make_agent("c", "reply"),
        ])
        .edges([("a", "c"), ("b", "c")])
        .build()
        .unwrap();
    invoke(&graph).await.unwrap();
    let mut ids: Vec<String> = node_spans(&capture)
        .iter()
        .map(|span| attr_str(span, "gen_ai.agent.id").unwrap())
        .collect();
    ids.sort();
    assert_eq!(ids, ["a", "b", "c"]);
    let orchestrator = capture.span("invoke_graph graph");
    for span in node_spans(&capture) {
        assert_eq!(span.parent_span_id, orchestrator.span_context.span_id());
    }
}

#[tokio::test]
async fn adds_the_graph_trace_attributes_to_its_spans() {
    let capture = capture_spans();
    let graph = Graph::builder()
        .node(make_agent("a", "reply"))
        .trace_attributes([("team", AttributeValue::from("search"))])
        .build()
        .unwrap();
    invoke(&graph).await.unwrap();
    assert_eq!(
        attr_str(&capture.span("invoke_graph graph"), "team").as_deref(),
        Some("search")
    );
    assert_eq!(attr_str(&capture.span("node a"), "team").as_deref(), Some("search"));
}
