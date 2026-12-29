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

// Rust-only: header values can be credentials, so no Debug surface prints them.

/// Header values with unique sentinels, including Unicode and control-like characters.
const DEBUG_SECRETS: [(&str, &str); 4] = [
    ("Authorization", "Bearer debug-sentinel-authz-6758"),
    ("x-api-key", "debug-sentinel-apikey-6758"),
    ("x-unicode", "debug-sentinel-unicode-6758-\u{202e}\u{1F511}\u{00e9}"),
    ("x-control", "debug-sentinel-control-6758\r\n\t\u{0}\u{7f}"),
];

fn secret_config() -> A2AAgentConfig {
    A2AAgentConfig::builder()
        .url("http://127.0.0.1:9000")
        .agent_card_path("card.json")
        .id("remote-id")
        .name("remote-name")
        .description("remote-description")
        .headers(
            DEBUG_SECRETS
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
                .collect(),
        )
        .build()
}

/// Fails when `printed` holds any header value, raw, escaped or by its ASCII sentinel.
fn assert_no_header_value(printed: &str) {
    for (_, value) in DEBUG_SECRETS {
        let escaped = format!("{value:?}");
        let sentinel = value.split(['\r', '\u{202e}']).next().unwrap();
        assert!(!printed.contains(value), "{printed}");
        assert!(!printed.contains(escaped.trim_matches('"')), "{printed}");
        assert!(!printed.contains(sentinel), "{printed}");
    }
    assert!(!printed.contains("debug-sentinel"), "{printed}");
}

#[test]
fn config_debug_counts_the_headers_without_their_values() {
    let config = secret_config();
    for printed in [format!("{config:?}"), format!("{config:#?}")] {
        assert_no_header_value(&printed);
        for visible in [
            "http://127.0.0.1:9000",
            "card.json",
            "remote-id",
            "remote-name",
            "remote-description",
        ] {
            assert!(printed.contains(visible), "{printed}");
        }
        let compact: String = printed.split_whitespace().collect();
        assert!(compact.contains("headers:Some(4"), "{printed}");
    }
}

#[test]
fn config_debug_shows_absent_and_empty_headers() {
    let none = A2AAgentConfig::from("http://127.0.0.1:9000");
    assert!(format!("{none:?}").contains("headers: None"), "{none:?}");
    let empty = A2AAgentConfig::builder()
        .url("http://127.0.0.1:9000")
        .headers(BTreeMap::new())
        .build();
    assert!(format!("{empty:?}").contains("headers: Some(0)"), "{empty:?}");
}

#[test]
fn nested_debug_does_not_print_header_values() {
    let config = secret_config();
    let options = crate::vended_tools::a2a_client::MakeA2AClientOptions::builder()
        .allowed_endpoints([config.clone(), A2AAgentConfig::from("http://127.0.0.1:9001")])
        .build();
    let agent = A2AAgent::new(config.clone());
    let wrapped = (Some(Arc::new(config.clone())), vec![config]);
    for printed in [
        format!("{options:?}"),
        format!("{options:#?}"),
        format!("{agent:?}"),
        format!("{agent:#?}"),
        format!("{wrapped:?}"),
        format!("{wrapped:#?}"),
    ] {
        assert_no_header_value(&printed);
        assert!(printed.contains("http://127.0.0.1:9000"), "{printed}");
    }
    assert!(format!("{options:?}").contains("headers: Some(4)"), "{options:?}");
}

