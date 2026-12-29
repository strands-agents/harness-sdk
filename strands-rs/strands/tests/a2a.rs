//! A2A end to end over localhost HTTP: an [`A2AAgent`] calling an [`A2AServer`] that serves a
//! scripted agent, invoked and streamed, and the `a2a_client` tool used by an agent.

#![cfg(feature = "a2a")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests report failures by panicking"
)]

#[path = "support/a2a_server.rs"]
mod a2a_server;

use futures::StreamExt;
use serde_json::json;
use strands::a2a::types::TaskState;
use strands::a2a::{A2AAgent, A2AEventData, A2AServer, A2AServerConfig, A2AStreamEvent};
use strands::testing::{MockModel, MockTurn};
use strands::vended_tools::a2a_client::{MakeA2AClientOptions, make_a2a_client};
use strands::{Agent, ContentBlock, ToolResultContent, ToolUseBlock};

fn scripted_server(url: &str, turns: Vec<MockTurn>) -> A2AServer {
    let model = MockModel::from_turns(turns);
    A2AServer::new(
        A2AServerConfig::builder()
            .name("Scripted")
            .description("Answers from a script")
            .http_url(url)
            .agent_factory(move |_| Agent::builder().model(model.clone()).printer(false).build())
            .build(),
    )
    .unwrap()
}

#[tokio::test]
async fn an_a2a_agent_invokes_and_streams_a_strands_server() {
    let http = a2a_server::serve(|url| {
        scripted_server(
            url,
            vec![
                MockTurn::text("Four."),
                MockTurn::content([ContentBlock::text("Hello "), ContentBlock::text("world")]),
            ],
        )
    })
    .await;
    let remote = A2AAgent::new(http.url.as_str());

    let result = remote.invoke("What is 2 + 2?").await.unwrap();
    assert_eq!(result.to_string(), "Four.");
    assert_eq!(remote.name(), Some("Scripted"));
    assert_eq!(remote.description(), Some("Answers from a script"));

    let events: Vec<_> = remote.stream("Greet").map(|event| event.unwrap()).collect().await;
    let kinds: Vec<_> = events
        .iter()
        .map(|event| match event {
            A2AStreamEvent::A2AStreamUpdate(update) => match update.event {
                A2AEventData::Task(_) => "task",
                A2AEventData::Message(_) => "message",
                A2AEventData::StatusUpdate(_) => "statusUpdate",
                A2AEventData::ArtifactUpdate(_) => "artifactUpdate",
            },
            A2AStreamEvent::A2AResult(_) => "result",
            _ => "other",
        })
        .collect();
    assert_eq!(
        kinds,
        [
            "task",
            "artifactUpdate",
            "artifactUpdate",
            "artifactUpdate",
            "statusUpdate",
            "result"
        ]
    );
    let Some(A2AStreamEvent::A2AResult(result)) = events.last() else {
        panic!("{events:?}")
    };
    assert_eq!(result.result.to_string(), "Hello world");
}

#[tokio::test]
async fn the_server_stores_the_streamed_task() {
    let http = a2a_server::serve(|url| scripted_server(url, vec![MockTurn::text("Stored.")])).await;
    let remote = A2AAgent::new(http.url.as_str());
    let events: Vec<_> = remote.stream("Hi").map(|event| event.unwrap()).collect().await;
    let Some(A2AStreamEvent::A2AStreamUpdate(update)) = events.first() else {
        panic!("{events:?}")
    };
    let A2AEventData::Task(task) = &update.event else {
        panic!("{update:?}")
    };

    let response: serde_json::Value = reqwest::Client::new()
        .post(&http.url)
        .header("A2A-Version", "1.0")
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "GetTask", "params": {"id": task.id, "historyLength": 10}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let stored: strands::a2a::types::Task = serde_json::from_value(response["result"].clone()).unwrap();
    assert_eq!(stored.status.state, TaskState::Completed);
    assert_eq!(stored.history.unwrap()[0].parts[0].as_text(), Some("Hi"));
}

