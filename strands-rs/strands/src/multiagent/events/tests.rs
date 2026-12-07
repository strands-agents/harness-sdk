//! Ports `strands-ts/src/multiagent/__tests__/events.test.ts`.
//!
//! The TS "creates instance with correct properties" cases read the getters; "toJSON serializes"
//! and "only excludes expected fields" check the record each event converts to, whose keys are the
//! whole record.

use serde_json::json;

use super::*;
use crate::hooks::{BeforeInvocationEventData, HookEvent};
use crate::multiagent::test_support::MockOrchestrator;
use crate::multiagent::{MultiAgentResult, MultiAgentState, NodeResult, Status};

fn orchestrator() -> MockOrchestrator {
    MockOrchestrator::new("test-orchestrator")
}

fn keys(value: &JsonValue) -> Vec<String> {
    value.as_object().unwrap().keys().cloned().collect()
}

// --- MultiAgentInitializedEvent -----------------------------------------------------------------

#[test]
fn multi_agent_initialized_event_creates_instance_with_correct_properties() {
    let orchestrator = orchestrator();
    let event = MultiAgentInitializedEvent::new(&orchestrator);
    assert_eq!(event.orchestrator().id(), "test-orchestrator");
}

#[test]
fn multi_agent_initialized_event_returns_false_for_should_reverse_callbacks() {
    const { assert!(!<MultiAgentInitializedEvent<'static> as HookEvent>::REVERSE) };
}

#[test]
fn multi_agent_initialized_event_serializes() {
    let orchestrator = orchestrator();
    let data = MultiAgentInitializedEventData::from(&MultiAgentInitializedEvent::new(&orchestrator));
    assert_eq!(
        serde_json::to_value(data).unwrap(),
        json!({"type": "multiAgentInitializedEvent"})
    );
}

#[test]
fn multi_agent_initialized_event_only_excludes_expected_fields() {
    let json = serde_json::to_value(MultiAgentInitializedEventData::new()).unwrap();
    assert_eq!(keys(&json), ["type"]);
}

// --- Before/AfterMultiAgentInvocationEvent -------------------------------------------------------

#[test]
fn before_multi_agent_invocation_event_creates_instance_with_correct_properties() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::new(["a"]);
    let invocation_state = InvocationState::new();
    invocation_state.insert(7_u32);
    let mut event = BeforeMultiAgentInvocationEvent::new(&orchestrator, &mut state, invocation_state);
    assert_eq!(event.orchestrator().id(), "test-orchestrator");
    assert_eq!(event.invocation_state().get::<u32>(), Some(7));
    event.state_mut().steps = 3;
    assert_eq!(event.state().steps, 3);
    assert!(event.invocation_context().is_none());
}

#[test]
fn before_multi_agent_invocation_event_returns_false_for_should_reverse_callbacks() {
    const { assert!(!<BeforeMultiAgentInvocationEvent<'static> as HookEvent>::REVERSE) };
}

#[test]
fn before_multi_agent_invocation_event_serializes() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let event = BeforeMultiAgentInvocationEvent::new(&orchestrator, &mut state, InvocationState::new());
    let json = serde_json::to_value(BeforeMultiAgentInvocationEventData::from(&event)).unwrap();
    assert_eq!(json, json!({"type": "beforeMultiAgentInvocationEvent"}));
}

#[test]
fn before_multi_agent_invocation_event_only_excludes_expected_fields() {
    let json = serde_json::to_value(BeforeMultiAgentInvocationEventData::new()).unwrap();
    assert_eq!(keys(&json), ["type"]);
}

#[test]
fn after_multi_agent_invocation_event_creates_instance_with_correct_properties() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::new(["a"]);
    let event = AfterMultiAgentInvocationEvent::new(&orchestrator, &mut state, InvocationState::new());
    assert_eq!(event.orchestrator().id(), "test-orchestrator");
    assert!(event.state().node("a").is_some());
    assert!(event.invocation_state().is_empty());
}

#[test]
fn after_multi_agent_invocation_event_returns_true_for_should_reverse_callbacks() {
    const { assert!(<AfterMultiAgentInvocationEvent<'static> as HookEvent>::REVERSE) };
}

#[test]
fn after_multi_agent_invocation_event_serializes() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let event = AfterMultiAgentInvocationEvent::new(&orchestrator, &mut state, InvocationState::new());
    let json = serde_json::to_value(AfterMultiAgentInvocationEventData::from(&event)).unwrap();
    assert_eq!(json, json!({"type": "afterMultiAgentInvocationEvent"}));
}

#[test]
fn after_multi_agent_invocation_event_only_excludes_expected_fields() {
    let json = serde_json::to_value(AfterMultiAgentInvocationEventData::new()).unwrap();
    assert_eq!(keys(&json), ["type"]);
}

// --- BeforeNodeCallEvent ------------------------------------------------------------------------

#[test]
fn before_node_call_event_creates_instance_with_correct_properties() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let event = BeforeNodeCallEvent::new(&orchestrator, &mut state, "node-1", InvocationState::new());
    assert_eq!(event.orchestrator().id(), "test-orchestrator");
    assert_eq!(event.node_id(), "node-1");
    assert_eq!(event.cancel(), &Cancel::NotCancelled);
}

#[test]
fn before_node_call_event_returns_false_for_should_reverse_callbacks() {
    const { assert!(!<BeforeNodeCallEvent<'static> as HookEvent>::REVERSE) };
}

#[test]
fn allows_cancel_to_be_set_to_true() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let mut event = BeforeNodeCallEvent::new(&orchestrator, &mut state, "node-1", InvocationState::new());
    assert!(!event.cancel().is_cancelled());
    event.set_cancel(true);
    assert_eq!(event.cancel(), &Cancel::Cancelled);
}

#[test]
fn allows_cancel_to_be_set_to_a_string_message() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let mut event = BeforeNodeCallEvent::new(&orchestrator, &mut state, "node-1", InvocationState::new());
    event.set_cancel("node is not ready");
    assert_eq!(event.cancel(), &Cancel::Message("node is not ready".to_owned()));
}

#[test]
fn before_node_call_event_serializes() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let mut event = BeforeNodeCallEvent::new(&orchestrator, &mut state, "node-1", InvocationState::new());
    event.set_cancel(true);
    let json = serde_json::to_value(BeforeNodeCallEventData::from(&event)).unwrap();
    assert_eq!(json, json!({"type": "beforeNodeCallEvent", "nodeId": "node-1"}));
}