#[test]
fn redacted_debug_keeps_clone_and_equality() {
    let config = secret_config();
    let copy = config.clone();
    assert_eq!(copy, config);
    assert_eq!(
        copy.headers.as_ref().unwrap()["x-api-key"],
        "debug-sentinel-apikey-6758"
    );
    let mut other = config.clone();
    other
        .headers
        .as_mut()
        .unwrap()
        .insert("x-api-key".to_owned(), "changed".to_owned());
    assert_ne!(other, config);
    assert_eq!(format!("{other:?}"), format!("{config:?}"));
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

// Rust-only: the configured headers stay on the agent card's origin, and the body of a non-A2A
// HTTP error stays out of the result.

const SENTINEL_KEY: &str = "sentinel-api-key-6758";
const SENTINEL_BEARER: &str = "Bearer sentinel-bearer-6758";
const BODY_SENTINEL: &str = "body-sentinel-6758";

fn sentinel_agent(url: &str) -> A2AAgent {
    A2AAgent::new(
        A2AAgentConfig::builder()
            .url(url)
            .headers(
                [
                    ("x-api-key".to_owned(), SENTINEL_KEY.to_owned()),
                    ("authorization".to_owned(), SENTINEL_BEARER.to_owned()),
                ]
                .into(),
            )
            .build(),
    )
}

/// A JSON-RPC 1.0 interface at `url`.
fn interface(url: &str) -> JsonValue {
    json!({"url": url, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"})
}

fn card_with(interfaces: &[JsonValue]) -> JsonValue {
    json!({"name": "x", "description": "", "version": "1", "capabilities": {},
        "supportedInterfaces": interfaces})
}

/// A completed `SendMessage` answer.
fn rpc_reply(request: &crate::vended_tools::test_support::RecordedRequest) -> Reply {
    let body: JsonValue = serde_json::from_slice(&request.body).unwrap();
    Reply::ok(
        "application/json",
        json!({"jsonrpc": "2.0", "id": body["id"], "result": task_response()}).to_string(),
    )
}

/// A server whose handler gets its own base URL (no trailing `/`).
async fn server(
    handler: impl Fn(&str, &crate::vended_tools::test_support::RecordedRequest) -> Reply + Send + Sync + 'static,
) -> TestServer {
    let base = Arc::new(OnceLock::<String>::new());
    let url = base.clone();
    let server = TestServer::start(move |request| handler(url.get().map_or("", String::as_str), request)).await;
    let _ = base.set(server.url.clone());
    server
}

/// A server that answers every request, so any request it records reached it.
async fn bystander() -> TestServer {
    server(|base, request| {
        if request.method == "GET" {
            return Reply::ok(
                "application/json",
                card_with(&[interface(&format!("{base}/"))]).to_string(),
            );
        }
        rpc_reply(request)
    })
    .await
}

fn redirect(status: &'static str, location: String) -> Reply {
    Reply::Respond {
        status,
        headers: vec![("location", location)],
        body: Vec::new(),
    }
}

fn port(url: &str) -> u16 {
    reqwest::Url::parse(url).unwrap().port().unwrap()
}

const REDIRECTS: [&str; 5] = [
    "301 Moved Permanently",
    "302 Found",
    "303 See Other",
    "307 Temporary Redirect",
    "308 Permanent Redirect",
];

#[test]
fn compares_origins_by_scheme_normalized_host_and_effective_port() {
    let same = |a: &str, b: &str| same_origin(&reqwest::Url::parse(a).unwrap(), &reqwest::Url::parse(b).unwrap());
    assert!(same(
        "http://Agent.Example.com:80/a2a",
        "http://agent.example.com/.well-known/x"
    ));
    assert!(same("https://agent.example.com:443/", "https://agent.example.com/"));
    assert!(same("http://[0:0:0:0:0:0:0:1]:9000/", "http://[::1]:9000/"));
    assert!(same("http://2130706433:9000/", "http://127.0.0.1:9000/"));
    assert!(same("http://user:pass@127.0.0.1:9000/", "http://127.0.0.1:9000/"));
    assert!(!same("https://agent.example.com/", "http://agent.example.com/"));
    assert!(!same("http://agent.example.com/", "https://agent.example.com/"));
    assert!(!same("http://agent.example.com:8080/", "http://agent.example.com/"));
    assert!(!same("https://agent.example.com:80/", "http://agent.example.com:80/"));
    assert!(!same("http://localhost:9000/", "http://127.0.0.1:9000/"));
    assert!(!same("http://[::1]:9000/", "http://127.0.0.1:9000/"));
    assert!(!same(
        "http://agent.example.com.evil.test/",
        "http://agent.example.com/"
    ));
    assert!(!same(
        "http://agent.example.com@evil.test/",
        "http://agent.example.com/"
    ));
    assert!(!same("ws://agent.example.com/", "ws://agent.example.com/"));
}

#[tokio::test]
async fn sends_no_header_to_an_interface_on_another_origin() {
    let other = bystander().await;
    let other_url = format!("{}/", other.url);
    let card = server(move |_, _| Reply::ok("application/json", card_with(&[interface(&other_url)]).to_string())).await;
    let error = sentinel_agent(&card.url).invoke("Hi").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        format!(
            "Agent Card from {}/.well-known/agent-card.json lists no interface on {}; interfaces on another origin are not used",
            card.url, card.url
        )
    );
    assert!(other.requests().is_empty(), "{:?}", other.requests());
}

#[tokio::test]
async fn uses_a_same_origin_interface_at_another_path() {
    let card = server(|base, request| {
        if request.method == "GET" {
            return Reply::ok(
                "application/json",
                card_with(&[interface(&format!("{base}/agents/alt/rpc"))]).to_string(),
            );
        }
        rpc_reply(request)
    })
    .await;
    let result = sentinel_agent(&card.url).invoke("Hi").await.unwrap();
    assert_eq!(result.last_message().text(), "Agent response");
    let requests = card.requests();
    let post = requests.iter().find(|request| request.method == "POST").unwrap();
    assert_eq!(post.path, "/agents/alt/rpc");
    assert_eq!(post.header("x-api-key"), Some(SENTINEL_KEY));
    assert_eq!(post.header("authorization"), Some(SENTINEL_BEARER));
}

#[tokio::test]
async fn skips_unsafe_and_malformed_interfaces_for_a_safe_one() {
    let other = bystander().await;
    let other_url = format!("{}/", other.url);
    let card = server(move |base, request| {
        if request.method == "GET" {
            let host = base.trim_start_matches("http://");
            let interfaces = vec![
                interface(&other_url),
                interface("not a url"),
                interface("/relative/rpc"),
                interface(&format!("ftp://{host}/")),
                interface(&format!("http://card-user:card-pass@{host}/userinfo")),
                interface(&format!("{base}/rpc")),
            ];
            return Reply::ok("application/json", card_with(&interfaces).to_string());
        }
        rpc_reply(request)
    })
    .await;
    let agent = sentinel_agent(&card.url);
    agent.invoke("Hi").await.unwrap();
    assert!(other.requests().is_empty(), "{:?}", other.requests());
    let posts: Vec<_> = card
        .requests()
        .into_iter()
        .filter(|request| request.method == "POST")
        .collect();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].path, "/rpc");
    assert_eq!(posts[0].header("authorization"), Some(SENTINEL_BEARER));
    // The caller still sees the card as served.
    assert_eq!(agent.get_agent_card().await.unwrap().supported_interfaces.len(), 6);
}

