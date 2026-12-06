//! Ports `strands-ts/src/multiagent/__tests__/state.test.ts`.

use serde_json::json;

use super::*;
use crate::multiagent::multiagent::group_interrupt_responses_by_node;
use crate::types::{InterruptResponse, InterruptResponseContent, Scope, ToolUseBlock};

fn round_trip(result: &NodeResult) -> NodeResult {
    serde_json::from_value(serde_json::to_value(result).unwrap()).unwrap()
}

fn round_trip_state(state: &MultiAgentState) -> MultiAgentState {
    let mut restored = MultiAgentState::default();
    restored.load_json(serde_json::to_value(state).unwrap()).unwrap();
    restored
}

fn node_state_json(state: &NodeState) -> JsonValue {
    serde_json::to_value(state).unwrap()
}

fn load_node_state(json: JsonValue) -> NodeState {
    serde_json::from_value(json).unwrap()
}

// --- NodeResult ---------------------------------------------------------------------------------

#[test]
fn restores_content_block_types_this_version_does_not_know_unchanged() {
    let saved = json!({
        "type": "nodeResult",
        "nodeId": "agent-1",
        "status": "COMPLETED",
        "duration": 150,
        "content": [
            {"futureBlock": {"value": 1}},
            {"toolResult": {"toolUseId": "t-0", "status": "success", "content": [{"futureBlock": {"name": "shell"}}]}},
        ],
    });
    let restored: NodeResult = serde_json::from_value(saved.clone()).unwrap();
    assert!(matches!(restored.content[0], ContentBlock::Unknown(_)));
    assert!(matches!(restored.content[1], ContentBlock::ToolResult(_)));
    assert_eq!(serde_json::to_value(&restored).unwrap(), saved);
}

#[test]
fn round_trips_a_completed_result_with_text_content() {
    let original =
        NodeResult::new("agent-1", Status::Completed, 150).with_content(vec![ContentBlock::text("hello world")]);
    let restored = round_trip(&original);
    assert_eq!(
        (restored.node_id.as_str(), restored.status, restored.duration),
        ("agent-1", Status::Completed, 150)
    );
    assert_eq!(restored.content.len(), 1);
    assert_eq!(restored.content[0].as_text(), Some("hello world"));
    assert!(restored.error.is_none());
    assert!(restored.structured_output.is_none());
}

#[test]
fn round_trips_a_failed_result_with_error() {
    let original = NodeResult::new("agent-2", Status::Failed, 50).with_error(Error::other("something broke"));
    let restored = round_trip(&original);
    assert_eq!(restored.status, Status::Failed);
    assert!(restored.content.is_empty());
    assert_eq!(restored.error.unwrap().to_string(), "something broke");
}

#[test]
fn round_trips_structured_output_with_nested_objects() {
    let output = json!({"name": "Alice", "scores": [1, 2, 3], "nested": {"deep": true}});
    let original = NodeResult::new("agent-3", Status::Completed, 100).with_structured_output(output.clone());
    assert_eq!(round_trip(&original).structured_output, Some(output));
}

#[test]
fn preserves_structured_output_when_value_is_null() {
    let original = NodeResult::new("agent-4", Status::Completed, 10).with_structured_output(JsonValue::Null);
    assert_eq!(round_trip(&original).structured_output, Some(JsonValue::Null));
}

#[test]
fn preserves_structured_output_when_value_is_a_primitive() {
    let original = NodeResult::new("agent-5", Status::Completed, 10).with_structured_output(json!(42));
    assert_eq!(round_trip(&original).structured_output, Some(json!(42)));
}

#[test]
fn round_trips_multiple_content_blocks_including_tool_use() {
    let original = NodeResult::new("agent-6", Status::Completed, 200).with_content(vec![
        ContentBlock::text("thinking..."),
        ContentBlock::ToolUse(ToolUseBlock::new("calculator", "tu-1", json!({"expr": "2+2"}))),
    ]);
    let restored = round_trip(&original);
    assert_eq!(restored.content.len(), 2);
    assert!(matches!(restored.content[0], ContentBlock::Text(_)));
    let ContentBlock::ToolUse(tool_use) = &restored.content[1] else {
        panic!("expected a tool use");
    };
    assert_eq!(tool_use.name, "calculator");
}

