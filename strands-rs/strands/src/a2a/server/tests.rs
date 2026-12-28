use std::sync::Mutex as StdMutex;

use serde_json::json;

use super::*;
use crate::testing::{MockModel, MockTurn};
use crate::types::{ContentBlock, JsonValue};

fn agent(model: MockModel) -> Agent {
    Agent::builder().model(model).printer(false).build().unwrap()
}

fn factory_server(turns: Vec<MockTurn>) -> A2AServer {
    let model = MockModel::from_turns(turns);
    A2AServer::new(
        A2AServerConfig::builder()
            .name("Test Agent")
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap()
}

/// Mounts `server.router()` on a free localhost port and returns its base URL.
async fn serve(server: &A2AServer) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let router = server.router();
    tokio::spawn(async move { axum::serve(listener, router).await });
    url
}

/// A port that was free a moment ago.
async fn free_port() -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    listener.local_addr().unwrap().port()
}

async fn get_json(url: &str) -> JsonValue {
    for _ in 0..100 {
        if let Ok(response) = reqwest::get(url).await {
            return response.json().await.unwrap();
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("{url} did not answer")
}

/// One JSON-RPC call with the `A2A-Version: 1.0` header: the response body, or the SSE `data`
/// payloads of a stream.
async fn call(url: &str, method: &str, params: JsonValue) -> Vec<JsonValue> {
    let body = json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params});
    let text = reqwest::Client::new()
        .post(url)
        .header("A2A-Version", "1.0")
        .json(&body)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    if let Ok(response) = serde_json::from_str(&text) {
        return vec![response];
    }
    text.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|data| serde_json::from_str(data.trim()).unwrap())
        .collect()
}

fn user_message(id: &str, text: &str) -> JsonValue {
    json!({"messageId": id, "role": "ROLE_USER", "parts": [{"text": text}]})
}

#[test]
fn builds_agent_card_with_provided_values() {
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .agent_factory(|_| Ok(agent(MockModel::from_turns(["Hello"]))))
            .name("Base Agent")
            .description("A base agent")
            .http_url("http://example.com")
            .version("2.0.0")
            .build(),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(server.agent_card()).unwrap(),
        json!({
            "name": "Base Agent",
            "description": "A base agent",
            "version": "2.0.0",
            "supportedInterfaces": [
                {"url": "http://example.com", "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}
            ],
            "capabilities": {"streaming": true},
            "defaultInputModes": ["text/plain"],
            "defaultOutputModes": ["text/plain"],
            "skills": []
        })
    );
}

#[test]
fn uses_default_values_when_optional_config_is_omitted() {
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .agent_factory(|_| Ok(agent(MockModel::from_turns(["Hello"]))))
            .name("Minimal Agent")
            .build(),
    )
    .unwrap();
    let card = server.agent_card();
    assert_eq!(card.description, "");
    assert_eq!(card.version, "0.0.1");
    assert_eq!(card.supported_interfaces[0].url, "http://127.0.0.1:9000");
    assert!(card.skills.is_empty());
}

/// Records the ids of the tasks the server writes.
#[derive(Default)]
struct RecordingStore {
    inner: InMemoryTaskStore,
    saved: StdMutex<Vec<String>>,
}

#[async_trait]
impl TaskStore for RecordingStore {
    async fn create(&self, task: Task) -> std::result::Result<TaskVersion, A2AError> {
        self.saved.lock().unwrap().push(task.id.clone());
        self.inner.create(task).await
    }

    async fn update(&self, task: Task) -> std::result::Result<TaskVersion, A2AError> {
        self.saved.lock().unwrap().push(task.id.clone());
        self.inner.update(task).await
    }

    async fn get(&self, task_id: &str) -> std::result::Result<Option<Task>, A2AError> {
        self.inner.get(task_id).await
    }

    async fn list(&self, request: &ListTasksRequest) -> std::result::Result<ListTasksResponse, A2AError> {
        self.inner.list(request).await
    }

    async fn begin_cancel(&self, task_id: &str) -> std::result::Result<Task, A2AError> {
        self.inner.begin_cancel(task_id).await
    }
}

