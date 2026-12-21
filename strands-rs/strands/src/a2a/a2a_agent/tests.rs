use std::sync::{Arc, OnceLock};

use serde_json::json;

use super::*;
use crate::types::{InterruptResponseContent, JsonValue, TextBlock};
use crate::vended_tools::test_support::{Reply, TestServer};

/// A scripted A2A server: the card (its `url` filled in) and the events every request answers
/// with, streamed over SSE for `message/stream` or the last one for `message/send`.
struct Remote {
    server: TestServer,
}

impl Remote {
    async fn start(card: JsonValue, events: Vec<JsonValue>) -> Self {
        let base = Arc::new(OnceLock::<String>::new());
        let url = base.clone();
        let server = TestServer::start(move |request| {
            let base = url.get().cloned().unwrap_or_default();
            if request.method == "GET" {
                let mut card = card.clone();
                card["supportedInterfaces"][0]["url"] = json!(format!("{base}/"));
                return Reply::ok("application/json", card.to_string());
            }
            let body: JsonValue = serde_json::from_slice(&request.body).unwrap();
            let id = body["id"].clone();
            if body["method"] == "SendStreamingMessage" {
                let frames: String = events
                    .iter()
                    .map(|event| format!("data: {}\n\n", json!({"jsonrpc": "2.0", "id": id, "result": event})))
                    .collect();
                return Reply::ok("text/event-stream", frames);
            }
            let result = events.last().cloned().unwrap_or(JsonValue::Null);
            Reply::ok(
                "application/json",
                json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string(),
            )
        })
        .await;
        let _ = base.set(server.url.clone());
        Self { server }
    }

    async fn streaming(events: Vec<JsonValue>) -> Self {
        Self::start(streaming_card(), events).await
    }

    fn agent(&self) -> A2AAgent {
        A2AAgent::new(self.server.url.as_str())
    }

    /// The JSON-RPC requests, in order.
    fn rpc_requests(&self) -> Vec<JsonValue> {
        self.server
            .requests()
            .iter()
            .filter(|request| request.method == "POST")
            .map(|request| serde_json::from_slice(&request.body).unwrap())
            .collect()
    }

    fn card_fetches(&self) -> usize {
        self.server
            .requests()
            .iter()
            .filter(|request| request.method == "GET")
            .count()
    }
}