#[test]
fn round_trips_a_cancelled_result_with_empty_content() {
    let restored = round_trip(&NodeResult::new("agent-7", Status::Cancelled, 0));
    assert_eq!((restored.status, restored.duration), (Status::Cancelled, 0));
    assert!(restored.content.is_empty());
}

#[test]
fn omits_error_from_json_when_not_present() {
    let json = serde_json::to_value(NodeResult::new("n", Status::Completed, 1)).unwrap();
    assert!(json.get("error").is_none());
}

#[test]
fn omits_structured_output_from_json_when_not_present() {
    let json = serde_json::to_value(NodeResult::new("n", Status::Completed, 1)).unwrap();
    assert!(json.get("structuredOutput").is_none());
}

#[test]
fn round_trips_usage_with_all_fields() {
    let usage = Usage::new(10, 20, 30)
        .with_cache_read_input_tokens(5)
        .with_cache_write_input_tokens(3);
    let original = NodeResult::new("a", Status::Completed, 100).with_usage(usage);
    assert_eq!(round_trip(&original).usage, Some(usage));
}

#[test]
fn omits_usage_from_json_when_not_present() {
    let json = serde_json::to_value(NodeResult::new("n", Status::Completed, 1)).unwrap();
    assert!(json.get("usage").is_none());
}

#[test]
fn serializes_a_node_result_with_the_ts_keys_in_order() {
    let result = NodeResult::new("a", Status::Interrupted, 7)
        .with_content(vec![ContentBlock::text("hi")])
        .with_error(Error::other("boom"))
        .with_structured_output(json!({"k": 1}))
        .with_usage(Usage::new(1, 2, 3))
        .with_interrupts(vec![Interrupt::new("tool:t:confirm", "confirm")]);
    assert_eq!(
        serde_json::to_string(&result).unwrap(),
        r#"{"type":"nodeResult","nodeId":"a","status":"INTERRUPTED","duration":7,"content":[{"text":"hi"}],"error":"boom","structuredOutput":{"k":1},"usage":{"inputTokens":1,"outputTokens":2,"totalTokens":3},"interrupts":[{"id":"tool:t:confirm","name":"confirm","source":"hook"}]}"#
    );
}

// --- NodeState ----------------------------------------------------------------------------------

#[test]
fn round_trips_a_fresh_node_state() {
    let original = NodeState::new();
    let restored = load_node_state(node_state_json(&original));
    assert_eq!(restored.status, Status::Pending);
    assert!(!restored.terminus);
    assert_eq!(restored.start_time, original.start_time);
    assert!(restored.results.is_empty());
}

#[test]
fn round_trips_a_node_state_with_results() {
    let mut original = NodeState::new();
    original.status = Status::Completed;
    original.terminus = true;
    original
        .results
        .push(NodeResult::new("a", Status::Completed, 100).with_content(vec![ContentBlock::text("done")]));
    original
        .results
        .push(NodeResult::new("a", Status::Failed, 50).with_error(Error::other("retry failed")));
    let restored = load_node_state(node_state_json(&original));
    assert_eq!((restored.status, restored.terminus), (Status::Completed, true));
    assert_eq!(restored.results.len(), 2);
    assert_eq!(restored.results[0].status, Status::Completed);
    assert_eq!(restored.results[1].status, Status::Failed);
    assert_eq!(restored.results[1].error.as_ref().unwrap().to_string(), "retry failed");
}

