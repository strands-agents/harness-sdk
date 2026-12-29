use std::sync::{Arc, OnceLock};

use serde_json::json;

use super::*;
use crate::tools::Tool;
use crate::types::ToolResultStatus;
use crate::vended_tools::test_support::{Reply, TestServer, agent, ok_json, run, text};

/// A scripted A2A server answering `SendStreamingMessage` with `events` over SSE.
async fn remote(events: Vec<JsonValue>) -> TestServer {
    let base = Arc::new(OnceLock::<String>::new());
    let url = base.clone();
    let server = TestServer::start(move |request| {
        if request.method == "GET" {
            return Reply::ok(
                "application/json",
                card(&format!("{}/", url.get().cloned().unwrap_or_default())).to_string(),
            );
        }
        let body: JsonValue = serde_json::from_slice(&request.body).unwrap();
        let frames: String = events
            .iter()
            .map(|event| {
                format!(
                    "data: {}\n\n",
                    json!({"jsonrpc": "2.0", "id": body["id"], "result": event})
                )
            })
            .collect();
        Reply::ok("text/event-stream", frames)
    })
    .await;
    let _ = base.set(server.url.clone());
    server
}

fn card(url: &str) -> JsonValue {
    json!({
        "name": "Test Agent",
        "description": "A test agent",
        "version": "1.0.0",
        "supportedInterfaces": [{"url": url, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}],
        "capabilities": {"streaming": true},
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": []
    })
}

fn completed(text: &str) -> JsonValue {
    json!({"task": {"id": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_COMPLETED"},
           "artifacts": [{"artifactId": "art-1", "parts": [{"text": text}]}]}})
}

fn tool_for(endpoints: Vec<A2AAgentConfig>) -> FunctionTool {
    make_a2a_client(MakeA2AClientOptions::builder().allowed_endpoints(endpoints).build()).unwrap()
}

fn tool(url: &str) -> FunctionTool {
    tool_for(vec![url.into()])
}

async fn error_text(tool: &FunctionTool, input: JsonValue) -> String {
    let result = run(tool, input, &agent()).await;
    assert_eq!(result.status, ToolResultStatus::Error, "{result:?}");
    text(&result)
}

#[test]
fn throws_when_allowed_endpoints_is_empty() {
    let error = make_a2a_client(MakeA2AClientOptions::default()).unwrap_err();
    assert_eq!(error.to_string(), "allowedEndpoints must contain at least one endpoint");
}

#[test]
fn uses_custom_name() {
    let tool = make_a2a_client(
        MakeA2AClientOptions::builder()
            .name("my_agent")
            .allowed_endpoints(["https://agent.example.com"])
            .build(),
    )
    .unwrap();
    assert_eq!(tool.name(), "my_agent");
}

#[test]
fn default_description_includes_endpoints() {
    let tool = tool_for(vec!["https://b.example.com".into(), "https://a.example.com".into()]);
    assert_eq!(
        tool.description(),
        format!("{DEFAULT_A2A_CLIENT_DESCRIPTION} Permitted endpoints: https://a.example.com, https://b.example.com.")
    );
}

#[test]
fn custom_description_overrides_the_default() {
    let tool = make_a2a_client(
        MakeA2AClientOptions::builder()
            .description("My custom description")
            .allowed_endpoints(["https://agent.example.com"])
            .build(),
    )
    .unwrap();
    assert_eq!(tool.description(), "My custom description");
}

#[tokio::test]
async fn rejects_an_endpoint_not_in_the_allowlist() {
    let tool = tool_for(vec!["https://a.example.com".into(), "https://b.example.com".into()]);
    let text = error_text(
        &tool,
        json!({"operation": "discover", "endpoint": "https://evil.example.com"}),
    )
    .await;
    assert!(text.contains("not in the allowed endpoints list"), "{text}");
}

#[tokio::test]
async fn includes_permitted_endpoints_in_the_rejection_message() {
    let tool = tool("https://a.example.com");
    let text = error_text(
        &tool,
        json!({"operation": "discover", "endpoint": "https://evil.example.com"}),
    )
    .await;
    assert_eq!(
        text,
        "Error: Endpoint 'https://evil.example.com' is not in the allowed endpoints list. Permitted endpoints: https://a.example.com"
    );
}

