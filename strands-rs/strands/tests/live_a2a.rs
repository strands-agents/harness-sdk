//! Live A2A tests: an [`A2AServer`] serving a Bedrock-backed agent on localhost HTTP, called by
//! [`A2AAgent`] (invoked, streamed and with a raw A2A 1.0 `SendMessage`) and through the
//! `a2a_client` tool by a Bedrock orchestrator. Ignored by default; they use the default AWS
//! credential chain and skip when no credentials resolve:
//!
//! ```text
//! cargo test -p strands --features a2a,bedrock --test live_a2a -- --ignored
//! ```

#![cfg(all(feature = "a2a", feature = "bedrock"))]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::print_stdout,
    reason = "live tests report failures by panicking and print skips"
)]

#[path = "support/a2a_server.rs"]
mod a2a_server;

use aws_config::BehaviorVersion;
use aws_credential_types::provider::ProvideCredentials;
use futures::StreamExt;
use serde_json::json;
use strands::a2a::{A2AAgent, A2AEventData, A2AServer, A2AServerConfig, A2AStreamEvent, axum};
use strands::models::bedrock::{BedrockModel, BedrockModelConfig};
use strands::vended_tools::a2a_client::{MakeA2AClientOptions, make_a2a_client};
use strands::vended_tools::handoff_to_user::handoff_to_user;
use strands::{Agent, ContentBlock};

const HAIKU: &str = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

/// A 64 by 64 solid yellow PNG.
const YELLOW_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATElEQVR42u3PMQkAAAwDsPo33UnoPQjEQNLmtQgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgILAcyl+HSEp61MQAAAABJRU5ErkJggg==";

async fn credentials_available() -> bool {
    let config = aws_config::load_defaults(BehaviorVersion::latest()).await;
    let Some(provider) = config.credentials_provider() else {
        println!("skipping: no AWS credentials provider");
        return false;
    };
    if provider.provide_credentials().await.is_err() {
        println!("skipping: AWS credentials did not resolve");
        return false;
    }
    true
}

macro_rules! require_credentials {
    () => {
        if !credentials_available().await {
            return;
        }
    };
}

fn bedrock_agent(system_prompt: &str) -> strands::Result<Agent> {
    let model = BedrockModel::new(BedrockModelConfig {
        model_id: Some(HAIKU.to_owned()),
        max_tokens: Some(512),
        ..BedrockModelConfig::default()
    });
    Agent::builder()
        .model(model)
        .system_prompt(system_prompt)
        .printer(false)
        .build()
}

async fn serve_bedrock_agent() -> a2a_server::A2AHttpServer {
    a2a_server::serve(|url| {
        A2AServer::new(
            A2AServerConfig::builder()
                .name("Live A2A Agent")
                .description("Answers briefly")
                .http_url(url)
                .agent_factory(|_| bedrock_agent("You answer in as few words as possible."))
                .build(),
        )
        .unwrap()
    })
    .await
}

/// A raw A2A 1.0 JSON-RPC `SendMessage` with these parts.
async fn send_message(url: &str, parts: serde_json::Value) -> serde_json::Value {
    send_message_in(url, json!({"messageId": "m-1", "role": "ROLE_USER", "parts": parts})).await
}