#[test]
fn preserves_content_accessor_after_round_trip() {
    let mut original = NodeState::new();
    original
        .results
        .push(NodeResult::new("a", Status::Completed, 10).with_content(vec![ContentBlock::text("last")]));
    let restored = load_node_state(node_state_json(&original));
    assert_eq!(restored.content().len(), 1);
    assert_eq!(restored.content()[0].as_text(), Some("last"));
}

#[test]
fn loads_state_into_existing_instance() {
    let mut original = NodeState::new();
    original.status = Status::Completed;
    original.terminus = true;
    original.results.push(NodeResult::new("a", Status::Completed, 100));
    let mut state = MultiAgentState::new(["a"]);
    let mut saved = serde_json::to_value(MultiAgentState::new(["a"])).unwrap();
    saved["nodes"]["a"] = node_state_json(&original);
    state.load_json(saved).unwrap();
    let target = state.node("a").unwrap();
    assert_eq!((target.status, target.terminus), (Status::Completed, true));
    assert_eq!(target.start_time, original.start_time);
    assert_eq!(target.results.len(), 1);
}

fn agent_snapshot(data: &JsonValue) -> Snapshot {
    Snapshot::new(Scope::Agent, "2026-01-01T00:00:00Z", data.as_object().unwrap().clone())
}

#[test]
fn round_trips_interrupts_and_interrupted_snapshot_on_an_interrupted_node() {
    let mut original = NodeState::new();
    original.status = Status::Interrupted;
    original.interrupts = vec![Interrupt::new("tool:1:confirm", "confirm").with_reason("need it")];
    original.interrupted_snapshot = Some(agent_snapshot(
        &json!({"messages": [], "interrupts": {"activated": true, "interrupts": {}}}),
    ));
    let restored = load_node_state(node_state_json(&original));
    assert_eq!(node_state_json(&restored), node_state_json(&original));
    assert_eq!(restored.interrupts, original.interrupts);
    assert_eq!(restored.interrupted_snapshot, original.interrupted_snapshot);
}

#[test]
fn clears_interrupted_snapshot_when_it_is_absent_from_the_serialized_state() {
    let mut original = NodeState::new();
    original.status = Status::Completed;
    let mut state = MultiAgentState::new(["a"]);
    state.node_mut("a").unwrap().interrupted_snapshot = Some(agent_snapshot(&json!({})));
    let mut saved = serde_json::to_value(MultiAgentState::new(["a"])).unwrap();
    saved["nodes"]["a"] = node_state_json(&original);
    state.load_json(saved).unwrap();
    assert!(state.node("a").unwrap().interrupted_snapshot.is_none());
    assert_eq!(node_state_json(state.node("a").unwrap()), node_state_json(&original));
}

#[test]
fn serializes_a_node_state_with_the_ts_keys_in_order() {
    let mut state = NodeState::new();
    state.start_time = 1000;
    assert_eq!(
        serde_json::to_string(&state).unwrap(),
        r#"{"status":"PENDING","terminus":false,"startTime":1000,"results":[],"interrupts":[]}"#
    );
}

// --- MultiAgentResult ---------------------------------------------------------------------------

fn round_trip_result(result: &MultiAgentResult) -> MultiAgentResult {
    serde_json::from_value(serde_json::to_value(result).unwrap()).unwrap()
}

#[test]
fn round_trips_a_completed_result() {
    let node = NodeResult::new("writer", Status::Completed, 300).with_content(vec![ContentBlock::text("final answer")]);
    let original = MultiAgentResult::new(vec![node], vec![ContentBlock::text("final answer")], 500);
    let restored = round_trip_result(&original);
    assert_eq!((restored.status, restored.duration), (Status::Completed, 500));
    assert_eq!(restored.results.len(), 1);
    assert_eq!(restored.results[0].node_id, "writer");
    assert_eq!(restored.content[0].as_text(), Some("final answer"));
    assert!(restored.error.is_none());
}

