use std::sync::Mutex as StdMutex;

use async_trait::async_trait;
use serde_json::json;

use super::*;
use crate::testing::{MockModel, MockTurn};
use crate::types::ContentBlock;

fn agent(model: MockModel) -> Agent {
    Agent::builder().model(model).printer(false).build().unwrap()
}

fn factory_server(turns: Vec<MockTurn>) -> A2AServer {
    let model = MockModel::from_turns(turns);
    A2AServer::new(
        A2AServerConfig::builder()
            .name("Test Agent")
            .http_url("http://127.0.0.1:9000/")
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap()
}

async fn call(server: &A2AServer, request: JsonValue) -> JsonValue {
    match server.handle_json_rpc(request.to_string().as_bytes()).await {
        JsonRpcResponse::Json(response) => response,
        JsonRpcResponse::Stream(_) => panic!("unexpected stream"),
    }
}

async fn call_stream(server: &A2AServer, request: JsonValue) -> Vec<JsonValue> {
    match server.handle_json_rpc(request.to_string().as_bytes()).await {
        JsonRpcResponse::Stream(stream) => stream.collect().await,
        JsonRpcResponse::Json(response) => panic!("unexpected response {response}"),
    }
}

fn user_message(id: &str, text: &str) -> JsonValue {
    json!({"kind": "message", "messageId": id, "role": "user", "parts": [{"kind": "text", "text": text}]})
}

fn send(method: &str, message: &JsonValue) -> JsonValue {
    json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": {"message": message}})
}

fn rpc(method: &str, params: &JsonValue) -> JsonValue {
    json!({"jsonrpc": "2.0", "id": "req", "method": method, "params": params})
}

#[test]
fn builds_agent_card_with_provided_values() {
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .agent(agent(MockModel::from_turns(["Hello"])))
            .name("Base Agent")
            .description("A base agent")
            .http_url("http://example.com")
            .version("2.0.0")
            .build(),
    )
    .unwrap();
    let expected = json!({
        "name": "Base Agent",
        "description": "A base agent",
        "version": "2.0.0",
        "protocolVersion": "0.2.0",
        "url": "http://example.com",
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [],
        "capabilities": {"streaming": true}
    });
    assert_eq!(
        serde_json::to_string(server.agent_card()).unwrap(),
        expected.to_string()
    );
}

#[test]
fn uses_default_values_when_optional_config_is_omitted() {
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .agent(agent(MockModel::from_turns(["Hello"])))
            .name("Minimal Agent")
            .build(),
    )
    .unwrap();
    let card = server.agent_card();
    assert_eq!(card.description, "");
    assert_eq!(card.version, "0.0.1");
    assert_eq!(card.url, "");
    assert_eq!(card.skills, Vec::new());
}

#[derive(Default)]
struct RecordingStore {
    inner: InMemoryTaskStore,
    saved: StdMutex<Vec<String>>,
}

#[async_trait]
impl TaskStore for RecordingStore {
    async fn save(&self, task: &Task) -> Result<()> {
        self.saved.lock().unwrap().push(task.id.clone());
        self.inner.save(task).await
    }

    async fn load(&self, task_id: &str) -> Result<Option<Task>> {
        self.inner.load(task_id).await
    }
}

#[tokio::test]
async fn accepts_custom_task_store() {
    let store = Arc::new(RecordingStore::default());
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .agent(agent(MockModel::from_turns(["Hello"])))
            .name("Agent")
            .task_store(store.clone())
            .build(),
    )
    .unwrap();
    let response = call(&server, send("message/send", &user_message("m-1", "Hi"))).await;
    let task_id = response["result"]["id"].as_str().unwrap().to_owned();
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

#[test]
fn throws_when_neither_agent_nor_agent_factory_is_provided() {
    let error = A2AServer::new(A2AServerConfig::builder().name("No Agent").build()).unwrap_err();
    assert_eq!(error.to_string(), "Provide exactly one of 'agent' or 'agentFactory'.");
}

#[test]
fn throws_when_both_agent_and_agent_factory_are_provided() {
    let error = A2AServer::new(
        A2AServerConfig::builder()
            .agent(agent(MockModel::new()))
            .agent_factory(|_| Ok(agent(MockModel::new())))
            .name("Both")
            .build(),
    )
    .unwrap_err();
    assert_eq!(error.to_string(), "Provide exactly one of 'agent' or 'agentFactory'.");
}