#[tokio::test]
async fn treats_localhost_and_ipv6_loopback_as_other_origins() {
    let card = server(|base, request| {
        if request.method == "GET" {
            let port = port(base);
            let interfaces = vec![
                interface(&format!("http://localhost:{port}/")),
                interface(&format!("http://[::1]:{port}/")),
            ];
            return Reply::ok("application/json", card_with(&interfaces).to_string());
        }
        rpc_reply(request)
    })
    .await;
    let error = sentinel_agent(&card.url).invoke("Hi").await.unwrap_err();
    assert!(error.to_string().contains("lists no interface on"), "{error}");
    assert!(card.requests().iter().all(|request| request.method == "GET"));
}

#[tokio::test]
async fn refuses_a_cross_origin_redirect_of_the_card() {
    for status in REDIRECTS {
        let other = bystander().await;
        let target = format!("{}/.well-known/agent-card.json", other.url);
        let card = server(move |_, _| redirect(status, target.clone())).await;
        let error = sentinel_agent(&card.url).invoke("Hi").await.unwrap_err();
        assert_eq!(
            error.to_string(),
            format!(
                "Failed to fetch Agent Card from {0}/.well-known/agent-card.json: error following redirect: redirect to another origin refused",
                card.url
            ),
            "{status}"
        );
        assert!(other.requests().is_empty(), "{status}: {:?}", other.requests());
    }
}

#[tokio::test]
async fn refuses_a_cross_origin_redirect_of_a_request() {
    for status in REDIRECTS {
        let other = bystander().await;
        let target = format!("{}/", other.url);
        let card = server(move |base, request| {
            if request.method == "GET" {
                return Reply::ok(
                    "application/json",
                    card_with(&[interface(&format!("{base}/"))]).to_string(),
                );
            }
            redirect(status, target.clone())
        })
        .await;
        let error = sentinel_agent(&card.url).invoke("Hi").await.unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("HTTP request failed: error following redirect for url ({}/)", card.url),
            "{status}"
        );
        assert!(other.requests().is_empty(), "{status}: {:?}", other.requests());
    }
}