#[test]
fn round_trips_a_failed_result_with_error_on_the_aggregate() {
    let original = MultiAgentResult::new(Vec::new(), Vec::new(), 10)
        .with_status(Status::Failed)
        .with_error(Error::other("orchestration failed"));
    let restored = round_trip_result(&original);
    assert_eq!(restored.status, Status::Failed);
    assert_eq!(restored.error.unwrap().to_string(), "orchestration failed");
}

#[test]
fn preserves_explicit_status_override() {
    let original = MultiAgentResult::new(vec![NodeResult::new("a", Status::Completed, 10)], Vec::new(), 20)
        .with_status(Status::Cancelled);
    assert_eq!(round_trip_result(&original).status, Status::Cancelled);
}

#[test]
fn round_trips_with_empty_results_and_content() {
    let restored = round_trip_result(&MultiAgentResult::new(Vec::new(), Vec::new(), 0));
    assert_eq!(restored.status, Status::Completed);
    assert!(restored.results.is_empty());
    assert!(restored.content.is_empty());
}

#[test]
fn preserves_aggregated_usage_after_round_trip() {
    let original = MultiAgentResult::new(
        vec![
            NodeResult::new("a", Status::Completed, 10).with_usage(Usage::new(5, 10, 15)),
            NodeResult::new("b", Status::Completed, 20).with_usage(Usage::new(3, 7, 10)),
        ],
        Vec::new(),
        30,
    );
    assert_eq!(original.usage, Usage::new(8, 17, 25));
    assert_eq!(round_trip_result(&original).usage, Usage::new(8, 17, 25));
}

#[test]
fn serializes_a_multi_agent_result_with_the_ts_keys_in_order() {
    let result = MultiAgentResult::new(vec![NodeResult::new("a", Status::Completed, 1)], Vec::new(), 2);
    assert_eq!(
        serde_json::to_string(&result).unwrap(),
        r#"{"type":"multiAgentResult","status":"COMPLETED","results":[{"type":"nodeResult","nodeId":"a","status":"COMPLETED","duration":1,"content":[]}],"content":[],"duration":2,"usage":{"inputTokens":0,"outputTokens":0,"totalTokens":0}}"#
    );
}

// --- MultiAgentState ----------------------------------------------------------------------------

#[test]
fn exposes_the_last_bound_request_without_serializing_it() {
    let mut state = MultiAgentState::new(["a"]);
    let latest = InvocationContext::new(None);
    state.bind_invocation_context(InvocationContext::new(None));
    state.bind_invocation_context(latest.clone());
    assert!(state.invocation_context().unwrap().ptr_eq(&latest));
    let json = serde_json::to_value(&state).unwrap();
    assert!(json.get("invocationContext").is_none());
}

#[test]
fn round_trips_a_fresh_state_with_node_ids() {
    let original = MultiAgentState::new(["a", "b", "c"]);
    let restored = round_trip_state(&original);
    assert_eq!(restored.start_time(), original.start_time());
    assert_eq!(restored.steps, 0);
    assert!(restored.results.is_empty());
    assert_eq!(restored.nodes().count(), 3);
    for id in ["a", "b", "c"] {
        assert!(restored.node(id).is_some());
    }
}

#[test]
fn round_trips_state_with_steps_and_results() {
    let mut original = MultiAgentState::new(["researcher", "writer"]);
    original.steps = 3;
    original.results.push(
        NodeResult::new("researcher", Status::Completed, 200)
            .with_content(vec![ContentBlock::text("research findings")]),
    );
    original.results.push(
        NodeResult::new("writer", Status::Completed, 150).with_content(vec![ContentBlock::text("polished output")]),
    );
    let restored = round_trip_state(&original);
    assert_eq!(restored.steps, 3);
    assert_eq!(restored.results.len(), 2);
    assert_eq!(restored.results[0].node_id, "researcher");
    assert_eq!(restored.results[1].node_id, "writer");
}

