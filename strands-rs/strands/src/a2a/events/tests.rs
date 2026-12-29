use serde_json::json;

use super::*;
use crate::types::{Message, Role, StopReason};

fn update() -> A2AStreamUpdateEvent {
    let event = serde_json::from_value(json!({
        "statusUpdate": {"taskId": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_WORKING"}}
    }))
    .unwrap();
    A2AStreamUpdateEvent::new(event)
}

fn result() -> AgentResult {
    AgentResult::new(StopReason::EndTurn, Message::new(Role::Assistant, vec!["Done".into()]))
}

#[test]
fn creates_instance_with_correct_properties() {
    let event = A2AStreamEvent::A2AStreamUpdate(Box::new(update()));
    assert_eq!(event.event_type(), "a2aStreamUpdateEvent");
    let A2AStreamEvent::A2AStreamUpdate(update) = event else {
        unreachable!()
    };
    assert!(matches!(update.event, A2AEventData::StatusUpdate(_)));

    let event = A2AStreamEvent::A2AResult(A2AResultEvent::new(result()));
    assert_eq!(event.event_type(), "a2aResultEvent");
}

#[test]
fn stream_update_serializes() {
    assert_eq!(
        serde_json::to_value(A2AStreamEvent::A2AStreamUpdate(Box::new(update()))).unwrap(),
        json!({
            "type": "a2aStreamUpdateEvent",
            "event": {"statusUpdate": {"taskId": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_WORKING"}}}
        })
    );
}

#[test]
fn result_serializes() {
    let value = serde_json::to_value(A2AStreamEvent::A2AResult(A2AResultEvent::new(result()))).unwrap();
    assert_eq!(value["type"], "a2aResultEvent");
    assert_eq!(value["result"]["type"], "agentResult");
    assert_eq!(value["result"]["stopReason"], "endTurn");
    assert_eq!(value["result"]["lastMessage"]["role"], "assistant");
    assert_eq!(value["result"]["lastMessage"]["content"], json!([{"text": "Done"}]));
}