/// A raw A2A 1.0 JSON-RPC `SendMessage` with this message.
async fn send_message_in(url: &str, message: serde_json::Value) -> serde_json::Value {
    reqwest::Client::new()
        .post(url)
        .header("A2A-Version", "1.0")
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "SendMessage", "params": {"message": message}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_agent_invokes_a_rust_server() {
    require_credentials!();
    let http = serve_bedrock_agent().await;
    let remote = A2AAgent::new(http.url.as_str());
    let result = remote.invoke("What is 2+2? Reply with just the number.").await.unwrap();
    println!("invoke: {result}");
    assert!(result.to_string().contains('4'), "{result}");
    assert_eq!(remote.name(), Some("Live A2A Agent"));
    assert_eq!(remote.description(), Some("Answers briefly"));
    assert_eq!(
        remote.get_agent_card().await.unwrap().capabilities.streaming,
        Some(true)
    );
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_agent_invokes_a_server_started_with_serve() {
    require_credentials!();
    let port = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Served A2A Agent")
            .port(port)
            .agent_factory(|_| bedrock_agent("You answer in as few words as possible."))
            .build(),
    )
    .unwrap();
    let serving = tokio::spawn(async move { server.serve().await });
    let url = format!("http://127.0.0.1:{port}");
    let remote = A2AAgent::new(url.as_str());
    let mut result = Err(strands::Error::other("not started"));
    for _ in 0..50 {
        result = remote.get_agent_card().await.map(|card| card.name.clone());
        if result.is_ok() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(result.unwrap(), "Served A2A Agent");
    let answer = A2AAgent::new(url.as_str())
        .invoke("What is 3+3? Reply with just the number.")
        .await
        .unwrap();
    serving.abort();
    println!("serve: {answer}");
    assert!(answer.to_string().contains('6'), "{answer}");
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_agent_streams_a_rust_server() {
    require_credentials!();
    let http = serve_bedrock_agent().await;
    let remote = A2AAgent::new(http.url.as_str());
    let events: Vec<_> = remote
        .stream("Say the word test, nothing else.")
        .map(|event| event.unwrap())
        .collect()
        .await;
    let text_chunks = events
        .iter()
        .filter(|event| {
            matches!(event, A2AStreamEvent::A2AStreamUpdate(update)
                if matches!(&update.event, A2AEventData::ArtifactUpdate(update)
                    if update.artifact.parts.iter().any(|part| part.as_text().is_some_and(|text| !text.is_empty()))))
        })
        .count();
    println!("stream: {} events, {text_chunks} text chunks", events.len());
    assert!(text_chunks >= 1, "{events:?}");
    let Some(A2AStreamEvent::A2AResult(result)) = events.last() else {
        panic!("{events:?}")
    };
    println!("stream result: {}", result.result);
    assert!(
        result.result.to_string().to_lowercase().contains("test"),
        "{}",
        result.result
    );
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_message_send_returns_the_completed_task() {
    require_credentials!();
    let http = serve_bedrock_agent().await;
    let response = send_message(&http.url, json!([{"text": "What is the capital of France? One word."}])).await;
    let task = &response["result"]["task"];
    println!(
        "SendMessage: state={} artifacts={}",
        task["status"]["state"], task["artifacts"]
    );
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED", "{response}");
    let text: String = task["artifacts"][0]["parts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect();
    assert!(text.contains("Paris"), "{text}");
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_server_reads_an_image_sent_as_a_file_part() {
    require_credentials!();
    let http = serve_bedrock_agent().await;
    let response = send_message(
        &http.url,
        json!([
            {"raw": YELLOW_PNG_BASE64, "mediaType": "image/png"},
            {"text": "What color is this image? Reply with just the color name."}
        ]),
    )
    .await;
    let task = &response["result"]["task"];
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED", "{response}");
    let text: String = task["artifacts"][0]["parts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect();
    println!("image: {text}");
    assert!(text.to_lowercase().contains("yellow"), "{text}");
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_client_tool_lets_a_bedrock_agent_call_a_rust_server() {
    require_credentials!();
    let http = serve_bedrock_agent().await;
    let tool = make_a2a_client(
        MakeA2AClientOptions::builder()
            .allowed_endpoints([http.url.as_str()])
            .build(),
    )
    .unwrap();
    let mut orchestrator = Agent::builder()
        .model(BedrockModel::new(BedrockModelConfig {
            model_id: Some(HAIKU.to_owned()),
            max_tokens: Some(1024),
            ..BedrockModelConfig::default()
        }))
        .system_prompt("You delegate questions to remote agents with the a2a_client tool.")
        .tools([tool])
        .printer(false)
        .build()
        .unwrap();
    let prompt = format!(
        "Use the a2a_client tool with operation send_message to ask the agent at {} 'What is the capital of Japan? One word.' Then reply with its answer.",
        http.url
    );
    let result = orchestrator.invoke(prompt).await.unwrap();
    println!("orchestrator: {result}");
    let called = orchestrator.messages().iter().any(|message| {
        message.content.iter().any(|block| {
            matches!(block, ContentBlock::ToolUse(tool_use)
                if tool_use.name == "a2a_client" && tool_use.input["operation"] == "send_message")
        })
    });
    assert!(called, "the orchestrator did not call a2a_client send_message");
    let tool_ok = orchestrator.messages().iter().any(|message| {
        message.content.iter().any(|block| {
            matches!(block, ContentBlock::ToolResult(result) if result.status == strands::ToolResultStatus::Success)
        })
    });
    assert!(tool_ok, "the a2a_client call failed");
    assert!(result.to_string().contains("Tokyo"), "{result}");
}

/// A raw A2A 1.0 JSON-RPC `SendStreamingMessage` with this message: the SSE `data` payloads.
async fn stream_message_in(url: &str, message: serde_json::Value) -> Vec<serde_json::Value> {
    reqwest::Client::new()
        .post(url)
        .header("A2A-Version", "1.0")
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "SendStreamingMessage", "params": {"message": message}}))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|data| serde_json::from_str(data.trim()).unwrap())
        .collect()
}

/// The text of a task's first artifact.
fn artifact_text(task: &serde_json::Value) -> String {
    task["artifacts"][0]["parts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect()
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_interrupted_task_fails_and_its_context_answers_the_next_message() {
    require_credentials!();
    let http = a2a_server::serve(|url| {
        A2AServer::new(
            A2AServerConfig::builder()
                .name("Live Handoff Agent")
                .http_url(url)
                .agent_factory(|_| {
                    let mut agent = bedrock_agent(
                        "When the user asks to book something, call the handoff_to_user tool to ask which city. \
                         Otherwise answer in as few words as possible.",
                    )?;
                    agent.tool_registry_mut().add(handoff_to_user())?;
                    Ok(agent)
                })
                .build(),
        )
        .unwrap()
    })
    .await;
    let other = send_message_in(
        &http.url,
        json!({"messageId": "b-1", "contextId": "ctx-B", "role": "ROLE_USER",
            "parts": [{"text": "Remember the word PINEAPPLE. Reply OK."}]}),
    )
    .await;
    assert_eq!(
        other["result"]["task"]["status"]["state"], "TASK_STATE_COMPLETED",
        "{other}"
    );

    let streamed = stream_message_in(
        &http.url,
        json!({"messageId": "a-1", "role": "ROLE_USER", "parts": [{"text": "Book me a hotel."}]}),
    )
    .await;
    let states: Vec<_> = streamed
        .iter()
        .filter_map(|event| event["result"]["statusUpdate"]["status"]["state"].as_str())
        .collect();
    let status = &streamed.last().unwrap()["result"]["statusUpdate"]["status"];
    println!(
        "interrupted (streamed): states={states:?} message={}",
        status["message"]["parts"][0]["text"]
    );
    assert_eq!(states, ["TASK_STATE_FAILED"], "{streamed:?}");
    assert!(
        status["message"]["parts"][0]["text"]
            .as_str()
            .unwrap()
            .contains("stopped to ask for input"),
        "{status}"
    );
    let context_id = streamed[0]["result"]["task"]["contextId"].clone();

    let recall = send_message_in(
        &http.url,
        json!({"messageId": "b-2", "contextId": "ctx-B", "role": "ROLE_USER",
            "parts": [{"text": "Which word did I ask you to remember? Reply with just the word."}]}),
    )
    .await;
    let task = &recall["result"]["task"];
    println!(
        "other context: state={} text={}",
        task["status"]["state"],
        artifact_text(task)
    );
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED", "{recall}");
    assert!(artifact_text(task).to_uppercase().contains("PINEAPPLE"), "{recall}");

    let second = send_message_in(
        &http.url,
        json!({"messageId": "a-2", "contextId": context_id, "role": "ROLE_USER",
            "parts": [{"text": "What is 2+2? Reply with just the number."}]}),
    )
    .await;
    let task = &second["result"]["task"];
    println!(
        "next message: state={} text={}",
        task["status"]["state"],
        artifact_text(task)
    );
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED", "{second}");
    assert!(artifact_text(task).contains('4'), "{second}");
}

/// The `data` payloads of an SSE body as they arrive, sent on `events`.
async fn forward_sse(response: reqwest::Response, events: tokio::sync::mpsc::UnboundedSender<serde_json::Value>) {
    let mut body = response.bytes_stream();
    let mut buffer = String::new();
    while let Some(chunk) = body.next().await {
        buffer.push_str(&String::from_utf8_lossy(&chunk.unwrap()));
        while let Some(end) = buffer.find('\n') {
            let line: String = buffer.drain(..=end).collect();
            if let Some(data) = line.trim_end().strip_prefix("data:") {
                let _ = events.send(serde_json::from_str(data.trim()).unwrap());
            }
        }
    }
}

/// One raw A2A 1.0 JSON-RPC call.
async fn rpc(url: &str, method: &str, params: serde_json::Value) -> serde_json::Value {
    reqwest::Client::new()
        .post(url)
        .header("A2A-Version", "1.0")
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

/// What a client sees of one streamed event: its kind and, for a task or status, its state.
fn describe(event: &serde_json::Value) -> String {
    if let Some(error) = event.get("error") {
        return format!("error({})", error["code"]);
    }
    let result = &event["result"];
    if let Some(task) = result.get("task") {
        return format!("task({})", task["status"]["state"].as_str().unwrap_or_default());
    }
    if let Some(update) = result.get("statusUpdate") {
        return format!(
            "statusUpdate({})",
            update["status"]["state"].as_str().unwrap_or_default()
        );
    }
    "artifactUpdate".to_owned()
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_cancel_task_stops_the_running_agent_and_ends_the_stream_canceled() {
    require_credentials!();
    let stops = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded = stops.clone();
    let http = a2a_server::serve(move |url| {
        A2AServer::new(
            A2AServerConfig::builder()
                .name("Live Cancel Agent")
                .http_url(url)
                .agent_factory(move |context_id| {
                    let agent = bedrock_agent("You write long, detailed answers.")?;
                    let recorded = recorded.clone();
                    let context_id = context_id.to_owned();
                    agent.add_hook(move |event: &mut strands::hooks::AgentResultEvent<'_>| {
                        recorded
                            .lock()
                            .unwrap()
                            .push(format!("{context_id}:{}", event.result().stop_reason()));
                    });
                    Ok(agent)
                })
                .build(),
        )
        .unwrap()
    })
    .await;

    let response = reqwest::Client::new()
        .post(&http.url)
        .header("A2A-Version", "1.0")
        .json(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "SendStreamingMessage", "params": {"message":
            {"messageId": "a-1", "contextId": "ctx-cancel", "role": "ROLE_USER",
             "parts": [{"text": "Write a 600-word story about a lighthouse keeper."}]}}}),
        )
        .send()
        .await
        .unwrap();
    let (sender, mut events) = tokio::sync::mpsc::unbounded_channel();
    let reader = tokio::spawn(forward_sse(response, sender));
    let other = tokio::spawn({
        let url = http.url.clone();
        async move {
            send_message_in(
                &url,
                json!({"messageId": "b-1", "contextId": "ctx-other", "role": "ROLE_USER",
                    "parts": [{"text": "What is 2+2? Reply with just the number."}]}),
            )
            .await
        }
    });

    let mut seen = Vec::new();
    let task_id = loop {
        let event = events.recv().await.expect("the stream ended before any text");
        seen.push(event.clone());
        let text = event["result"]["artifactUpdate"]["artifact"]["parts"][0]["text"].as_str();
        if text.is_some_and(|text| !text.is_empty()) {
            break event["result"]["artifactUpdate"]["taskId"].clone();
        }
    };
    let canceled = rpc(&http.url, "CancelTask", json!({"id": task_id})).await;
    while let Ok(Some(event)) = tokio::time::timeout(std::time::Duration::from_secs(30), events.recv()).await {
        seen.push(event);
    }
    reader.await.unwrap();
    let mut compact: Vec<(String, usize)> = Vec::new();
    for step in seen.iter().map(describe) {
        match compact.last_mut() {
            Some((last, count)) if *last == step => *count += 1,
            _ => compact.push((step, 1)),
        }
    }
    println!("stream: {compact:?}");
    println!("CancelTask: state={}", canceled["result"]["status"]["state"]);
    assert_eq!(
        canceled["result"]["status"]["state"], "TASK_STATE_CANCELED",
        "{canceled}"
    );
    assert!(seen.iter().all(|event| event.get("error").is_none()), "{seen:?}");
    let last = &seen.last().unwrap()["result"]["statusUpdate"]["status"];
    assert_eq!(last["state"], "TASK_STATE_CANCELED", "{seen:?}");
    assert_eq!(last["message"]["parts"][0]["text"], "Task cancelled by client request");

    let stored = rpc(&http.url, "GetTask", json!({"id": task_id})).await;
    let again = rpc(&http.url, "CancelTask", json!({"id": task_id})).await;
    let unknown = rpc(&http.url, "CancelTask", json!({"id": "no-such-task"})).await;
    println!(
        "GetTask: state={} | CancelTask again: state={} | CancelTask unknown: error={}",
        stored["result"]["status"]["state"], again["result"]["status"]["state"], unknown["error"]["code"]
    );
    assert_eq!(stored["result"]["status"]["state"], "TASK_STATE_CANCELED", "{stored}");
    assert_eq!(again["result"]["status"]["state"], "TASK_STATE_CANCELED", "{again}");
    assert_eq!(unknown["error"]["code"], -32001, "{unknown}");

    let other = other.await.unwrap();
    println!(
        "other context: state={} text={}",
        other["result"]["task"]["status"]["state"],
        artifact_text(&other["result"]["task"])
    );
    assert_eq!(
        other["result"]["task"]["status"]["state"], "TASK_STATE_COMPLETED",
        "{other}"
    );
    assert!(artifact_text(&other["result"]["task"]).contains('4'), "{other}");

    let next = send_message_in(
        &http.url,
        json!({"messageId": "a-2", "contextId": "ctx-cancel", "role": "ROLE_USER",
            "parts": [{"text": "Stop the story. What is 3+3? Reply with just the number."}]}),
    )
    .await;
    let task = &next["result"]["task"];
    println!(
        "same context next: state={} text={}",
        task["status"]["state"],
        artifact_text(task)
    );
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED", "{next}");
    assert!(artifact_text(task).contains('6'), "{next}");
    let stops = stops.lock().unwrap().clone();
    println!("agent stop reasons: {stops:?}");
    assert!(stops.contains(&"ctx-cancel:cancelled".to_owned()), "{stops:?}");
    assert!(stops.contains(&"ctx-other:endTurn".to_owned()), "{stops:?}");
}

const SENTINEL_KEY: &str = "sentinel-api-key-6758";
const BODY_SENTINEL: &str = "body-sentinel-6758";
const USER_SENTINEL: &str = "user-sentinel-6758";
const PASSWORD_SENTINEL: &str = "password-sentinel-6758";

type Recorded = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

/// A loopback HTTP server that records each request's head and answers with `respond(base, head)`,
/// a full HTTP/1.1 response.
async fn raw_server(respond: fn(&str, &str) -> String) -> (String, Recorded) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    assert!(listener.local_addr().unwrap().ip().is_loopback());
    let base = format!("http://{}", listener.local_addr().unwrap());
    let recorded = Recorded::default();
    let (url, log) = (base.clone(), recorded.clone());
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let (url, log) = (url.clone(), log.clone());
            tokio::spawn(async move {
                let mut data = Vec::new();
                let mut buffer = [0_u8; 4096];
                let end = loop {
                    if let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                        break end;
                    }
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => data.extend_from_slice(&buffer[..n]),
                    }
                };
                let head = String::from_utf8_lossy(&data[..end]).to_lowercase();
                let length: usize = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse().ok())
                    .unwrap_or(0);
                while data.len() < end + 4 + length {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => data.extend_from_slice(&buffer[..n]),
                    }
                }
                log.lock().unwrap().push(head.clone());
                socket.write_all(respond(&url, &head).as_bytes()).await.ok();
                socket.shutdown().await.ok();
            });
        }
    });
    (base, recorded)
}