#[tokio::test]
async fn message_send_returns_the_completed_task_and_stores_it() {
    let server = factory_server(vec!["Agent response".into()]);
    let response = call(&server, send("message/send", &user_message("m-1", "Hello"))).await;
    assert_eq!(response["jsonrpc"], "2.0");
    assert_eq!(response["id"], 7);
    let task = &response["result"];
    assert_eq!(task["kind"], "task");
    assert_eq!(task["status"], json!({"state": "completed"}));
    let parts: Vec<_> = task["artifacts"][0]["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|part| &part["text"])
        .collect();
    assert_eq!(parts, [&json!("Agent response"), &json!("")]);
    assert_eq!(task["history"], json!([user_message("m-1", "Hello")]));

    let id = task["id"].clone();
    let stored = call(&server, rpc("tasks/get", &json!({"id": id}))).await;
    assert_eq!(stored["result"]["artifacts"], task["artifacts"]);
    assert_eq!(stored["result"]["history"], json!([]));
    let with_history = call(&server, rpc("tasks/get", &json!({"id": id, "historyLength": 1}))).await;
    assert_eq!(with_history["result"]["history"], task["history"]);
}

#[tokio::test]
async fn message_stream_streams_every_event_with_the_request_id() {
    let server = factory_server(vec![MockTurn::content([
        ContentBlock::text("Hel"),
        ContentBlock::text("lo"),
    ])]);
    let responses = call_stream(&server, send("message/stream", &user_message("m-1", "Hi"))).await;
    assert!(
        responses
            .iter()
            .all(|response| response["id"] == 7 && response["jsonrpc"] == "2.0")
    );
    let kinds: Vec<_> = responses
        .iter()
        .map(|response| response["result"]["kind"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        [
            "task",
            "artifact-update",
            "artifact-update",
            "artifact-update",
            "status-update"
        ]
    );
    let last = &responses[4]["result"];
    assert_eq!(
        (last["status"]["state"].as_str(), last["final"].as_bool()),
        (Some("completed"), Some(true))
    );
    let task_id = responses[0]["result"]["id"].clone();
    let stored = call(&server, rpc("tasks/get", &json!({"id": task_id}))).await;
    assert_eq!(stored["result"]["status"]["state"], "completed");
}

#[tokio::test]
async fn message_send_reports_an_agent_failure_as_a_failed_task() {
    let server = factory_server(vec![MockTurn::error(|| Error::other("Agent failed"))]);
    let response = call(&server, send("message/send", &user_message("m-1", "Hi"))).await;
    let task = &response["result"];
    assert_eq!(task["status"]["state"], "failed");
    let text = task["status"]["message"]["parts"][0]["text"].as_str().unwrap();
    assert!(text.starts_with("Agent execution error: "), "{text}");
    assert!(text.contains("Agent failed"), "{text}");
}

#[tokio::test]
async fn message_stream_reports_a_failure_as_a_final_failed_status() {
    let server = factory_server(vec!["unused".into()]);
    let message = json!({"kind": "message", "messageId": "m-1", "role": "user", "parts": []});
    let responses = call_stream(&server, send("message/stream", &message)).await;
    let last = &responses.last().unwrap()["result"];
    assert_eq!(last["kind"], "status-update");
    assert_eq!(last["final"], true);
    assert_eq!(last["status"]["state"], "failed");
    assert_eq!(
        last["status"]["message"]["parts"][0]["text"],
        "Agent execution error: No content blocks available"
    );
}

#[tokio::test]
async fn refuses_to_continue_a_finished_or_unknown_task() {
    let server = factory_server(vec!["one".into(), "two".into()]);
    let first = call(&server, send("message/send", &user_message("m-1", "Hi"))).await;
    let task_id = first["result"]["id"].as_str().unwrap();
    let mut again = user_message("m-2", "Again");
    again["taskId"] = json!(task_id);
    let response = call(&server, send("message/send", &again)).await;
    assert_eq!(
        response["error"],
        json!({"code": -32600, "message": format!("Task {task_id} is in a terminal state (completed) and cannot be modified.")})
    );

    let mut unknown = user_message("m-3", "Hi");
    unknown["taskId"] = json!("nope");
    let response = call(&server, send("message/send", &unknown)).await;
    assert_eq!(
        response["error"],
        json!({"code": -32001, "message": "Task not found: nope"})
    );
}

#[tokio::test]
async fn continues_a_task_waiting_for_input_in_its_context() {
    let store = Arc::new(InMemoryTaskStore::new());
    let waiting = Task::new("waiting", "ctx-1", TaskStatus::new(TaskState::InputRequired));
    store.save(&waiting).await.unwrap();
    let model = MockModel::from_turns(["Thanks"]);
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Agent")
            .task_store(store.clone())
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap();
    let mut message = user_message("m-2", "Here you go");
    message["taskId"] = json!("waiting");
    let response = call(&server, send("message/send", &message)).await;
    assert_eq!(response["result"]["id"], "waiting");
    assert_eq!(response["result"]["contextId"], "ctx-1");
    assert_eq!(response["result"]["status"]["state"], "completed");
}

#[tokio::test]
async fn keeps_the_context_id_the_client_sends() {
    let server = factory_server(vec!["one".into()]);
    let mut message = user_message("m-1", "Hi");
    message["contextId"] = json!("ctx-client");
    let response = call(&server, send("message/send", &message)).await;
    assert_eq!(response["result"]["contextId"], "ctx-client");
}

#[tokio::test]
async fn tasks_cancel_cancels_a_stored_task_and_refuses_a_finished_one() {
    let store = Arc::new(InMemoryTaskStore::new());
    store
        .save(&Task::new("waiting", "ctx", TaskStatus::new(TaskState::InputRequired)))
        .await
        .unwrap();
    let model = MockModel::from_turns(["done"]);
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Agent")
            .task_store(store)
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap();
    let canceled = call(&server, rpc("tasks/cancel", &json!({"id": "waiting"}))).await;
    assert_eq!(canceled["result"]["status"]["state"], "canceled");
    assert_eq!(
        canceled["result"]["status"]["message"]["parts"][0]["text"],
        "Task cancellation requested by user."
    );
    let again = call(&server, rpc("tasks/cancel", &json!({"id": "waiting"}))).await;
    assert_eq!(
        again["error"],
        json!({"code": -32002, "message": "Task not cancelable: waiting"})
    );
    let missing = call(&server, rpc("tasks/cancel", &json!({"id": "nope"}))).await;
    assert_eq!(missing["error"]["code"], -32001);
}

#[tokio::test]
async fn tasks_resubscribe_streams_the_stored_task() {
    let server = factory_server(vec!["one".into()]);
    let sent = call(&server, send("message/send", &user_message("m-1", "Hi"))).await;
    let id = sent["result"]["id"].clone();
    let responses = call_stream(&server, rpc("tasks/resubscribe", &json!({"id": id}))).await;
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0]["result"]["id"], id);
}