#[tokio::test]
async fn an_agent_calls_a_remote_agent_through_the_a2a_client_tool() {
    let http = a2a_server::serve(|url| scripted_server(url, vec![MockTurn::text("Remote says hi.")])).await;
    let tool = make_a2a_client(
        MakeA2AClientOptions::builder()
            .allowed_endpoints([http.url.as_str()])
            .build(),
    )
    .unwrap();
    let orchestrator_model = MockModel::from_turns([
        MockTurn::content([ContentBlock::ToolUse(ToolUseBlock::new(
            "a2a_client",
            "t-1",
            json!({"operation": "send_message", "endpoint": http.url, "message": "Say hi"}),
        ))]),
        MockTurn::text("The remote agent said hi."),
    ]);
    let mut orchestrator = Agent::builder()
        .model(orchestrator_model.clone())
        .tools([tool])
        .printer(false)
        .build()
        .unwrap();
    let result = orchestrator.invoke("Ask the remote agent to say hi").await.unwrap();
    assert_eq!(result.to_string(), "The remote agent said hi.");

    let requests = orchestrator_model.requests();
    let tool_result = requests[1]
        .messages
        .last()
        .unwrap()
        .content
        .iter()
        .find_map(|block| match block {
            ContentBlock::ToolResult(result) => Some(result.clone()),
            _ => None,
        })
        .unwrap();
    let ToolResultContent::Json(json) = &tool_result.content[0] else {
        panic!("{tool_result:?}")
    };
    assert_eq!(
        json.json,
        json!({"message": {"role": "assistant", "content": [{"text": "Remote says hi."}]}})
    );
}

/// A caller's task store, written against the re-exported trait and protocol types only: it
/// counts the tasks it creates, or refuses every write when `down`.
#[derive(Default)]
struct CountingStore {
    inner: strands::a2a::InMemoryTaskStore,
    creates: std::sync::atomic::AtomicUsize,
    down: bool,
}

impl CountingStore {
    fn refuse(&self) -> Result<(), strands::a2a::A2AError> {
        if self.down {
            return Err(strands::a2a::A2AError::unsupported_operation(
                "the task store is read-only",
            ));
        }
        Ok(())
    }
}

#[strands::async_trait]
impl strands::a2a::TaskStore for CountingStore {
    async fn create(&self, task: strands::a2a::types::Task) -> Result<u64, strands::a2a::A2AError> {
        self.refuse()?;
        self.creates.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.inner.create(task).await
    }
    async fn update(&self, task: strands::a2a::types::Task) -> Result<u64, strands::a2a::A2AError> {
        self.refuse()?;
        self.inner.update(task).await
    }
    async fn get(&self, task_id: &str) -> Result<Option<strands::a2a::types::Task>, strands::a2a::A2AError> {
        self.inner.get(task_id).await
    }
    async fn list(
        &self,
        request: &strands::a2a::types::ListTasksRequest,
    ) -> Result<strands::a2a::types::ListTasksResponse, strands::a2a::A2AError> {
        self.inner.list(request).await
    }
    async fn begin_cancel(&self, task_id: &str) -> Result<strands::a2a::types::Task, strands::a2a::A2AError> {
        self.inner.begin_cancel(task_id).await
    }
}

/// The downstream shape: every type comes through `strands`, and the router is named, nested and
/// served with the `strands::a2a::axum` re-export, so a caller needs no axum or a2a-rs dependency.
#[tokio::test]
async fn the_router_is_named_mounted_and_served_through_the_strands_reexports() {
    use std::sync::Arc;
    use strands::a2a::axum::{self, Router, routing::get};
    use strands::a2a::types::{AgentCard, error_code};

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = |name: &str, store: Arc<CountingStore>| {
        let model = MockModel::from_turns([MockTurn::text("Mounted.")]);
        A2AServer::new(
            A2AServerConfig::builder()
                .name(name)
                .http_url(format!("{base}/{name}"))
                .task_store(store)
                .agent_factory(move |_| Agent::builder().model(model.clone()).printer(false).build())
                .build(),
        )
        .unwrap()
    };
    let store = Arc::new(CountingStore::default());
    let up = server("up", store.clone());
    let down = server(
        "down",
        Arc::new(CountingStore {
            down: true,
            ..CountingStore::default()
        }),
    );
    let card: &AgentCard = up.agent_card();
    assert_eq!(card.supported_interfaces[0].url, format!("{base}/up"));

    let mounted: Router = up.router();
    let app: Router = Router::new()
        .route("/health", get(|| async { "ok" }))
        .nest("/up", mounted)
        .nest("/down", down.router());
    let task = tokio::spawn(async move { axum::serve(listener, app).await });

    let health = reqwest::get(format!("{base}/health"))
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(health, "ok");
    let result = A2AAgent::new(format!("{base}/up/")).invoke("Hi").await.unwrap();
    assert_eq!(result.to_string(), "Mounted.");
    assert_eq!(store.creates.load(std::sync::atomic::Ordering::SeqCst), 1);

    match A2AAgent::new(format!("{base}/down/")).invoke("Hi").await {
        Err(strands::Error::A2A(error)) => assert_eq!(error.code, error_code::UNSUPPORTED_OPERATION, "{error:?}"),
        other => panic!("expected Error::A2A, got {other:?}"),
    }
    task.abort();
}