#[test]
fn round_trips_app_state() {
    let original = MultiAgentState::default();
    original.app.set("counter", 42).unwrap();
    original
        .app
        .set("config", json!({"nested": {"key": "value"}, "list": [1, 2, 3]}))
        .unwrap();
    let restored = round_trip_state(&original);
    assert_eq!(restored.app.get_value("counter"), Some(json!(42)));
    assert_eq!(
        restored.app.get_value("config"),
        Some(json!({"nested": {"key": "value"}, "list": [1, 2, 3]}))
    );
}

#[test]
fn round_trips_node_states_with_modified_status_and_results() {
    let mut original = MultiAgentState::new(["agent-1"]);
    let node = original.node_mut("agent-1").unwrap();
    node.status = Status::Completed;
    node.terminus = true;
    node.results.push(NodeResult::new("agent-1", Status::Completed, 100));
    let restored = round_trip_state(&original);
    let node = restored.node("agent-1").unwrap();
    assert_eq!((node.status, node.terminus), (Status::Completed, true));
    assert_eq!(node.results.len(), 1);
}

#[test]
fn round_trips_an_empty_state_no_node_ids() {
    let restored = round_trip_state(&MultiAgentState::default());
    assert_eq!(restored.steps, 0);
    assert!(restored.results.is_empty());
    assert_eq!(restored.nodes().count(), 0);
}

#[test]
fn handles_load_with_missing_nodes_key_gracefully() {
    let mut restored = MultiAgentState::new(["stale"]);
    restored
        .load_json(json!({"startTime": 1000, "steps": 0, "results": [], "app": {}}))
        .unwrap();
    assert_eq!(restored.start_time(), 1000);
    assert_eq!(restored.nodes().count(), 0);
}

#[test]
fn preserves_start_time_exactly_no_re_initialization() {
    let mut restored = MultiAgentState::default();
    restored
        .load_json(json!({"startTime": 1_234_567_890, "steps": 5, "results": [], "app": {}, "nodes": {}}))
        .unwrap();
    assert_eq!(restored.start_time(), 1_234_567_890);
    assert_eq!(restored.steps, 5);
}

#[test]
fn restores_pending_input_content_a_newer_sdk_saved_unchanged() {
    let mut saved = serde_json::to_value(MultiAgentState::default()).unwrap();
    saved["_pendingInput"] = json!([{"text": "question"}, {"futureBlock": {"value": 1}}]);
    let mut restored = MultiAgentState::default();
    restored.load_json(saved.clone()).unwrap();
    let Some(MultiAgentInput::ContentBlocks(blocks)) = &restored.pending_input else {
        panic!("expected content blocks");
    };
    assert_eq!(blocks[0].as_text(), Some("question"));
    assert!(matches!(blocks[1], ContentBlock::Unknown(_)));
    assert_eq!(
        serde_json::to_value(&restored).unwrap()["_pendingInput"],
        saved["_pendingInput"]
    );
}

#[test]
fn round_trips_pending_input_as_a_string() {
    let original = MultiAgentState {
        pending_input: Some(MultiAgentInput::Text("hello".to_owned())),
        ..MultiAgentState::default()
    };
    let text = serde_json::to_string(&original).unwrap();
    let restored: MultiAgentState = serde_json::from_str(&text).unwrap();
    assert_eq!(restored.pending_input, Some(MultiAgentInput::Text("hello".to_owned())));
}

#[test]
fn rehydrates_pending_input_content_blocks() {
    let original = MultiAgentState {
        pending_input: Some(MultiAgentInput::ContentBlocks(vec![ContentBlock::text("question")])),
        ..MultiAgentState::default()
    };
    let text = serde_json::to_string(&original).unwrap();
    let restored: MultiAgentState = serde_json::from_str(&text).unwrap();
    assert_eq!(
        restored.pending_input,
        Some(MultiAgentInput::ContentBlocks(vec![ContentBlock::text("question")]))
    );
}