#[tokio::test]
async fn answers_malformed_requests_with_json_rpc_errors() {
    let server = factory_server(vec!["one".into()]);
    let JsonRpcResponse::Json(parse) = server.handle_json_rpc(b"{not json").await else {
        panic!()
    };
    assert_eq!(
        (parse["id"].clone(), parse["error"]["code"].clone()),
        (JsonValue::Null, json!(-32700))
    );

    let cases = [
        (
            json!({"jsonrpc": "1.0", "id": 1, "method": "message/send", "params": {}}),
            -32600,
            "Invalid JSON-RPC Request.",
        ),
        (
            json!({"jsonrpc": "2.0", "id": 1.5, "method": "message/send", "params": {}}),
            -32600,
            "Invalid JSON-RPC Request.",
        ),
        (
            json!({"jsonrpc": "2.0", "id": 1, "method": "message/send", "params": []}),
            -32602,
            "Invalid method parameters.",
        ),
        (
            json!({"jsonrpc": "2.0", "id": 1, "method": "nope", "params": {}}),
            -32601,
            "Method not found: nope",
        ),
        (
            json!({"jsonrpc": "2.0", "id": 1, "method": "tasks/pushNotificationConfig/get", "params": {"id": "t"}}),
            -32003,
            "Push Notification is not supported",
        ),
        (
            json!({"jsonrpc": "2.0", "id": 1, "method": "message/send", "params": {"message": {"kind": "message", "messageId": "", "role": "user", "parts": []}}}),
            -32602,
            "message.messageId is required.",
        ),
    ];
    for (request, code, message) in cases {
        let response = call(&server, request.clone()).await;
        assert_eq!(
            response["error"],
            json!({"code": code, "message": message}),
            "{request}"
        );
    }
}

#[tokio::test]
async fn streams_setup_errors_as_one_error_response() {
    let server = factory_server(vec!["one".into()]);
    let mut message = user_message("m-1", "Hi");
    message["taskId"] = json!("nope");
    let responses = call_stream(&server, send("message/stream", &message)).await;
    assert_eq!(
        responses,
        [json!({"jsonrpc": "2.0", "id": 7, "error": {"code": -32001, "message": "Task not found: nope"}})]
    );
}

#[test]
fn formats_sse_events() {
    assert_eq!(format_sse_event(&json!({"result": 1})), "data: {\"result\":1}\n\n");
    assert_eq!(
        format_sse_event(&json!({"error": {"code": 1}})),
        "event: error\ndata: {\"error\":{\"code\":1}}\n\n"
    );
}