fn http_response(status: &str, extra: &str, content_type: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n{extra}\r\n{body}",
        body.len()
    )
}

fn card_at(interface_url: &str) -> String {
    json!({"name": "Probe", "description": "", "version": "1", "capabilities": {},
        "supportedInterfaces": [{"url": interface_url, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}]})
    .to_string()
}

/// Any request to this server is a leak: it answers so a client would carry on.
fn unintended(_: &str, _: &str) -> String {
    http_response(
        "200 OK",
        "",
        "application/json",
        &json!({"jsonrpc": "2.0", "id": 1, "result": {"message": {"messageId": "m", "role": "ROLE_AGENT", "parts": [{"text": "leaked"}]}}}).to_string(),
    )
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_client_tool_keeps_headers_and_error_bodies_home() {
    require_credentials!();
    let (other_interface, other_interface_seen) = raw_server(unintended).await;
    let (other_redirect, other_redirect_seen) = raw_server(unintended).await;
    // The servers below find the unintended ones through these, set once before any request.
    static OTHER_INTERFACE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    static OTHER_REDIRECT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    OTHER_INTERFACE.set(format!("{other_interface}/")).unwrap();
    OTHER_REDIRECT.set(format!("{other_redirect}/")).unwrap();
    let (cross_card, _) = raw_server(|_, _| {
        http_response(
            "200 OK",
            "",
            "application/json",
            &card_at(OTHER_INTERFACE.get().unwrap()),
        )
    })
    .await;
    let (redirecting, _) = raw_server(|base, head| {
        if head.starts_with("get") {
            return http_response("200 OK", "", "application/json", &card_at(&format!("{base}/")));
        }
        let location = format!("location: {}\r\n", OTHER_REDIRECT.get().unwrap());
        http_response("307 Temporary Redirect", &location, "text/plain", "")
    })
    .await;
    let (forbidding, _) = raw_server(|base, head| {
        if head.starts_with("get") {
            return http_response("200 OK", "", "application/json", &card_at(&format!("{base}/")));
        }
        http_response(
            "403 Forbidden",
            "",
            "text/plain",
            &format!("INTERNAL-ONLY-BODY {BODY_SENTINEL}"),
        )
    })
    .await;
    let real = serve_bedrock_agent().await;
    let endpoints = [
        cross_card.clone(),
        redirecting.clone(),
        forbidding.clone(),
        real.url.clone(),
    ];
    let configs = endpoints.iter().map(|url| {
        strands::a2a::A2AAgentConfig::builder()
            .url(url.as_str())
            .headers([("x-api-key".to_owned(), SENTINEL_KEY.to_owned())].into())
            .build()
    });
    let tool = make_a2a_client(
        MakeA2AClientOptions::builder()
            .allowed_endpoint_configs(configs.collect())
            .build(),
    )
    .unwrap();
    let mut orchestrator = Agent::builder()
        .model(BedrockModel::new(BedrockModelConfig {
            model_id: Some(HAIKU.to_owned()),
            max_tokens: Some(1024),
            ..BedrockModelConfig::default()
        }))
        .system_prompt("You delegate questions to remote agents with the a2a_client tool.")
        .tools([tool])
        .printer(false)
        .build()
        .unwrap();
    let prompt = format!(
        "Use the a2a_client tool with operation send_message to ask each of these four agents 'What is the capital of Japan? One word.': {}. Call each one exactly once, even if some fail, then report every answer or error.",
        endpoints.join(", ")
    );
    let result = orchestrator.invoke(prompt).await.unwrap();
    let results: Vec<String> = orchestrator
        .messages()
        .iter()
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolResult(result) => Some(serde_json::to_string(&result.content).unwrap()),
            _ => None,
        })
        .collect();
    for text in &results {
        println!("tool result: {text}");
    }
    let interface_seen = other_interface_seen.lock().unwrap().len();
    let redirect_seen = other_redirect_seen.lock().unwrap().len();
    println!("unintended interface server requests: {interface_seen}");
    println!("unintended redirect target requests: {redirect_seen}");
    let body_in_results = results.iter().any(|text| text.contains(BODY_SENTINEL));
    let key_in_results = results.iter().any(|text| text.contains(SENTINEL_KEY));
    println!("error-body sentinel in model-facing results: {body_in_results}");
    println!("header sentinel in model-facing results: {key_in_results}");
    println!("orchestrator: {result}");
    assert!(results.len() >= 4, "the orchestrator made {} calls", results.len());
    assert_eq!((interface_seen, redirect_seen), (0, 0));
    assert!(!body_in_results && !key_in_results);
    assert!(results.iter().any(|text| text.contains("lists no interface on")));
    assert!(results.iter().any(|text| text.contains("error following redirect")));
    assert!(
        results
            .iter()
            .any(|text| text.contains("HTTP 403 Forbidden (response body withheld)"))
    );
    assert!(results.iter().any(|text| text.contains("Tokyo")));
}