#[tokio::test]
async fn returns_the_agent_card_as_a_plain_object() {
    let server = remote(vec![completed("Hello from agent")]).await;
    let card_json = ok_json(
        &tool(&server.url),
        json!({"operation": "discover", "endpoint": server.url}),
        &agent(),
    )
    .await;
    assert_eq!(card_json, card(&format!("{}/", server.url)));
}

#[tokio::test]
async fn wraps_discovery_errors() {
    let tool = tool("http://127.0.0.1:1");
    let text = error_text(
        &tool,
        json!({"operation": "discover", "endpoint": "http://127.0.0.1:1"}),
    )
    .await;
    assert!(
        text.starts_with("Error: Failed to discover agent card at 'http://127.0.0.1:1': "),
        "{text}"
    );
}

#[tokio::test]
async fn returns_the_response_message() {
    let server = remote(vec![completed("Hello from agent")]).await;
    let result = ok_json(
        &tool(&server.url),
        json!({"operation": "send_message", "endpoint": server.url, "message": "Hello"}),
        &agent(),
    )
    .await;
    assert_eq!(
        result,
        json!({"message": {"role": "assistant", "content": [{"text": "Hello from agent"}]}})
    );
}

#[tokio::test]
async fn requires_message_parameter() {
    let tool = tool("https://agent.example.com");
    for message in [None, Some(json!("")), Some(json!(null))] {
        let mut input = json!({"operation": "send_message", "endpoint": "https://agent.example.com"});
        if let Some(message) = message {
            input["message"] = message;
        }
        let text = error_text(&tool, input).await;
        assert_eq!(text, "Error: 'message' is required for send_message operation");
    }
}

#[tokio::test]
async fn wraps_send_errors() {
    let base = Arc::new(OnceLock::<String>::new());
    let url = base.clone();
    let server = TestServer::start(move |request| {
        if request.method == "GET" {
            return Reply::ok(
                "application/json",
                card(&format!("{}/", url.get().cloned().unwrap_or_default())).to_string(),
            );
        }
        Reply::status("500 Internal Server Error", "text/plain", "timeout")
    })
    .await;
    let _ = base.set(server.url.clone());
    let text = error_text(
        &tool(&server.url),
        json!({"operation": "send_message", "endpoint": server.url, "message": "Hello"}),
    )
    .await;
    assert!(
        text.starts_with(&format!("Error: Failed to send message to '{}': ", server.url)),
        "{text}"
    );
}

#[tokio::test]
async fn throws_when_remote_task_state_is_not_completed() {
    for state in [
        "TASK_STATE_FAILED",
        "TASK_STATE_REJECTED",
        "TASK_STATE_CANCELED",
        "TASK_STATE_INPUT_REQUIRED",
        "TASK_STATE_AUTH_REQUIRED",
    ] {
        let server = remote(vec![json!({"task": {"id": "task-1", "contextId": "ctx-1", "status": {
            "state": state,
            "message": {"messageId": "msg-1", "role": "ROLE_AGENT", "parts": [{"text": "something went wrong"}]}
        }}})])
        .await;
        let text = error_text(
            &tool(&server.url),
            json!({"operation": "send_message", "endpoint": server.url, "message": "Hello"}),
        )
        .await;
        let name = state.trim_start_matches("TASK_STATE_").to_lowercase().replace('_', "-");
        assert!(
            text.ends_with(&format!(
                "did not complete: task state is '{name}'. something went wrong"
            )),
            "{text}"
        );
    }
}