fn streaming_card() -> JsonValue {
    json!({
        "name": "Remote Agent",
        "description": "A remote agent for testing",
        "version": "1.0.0",
        "supportedInterfaces": [{"url": "", "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}],
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [],
        "capabilities": {"streaming": true}
    })
}

fn task_response() -> JsonValue {
    json!({"task": {
        "id": "task-1",
        "contextId": "ctx-1",
        "status": {"state": "TASK_STATE_COMPLETED"},
        "artifacts": [{"artifactId": "art-1", "parts": [{"text": "Agent response"}]}]
    }})
}

/// A task event with these fields besides its id and context.
fn task(fields: JsonValue) -> JsonValue {
    let mut task = json!({"id": "task-1", "contextId": "ctx-1"});
    let JsonValue::Object(fields) = fields else {
        panic!("{fields}")
    };
    for (key, value) in fields {
        task[key] = value;
    }
    json!({"task": task})
}

fn agent_message_body(text: &str) -> JsonValue {
    json!({"messageId": "msg-1", "role": "ROLE_AGENT", "parts": [{"text": text}]})
}

fn agent_message(text: &str) -> JsonValue {
    json!({"message": agent_message_body(text)})
}

fn artifact_update(id: &str, text: &str, append: bool, last_chunk: bool) -> JsonValue {
    let mut update = json!({"taskId": "task-1", "contextId": "ctx-1",
        "artifact": {"artifactId": id, "parts": [{"text": text}]}, "append": append});
    if last_chunk {
        update["lastChunk"] = json!(true);
    }
    json!({"artifactUpdate": update})
}

fn status_update(state: &str, message: Option<JsonValue>) -> JsonValue {
    let mut status = json!({"state": state});
    if let Some(message) = message {
        status["message"] = message;
    }
    json!({"statusUpdate": {"taskId": "task-1", "contextId": "ctx-1", "status": status}})
}

async fn collect(agent: &A2AAgent, args: impl Into<InvokeArgs>) -> Vec<A2AStreamEvent> {
    agent.stream(args).map(|event| event.unwrap()).collect().await
}

fn result_text(event: &A2AStreamEvent) -> String {
    match event {
        A2AStreamEvent::A2AResult(event) => event.result.last_message().text(),
        other => panic!("not a result: {other:?}"),
    }
}

async fn invoke_text(events: Vec<JsonValue>) -> String {
    let remote = Remote::streaming(events).await;
    remote.agent().invoke("Hello").await.unwrap().last_message().text()
}

#[test]
fn defaults_id_to_the_url_when_not_provided() {
    assert_eq!(A2AAgent::new("http://localhost:9000").id(), "http://localhost:9000");
}

#[test]
fn uses_provided_id_from_config() {
    let agent = A2AAgent::new(
        A2AAgentConfig::builder()
            .url("http://localhost:9000")
            .id("custom-id")
            .build(),
    );
    assert_eq!(agent.id(), "custom-id");
}

#[test]
fn uses_provided_name_and_description_from_config() {
    let agent = A2AAgent::new(
        A2AAgentConfig::builder()
            .url("http://localhost:9000")
            .name("My Agent")
            .description("Does things")
            .build(),
    );
    assert_eq!(agent.name(), Some("My Agent"));
    assert_eq!(agent.description(), Some("Does things"));
}

#[test]
fn has_undefined_name_and_description_when_not_provided_in_config() {
    let agent = A2AAgent::new("http://localhost:9000");
    assert_eq!(agent.name(), None);
    assert_eq!(agent.description(), None);
}

#[tokio::test]
async fn populates_name_and_description_from_agent_card_on_first_connection() {
    let remote = Remote::streaming(vec![task_response()]).await;
    let agent = remote.agent();
    assert_eq!(agent.name(), None);
    agent.invoke("Hello").await.unwrap();
    assert_eq!(agent.name(), Some("Remote Agent"));
    assert_eq!(agent.description(), Some("A remote agent for testing"));
}

#[tokio::test]
async fn does_not_overwrite_config_provided_name_and_description_with_agent_card_values() {
    let remote = Remote::streaming(vec![task_response()]).await;
    let agent = A2AAgent::new(
        A2AAgentConfig::builder()
            .url(remote.server.url.as_str())
            .name("Custom Name")
            .description("Custom description")
            .build(),
    );
    agent.invoke("Hello").await.unwrap();
    assert_eq!(agent.name(), Some("Custom Name"));
    assert_eq!(agent.description(), Some("Custom description"));
}

#[tokio::test]
async fn returns_agent_result_with_response_text() {
    let remote = Remote::streaming(vec![task_response()]).await;
    let result = remote.agent().invoke("Hello").await.unwrap();
    assert_eq!(result.stop_reason(), StopReason::EndTurn);
    assert_eq!(result.last_message().role, Role::Assistant);
    assert_eq!(
        result.last_message().content,
        vec![ContentBlock::text("Agent response")]
    );
}

#[tokio::test]
async fn sends_correct_parts_for_each_input() {
    let cases: Vec<(InvokeArgs, &str)> = vec![
        ("Hello from string".into(), "Hello from string"),
        (
            vec![ContentBlock::text("Hello from blocks")].into(),
            "Hello from blocks",
        ),
        (
            vec![ContentBlock::from_data(json!({"text": "Hello from data"})).unwrap()].into(),
            "Hello from data",
        ),
        (
            vec![ContentBlock::text("Line 1"), ContentBlock::text("Line 2")].into(),
            "Line 1\nLine 2",
        ),
        (
            vec![
                Message::user("First"),
                Message::new(Role::Assistant, vec![ContentBlock::text("Response")]),
                Message::user("Second"),
            ]
            .into(),
            "Second",
        ),
        (
            vec![
                serde_json::from_value::<Message>(json!({"role": "user", "content": [{"text": "From plain data"}]}))
                    .unwrap(),
            ]
            .into(),
            "From plain data",
        ),
        (
            vec![Message::new(Role::Assistant, vec![ContentBlock::text("No user")])].into(),
            "",
        ),
        (Vec::<ContentBlock>::new().into(), ""),
        (Vec::<InterruptResponseContent>::new().into(), ""),
    ];
    for (args, expected) in cases {
        let remote = Remote::streaming(vec![task_response()]).await;
        remote.agent().invoke(args).await.unwrap();
        let request = &remote.rpc_requests()[0];
        assert_eq!(request["method"], "SendStreamingMessage");
        assert_eq!(request["params"]["message"]["parts"], json!([{"text": expected}]));
        assert_eq!(request["params"]["message"]["role"], "ROLE_USER");
    }
}

#[tokio::test]
async fn auto_connects_on_first_invoke() {
    let remote = Remote::streaming(vec![task_response()]).await;
    let agent = remote.agent();
    agent.invoke("Hello").await.unwrap();
    agent.invoke("Again").await.unwrap();
    assert_eq!(remote.card_fetches(), 1);
}

#[tokio::test]
async fn sends_the_configured_headers_with_every_request() {
    let remote = Remote::streaming(vec![task_response()]).await;
    let agent = A2AAgent::new(
        A2AAgentConfig::builder()
            .url(remote.server.url.as_str())
            .headers([("Authorization".to_owned(), "Bearer t".to_owned())].into())
            .build(),
    );
    agent.invoke("Hello").await.unwrap();
    let requests = remote.server.requests();
    assert_eq!(requests.len(), 2);
    assert!(
        requests
            .iter()
            .all(|request| request.header("authorization") == Some("Bearer t"))
    );
}

#[tokio::test]
async fn yields_a2a_stream_update_event_for_each_a2a_event_and_a2a_result_event_at_the_end() {
    let remote = Remote::streaming(vec![task_response()]).await;
    let events = collect(&remote.agent(), "Hello").await;
    assert_eq!(events.len(), 2);
    let A2AStreamEvent::A2AStreamUpdate(update) = &events[0] else {
        panic!("{events:?}")
    };
    assert_eq!(serde_json::to_value(&update.event).unwrap(), task_response());
    let A2AStreamEvent::A2AResult(result) = &events[1] else {
        panic!("{events:?}")
    };
    assert_eq!(result.result.stop_reason(), StopReason::EndTurn);
}

#[tokio::test]
async fn yields_multiple_a2a_stream_update_events_for_streamed_artifact_chunks() {
    let remote = Remote::streaming(vec![
        artifact_update("art-1", "Hello ", false, false),
        artifact_update("art-1", "World", true, true),
        status_update("TASK_STATE_COMPLETED", Some(agent_message_body("Final answer"))),
    ])
    .await;
    let events = collect(&remote.agent(), "Hello").await;
    let types: Vec<_> = events.iter().map(A2AStreamEvent::event_type).collect();
    assert_eq!(
        types,
        [
            "a2aStreamUpdateEvent",
            "a2aStreamUpdateEvent",
            "a2aStreamUpdateEvent",
            "a2aResultEvent"
        ]
    );
    assert_eq!(result_text(&events[3]), "Final answer");
}

#[tokio::test]
async fn yields_a2a_stream_update_event_for_message_response() {
    let remote = Remote::streaming(vec![agent_message("Direct response")]).await;
    let events = collect(&remote.agent(), "Hello").await;
    assert_eq!(events.len(), 2);
    let A2AStreamEvent::A2AStreamUpdate(update) = &events[0] else {
        panic!("{events:?}")
    };
    assert!(matches!(update.event, A2AEventData::Message(_)));
    assert_eq!(result_text(&events[1]), "Direct response");
}

#[tokio::test]
async fn builds_result_from_status_update_with_completed_state() {
    let remote = Remote::streaming(vec![status_update(
        "TASK_STATE_COMPLETED",
        Some(agent_message_body("Status text")),
    )])
    .await;
    let events = collect(&remote.agent(), "Hello").await;
    assert_eq!(result_text(&events[1]), "Status text");
}

#[tokio::test]
async fn returns_empty_text_when_no_events_are_received() {
    let remote = Remote::streaming(Vec::new()).await;
    let events = collect(&remote.agent(), "Hello").await;
    assert_eq!(events.len(), 1);
    let A2AStreamEvent::A2AResult(result) = &events[0] else {
        panic!("{events:?}")
    };
    assert_eq!(
        result.result.last_message().content,
        vec![ContentBlock::Text(TextBlock::new(""))]
    );
}

#[tokio::test]
async fn extracts_text_from_task_response() {
    assert_eq!(invoke_text(vec![task_response()]).await, "Agent response");
}

#[tokio::test]
async fn extracts_text_from_message_response() {
    assert_eq!(
        invoke_text(vec![agent_message("Direct response")]).await,
        "Direct response"
    );
}

#[tokio::test]
async fn joins_multiple_text_parts_from_task_artifacts() {
    let task = task(json!({"status": {"state": "TASK_STATE_COMPLETED"},
        "artifacts": [{"artifactId": "art-1", "parts": [{"text": "Part 1"}, {"text": "Part 2"}]}]}));
    assert_eq!(invoke_text(vec![task]).await, "Part 1\nPart 2");
}

#[tokio::test]
async fn joins_text_from_multiple_task_artifacts() {
    let task = task(json!({"status": {"state": "TASK_STATE_COMPLETED"},
    "artifacts": [
        {"artifactId": "art-1", "parts": [{"text": "First"}]},
        {"artifactId": "art-2", "parts": [{"text": "Second"}]}
    ]}));
    assert_eq!(invoke_text(vec![task]).await, "First\nSecond");
}

#[tokio::test]
async fn falls_back_to_task_status_message_when_no_artifacts() {
    let task = task(json!({"status": {"state": "TASK_STATE_COMPLETED", "message": agent_message_body("Status text")}}));
    assert_eq!(invoke_text(vec![task]).await, "Status text");
}

#[tokio::test]
async fn keeps_the_status_message_of_a_task_that_stopped_for_input_after_its_artifacts() {
    let task = task(json!({"status": {"state": "TASK_STATE_INPUT_REQUIRED",
            "message": agent_message_body("Agent requires input: approve")},
        "artifacts": [{"artifactId": "art-1", "parts": [{"text": "Draft"}]}]}));
    assert_eq!(invoke_text(vec![task]).await, "Draft\nAgent requires input: approve");
}

#[tokio::test]
async fn returns_empty_text_for_task_with_no_text_content() {
    let task = task(json!({"status": {"state": "TASK_STATE_COMPLETED"}}));
    assert_eq!(invoke_text(vec![task]).await, "");
}

#[tokio::test]
async fn extracts_text_from_message_parts_ignoring_non_text_parts() {
    let message = json!({"message": {"messageId": "msg-1", "role": "ROLE_AGENT", "parts": [
        {"text": "Hello"},
        {"url": "file://test.txt"},
        {"text": "World"}
    ]}});
    assert_eq!(invoke_text(vec![message]).await, "Hello\nWorld");
}

#[tokio::test]
async fn accumulates_streamed_artifact_text_when_no_complete_event_has_text() {
    let remote = Remote::streaming(vec![
        artifact_update("a", "Hel", false, false),
        artifact_update("a", "lo", true, false),
        artifact_update("a", "", true, true),
        status_update("TASK_STATE_COMPLETED", None),
    ])
    .await;
    assert_eq!(
        remote.agent().invoke("Hi").await.unwrap().last_message().text(),
        "Hello"
    );
}

#[tokio::test]
async fn sends_message_send_when_the_card_does_not_advertise_streaming() {
    let mut card = streaming_card();
    card["capabilities"] = json!({});
    let remote = Remote::start(card, vec![task_response()]).await;
    let events = collect(&remote.agent(), "Hello").await;
    assert_eq!(events.len(), 2);
    assert_eq!(result_text(&events[1]), "Agent response");
    let requests = remote.rpc_requests();
    assert_eq!(requests[0]["method"], "SendMessage");
}

#[tokio::test]
async fn fails_when_the_card_offers_no_a2a_1_0_interface() {
    let card = json!({"name": "x", "version": "1", "capabilities": {},
        "supportedInterfaces": [{"url": "http://x/", "protocolBinding": "GRPC", "protocolVersion": "1.0"}]});
    let server = TestServer::start(move |_| Reply::ok("application/json", card.to_string())).await;
    let error = A2AAgent::new(server.url.as_str()).invoke("Hi").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "no compatible transport found for agent card interfaces"
    );
}

#[tokio::test]
async fn fails_on_an_a2a_0_3_agent_card() {
    let card = json!({"name": "x", "url": "http://x/", "protocolVersion": "0.3.0", "capabilities": {}});
    let server = TestServer::start(move |_| Reply::ok("application/json", card.to_string())).await;
    let error = A2AAgent::new(server.url.as_str()).invoke("Hi").await.unwrap_err();
    assert!(
        error.to_string().starts_with("Failed to parse Agent Card from "),
        "{error}"
    );
}

#[tokio::test]
async fn returns_a_json_rpc_error_streamed_by_the_server() {
    let base = Arc::new(OnceLock::<String>::new());
    let url = base.clone();
    let server = TestServer::start(move |request| {
        if request.method == "GET" {
            let base = url.get().cloned().unwrap_or_default();
            let card = json!({"name": "x", "version": "1", "capabilities": {"streaming": true},
                "supportedInterfaces": [{"url": format!("{base}/"), "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}]});
            return Reply::ok("application/json", card.to_string());
        }
        let body: JsonValue = serde_json::from_slice(&request.body).unwrap();
        Reply::ok(
            "application/json",
            json!({"jsonrpc": "2.0", "id": body["id"], "error": {"code": -32602, "message": "bad params"}}).to_string(),
        )
    })
    .await;
    let _ = base.set(server.url.clone());
    let error = A2AAgent::new(server.url.as_str()).invoke("Hi").await.unwrap_err();
    let Error::A2A(error) = error else { panic!("{error:?}") };
    assert_eq!((error.code, error.message.as_str()), (-32602, "bad params"));
}