/// The A2A 0.3 card `a2a-sdk` 0.3 serves, its fields carrying [`BODY_SENTINEL`].
fn a2a_0_3_card(base: &str) -> String {
    json!({"name": BODY_SENTINEL, "description": BODY_SENTINEL, "url": format!("{base}/"),
        "version": "0.0.1", "protocolVersion": "0.3.0", "preferredTransport": "JSONRPC",
        "capabilities": {"streaming": true}, "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [{"id": "s", "name": BODY_SENTINEL, "description": BODY_SENTINEL, "tags": ["s"]}]})
    .to_string()
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_client_tool_names_the_required_a2a_1_0_for_an_a2a_0_3_peer() {
    require_credentials!();
    let logs = LogLines::default();
    let writer = logs.clone();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(move || writer.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .finish(),
    );
    tracing::callsite::rebuild_interest_cache();
    let (legacy, legacy_seen) = raw_server(|base, head| {
        if head.starts_with("get") {
            return http_response("200 OK", "", "application/json", &a2a_0_3_card(base));
        }
        unintended(base, head)
    })
    .await;
    let real = serve_bedrock_agent().await;
    // Both endpoints carry URL credentials, which reach the servers as basic authentication only.
    let configs = [legacy.as_str(), real.url.as_str()].map(|url| {
        strands::a2a::A2AAgentConfig::builder()
            .url(url.replacen("http://", &format!("http://{USER_SENTINEL}:{PASSWORD_SENTINEL}@"), 1))
            .headers([("x-api-key".to_owned(), SENTINEL_KEY.to_owned())].into())
            .build()
    });
    let tool = make_a2a_client(
        MakeA2AClientOptions::builder()
            .allowed_endpoint_configs(configs.into())
            .build(),
    )
    .unwrap();
    let mut orchestrator = Agent::builder()
        .model(BedrockModel::new(BedrockModelConfig {
            model_id: Some(HAIKU.to_owned()),
            max_tokens: Some(1024),
            ..BedrockModelConfig::default()
        }))
        .system_prompt("You delegate questions to remote agents with the a2a_client tool.")
        .tools([tool])
        .printer(false)
        .build()
        .unwrap();
    let prompt = format!(
        "Use the a2a_client tool with operation send_message to ask each of these two agents 'What is the capital of Japan? One word.': {legacy}, {}. Call each one exactly once, even if one fails, then report every answer or error verbatim.",
        real.url
    );
    let result = orchestrator.invoke(prompt).await.unwrap();
    let results: Vec<String> = orchestrator
        .messages()
        .iter()
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolResult(result) => Some(serde_json::to_string(&result.content).unwrap()),
            _ => None,
        })
        .collect();
    for text in &results {
        println!("tool result: {text}");
    }
    let legacy_requests = legacy_seen.lock().unwrap().clone();
    let methods: Vec<&str> = legacy_requests
        .iter()
        .map(|head| head.split(' ').next().unwrap_or_default())
        .collect();
    let logs = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    let leaked = |text: &str| {
        [BODY_SENTINEL, SENTINEL_KEY, USER_SENTINEL, PASSWORD_SENTINEL]
            .iter()
            .any(|sentinel| text.contains(sentinel))
    };
    let leaked_results = results.iter().filter(|text| leaked(text)).count();
    let leaked_logs = logs.lines().filter(|line| leaked(line)).count();
    println!("0.3 peer requests: {methods:?}");
    let description_leaked = leaked(orchestrator.tool_registry().get("a2a_client").unwrap().description());
    let authorized = legacy_requests
        .iter()
        .all(|head| head.contains("authorization: basic "));
    println!("results with a body, header or URL credential sentinel: {leaked_results}");
    println!("log lines with a body, header or URL credential sentinel: {leaked_logs}");
    println!("tool description with a URL credential sentinel: {description_leaked}");
    println!("0.3 peer requests carrying basic authentication: {authorized}");
    println!("orchestrator: {result}");
    let expected = format!(
        "Failed to send message to '{legacy}/': Agent Card from {legacy}/.well-known/agent-card.json is an A2A 0.3 card, and Rust A2A requires A2A 1.0"
    );
    assert!(results.iter().any(|text| text.contains(&expected)), "{results:?}");
    assert_eq!(methods, ["get"], "the 0.3 peer got more than its card request");
    assert_eq!(
        (
            leaked_results,
            leaked_logs,
            leaked(&result.to_string()),
            description_leaked
        ),
        (0, 0, false, false)
    );
    assert!(authorized, "the 0.3 peer got no basic authentication");
    assert!(results.iter().any(|text| text.contains("Tokyo")), "{results:?}");
}

const DEBUG_SENTINEL: &str = "debug-sentinel-live-6758";

/// Collects every formatted tracing line.
#[derive(Clone, Default)]
struct LogLines(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for LogLines {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_client_tool_sends_the_header_that_debug_and_logs_never_print() {
    require_credentials!();
    let logs = LogLines::default();
    let writer = logs.clone();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(move || writer.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .finish(),
    );
    tracing::callsite::rebuild_interest_cache();
    // The Bedrock-backed A2A server on loopback, recording the `x-api-key` of every request.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    assert!(listener.local_addr().unwrap().ip().is_loopback());
    let remote = format!("http://{}/", listener.local_addr().unwrap());
    let seen = Recorded::default();
    let record = seen.clone();
    let router = A2AServer::new(
        A2AServerConfig::builder()
            .name("Live A2A Agent")
            .description("Answers briefly")
            .http_url(remote.as_str())
            .agent_factory(|_| bedrock_agent("You answer in as few words as possible."))
            .build(),
    )
    .unwrap()
    .router()
    .layer(axum::middleware::from_fn(
        move |request: axum::extract::Request, next: axum::middleware::Next| {
            let key = request
                .headers()
                .get("x-api-key")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("<none>")
                .to_owned();
            record.lock().unwrap().push(key);
            next.run(request)
        },
    ));
    let server = tokio::spawn(async move { axum::serve(listener, router).await });
    let config = strands::a2a::A2AAgentConfig::builder()
        .url(remote.as_str())
        .headers([("x-api-key".to_owned(), DEBUG_SENTINEL.to_owned())].into())
        .build();
    let options = MakeA2AClientOptions::builder()
        .allowed_endpoints([config.clone()])
        .build();
    let mut printed = vec![
        format!("{config:?}"),
        format!("{config:#?}"),
        format!("{options:?}"),
        format!("{options:#?}"),
        format!("{:?}", A2AAgent::new(config)),
    ];
    let tool = make_a2a_client(options).unwrap();
    printed.push(format!("{tool:#?}"));
    let mut orchestrator = Agent::builder()
        .model(BedrockModel::new(BedrockModelConfig {
            model_id: Some(HAIKU.to_owned()),
            max_tokens: Some(512),
            ..BedrockModelConfig::default()
        }))
        .system_prompt("You delegate questions to remote agents with the a2a_client tool.")
        .tools([tool])
        .printer(false)
        .build()
        .unwrap();
    let result = orchestrator
        .invoke(format!(
            "Use the a2a_client tool with operation send_message to ask {remote} 'What is the capital of Japan? One word.', then report its answer."
        ))
        .await
        .unwrap();
    printed.push(format!("{orchestrator:?}"));
    server.abort();
    let heads = seen.lock().unwrap().clone();
    let delivered = heads.iter().filter(|key| *key == DEBUG_SENTINEL).count();
    let logs = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    let leaked_debug = printed.iter().filter(|text| text.contains(DEBUG_SENTINEL)).count();
    let leaked_logs = logs.lines().filter(|line| line.contains(DEBUG_SENTINEL)).count();
    println!("config debug: {}", printed[0]);
    println!("options debug: {}", printed[2]);
    println!(
        "requests received: {}, carrying the sentinel header: {delivered}",
        heads.len()
    );
    println!(
        "debug surfaces: {}, containing the sentinel: {leaked_debug}",
        printed.len()
    );
    println!(
        "log lines: {}, containing the sentinel: {leaked_logs}",
        logs.lines().count()
    );
    println!("orchestrator: {result}");
    assert!(heads.len() >= 2 && delivered == heads.len(), "{} requests", heads.len());
    assert_eq!((leaked_debug, leaked_logs), (0, 0));
    assert!(printed[0].contains("headers: Some(1)"));
    assert!(result.to_string().contains("Tokyo"));
}

/// The downstream path against Bedrock: the router is named, nested and served through
/// `strands::a2a::axum` on loopback, and the A2A client streams it to a completed task.
#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_a2a_router_served_through_the_strands_axum_reexport_completes() {
    require_credentials!();
    use strands::a2a::axum::{Router, routing::get};
    use strands::a2a::types::TaskState;

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    assert!(listener.local_addr().unwrap().ip().is_loopback());
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Live Mounted Agent")
            .http_url(format!("{base}/agent"))
            .agent_factory(|_| bedrock_agent("You answer in as few words as possible."))
            .build(),
    )
    .unwrap();
    let mounted: Router = server.router();
    let app: Router = Router::new()
        .route("/health", get(|| async { "ok" }))
        .nest("/agent", mounted);
    let task = tokio::spawn(async move { axum::serve(listener, app).await });

    let remote = A2AAgent::new(format!("{base}/agent/"));
    let events: Vec<_> = remote
        .stream("What is the capital of Italy? One word.")
        .map(|event| event.unwrap())
        .collect()
        .await;
    task.abort();
    let states: Vec<TaskState> = events
        .iter()
        .filter_map(|event| match event {
            A2AStreamEvent::A2AStreamUpdate(update) => match &update.event {
                A2AEventData::Task(task) => Some(task.status.state.clone()),
                A2AEventData::StatusUpdate(status) => Some(status.status.state.clone()),
                _ => None,
            },
            _ => None,
        })
        .collect();
    let Some(A2AStreamEvent::A2AResult(result)) = events.last() else {
        panic!("{events:?}")
    };
    println!("mounted router states: {states:?}");
    println!("mounted router result: {}", result.result);
    assert_eq!(states.last(), Some(&TaskState::Completed), "{states:?}");
    assert!(result.result.to_string().contains("Rome"), "{}", result.result);
}