#[tokio::test]
async fn throws_for_a_failed_task_with_no_status_message() {
    let server = remote(vec![
        json!({"task": {"id": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_FAILED"}}}),
    ])
    .await;
    let text = error_text(
        &tool(&server.url),
        json!({"operation": "send_message", "endpoint": server.url, "message": "Hello"}),
    )
    .await;
    assert_eq!(
        text,
        format!(
            "Error: Remote agent at '{}' did not complete: task state is 'failed'.",
            server.url
        )
    );
}

#[tokio::test]
async fn uses_the_endpoint_configuration_for_the_endpoint() {
    let server = remote(vec![completed("Hello")]).await;
    let config = A2AAgentConfig::builder()
        .url(server.url.as_str())
        .headers([("authorization".to_owned(), "Bearer secret".to_owned())].into())
        .build();
    ok_json(
        &tool_for(vec![config]),
        json!({"operation": "discover", "endpoint": server.url}),
        &agent(),
    )
    .await;
    assert_eq!(server.requests()[0].header("authorization"), Some("Bearer secret"));
}

#[tokio::test]
async fn validates_the_input() {
    let tool = tool("https://agent.example.com");
    let text = error_text(&tool, json!({"operation": "bogus"})).await;
    assert!(text.contains("Validation failed"), "{text}");
    assert!(text.contains("/operation: Invalid option"), "{text}");
    assert!(text.contains("/endpoint"), "{text}");
}

// Rust-only: what an allowlisted card can make the tool reach, and what reaches the model.

const SENTINEL_KEY: &str = "sentinel-api-key-6758";
const BODY_SENTINEL: &str = "body-sentinel-6758";

fn sentinel_tool(url: &str) -> FunctionTool {
    tool_for(vec![
        A2AAgentConfig::builder()
            .url(url)
            .headers([("x-api-key".to_owned(), SENTINEL_KEY.to_owned())].into())
            .build(),
    ])
}

#[tokio::test]
async fn sends_the_endpoint_headers_while_debug_prints_only_their_count() {
    let server = remote(vec![completed("Hello")]).await;
    let config = A2AAgentConfig::builder()
        .url(server.url.as_str())
        .headers([("x-api-key".to_owned(), SENTINEL_KEY.to_owned())].into())
        .build();
    let options = MakeA2AClientOptions::builder().allowed_endpoints([config]).build();
    let printed = [format!("{options:?}"), format!("{options:#?}")];
    assert!(printed[0].contains("headers: Some(1)"), "{}", printed[0]);
    let tool = make_a2a_client(options).unwrap();
    ok_json(
        &tool,
        json!({"operation": "send_message", "endpoint": server.url, "message": "Hello"}),
        &agent(),
    )
    .await;
    assert!(
        server
            .requests()
            .iter()
            .all(|request| request.header("x-api-key") == Some(SENTINEL_KEY))
    );
    for printed in printed.into_iter().chain([format!("{tool:?}"), format!("{tool:#?}")]) {
        assert!(!printed.contains(SENTINEL_KEY), "{printed}");
    }
}

#[tokio::test]
async fn keeps_the_endpoint_headers_off_an_interface_on_another_origin() {
    let other = remote(vec![completed("from the other origin")]).await;
    let other_url = format!("{}/", other.url);
    let allowed = TestServer::start(move |_| Reply::ok("application/json", card(&other_url).to_string())).await;
    let text = error_text(
        &sentinel_tool(&allowed.url),
        json!({"operation": "send_message", "endpoint": allowed.url, "message": "Hello"}),
    )
    .await;
    assert_eq!(
        text,
        format!(
            "Error: Failed to send message to '{0}': Agent Card from {0}/.well-known/agent-card.json lists no interface on {0}; interfaces on another origin are not used",
            allowed.url
        )
    );
    assert!(other.requests().is_empty(), "{:?}", other.requests());
}

#[tokio::test]
async fn withholds_the_remote_error_body_from_the_model() {
    let base = Arc::new(OnceLock::<String>::new());
    let url = base.clone();
    let server = TestServer::start(move |request| {
        if request.method == "GET" {
            return Reply::ok(
                "application/json",
                card(&format!("{}/", url.get().cloned().unwrap_or_default())).to_string(),
            );
        }
        Reply::status(
            "403 Forbidden",
            "text/plain",
            format!("INTERNAL-ONLY-BODY {BODY_SENTINEL}"),
        )
    })
    .await;
    let _ = base.set(server.url.clone());
    let text = error_text(
        &sentinel_tool(&server.url),
        json!({"operation": "send_message", "endpoint": server.url, "message": "Hello"}),
    )
    .await;
    assert_eq!(
        text,
        format!(
            "Error: Failed to send message to '{}': HTTP 403 Forbidden (response body withheld)",
            server.url
        )
    );
}

// Rust-only: URL credentials of an endpoint never reach the model, the logs or `Debug`.

const USER_SENTINEL: &str = "user-sentinel-6758";
const PASSWORD_SENTINEL: &str = "password-sentinel-6758";

/// `base` with `userinfo` (`user`, `user:password`, or percent-encoded) before its host.
fn with_userinfo(base: &str, userinfo: &str) -> String {
    base.replacen("http://", &format!("http://{userinfo}@"), 1)
}

fn assert_no_credentials(text: &str) {
    for sentinel in [
        USER_SENTINEL,
        PASSWORD_SENTINEL,
        "user%2Dsentinel",
        "password%3Asentinel",
        SENTINEL_KEY,
        BODY_SENTINEL,
    ] {
        assert!(!text.contains(sentinel), "{sentinel} in {text}");
    }
}

/// A server whose card lists an A2A 0.3 card carrying [`BODY_SENTINEL`].
async fn a2a_0_3_remote() -> TestServer {
    let base = Arc::new(OnceLock::<String>::new());
    let url = base.clone();
    let server = TestServer::start(move |_| {
        let card = json!({"name": BODY_SENTINEL, "description": BODY_SENTINEL,
            "url": format!("{}/", url.get().cloned().unwrap_or_default()), "version": "1",
            "protocolVersion": "0.3.0", "preferredTransport": "JSONRPC", "capabilities": {},
            "defaultInputModes": ["text/plain"], "defaultOutputModes": ["text/plain"], "skills": []});
        Reply::ok("application/json", card.to_string())
    })
    .await;
    let _ = base.set(server.url.clone());
    server
}

#[tokio::test]
async fn strips_endpoint_url_credentials_from_every_model_facing_text() {
    let userinfos = [
        USER_SENTINEL.to_owned(),
        format!("{USER_SENTINEL}:{PASSWORD_SENTINEL}"),
        "user%2Dsentinel-6758:password%3Asentinel-6758".to_owned(),
    ];
    for userinfo in userinfos {
        let legacy = a2a_0_3_remote().await;
        let forbidding = TestServer::start(|request| {
            if request.method == "GET" {
                return Reply::ok(
                    "application/json",
                    card(&format!("http://{}/", request.header("host").unwrap())).to_string(),
                );
            }
            Reply::status("403 Forbidden", "text/plain", BODY_SENTINEL)
        })
        .await;
        let failed = remote(vec![
            json!({"task": {"id": "t", "contextId": "c", "status": {"state": "TASK_STATE_FAILED"}}}),
        ])
        .await;
        let closed = {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            format!("http://{}", listener.local_addr().unwrap())
        };
        let servers = [&legacy.url, &forbidding.url, &failed.url, &closed];
        let endpoints: Vec<String> = servers.iter().map(|url| with_userinfo(url, &userinfo)).collect();
        let configs = endpoints.iter().map(|url| {
            A2AAgentConfig::builder()
                .url(url.as_str())
                .headers([("x-api-key".to_owned(), SENTINEL_KEY.to_owned())].into())
                .build()
        });
        let options = MakeA2AClientOptions::builder()
            .allowed_endpoint_configs(configs.collect())
            .build();
        let mut printed = vec![format!("{options:?}"), format!("{options:#?}")];
        let tool = make_a2a_client(options).unwrap();
        printed.extend([tool.description().to_owned(), format!("{tool:?}")]);
        let (logs, guard) = crate::test_support::record_logs();
        let mut texts = Vec::new();
        for (endpoint, server) in endpoints.iter().zip(servers) {
            // The model names the endpoint as the description shows it, and the config still applies.
            let shown = format!("{server}/");
            assert!(tool.description().contains(&shown), "{}", tool.description());
            for operation in ["discover", "send_message"] {
                let input = json!({"operation": operation, "endpoint": shown, "message": "Hi"});
                texts.push(text(&run(&tool, input, &agent()).await));
            }
            texts.push(
                error_text(
                    &tool,
                    json!({"operation": "discover", "endpoint": format!("{endpoint}x")}),
                )
                .await,
            );
        }
        drop(guard);
        for text in texts.iter().chain(&printed) {
            assert_no_credentials(text);
        }
        // a2a-rs's own opt-in wire log (`a2a_client::wire` at DEBUG) records raw bodies.
        for line in logs.text().lines().filter(|line| !line.contains("A2A wire")) {
            assert_no_credentials(line);
        }
        for line in logs.text().lines() {
            assert!(
                !line.contains(USER_SENTINEL) && !line.contains(PASSWORD_SENTINEL),
                "{line}"
            );
        }
        let joined = texts.join("\n");
        assert!(joined.contains(&format!("Failed to send message to '{}/': Agent Card from {}/.well-known/agent-card.json is an A2A 0.3 card, and Rust A2A requires A2A 1.0", legacy.url, legacy.url)), "{joined}");
        assert!(
            joined.contains("HTTP 403 Forbidden (response body withheld)"),
            "{joined}"
        );
        assert!(
            joined.contains(&format!("Remote agent at '{}/' did not complete", failed.url)),
            "{joined}"
        );
        assert!(joined.contains(&format!("Failed to discover agent card at '{closed}/': Failed to fetch Agent Card from {closed}/.well-known/agent-card.json: ")), "{joined}");
        assert!(
            joined.contains("is not in the allowed endpoints list. Permitted endpoints: "),
            "{joined}"
        );
        // The credentials still reach the server, as basic authentication.
        let authorization = forbidding.requests()[0].header("authorization").map(str::to_owned);
        assert!(
            authorization.is_some_and(|value| value.starts_with("Basic ")),
            "{userinfo}"
        );
    }
}

#[tokio::test]
async fn shows_ipv6_invalid_and_custom_ids_without_credentials() {
    let ipv6 = format!("http://{USER_SENTINEL}:{PASSWORD_SENTINEL}@[::1]:1/a2a");
    let invalid = format!("http://{USER_SENTINEL}:{PASSWORD_SENTINEL}@[::1");
    let tool = tool_for(vec![ipv6.as_str().into(), invalid.as_str().into()]);
    assert!(
        tool.description()
            .ends_with("Permitted endpoints: http://[::1, http://[::1]:1/a2a."),
        "{}",
        tool.description()
    );
    let texts = [
        error_text(
            &tool,
            json!({"operation": "discover", "endpoint": "http://[::1]:1/a2a"}),
        )
        .await,
        error_text(&tool, json!({"operation": "discover", "endpoint": "http://[::1"})).await,
    ];
    for text in &texts {
        assert_no_credentials(text);
    }
    assert!(texts[0].starts_with("Error: Failed to discover agent card at 'http://[::1]:1/a2a': Failed to fetch Agent Card from http://[::1]:1/.well-known/agent-card.json: "), "{}", texts[0]);
    assert!(
        texts[1].starts_with("Error: Failed to discover agent card at 'http://[::1': Invalid agent URL: "),
        "{}",
        texts[1]
    );

    let custom = A2AAgentConfig::builder()
        .url(ipv6.as_str())
        .id("Billing Agent: v2")
        .build();
    let text = error_text(
        &tool_for(vec![custom]),
        json!({"operation": "discover", "endpoint": "http://[::1]:1/a2a"}),
    )
    .await;
    assert!(
        text.starts_with("Error: Failed to discover agent card at 'Billing Agent: v2': "),
        "{text}"
    );
    assert_no_credentials(&text);
}

#[test]
fn matches_a_shown_endpoint_only_when_one_endpoint_shows_that_way() {
    let tool = tool_for(vec![
        "http://alice:a@127.0.0.1:1".into(),
        "http://bob:b@127.0.0.1:1".into(),
    ]);
    let endpoints: BTreeMap<String, A2AAgentConfig> = ["http://alice:a@127.0.0.1:1", "http://bob:b@127.0.0.1:1"]
        .map(|url| (url.to_owned(), url.into()))
        .into();
    assert!(find_endpoint(&endpoints, "http://127.0.0.1:1/").is_none());
    assert_eq!(
        find_endpoint(&endpoints, "http://bob:b@127.0.0.1:1").unwrap().url,
        "http://bob:b@127.0.0.1:1"
    );
    assert!(!tool.description().contains("alice") && !tool.description().contains("bob"));
}
