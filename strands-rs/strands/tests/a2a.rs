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
            "statusUpdate",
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