#[test]
fn before_node_call_event_only_excludes_expected_fields() {
    let json = serde_json::to_value(BeforeNodeCallEventData::new("node-1".to_owned())).unwrap();
    assert_eq!(keys(&json), ["type", "nodeId"]);
}

#[test]
fn before_node_call_event_interrupt_stores_the_interrupt_on_the_node_state() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::new(["node-1"]);
    let mut event = BeforeNodeCallEvent::new(&orchestrator, &mut state, "node-1", InvocationState::new());
    let error = event
        .interrupt(InterruptParams::new("approve").with_reason("check"))
        .unwrap_err();
    assert_eq!(error.interrupts[0].id, "multiagent-hook:beforeNodeCall:node-1:approve");
    assert_eq!(error.interrupts[0].source, InterruptSource::MultiagentHook);
    assert_eq!(event.take_interrupts().len(), 1);
    let stored = &state.node("node-1").unwrap().interrupts;
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].reason, Some(json!("check")));
}

#[test]
fn before_node_call_event_interrupt_returns_a_stored_response() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::new(["node-1"]);
    state.node_mut("node-1").unwrap().interrupts =
        vec![Interrupt::new("multiagent-hook:beforeNodeCall:node-1:approve", "approve").with_response("yes")];
    let mut event = BeforeNodeCallEvent::new(&orchestrator, &mut state, "node-1", InvocationState::new());
    assert_eq!(event.interrupt(InterruptParams::new("approve")).unwrap(), json!("yes"));
    assert!(event.take_interrupts().is_empty());
}

// --- AfterNodeCallEvent -------------------------------------------------------------------------

#[test]
fn after_node_call_event_creates_instance_with_correct_properties() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let event = AfterNodeCallEvent::new(
        &orchestrator,
        &mut state,
        "node-1",
        InvocationState::new(),
        Some("node failed".to_owned()),
    );
    assert_eq!(event.orchestrator().id(), "test-orchestrator");
    assert_eq!(event.node_id(), "node-1");
    assert_eq!(event.error(), Some("node failed"));
}