#[tokio::test]
async fn accepts_custom_task_store() {
    let store = Arc::new(RecordingStore::default());
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .agent_factory(|_| Ok(agent(MockModel::from_turns(["Hello"]))))
            .name("Agent")
            .task_store(store.clone())
            .build(),
    )
    .unwrap();
    let url = serve(&server).await;
    let response = call(&url, "SendMessage", json!({"message": user_message("m-1", "Hi")})).await;
    let task_id = response[0]["result"]["task"]["id"].as_str().unwrap().to_owned();
    assert!(store.saved.lock().unwrap().contains(&task_id));
}

#[test]
fn builds_an_agent_card_from_a_factory_built_representative_agent() {
    let built = Arc::new(StdMutex::new(Vec::new()));
    let calls = built.clone();
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Factory Agent")
            .agent_factory(move |context_id| {
                calls.lock().unwrap().push(context_id.to_owned());
                Agent::builder()
                    .model(MockModel::new())
                    .description("Built by the factory")
                    .printer(false)
                    .build()
            })
            .build(),
    )
    .unwrap();
    assert_eq!(built.lock().unwrap().len(), 1);
    assert_eq!(server.agent_card().name, "Factory Agent");
    assert_eq!(server.agent_card().description, "Built by the factory");
}

#[tokio::test]
async fn serve_binds_the_configured_port_and_advertises_it() {
    let port = free_port().await;
    let model = MockModel::from_turns(["unused"]);
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Test Agent")
            .port(port)
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap();
    let serving = tokio::spawn({
        let server = server.clone();
        async move { server.serve().await }
    });
    let card = get_json(&format!("http://127.0.0.1:{port}/.well-known/agent-card.json")).await;
    serving.abort();
    assert_eq!(card["name"], "Test Agent");
    assert_eq!(
        card["supportedInterfaces"],
        json!([{"url": format!("http://127.0.0.1:{port}"), "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}])
    );
}

#[tokio::test]
async fn router_mounts_beside_your_own_routes_and_under_a_path() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let model = MockModel::from_turns(["Mounted."]);
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Mounted Agent")
            .http_url(format!("{base}/agent"))
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap();
    let app = axum::Router::new()
        .route("/health", axum::routing::get(|| async { "ok" }))
        .nest("/agent", server.router());
    tokio::spawn(async move { axum::serve(listener, app).await });

    let health = reqwest::get(format!("{base}/health"))
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(health, "ok");
    let card = get_json(&format!("{base}/agent/.well-known/agent-card.json")).await;
    assert_eq!(card["supportedInterfaces"][0]["url"], format!("{base}/agent"));
    let response = &call(
        &format!("{base}/agent"),
        "SendMessage",
        json!({"message": user_message("m-1", "Hi")}),
    )
    .await[0];
    assert_eq!(
        response["result"]["task"]["status"]["state"], "TASK_STATE_COMPLETED",
        "{response}"
    );
}

#[test]
fn advertises_server_skills_as_agent_skills() {
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Skilled Agent")
            .skills(vec![
                A2AServerSkill::builder()
                    .id("math")
                    .name("Math")
                    .description("Performs calculations")
                    .build(),
                A2AServerSkill::builder()
                    .id("dice")
                    .name("Dice")
                    .description("Rolls dice")
                    .tags(["games"])
                    .examples(vec!["Roll 2d6".to_owned()])
                    .build(),
            ])
            .agent_factory(|_| Ok(agent(MockModel::new())))
            .build(),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(&server.agent_card().skills).unwrap(),
        json!([
            {"id": "math", "name": "Math", "description": "Performs calculations", "tags": []},
            {"id": "dice", "name": "Dice", "description": "Rolls dice", "tags": ["games"], "examples": ["Roll 2d6"]}
        ])
    );
}

#[tokio::test]
async fn send_message_returns_the_completed_task_and_stores_it() {
    let server = factory_server(vec!["Agent response".into()]);
    let url = serve(&server).await;
    let response = &call(&url, "SendMessage", json!({"message": user_message("m-1", "Hello")})).await[0];
    assert_eq!(response["id"], 7);
    let task = &response["result"]["task"];
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED");
    let parts: Vec<_> = task["artifacts"][0]["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|part| &part["text"])
        .collect();
    assert_eq!(parts, [&json!("Agent response"), &json!("")]);

    let stored = &call(&url, "GetTask", json!({"id": task["id"]})).await[0];
    assert_eq!(stored["result"]["status"]["state"], "TASK_STATE_COMPLETED");
    assert_eq!(stored["result"]["artifacts"], task["artifacts"]);
}

#[tokio::test]
async fn send_streaming_message_streams_the_task_then_every_event() {
    let server = factory_server(vec![MockTurn::content([
        ContentBlock::text("Hel"),
        ContentBlock::text("lo"),
    ])]);
    let url = serve(&server).await;
    let responses = call(
        &url,
        "SendStreamingMessage",
        json!({"message": user_message("m-1", "Hi")}),
    )
    .await;
    assert!(responses.iter().all(|response| response["id"] == 7));
    let opening = &responses[0]["result"]["task"];
    assert_eq!(opening["status"]["state"], "TASK_STATE_WORKING");
    assert_eq!(opening["history"][0]["messageId"], "m-1");
    let kinds: Vec<_> = responses
        .iter()
        .map(|response| response["result"].as_object().unwrap().keys().next().unwrap().clone())
        .collect();
    assert_eq!(
        kinds,
        [
            "task",
            "artifactUpdate",
            "artifactUpdate",
            "artifactUpdate",
            "statusUpdate"
        ]
    );
    assert_eq!(
        responses.last().unwrap()["result"]["statusUpdate"]["status"]["state"],
        "TASK_STATE_COMPLETED"
    );
}

#[tokio::test]
async fn reports_an_agent_failure_as_an_error_and_a_failed_task() {
    let server = factory_server(vec![MockTurn::error(|| Error::other("Agent failed"))]);
    let url = serve(&server).await;
    let responses = call(
        &url,
        "SendStreamingMessage",
        json!({"message": user_message("m-1", "Hi")}),
    )
    .await;
    let last = responses.last().unwrap();
    assert_eq!(last["error"]["code"], -32603);
    assert!(
        last["error"]["message"].as_str().unwrap().contains("Agent failed"),
        "{last}"
    );
    let task_id = &responses[0]["result"]["task"]["id"];
    let stored = &call(&url, "GetTask", json!({"id": task_id})).await[0];
    assert_eq!(stored["result"]["status"]["state"], "TASK_STATE_FAILED");
}

/// A model turn that calls `handoff_to_user`, so the run stops on an interrupt.
fn handoff_turn() -> MockTurn {
    MockTurn::content([ContentBlock::from(crate::types::ToolUseBlock::new(
        "handoff_to_user",
        "tool-1",
        json!({"message": "Which city?"}),
    ))])
}

/// A server whose agents run on `model` and can hand off to the user.
fn handoff_server(model: &MockModel) -> A2AServer {
    let model = model.clone();
    A2AServer::new(
        A2AServerConfig::builder()
            .name("Test Agent")
            .agent_factory(move |_| {
                Agent::builder()
                    .model(model.clone())
                    .tools([crate::vended_tools::handoff_to_user::handoff_to_user()])
                    .printer(false)
                    .build()
            })
            .build(),
    )
    .unwrap()
}

/// The states of a stream's status updates, in order.
fn streamed_states(responses: &[JsonValue]) -> Vec<String> {
    responses
        .iter()
        .filter_map(|response| response["result"]["statusUpdate"]["status"]["state"].as_str())
        .map(str::to_owned)
        .collect()
}

#[tokio::test]
async fn fails_an_interrupted_task_and_answers_the_next_message_on_its_context() {
    let model = MockModel::from_turns([handoff_turn(), "Second answer".into()]);
    let server = handoff_server(&model);
    let url = serve(&server).await;
    let first = &call(
        &url,
        "SendMessage",
        json!({"message": user_message("m-1", "Book a trip")}),
    )
    .await[0];
    let task = &first["result"]["task"];
    assert_eq!(task["status"]["state"], "TASK_STATE_FAILED", "{first}");
    let status_text = task["status"]["message"]["parts"][0]["text"].as_str().unwrap();
    assert!(status_text.contains("stopped to ask for input"), "{status_text}");
    assert_eq!(task["status"]["message"]["role"], "ROLE_AGENT");

    let mut second_message = user_message("m-2", "Paris");
    second_message["contextId"] = task["contextId"].clone();
    let second = &call(&url, "SendMessage", json!({"message": second_message})).await[0];
    let task = &second["result"]["task"];
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED", "{second}");
    assert_eq!(task["artifacts"][0]["parts"][0]["text"], "Second answer");
}

#[tokio::test]
async fn streams_an_interrupt_as_failed_without_touching_another_context() {
    let model = MockModel::from_turns(["B one".into(), handoff_turn(), "B two".into(), "Fresh answer".into()]);
    let server = handoff_server(&model);
    let url = serve(&server).await;
    let mut in_b = user_message("m-1", "Hello");
    in_b["contextId"] = json!("ctx-B");
    call(&url, "SendStreamingMessage", json!({"message": in_b})).await;

    let interrupted = call(
        &url,
        "SendStreamingMessage",
        json!({"message": user_message("m-2", "Book a trip")}),
    )
    .await;
    assert_eq!(streamed_states(&interrupted), ["TASK_STATE_FAILED"], "{interrupted:?}");
    let task = &interrupted[0]["result"]["task"];
    let stored = &call(&url, "GetTask", json!({"id": task["id"]})).await[0];
    assert_eq!(stored["result"]["status"]["state"], "TASK_STATE_FAILED");

    let mut again_b = user_message("m-3", "Again");
    again_b["contextId"] = json!("ctx-B");
    let b = call(&url, "SendStreamingMessage", json!({"message": again_b})).await;
    assert_eq!(streamed_states(&b), ["TASK_STATE_COMPLETED"]);
    assert_eq!(model.requests()[2].messages.len(), 3, "ctx-B kept its history");

    let mut retry = user_message("m-4", "Paris");
    retry["contextId"] = task["contextId"].clone();
    let retried = call(&url, "SendStreamingMessage", json!({"message": retry})).await;
    assert_eq!(streamed_states(&retried), ["TASK_STATE_COMPLETED"], "{retried:?}");
    assert_eq!(
        model.requests()[3].messages.len(),
        1,
        "the interrupted context starts over"
    );
}

#[tokio::test]
async fn refuses_a_message_without_content() {
    let server = factory_server(vec!["unused".into()]);
    let url = serve(&server).await;
    // The document format enum cannot hold `application/octet-stream`, so no content block is left.
    let message = json!({"messageId": "m-1", "role": "ROLE_USER",
        "parts": [{"raw": "AAEC", "mediaType": "application/octet-stream"}]});
    let responses = call(&url, "SendMessage", json!({"message": message})).await;
    assert_eq!(responses[0]["error"]["code"], -32602, "{responses:?}");
}

#[tokio::test]
async fn refuses_to_cancel_a_finished_task() {
    let server = factory_server(vec!["done".into()]);
    let url = serve(&server).await;
    let sent = &call(&url, "SendMessage", json!({"message": user_message("m-1", "Hi")})).await[0];
    let id = &sent["result"]["task"]["id"];
    let canceled = &call(&url, "CancelTask", json!({"id": id})).await[0];
    assert_eq!(canceled["error"]["code"], -32002, "{canceled}");
    let missing = &call(&url, "GetTask", json!({"id": "nope"})).await[0];
    assert_eq!(missing["error"]["code"], -32001, "{missing}");
}

#[tokio::test]
async fn refuses_a_client_that_does_not_speak_a2a_1_0() {
    let server = factory_server(vec!["unused".into()]);
    let url = serve(&server).await;
    // A 0.3 client sends no `A2A-Version` header, which a 1.0 server reads as 0.3.
    let response: JsonValue = reqwest::Client::new()
        .post(&url)
        .json(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "message/send", "params": {"message": {
                "kind": "message", "messageId": "m-1", "role": "user", "parts": [{"kind": "text", "text": "Hi"}]
            }}}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(response["error"]["code"], -32009, "{response}");
}

#[tokio::test]
async fn refuses_a_request_for_a_version_the_card_does_not_list() {
    let server = factory_server(vec!["unused".into()]);
    let url = serve(&server).await;
    let response: JsonValue = reqwest::Client::new()
        .post(&url)
        .header("A2A-Version", "2.0")
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "SendMessage", "params": {"message": user_message("m-1", "Hi")}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(response["error"]["code"], -32009, "{response}");
}

/// A server whose agents run on `model`, and its URL.
async fn serve_model(model: &MockModel) -> String {
    let model = model.clone();
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Test Agent")
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap();
    serve(&server).await
}

/// A model turn that would take an hour, so a run on it is still in its model call when canceled.
fn hanging_turn() -> MockTurn {
    MockTurn::text("never").with_delay(std::time::Duration::from_secs(3600))
}

/// The id of the task on `context_id` once its model call has started.
async fn running_task_id(url: &str, model: &MockModel, calls: usize, context_id: &str) -> JsonValue {
    for _ in 0..500 {
        let listed = &call(url, "ListTasks", json!({"contextId": context_id})).await[0];
        let id = &listed["result"]["tasks"][0]["id"];
        if model.requests().len() == calls && id.is_string() {
            return id.clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("no running task on {context_id}")
}

fn message_on(id: &str, context_id: &str, text: &str) -> JsonValue {
    let mut message = user_message(id, text);
    message["contextId"] = json!(context_id);
    message
}

#[tokio::test]
async fn cancels_a_streaming_task_for_its_caller_get_task_and_the_next_message() {
    let model = MockModel::from_turns([hanging_turn(), "after".into()]);
    let url = serve_model(&model).await;
    let streaming = tokio::spawn({
        let url = url.clone();
        async move {
            let message = message_on("m-1", "ctx-cancel", "Write an essay");
            call(&url, "SendStreamingMessage", json!({"message": message})).await
        }
    });
    let id = running_task_id(&url, &model, 1, "ctx-cancel").await;

    let canceled = &call(&url, "CancelTask", json!({"id": id})).await[0];
    assert_eq!(
        canceled["result"]["status"]["state"], "TASK_STATE_CANCELED",
        "{canceled}"
    );
    let streamed = tokio::time::timeout(std::time::Duration::from_secs(10), streaming)
        .await
        .expect("the streaming caller was left waiting")
        .unwrap();
    assert!(
        streamed.iter().all(|event| event.get("error").is_none()),
        "{streamed:?}"
    );
    assert_eq!(streamed[0]["result"]["task"]["status"]["state"], "TASK_STATE_WORKING");
    assert_eq!(streamed_states(&streamed), ["TASK_STATE_CANCELED"], "{streamed:?}");
    let status = &streamed.last().unwrap()["result"]["statusUpdate"]["status"];
    assert_eq!(
        status["message"]["parts"][0]["text"],
        "Task cancelled by client request"
    );

    let stored = &call(&url, "GetTask", json!({"id": id})).await[0];
    assert_eq!(stored["result"]["status"]["state"], "TASK_STATE_CANCELED", "{stored}");
    assert_eq!(stored["result"]["status"]["message"], status["message"]);
    let again = &call(&url, "CancelTask", json!({"id": id})).await[0];
    assert_eq!(again["result"]["status"]["state"], "TASK_STATE_CANCELED", "{again}");
    let unknown = &call(&url, "CancelTask", json!({"id": "nope"})).await[0];
    assert_eq!(unknown["error"]["code"], -32001, "{unknown}");

    let next = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        call(
            &url,
            "SendMessage",
            json!({"message": message_on("m-2", "ctx-cancel", "Never mind")}),
        ),
    )
    .await
    .expect("the canceled run still holds its context");
    let next = &next[0];
    assert_eq!(
        next["result"]["task"]["status"]["state"], "TASK_STATE_COMPLETED",
        "{next}"
    );
    assert_eq!(next["result"]["task"]["artifacts"][0]["parts"][0]["text"], "after");
    assert_eq!(
        model.requests()[1].messages.len(),
        3,
        "the context kept the canceled turn"
    );
}

#[tokio::test]
async fn cancels_a_blocking_task_and_answers_its_caller_with_the_canceled_task() {
    let model = MockModel::from_turns([hanging_turn()]);
    let url = serve_model(&model).await;
    let blocking = tokio::spawn({
        let url = url.clone();
        async move {
            let message = message_on("m-1", "ctx-block", "Write an essay");
            call(&url, "SendMessage", json!({"message": message})).await
        }
    });
    let id = running_task_id(&url, &model, 1, "ctx-block").await;

    let canceled = &call(&url, "CancelTask", json!({"id": id})).await[0];
    assert_eq!(
        canceled["result"]["status"]["state"], "TASK_STATE_CANCELED",
        "{canceled}"
    );
    let answered = tokio::time::timeout(std::time::Duration::from_secs(10), blocking)
        .await
        .expect("the blocking caller was left waiting")
        .unwrap();
    let task = &answered[0]["result"]["task"];
    assert_eq!(task["status"]["state"], "TASK_STATE_CANCELED", "{answered:?}");
    assert_eq!(task["id"], id);
}