#[test]
fn serializes_a_state_with_the_ts_keys_in_order() {
    let state = MultiAgentState {
        start_time: 5,
        pending_input: Some(MultiAgentInput::Text("task".to_owned())),
        ..MultiAgentState::default()
    };
    assert_eq!(
        serde_json::to_string(&state).unwrap(),
        r#"{"startTime":5,"steps":0,"results":[],"app":{},"nodes":{},"_pendingInput":"task"}"#
    );
}

// --- status precedence --------------------------------------------------------------------------

fn status_of(statuses: &[Status]) -> Status {
    let results = statuses.iter().map(|status| NodeResult::new("n", *status, 1)).collect();
    MultiAgentResult::new(results, Vec::new(), 10).status
}

#[test]
fn returns_completed_when_all_node_results_are_completed() {
    assert_eq!(status_of(&[Status::Completed, Status::Completed]), Status::Completed);
}

#[test]
fn failed_outranks_interrupted() {
    assert_eq!(status_of(&[Status::Interrupted, Status::Failed]), Status::Failed);
}

#[test]
fn interrupted_outranks_cancelled() {
    assert_eq!(
        status_of(&[Status::Cancelled, Status::Interrupted]),
        Status::Interrupted
    );
}

#[test]
fn cancelled_outranks_completed() {
    assert_eq!(status_of(&[Status::Completed, Status::Cancelled]), Status::Cancelled);
}

#[test]
fn failed_outranks_cancelled() {
    assert_eq!(status_of(&[Status::Cancelled, Status::Failed]), Status::Failed);
}

// --- groupInterruptResponsesByNode / extractResumeResponses ------------------------------------

fn state_with_interrupts(nodes: &[(&str, &str)]) -> MultiAgentState {
    let mut state = MultiAgentState::new(nodes.iter().map(|(id, _)| *id));
    for (id, interrupt_id) in nodes {
        let name = interrupt_id.rsplit(':').next().unwrap_or_default();
        state.node_mut(id).unwrap().interrupts = vec![Interrupt::new(*interrupt_id, name)];
    }
    state
}

fn response(interrupt_id: &str, answer: &str) -> InterruptResponseContent {
    InterruptResponseContent::new(InterruptResponse::new(interrupt_id, answer))
}

#[test]
fn groups_responses_by_the_node_whose_interrupts_match_each_id() {
    let state = state_with_interrupts(&[("a", "tool:1:confirm"), ("b", "tool:2:approve")]);
    let grouped = group_interrupt_responses_by_node(
        &[response("tool:1:confirm", "yes"), response("tool:2:approve", "ok")],
        &state,
    )
    .unwrap();
    assert_eq!(grouped["a"].len(), 1);
    assert_eq!(grouped["b"].len(), 1);
    assert_eq!(grouped["a"][0].interrupt_response.interrupt_id, "tool:1:confirm");
}

#[test]
fn throws_when_a_response_id_does_not_match_any_node_interrupt() {
    let state = state_with_interrupts(&[("a", "tool:1:confirm")]);
    let error = group_interrupt_responses_by_node(&[response("tool:missing:xyz", "yes")], &state).unwrap_err();
    assert_eq!(
        error.to_string(),
        "interrupt_id=<tool:missing:xyz> | no node found with matching interrupt"
    );
}

#[test]
fn returns_an_empty_map_for_empty_responses() {
    let state = state_with_interrupts(&[("a", "tool:1:confirm")]);
    assert!(group_interrupt_responses_by_node(&[], &state).unwrap().is_empty());
}

#[test]
fn returns_undefined_for_empty_input_or_non_response_arrays() {
    assert!(
        MultiAgentInput::InterruptResponses(Vec::new())
            .resume_responses()
            .is_none()
    );
    assert!(MultiAgentInput::from("hello").resume_responses().is_none());
    assert!(
        MultiAgentInput::from(vec![ContentBlock::text("hi")])
            .resume_responses()
            .is_none()
    );
    assert!(
        MultiAgentInput::from(vec![InterruptResponse::new("tool:1:confirm", "ok")])
            .resume_responses()
            .is_some()
    );
}