#[tokio::test]
async fn refuses_a_redirect_from_http_to_https_on_the_same_host() {
    let card = server(|base, request| {
        if request.method == "GET" {
            return Reply::ok(
                "application/json",
                card_with(&[interface(&format!("{base}/"))]).to_string(),
            );
        }
        redirect("308 Permanent Redirect", format!("https://127.0.0.1:{}/", port(base)))
    })
    .await;
    let error = sentinel_agent(&card.url).invoke("Hi").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("HTTP request failed: error following redirect for url ({}/)", card.url)
    );
    assert_eq!(
        card.requests()
            .iter()
            .filter(|request| request.method == "POST")
            .count(),
        1
    );
}

#[tokio::test]
async fn follows_same_origin_redirects_with_the_headers() {
    let card = server(|base, request| match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/.well-known/agent-card.json") => redirect("302 Found", "/moved-card.json".to_owned()),
        ("GET", _) => Reply::ok(
            "application/json",
            card_with(&[interface(&format!("{base}/"))]).to_string(),
        ),
        (_, "/") => redirect("307 Temporary Redirect", format!("{base}/moved")),
        _ => rpc_reply(request),
    })
    .await;
    let result = sentinel_agent(&card.url).invoke("Hi").await.unwrap();
    assert_eq!(result.last_message().text(), "Agent response");
    let paths: Vec<_> = card
        .requests()
        .iter()
        .map(|request| format!("{} {}", request.method, request.path))
        .collect();
    assert_eq!(
        paths,
        [
            "GET /.well-known/agent-card.json",
            "GET /moved-card.json",
            "POST /",
            "POST /moved"
        ]
    );
    assert!(
        card.requests()
            .iter()
            .all(|request| request.header("x-api-key") == Some(SENTINEL_KEY))
    );
}

#[tokio::test]
async fn stops_a_redirect_loop() {
    let card = server(|base, request| {
        if request.method == "GET" {
            return Reply::ok(
                "application/json",
                card_with(&[interface(&format!("{base}/"))]).to_string(),
            );
        }
        redirect("307 Temporary Redirect", "/".to_owned())
    })
    .await;
    let error = sentinel_agent(&card.url).invoke("Hi").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("HTTP request failed: error following redirect for url ({}/)", card.url)
    );
    assert_eq!(
        card.requests()
            .iter()
            .filter(|request| request.method == "POST")
            .count(),
        11
    );
}

/// A server whose card lists one interface with `binding` and `streaming`, answering every other
/// request with a 403 whose plain-text body carries [`BODY_SENTINEL`].
async fn forbidding(binding: &'static str, streaming: bool) -> TestServer {
    server(move |base, request| {
        if request.method == "GET" {
            let mut card =
                card_with(&[json!({"url": format!("{base}/"), "protocolBinding": binding, "protocolVersion": "1.0"})]);
            card["capabilities"] = json!({"streaming": streaming});
            return Reply::ok("application/json", card.to_string());
        }
        Reply::status(
            "403 Forbidden",
            "text/plain",
            format!("INTERNAL-ONLY-BODY {BODY_SENTINEL}"),
        )
    })
    .await
}

#[tokio::test]
async fn withholds_the_body_of_a_non_a2a_http_error() {
    for (binding, streaming) in [
        ("JSONRPC", false),
        ("JSONRPC", true),
        ("HTTP+JSON", false),
        ("HTTP+JSON", true),
    ] {
        let remote = forbidding(binding, streaming).await;
        let (logs, guard) = crate::test_support::record_logs();
        let error = sentinel_agent(&remote.url).invoke("Hi").await.unwrap_err();
        drop(guard);
        assert_eq!(
            error.to_string(),
            "HTTP 403 Forbidden (response body withheld)",
            "{binding} streaming={streaming}"
        );
        // a2a-rs's own opt-in wire log (`a2a_client::wire` at DEBUG) records raw bodies.
        let leaked: Vec<_> = logs
            .text()
            .lines()
            .filter(|line| line.contains(BODY_SENTINEL) && !line.contains("A2A wire"))
            .map(str::to_owned)
            .collect();
        assert!(leaked.is_empty(), "{leaked:?}");
    }
}

#[test]
fn keeps_protocol_errors_and_other_messages() {
    for message in [
        "HTTP request failed: error sending request",
        "bad params",
        "HTTP 403 Forbidden",
    ] {
        let error = without_response_body(super::super::A2AError::internal(message));
        assert_eq!(error.message, message);
    }
    let error = without_response_body(super::super::A2AError::invalid_params("HTTP 400 Bad Request: body"));
    assert_eq!(error.message, "HTTP 400 Bad Request: body");
}

