//! The events [`A2AAgent::stream`](super::A2AAgent::stream) yields.

use serde::Serialize;

use super::types::A2AEventData;
use crate::agent::AgentResult;

/// A raw A2A protocol event received from the remote agent (`A2AStreamUpdateEvent`).
///
/// Serializes as `{"type":"a2aStreamUpdateEvent","event":{...}}`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename = "a2aStreamUpdateEvent")]
#[non_exhaustive]
pub struct A2AStreamUpdateEvent {
    /// The A2A event: a message, a task, a status update or an artifact update.
    pub event: A2AEventData,
}

impl A2AStreamUpdateEvent {
    /// Wraps an A2A event.
    #[must_use]
    pub fn new(event: A2AEventData) -> Self {
        Self { event }
    }
}

/// The last event of an A2A agent stream, carrying the result (`A2AResultEvent`).
///
/// Serializes as `{"type":"a2aResultEvent","result":{...}}`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename = "a2aResultEvent")]
#[non_exhaustive]
pub struct A2AResultEvent {
    /// The result built from the last complete A2A event.
    pub result: AgentResult,
}

impl A2AResultEvent {
    /// Wraps a result.
    #[must_use]
    pub fn new(result: AgentResult) -> Self {
        Self { result }
    }
}

/// An event of [`A2AAgent::stream`](super::A2AAgent::stream) (`A2AStreamEvent`): every A2A
/// event as it arrives, then the result.
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
#[non_exhaustive]
pub enum A2AStreamEvent {
    /// A raw A2A event.
    A2AStreamUpdate(Box<A2AStreamUpdateEvent>),
    /// The final result.
    A2AResult(A2AResultEvent),
}

impl A2AStreamEvent {
    /// The `type` tag, `a2aStreamUpdateEvent` or `a2aResultEvent`.
    #[must_use]
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::A2AStreamUpdate(_) => "a2aStreamUpdateEvent",
            Self::A2AResult(_) => "a2aResultEvent",
        }
    }
}

/// Ports `strands-ts/src/a2a/__tests__/events.test.ts`.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::types::{Message, Role, StopReason};

    fn update() -> A2AStreamUpdateEvent {
        let event = serde_json::from_value(json!({
            "kind": "status-update", "taskId": "task-1", "contextId": "ctx-1", "status": {"state": "working"}, "final": false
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
        assert_eq!(update.event.kind(), "status-update");

        let event = A2AStreamEvent::A2AResult(A2AResultEvent::new(result()));
        assert_eq!(event.event_type(), "a2aResultEvent");
    }

    #[test]
    fn stream_update_serializes() {
        assert_eq!(
            serde_json::to_value(A2AStreamEvent::A2AStreamUpdate(Box::new(update()))).unwrap(),
            json!({
                "type": "a2aStreamUpdateEvent",
                "event": {"kind": "status-update", "taskId": "task-1", "contextId": "ctx-1", "status": {"state": "working"}, "final": false}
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
}
