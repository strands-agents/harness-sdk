//! Ports `strands-ts/src/multiagent/__tests__/swarm.tracer.test.ts`.
//!
//! TS mocks the tracer and checks its calls; here the spans export through the SDK's layer to an
//! in-memory exporter and the checks read the finished spans. A filtered-out span stands in for a
//! span whose start returned `null`.

use opentelemetry::trace::Status as SpanStatus;
use opentelemetry_sdk::trace::SpanData;
use serde_json::json;

use super::tests::{decision, handoff_agent, handoff_agent_on};
use super::*;
use crate::agent::Agent;
use crate::models::streaming::Usage;
use crate::telemetry::test_support::{
    SpanCapture, attr_i64, attr_str, capture_spans, capture_spans_except, exceptions,
};
use crate::testing::{MockModel, MockTurn};

fn final_with_usage(id: &str, handoff: JsonValue) -> Agent {
    handoff_agent_on(
        id,
        MockModel::new().with_turn(decision("tool-1", handoff).with_usage(Usage::new(10, 5, 15))),
    )
}

async fn invoke(swarm: &Swarm) -> Result<MultiAgentResult> {
    swarm.invoke("Hello".into(), MultiAgentInvokeOptions::default()).await
}

fn usage_of(span: &SpanData) -> (Option<i64>, Option<i64>, Option<i64>) {
    (
        attr_i64(span, "gen_ai.usage.input_tokens"),
        attr_i64(span, "gen_ai.usage.output_tokens"),
        attr_i64(span, "gen_ai.usage.total_tokens"),
    )
}

fn node_spans(capture: &SpanCapture) -> Vec<SpanData> {
    let mut spans: Vec<SpanData> = capture
        .spans()
        .into_iter()
        .filter(|span| span.name.starts_with("node "))
        .collect();
    spans.sort_by_key(|span| span.start_time);
    spans
}

fn one(id: &str) -> Swarm {
    Swarm::builder()
        .node(handoff_agent(id, json!({"message": "final response"})))
        .build()
        .unwrap()
}

// --- multi-agent span lifecycle -----------------------------------------------------------------

#[tokio::test]
async fn starts_and_ends_multi_agent_span_on_successful_invocation() {
    let capture = capture_spans();
    let swarm = Swarm::builder()
        .id("test-swarm")
        .node(handoff_agent("a", json!({"message": "final response"})))
        .build()
        .unwrap();
    invoke(&swarm).await.unwrap();
    let span = capture.span("invoke_swarm test-swarm");
    assert_eq!(
        attr_str(&span, "gen_ai.operation.name").as_deref(),
        Some("invoke_swarm")
    );
    assert_eq!(attr_str(&span, "gen_ai.agent.name").as_deref(), Some("swarm"));
    assert_eq!(attr_str(&span, "gen_ai.agent.id").as_deref(), Some("test-swarm"));
    assert_eq!(attr_str(&span, "gen_ai.agent.input").as_deref(), Some(r#""Hello""#));
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (Some(0), Some(0), Some(0)));
    assert_eq!(span.status, SpanStatus::Ok);
}

#[tokio::test]
async fn passes_exact_usage_from_result_to_end_multi_agent_span() {
    let capture = capture_spans();
    let swarm = Swarm::builder()
        .id("test-swarm")
        .node(final_with_usage("a", json!({"message": "final response"})))
        .build()
        .unwrap();
    invoke(&swarm).await.unwrap();
    assert_eq!(
        usage_of(&capture.span("invoke_swarm test-swarm")),
        (Some(10), Some(5), Some(15))
    );
}

#[tokio::test]
async fn ends_multi_agent_span_with_error_when_max_steps_exceeded() {
    let capture = capture_spans();
    let swarm = Swarm::builder()
        .nodes([
            handoff_agent("a", json!({"agentId": "b", "message": "go"})),
            handoff_agent("b", json!({"agentId": "a", "message": "go"})),
        ])
        .max_steps(1)
        .build()
        .unwrap();
    invoke(&swarm).await.unwrap_err();
    let span = capture.span("invoke_swarm swarm");
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (None, None, None));
    assert_eq!(exceptions(&span), ["max_steps=<1> | swarm reached step limit"]);
}

// --- node span lifecycle ------------------------------------------------------------------------

#[tokio::test]
async fn starts_and_ends_node_span_for_each_agent_in_handoff_chain() {
    let capture = capture_spans();
    let swarm = Swarm::builder()
        .nodes([
            handoff_agent("a", json!({"agentId": "b", "message": "go to b"})),
            handoff_agent("b", json!({"message": "final response"})),
        ])
        .build()
        .unwrap();
    invoke(&swarm).await.unwrap();
    let started: Vec<(String, String)> = node_spans(&capture)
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
}