// Rust-only: an A2A 0.3 card fails with the protocol it speaks, and any other body that is not an
// A2A 1.0 card fails with a fixed reason, neither showing the body nor a credential of the URL.

/// The A2A 0.3 card `a2a-sdk` 0.3 serves for a Python `A2AServer`, carrying [`BODY_SENTINEL`].
fn python_0_3_card(url: &str) -> JsonValue {
    json!({"name": BODY_SENTINEL, "description": BODY_SENTINEL, "url": url, "version": "0.0.1",
        "protocolVersion": "0.3.0", "preferredTransport": "JSONRPC",
        "capabilities": {"streaming": true}, "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [{"id": BODY_SENTINEL, "name": BODY_SENTINEL, "description": BODY_SENTINEL, "tags": [BODY_SENTINEL]}]})
}

/// The A2A 0.3 card `@a2a-js/sdk` 0.3 serves, with its `additionalInterfaces`.
fn typescript_0_3_card(url: &str) -> JsonValue {
    let mut card = python_0_3_card(url);
    card["capabilities"] = json!({"streaming": true, "pushNotifications": false});
    card["additionalInterfaces"] = json!([{"url": url, "transport": "JSONRPC"}]);
    card
}

/// The 0.3 compatibility card a TypeScript `A2AServer` serves on `@a2a-js/sdk` 0.3: the 1.x shape
/// listing only its 0.3 interface, with the 0.3 top-level fields. It also parses as a 1.0 card.
fn typescript_compat_0_3_card(url: &str) -> JsonValue {
    let mut card = python_0_3_card(url);
    card["supportedInterfaces"] =
        json!([{"url": url, "protocolBinding": "JSONRPC", "tenant": "", "protocolVersion": "0.3"}]);
    card
}

fn a2a_0_3_error(base: &str) -> String {
    format!(
        "Agent Card from {base}/.well-known/agent-card.json is an A2A 0.3 card, and Rust A2A requires A2A 1.0: the remote agent must serve an A2A 1.0 Agent Card (with supportedInterfaces)"
    )
}

fn invalid_card_error(base: &str, reason: &str) -> String {
    format!(
        "Failed to parse Agent Card from {base}/.well-known/agent-card.json: not a valid A2A 1.0 Agent Card ({reason}); Rust A2A requires A2A 1.0"
    )
}

/// Serves `reply` for the card and answers any other request, so a request that should not happen
/// is recorded.
async fn card_server(reply: impl Fn(&str) -> Reply + Send + Sync + 'static) -> TestServer {
    server(move |base, request| {
        if request.method == "GET" {
            reply(base)
        } else {
            rpc_reply(request)
        }
    })
    .await
}

/// Connects to `remote` with the sentinel headers and returns the error, asserting that no body
/// or header sentinel reaches the error or the logs and that only the card was requested.
async fn card_error(remote: &TestServer) -> String {
    let (logs, guard) = crate::test_support::record_logs();
    let error = sentinel_agent(&remote.url).invoke("Hi").await.unwrap_err().to_string();
    drop(guard);
    for sentinel in [BODY_SENTINEL, SENTINEL_KEY, SENTINEL_BEARER] {
        assert!(!error.contains(sentinel), "{error}");
        assert!(!logs.text().contains(sentinel), "{}", logs.text());
    }
    let methods: Vec<_> = remote.requests().iter().map(|request| request.method.clone()).collect();
    assert_eq!(methods, ["GET"], "{error}");
    error
}

#[tokio::test]
async fn fails_on_a2a_0_3_cards_naming_the_required_a2a_1_0() {
    type Shape = fn(&str) -> JsonValue;
    let shapes: [(&str, Shape); 9] = [
        ("python", python_0_3_card),
        ("typescript", typescript_0_3_card),
        ("typescript compat", typescript_compat_0_3_card),
        ("version 0.3", |url| {
            let mut card = python_0_3_card(url);
            card["protocolVersion"] = json!("0.3");
            card
        }),
        ("version 0.3.1", |url| {
            let mut card = typescript_0_3_card(url);
            card["protocolVersion"] = json!("0.3.1");
            card
        }),
        ("no preferredTransport", |url| {
            let mut card = python_0_3_card(url);
            card.as_object_mut().unwrap().remove("preferredTransport");
            card
        }),
        ("empty supportedInterfaces", |url| {
            let mut card = python_0_3_card(url);
            card["supportedInterfaces"] = json!([]);
            card
        }),
        ("0.3.0 interfaces", |url| {
            let mut card = typescript_compat_0_3_card(url);
            card["supportedInterfaces"][0]["protocolVersion"] = json!("0.3.0");
            card
        }),
        ("https url", |_| python_0_3_card("https://agent.example.com/")),
    ];
    for (shape, card) in shapes {
        let remote =
            card_server(move |base| Reply::ok("application/json", card(&format!("{base}/")).to_string())).await;
        assert_eq!(card_error(&remote).await, a2a_0_3_error(&remote.url), "{shape}");
    }
}

#[tokio::test]
async fn fails_on_other_bodies_as_not_an_a2a_1_0_card() {
    const NOT_A_CARD: &str = "the JSON is not an A2A 1.0 Agent Card";
    const NOT_JSON: &str = "the response is not JSON";
    type Body = fn(&str) -> (&'static str, String);
    let cases: Vec<(&str, Body, &str)> = vec![
        (
            "pre-0.3",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["protocolVersion"] = json!("0.2.5");
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "no protocolVersion",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card.as_object_mut().unwrap().remove("protocolVersion");
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "version alone",
            |_| {
                (
                    "application/json",
                    json!({"protocolVersion": "0.3.0", "secret": BODY_SENTINEL}).to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "version 0.30",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["protocolVersion"] = json!("0.30");
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "version 0.3.0-rc",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["protocolVersion"] = json!("0.3.0-rc");
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "version 0.3.",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["protocolVersion"] = json!("0.3.");
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "numeric version",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["protocolVersion"] = json!(0.3);
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "missing modes",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card.as_object_mut().unwrap().remove("defaultInputModes");
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "missing url",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card.as_object_mut().unwrap().remove("url");
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "ftp url",
            |_| {
                (
                    "application/json",
                    python_0_3_card("ftp://agent.example.com/").to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "capabilities not an object",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["capabilities"] = json!(BODY_SENTINEL);
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "bad additionalInterfaces",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = typescript_0_3_card(url);
                        card["additionalInterfaces"] = json!([{"url": url}]);
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "mixed with a malformed 1.0 interface",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["supportedInterfaces"] =
                            json!([{"protocolVersion": "1.0", "protocolBinding": BODY_SENTINEL}]);
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "supportedInterfaces not a list",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["supportedInterfaces"] = json!(BODY_SENTINEL);
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "malformed 1.0 card",
            |url| {
                (
                    "application/json",
                    json!({"name": BODY_SENTINEL, "version": "1", "supportedInterfaces": [interface(url)]}).to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "wrong field type",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = card_with(&[interface(url)]);
                        card["name"] = json!({"x": BODY_SENTINEL});
                        card
                    }
                    .to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "json array",
            |_| ("application/json", json!([BODY_SENTINEL]).to_string()),
            NOT_A_CARD,
        ),
        (
            "json string",
            |_| ("application/json", json!(BODY_SENTINEL).to_string()),
            NOT_A_CARD,
        ),
        (
            "json-rpc error",
            |_| {
                (
                    "application/json",
                    json!({"jsonrpc": "2.0", "error": {"code": -1, "message": BODY_SENTINEL}}).to_string(),
                )
            },
            NOT_A_CARD,
        ),
        (
            "truncated json",
            |url| ("application/json", python_0_3_card(url).to_string()[..80].to_owned()),
            NOT_JSON,
        ),
        (
            "html",
            |_| ("application/json", format!("<html>{BODY_SENTINEL}</html>")),
            NOT_JSON,
        ),
        (
            "html content type",
            |url| ("text/html", card_with(&[interface(url)]).to_string()),
            NOT_JSON,
        ),
        (
            "text 0.3 card",
            |url| ("text/plain", python_0_3_card(url).to_string()),
            NOT_JSON,
        ),
        (
            "oversized",
            |url| {
                (
                    "application/json",
                    {
                        let mut card = python_0_3_card(url);
                        card["description"] = json!(BODY_SENTINEL.repeat(70_000));
                        card
                    }
                    .to_string(),
                )
            },
            "the response is larger than 1 MiB",
        ),
    ];
    for (case, body, reason) in cases {
        let remote = card_server(move |base| {
            let (content_type, body) = body(&format!("{base}/"));
            Reply::ok(content_type, body)
        })
        .await;
        assert_eq!(
            card_error(&remote).await,
            invalid_card_error(&remote.url, reason),
            "{case}"
        );
    }
}

#[tokio::test]
async fn stops_reading_a_chunked_card_at_the_size_cap() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let sent = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let written = sent.clone();
    let task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buffer = [0_u8; 4096];
        let _ = socket.read(&mut buffer).await;
        let head = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n";
        socket.write_all(head.as_bytes()).await.unwrap();
        let chunk = format!("{{\"name\": \"{}\", ", BODY_SENTINEL.repeat(4000));
        // 4 MiB at most, so an uncapped read ends too and the test fails instead of hanging.
        while written.load(std::sync::atomic::Ordering::Relaxed) < 4 * 1024 * 1024 {
            let frame = format!("{:x}\r\n{chunk}\r\n", chunk.len());
            if socket.write_all(frame.as_bytes()).await.is_err() {
                return;
            }
            written.fetch_add(chunk.len(), std::sync::atomic::Ordering::Relaxed);
        }
        let _ = socket.write_all(b"0\r\n\r\n").await;
    });
    let (logs, guard) = crate::test_support::record_logs();
    let error = sentinel_agent(&base).invoke("Hi").await.unwrap_err().to_string();
    drop(guard);
    task.abort();
    assert_eq!(error, invalid_card_error(&base, "the response is larger than 1 MiB"));
    assert!(!logs.text().contains(BODY_SENTINEL));
    assert!(sent.load(std::sync::atomic::Ordering::Relaxed) < 4 * 1024 * 1024);
}

#[tokio::test]
async fn strips_credentials_from_the_card_url_in_errors() {
    const USER: &str = "user-sentinel-6758";
    const PASSWORD: &str = "password-sentinel-6758";
    let with_credentials = |url: &str| url.replacen("http://", &format!("http://{USER}:{PASSWORD}@"), 1);
    let assert_clean = |error: &str| {
        assert!(!error.contains(USER) && !error.contains(PASSWORD), "{error}");
    };
    let a2a_0_3 =
        card_server(|base| Reply::ok("application/json", python_0_3_card(&format!("{base}/")).to_string())).await;
    let error = A2AAgent::new(with_credentials(&a2a_0_3.url))
        .invoke("Hi")
        .await
        .unwrap_err()
        .to_string();
    assert_clean(&error);
    assert_eq!(error, a2a_0_3_error(&a2a_0_3.url));

    let invalid = card_server(|_| Reply::ok("application/json", "{}")).await;
    let error = A2AAgent::new(with_credentials(&invalid.url))
        .invoke("Hi")
        .await
        .unwrap_err()
        .to_string();
    assert_clean(&error);
    assert_eq!(
        error,
        invalid_card_error(&invalid.url, "the JSON is not an A2A 1.0 Agent Card")
    );

    let missing = card_server(|_| Reply::status("404 Not Found", "text/plain", BODY_SENTINEL)).await;
    let error = A2AAgent::new(with_credentials(&missing.url))
        .invoke("Hi")
        .await
        .unwrap_err()
        .to_string();
    assert_clean(&error);
    assert_eq!(
        error,
        format!(
            "Failed to fetch Agent Card from {}/.well-known/agent-card.json: 404",
            missing.url
        )
    );

    let other = bystander().await;
    let target = format!("{}/.well-known/agent-card.json", with_credentials(&other.url));
    let redirecting = server(move |_, _| redirect("302 Found", target.clone())).await;
    let error = A2AAgent::new(with_credentials(&redirecting.url))
        .invoke("Hi")
        .await
        .unwrap_err()
        .to_string();
    assert_clean(&error);
    assert!(
        error.ends_with("error following redirect: redirect to another origin refused"),
        "{error}"
    );
    assert!(other.requests().is_empty());

    let closed = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let closed_url = format!("http://{}", closed.local_addr().unwrap());
    drop(closed);
    let error = A2AAgent::new(with_credentials(&closed_url))
        .invoke("Hi")
        .await
        .unwrap_err()
        .to_string();
    assert_clean(&error);
    assert!(
        error.starts_with(&format!(
            "Failed to fetch Agent Card from {closed_url}/.well-known/agent-card.json: "
        )),
        "{error}"
    );

    let error = A2AAgent::new(format!("http://{USER}:{PASSWORD}@[::1"))
        .invoke("Hi")
        .await
        .unwrap_err()
        .to_string();
    assert_clean(&error);
    assert!(error.starts_with("Invalid agent URL: "), "{error}");
}

#[tokio::test]
async fn connects_to_1_0_cards_with_0_3_fields_or_any_json_content_type() {
    type Card = fn(&str) -> Reply;
    let cards: [(&str, Card); 4] = [
        ("1.0 and 0.3 interfaces with the 0.3 fields", |base| {
            let mut card = python_0_3_card(&format!("{base}/"));
            card["name"] = json!("x");
            card["capabilities"] = json!({});
            card["supportedInterfaces"] = json!([
                interface(&format!("{base}/")),
                {"url": format!("{base}/"), "protocolBinding": "JSONRPC", "protocolVersion": "0.3"},
            ]);
            Reply::ok("application/json", card.to_string())
        }),
        ("charset", |base| {
            Reply::ok(
                "application/json; charset=utf-8",
                card_with(&[interface(&format!("{base}/"))]).to_string(),
            )
        }),
        ("+json", |base| {
            Reply::ok(
                "application/a2a+json",
                card_with(&[interface(&format!("{base}/"))]).to_string(),
            )
        }),
        ("no content type", |base| Reply::Respond {
            status: "200 OK",
            headers: Vec::new(),
            body: card_with(&[interface(&format!("{base}/"))]).to_string().into_bytes(),
        }),
    ];
    for (case, card) in cards {
        let remote = card_server(card).await;
        let result = A2AAgent::new(remote.url.as_str()).invoke("Hi").await.unwrap();
        assert_eq!(result.to_string(), "Agent response", "{case}");
        assert_eq!(remote.requests().len(), 2, "{case}");
    }
}

#[test]
fn detects_a2a_0_3_only_from_the_whole_card_shape() {
    let url = "http://127.0.0.1:9/";
    assert!(is_a2a_0_3_card(&python_0_3_card(url)));
    assert!(is_a2a_0_3_card(&typescript_0_3_card(url)));
    assert!(is_a2a_0_3_card(&typescript_compat_0_3_card(url)));
    for key in [
        "protocolVersion",
        "url",
        "name",
        "description",
        "version",
        "capabilities",
        "defaultInputModes",
        "defaultOutputModes",
        "skills",
    ] {
        let mut card = python_0_3_card(url);
        card.as_object_mut().unwrap().remove(key);
        assert!(!is_a2a_0_3_card(&card), "without {key}");
    }
    for (key, value) in [
        ("preferredTransport", json!(1)),
        ("defaultOutputModes", json!([1])),
        ("skills", json!({})),
        ("additionalInterfaces", json!({})),
        ("supportedInterfaces", json!([interface(url)])),
        (
            "supportedInterfaces",
            json!([{"protocolVersion": "1.0"}, {"protocolVersion": "0.3"}]),
        ),
        ("supportedInterfaces", json!([{}])),
    ] {
        let mut card = python_0_3_card(url);
        card[key] = value.clone();
        assert!(!is_a2a_0_3_card(&card), "{key}: {value}");
    }
    assert!(!is_a2a_0_3_card(&json!([python_0_3_card(url)])));
}

#[test]
fn displays_urls_without_credentials_and_other_ids_unchanged() {
    for (value, shown) in [
        ("http://user@127.0.0.1:1", "http://127.0.0.1:1/"),
        ("http://user:pass@127.0.0.1:1/a2a?x=1", "http://127.0.0.1:1/a2a?x=1"),
        ("https://us%40er:p%3Ass@agent.example.com", "https://agent.example.com/"),
        ("http://user:pass@[::1]:8080/", "http://[::1]:8080/"),
        ("http://user:pass@[::1", "http://[::1"),
        ("http://a@b@[::1/path@x", "http://[::1/path@x"),
        ("http://127.0.0.1:1", "http://127.0.0.1:1"),
        ("HTTP://Agent.Example.com", "HTTP://Agent.Example.com"),
        ("Billing Agent: v2", "Billing Agent: v2"),
        ("agent@example", "agent@example"),
        ("mailto:user@example.com", "mailto:user@example.com"),
    ] {
        assert_eq!(display_url(value), shown, "{value}");
    }
    let config = A2AAgentConfig::builder()
        .url("http://user:pass@127.0.0.1:1")
        .id("http://id-user:id-pass@127.0.0.1:1")
        .build();
    let printed = [format!("{config:?}"), format!("{:?}", A2AAgent::new(config.clone()))];
    for printed in printed {
        assert!(!printed.contains("pass") && !printed.contains("user"), "{printed}");
    }
    assert_eq!(A2AAgent::new(config).id(), "http://id-user:id-pass@127.0.0.1:1");
}