#[test]
fn after_node_call_event_returns_true_for_should_reverse_callbacks() {
    const { assert!(<AfterNodeCallEvent<'static> as HookEvent>::REVERSE) };
}

#[test]
fn after_node_call_event_serializes() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let event = AfterNodeCallEvent::new(
        &orchestrator,
        &mut state,
        "node-1",
        InvocationState::new(),
        Some("node failed".to_owned()),
    );
    let json = serde_json::to_value(AfterNodeCallEventData::from(&event)).unwrap();
    assert_eq!(
        json,
        json!({"type": "afterNodeCallEvent", "nodeId": "node-1", "error": {"message": "node failed"}})
    );
}

#[test]
fn after_node_call_event_serializes_without_error() {
    let orchestrator = orchestrator();
    let mut state = MultiAgentState::default();
    let event = AfterNodeCallEvent::new(&orchestrator, &mut state, "node-1", InvocationState::new(), None);
    let json = serde_json::to_value(AfterNodeCallEventData::from(&event)).unwrap();
    assert_eq!(json, json!({"type": "afterNodeCallEvent", "nodeId": "node-1"}));
}

#[test]
fn after_node_call_event_only_excludes_expected_fields() {
    let data = AfterNodeCallEventData::new("node-1".to_owned(), Some(ErrorData::new("x")));
    assert_eq!(keys(&serde_json::to_value(data).unwrap()), ["type", "nodeId", "error"]);
}

// --- NodeStreamUpdateEvent ----------------------------------------------------------------------

fn inner() -> NodeStreamUpdateInner {
    NodeStreamUpdateInner::Agent(Box::new(AgentStreamEvent::BeforeInvocation(
        BeforeInvocationEventData::new(),
    )))
}

#[test]
fn node_stream_update_event_creates_instance_with_correct_properties() {
    let mut state = MultiAgentState::default();
    let data = NodeStreamUpdateEventData::new("node-1".to_owned(), "agentNode".to_owned(), inner());
    let event = NodeStreamUpdateEvent::new(&mut state, data, InvocationState::new());
    assert_eq!(event.node_id(), "node-1");
    assert_eq!(event.node_type(), "agentNode");
    assert!(matches!(event.inner(), NodeStreamUpdateInner::Agent(_)));
}

#[test]
fn node_stream_update_event_serializes() {
    let mut state = MultiAgentState::default();
    let data = NodeStreamUpdateEventData::new("node-1".to_owned(), "agentNode".to_owned(), inner());
    let event = NodeStreamUpdateEvent::new(&mut state, data, InvocationState::new());
    let json = serde_json::to_value(NodeStreamUpdateEventData::from(&event)).unwrap();
    assert_eq!(
        json,
        json!({
            "type": "nodeStreamUpdateEvent",
            "nodeId": "node-1",
            "nodeType": "agentNode",
            "inner": {"source": "agent", "event": {"type": "beforeInvocationEvent"}},
        })
    );
    let parsed: NodeStreamUpdateEventData = serde_json::from_value(json).unwrap();
    assert!(matches!(parsed.inner, NodeStreamUpdateInner::Agent(_)));
}

#[test]
fn node_stream_update_event_only_excludes_expected_fields() {
    let data = NodeStreamUpdateEventData::new("node-1".to_owned(), "agentNode".to_owned(), inner());
    assert_eq!(
        keys(&serde_json::to_value(data).unwrap()),
        ["type", "nodeId", "nodeType", "inner"]
    );
}

#[test]
fn node_stream_update_wraps_a_nested_orchestrator_event_with_the_multi_agent_source() {
    let nested = MultiAgentStreamEvent::BeforeNodeCall(BeforeNodeCallEventData::new("x".to_owned()));
    let inner = NodeStreamUpdateInner::MultiAgent(Box::new(nested));
    assert_eq!(
        serde_json::to_value(inner).unwrap(),
        json!({"source": "multiAgent", "event": {"type": "beforeNodeCallEvent", "nodeId": "x"}})
    );
}

// --- NodeResultEvent ----------------------------------------------------------------------------

#[test]
fn node_result_event_creates_instance_with_correct_properties() {
    let mut state = MultiAgentState::default();
    let result = NodeResult::new("node-1", Status::Completed, 100);
    let event = NodeResultEvent::new(&mut state, "node-1", "agentNode", result, InvocationState::new());
    assert_eq!(event.node_id(), "node-1");
    assert_eq!(event.node_type(), "agentNode");
    assert_eq!(event.result().duration, 100);
}

#[test]
fn node_result_event_serializes() {
    let mut state = MultiAgentState::default();
    let result = NodeResult::new("node-1", Status::Completed, 100);
    let event = NodeResultEvent::new(&mut state, "node-1", "agentNode", result, InvocationState::new());
    let json = serde_json::to_value(NodeResultEventData::from(&event)).unwrap();
    assert_eq!(
        json,
        json!({
            "type": "nodeResultEvent",
            "nodeId": "node-1",
            "nodeType": "agentNode",
            "result": {"type": "nodeResult", "nodeId": "node-1", "status": "COMPLETED", "duration": 100, "content": []},
        })
    );
}

#[test]
fn node_result_event_only_excludes_expected_fields() {
    let data = NodeResultEventData::new(
        "node-1".to_owned(),
        "agentNode".to_owned(),
        NodeResult::new("node-1", Status::Completed, 1),
    );
    assert_eq!(
        keys(&serde_json::to_value(data).unwrap()),
        ["type", "nodeId", "nodeType", "result"]
    );
}

// --- NodeCancelEvent ----------------------------------------------------------------------------

#[test]
fn node_cancel_event_creates_instance_with_correct_properties() {
    let mut state = MultiAgentState::default();
    let event = NodeCancelEvent::new(&mut state, "node-1", "cancelled by hook", InvocationState::new());
    assert_eq!(event.node_id(), "node-1");
    assert_eq!(event.message(), "cancelled by hook");
}

#[test]
fn node_cancel_event_serializes() {
    let mut state = MultiAgentState::default();
    let event = NodeCancelEvent::new(&mut state, "node-1", "cancelled by hook", InvocationState::new());
    let json = serde_json::to_value(NodeCancelEventData::from(&event)).unwrap();
    assert_eq!(
        json,
        json!({"type": "nodeCancelEvent", "nodeId": "node-1", "message": "cancelled by hook"})
    );
}

#[test]
fn node_cancel_event_only_excludes_expected_fields() {
    let data = NodeCancelEventData::new("node-1".to_owned(), "m".to_owned());
    assert_eq!(
        keys(&serde_json::to_value(data).unwrap()),
        ["type", "nodeId", "message"]
    );
}

// --- MultiAgentHandoffEvent ---------------------------------------------------------------------

#[test]
fn multi_agent_handoff_event_creates_instance_with_correct_properties() {
    let mut state = MultiAgentState::default();
    let event = MultiAgentHandoffEvent::new(
        &mut state,
        "node-a",
        vec!["node-b".to_owned(), "node-c".to_owned()],
        InvocationState::new(),
    );
    assert_eq!(event.source(), "node-a");
    assert_eq!(event.targets(), ["node-b", "node-c"]);
}

#[test]
fn multi_agent_handoff_event_serializes() {
    let mut state = MultiAgentState::default();
    let event = MultiAgentHandoffEvent::new(&mut state, "node-a", vec!["node-b".to_owned()], InvocationState::new());
    let json = serde_json::to_value(MultiAgentHandoffEventData::from(&event)).unwrap();
    assert_eq!(
        json,
        json!({"type": "multiAgentHandoffEvent", "source": "node-a", "targets": ["node-b"]})
    );
}

#[test]
fn multi_agent_handoff_event_only_excludes_expected_fields() {
    let data = MultiAgentHandoffEventData::new("a".to_owned(), Vec::new());
    assert_eq!(
        keys(&serde_json::to_value(data).unwrap()),
        ["type", "source", "targets"]
    );
}

// --- MultiAgentResultEvent ----------------------------------------------------------------------

#[test]
fn multi_agent_result_event_creates_instance_with_correct_properties() {
    let event = MultiAgentResultEvent::new(MultiAgentResult::new(Vec::new(), Vec::new(), 0), InvocationState::new());
    assert_eq!(event.result().status, Status::Completed);
    assert!(event.invocation_state().is_empty());
    assert!(event.invocation_context().is_none());
}

#[test]
fn multi_agent_result_event_serializes() {
    let event = MultiAgentResultEvent::new(
        MultiAgentResult::new(Vec::new(), Vec::new(), 500),
        InvocationState::new(),
    );
    let json = serde_json::to_value(MultiAgentResultEventData::from(&event)).unwrap();
    assert_eq!(
        json,
        json!({
            "type": "multiAgentResultEvent",
            "result": {
                "type": "multiAgentResult",
                "status": "COMPLETED",
                "results": [],
                "content": [],
                "duration": 500,
                "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            },
        })
    );
}

#[test]
fn multi_agent_result_event_only_excludes_expected_fields() {
    let data = MultiAgentResultEventData::new(MultiAgentResult::new(Vec::new(), Vec::new(), 0));
    assert_eq!(keys(&serde_json::to_value(data).unwrap()), ["type", "result"]);
}

#[test]
fn stream_events_deserialize_back_into_their_variant() {
    let json = json!({"type": "nodeCancelEvent", "nodeId": "a", "message": "m"});
    let event: MultiAgentStreamEvent = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(event.event_type(), "nodeCancelEvent");
    assert_eq!(serde_json::to_value(&event).unwrap(), json);
}