#[tokio::test]
async fn ends_node_span_with_completed_status_duration_and_zero_usage_on_success() {
    let capture = capture_spans();
    invoke(&one("a")).await.unwrap();
    let span = capture.span("node a");
    assert_eq!(attr_str(&span, "gen_ai.agent.status").as_deref(), Some("COMPLETED"));
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (Some(0), Some(0), Some(0)));
}

#[tokio::test]
async fn passes_exact_usage_from_node_result_to_end_node_span() {
    let capture = capture_spans();
    let swarm = Swarm::builder()
        .node(final_with_usage("a", json!({"message": "final response"})))
        .build()
        .unwrap();
    invoke(&swarm).await.unwrap();
    let span = capture.span("node a");
    assert_eq!(attr_str(&span, "gen_ai.agent.status").as_deref(), Some("COMPLETED"));
    assert_eq!(usage_of(&span), (Some(10), Some(5), Some(15)));
}

#[tokio::test]
async fn ends_node_span_with_error_when_node_agent_throws() {
    let capture = capture_spans();
    let model = MockModel::new().with_turn(MockTurn::error(|| Error::other("agent exploded")));
    let swarm = Swarm::builder().node(handoff_agent_on("a", model)).build().unwrap();
    assert_eq!(invoke(&swarm).await.unwrap().status, Status::Failed);
    let span = capture.span("node a");
    assert_eq!(attr_str(&span, "gen_ai.agent.status").as_deref(), Some("FAILED"));
    assert!(attr_i64(&span, "gen_ai.agent.execution_time").is_some_and(|ms| ms >= 0));
    assert_eq!(usage_of(&span), (None, None, None));
}

#[tokio::test]
async fn ends_node_span_with_cancelled_status_and_zero_duration_when_cancelled_by_hook() {
    let capture = capture_spans();
    let swarm = one("a");
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| event.set_cancel("cancelled by test"));
    invoke(&swarm).await.unwrap();
    let spans = node_spans(&capture);
    assert_eq!(spans.len(), 1);
    assert_eq!(attr_str(&spans[0], "gen_ai.agent.status").as_deref(), Some("CANCELLED"));
    assert_eq!(attr_i64(&spans[0], "gen_ai.agent.execution_time"), Some(0));
}

// --- disabled spans -----------------------------------------------------------------------------

#[tokio::test]
async fn completes_successfully_when_start_multi_agent_span_returns_null() {
    let capture = capture_spans_except(|metadata| metadata.name() != "invoke_multiagent");
    assert_eq!(invoke(&one("a")).await.unwrap().status, Status::Completed);
    assert!(capture.named("invoke_swarm swarm").is_empty());
    assert_eq!(node_spans(&capture).len(), 1);
}

#[tokio::test]
async fn completes_successfully_when_start_node_span_returns_null() {
    let capture = capture_spans_except(|metadata| metadata.name() != "node");
    assert_eq!(invoke(&one("a")).await.unwrap().status, Status::Completed);
    assert!(node_spans(&capture).is_empty());
    let orchestrator = capture.span("invoke_swarm swarm");
    let agent = capture.span("invoke_agent Strands Agent");
    assert_eq!(agent.parent_span_id, orchestrator.span_context.span_id());
}

// --- span context propagation -------------------------------------------------------------------

#[tokio::test]
async fn passes_node_span_to_every_span_opened_during_node_execution() {
    let capture = capture_spans();
    invoke(&one("a")).await.unwrap();
    let orchestrator = capture.span("invoke_swarm swarm");
    let node = capture.span("node a");
    let agent = capture.span("invoke_agent Strands Agent");
    assert_eq!(node.parent_span_id, orchestrator.span_context.span_id());
    assert_eq!(agent.parent_span_id, node.span_context.span_id());
}

// --- handoff chain tracing ----------------------------------------------------------------------

#[tokio::test]
async fn creates_node_spans_for_each_agent_in_a_multi_hop_handoff() {
    let capture = capture_spans();
    let swarm = Swarm::builder()
        .nodes([
            handoff_agent("a", json!({"agentId": "b", "message": "go to b"})),
            handoff_agent("b", json!({"agentId": "c", "message": "go to c"})),
            handoff_agent("c", json!({"message": "final response"})),
        ])
        .build()
        .unwrap();
    invoke(&swarm).await.unwrap();
    let ids: Vec<String> = node_spans(&capture)
        .iter()
        .map(|span| attr_str(span, "gen_ai.agent.id").unwrap())
        .collect();
    assert_eq!(ids, ["a", "b", "c"]);
}

#[tokio::test]
async fn accumulates_usage_across_handoff_chain() {
    let capture = capture_spans();
    let swarm = Swarm::builder()
        .nodes([
            final_with_usage("a", json!({"agentId": "b", "message": "go to b"})),
            final_with_usage("b", json!({"message": "final response"})),
        ])
        .build()
        .unwrap();
    invoke(&swarm).await.unwrap();
    assert_eq!(
        usage_of(&capture.span("invoke_swarm swarm")),
        (Some(20), Some(10), Some(30))
    );
}
