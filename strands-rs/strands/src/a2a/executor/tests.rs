use std::sync::Mutex as StdMutex;

use serde_json::json;

use super::*;
use crate::a2a::types::{FileContent, FileWithBytes, FileWithUri, Role as A2ARole};
use crate::hooks::{BeforeInvocationEvent, ContentBlockEventData, ModelStreamUpdateEventData};
use crate::models::BoxStream;
use crate::models::streaming::{
    ContentBlockDelta, ModelContentBlockDeltaEvent, ModelContentBlockStartEvent, ModelContentBlockStopEvent,
    ModelMessageStartEvent, ModelMessageStopEvent, ModelStreamEvent, TextDelta,
};
use crate::models::{BaseModelConfig, Model, ModelRequest};
use crate::session::{SessionManager, SessionManagerConfig};
use crate::storage::InMemoryStorage;
use crate::testing::{MockModel, MockTurn};
use crate::types::{ImageBlock, ImageFormat, ImageSource, JsonValue, Role, StopReason};

/// Records every published event.
#[derive(Default)]
struct RecordingBus(StdMutex<Vec<A2AEventData>>);

impl ExecutionEventBus for RecordingBus {
    fn publish(&self, event: A2AEventData) {
        self.0.lock().unwrap().push(event);
    }
}

impl RecordingBus {
    fn events(&self) -> Vec<A2AEventData> {
        self.0.lock().unwrap().clone()
    }

    fn json(&self) -> Vec<JsonValue> {
        self.events()
            .iter()
            .map(|event| serde_json::to_value(event).unwrap())
            .collect()
    }

    fn artifacts(&self) -> Vec<TaskArtifactUpdateEvent> {
        self.events()
            .into_iter()
            .filter_map(|event| match event {
                A2AEventData::ArtifactUpdate(update) => Some(update),
                _ => None,
            })
            .collect()
    }

    fn artifact_texts(&self) -> Vec<String> {
        self.artifacts()
            .iter()
            .flat_map(|update| {
                update
                    .artifact
                    .parts
                    .iter()
                    .filter_map(|part| part.as_text().map(str::to_owned))
            })
            .collect()
    }
}

fn request_context(text: &str, task_id: &str) -> RequestContext {
    let message = Message::new("msg-1", A2ARole::User, vec![Part::text(text)]);
    RequestContext::new(task_id, "ctx-1", message)
}

fn ctx_request(context_id: &str, task_id: &str, text: &str) -> RequestContext {
    let message = Message::new(format!("msg-{task_id}"), A2ARole::User, vec![Part::text(text)]);
    RequestContext::new(task_id, context_id, message)
}

fn agent(model: MockModel) -> Agent {
    Agent::builder().model(model).printer(false).build().unwrap()
}

fn shared(agent: Agent) -> A2AExecutor {
    A2AExecutor::new(A2AExecutorOptions::builder().agent(agent).build()).unwrap()
}

/// Echoes the latest user text as `ECHO[<history length>]: <text>`, so history growth shows.
struct EchoModel;

#[async_trait::async_trait]
impl Model for EchoModel {
    fn stream(&self, request: ModelRequest) -> BoxStream<'static, Result<ModelStreamEvent>> {
        let last_text = request
            .messages
            .iter()
            .rev()
            .find(|message| message.role == Role::User)
            .and_then(|message| message.content.iter().find_map(ContentBlock::as_text))
            .unwrap_or_default()
            .to_owned();
        let reply = format!("ECHO[{}]: {last_text}", request.messages.len());
        let events: Vec<ModelStreamEvent> = vec![
            ModelMessageStartEvent::new(Role::Assistant).into(),
            ModelContentBlockStartEvent::new().into(),
            ModelContentBlockDeltaEvent::new(ContentBlockDelta::from(TextDelta::new(reply))).into(),
            ModelContentBlockStopEvent::new().into(),
            ModelMessageStopEvent::new(StopReason::EndTurn).into(),
        ];
        Box::pin(futures::stream::iter(events.into_iter().map(Ok)))
    }

    fn get_config(&self) -> BaseModelConfig {
        BaseModelConfig::default()
    }

    fn update_config(&self, _config: BaseModelConfig) -> Result<()> {
        Ok(())
    }
}

fn echo_agent() -> Result<Agent> {
    Agent::builder().model(EchoModel).printer(false).build()
}

#[tokio::test]
async fn streams_text_deltas_as_artifact_chunks_and_publishes_completed_status() {
    let executor = shared(agent(MockModel::from_turns(["Agent response"])));
    let bus = RecordingBus::default();
    executor
        .execute(&request_context("Hello agent", "task-1"), &bus)
        .await
        .unwrap();

    let events = bus.json();
    assert_eq!(
        events[0],
        json!({"kind": "task", "id": "task-1", "contextId": "ctx-1", "status": {"state": "working"}})
    );
    let artifacts = bus.artifacts();
    assert!(artifacts.len() >= 2);
    let first = serde_json::to_value(&artifacts[0]).unwrap();
    let artifact_id = artifacts[0].artifact.artifact_id.clone();
    assert_eq!(
        first,
        json!({
            "kind": "artifact-update", "taskId": "task-1", "contextId": "ctx-1",
            "artifact": {"artifactId": artifact_id, "parts": [{"kind": "text", "text": "Agent response"}]},
            "append": false
        })
    );
    let last = artifacts.last().unwrap();
    assert_eq!((last.append, last.last_chunk), (Some(true), Some(true)));
    assert!(
        artifacts
            .iter()
            .all(|update| update.artifact.artifact_id == artifact_id)
    );
    let statuses: Vec<_> = events.iter().filter(|event| event["kind"] == "status-update").collect();
    assert_eq!(
        statuses,
        [
            &json!({"kind": "status-update", "taskId": "task-1", "contextId": "ctx-1", "status": {"state": "completed"}, "final": true})
        ]
    );
}

#[tokio::test]
async fn sets_append_to_true_for_subsequent_chunks_after_the_first() {
    let turn = MockTurn::content([ContentBlock::text("First"), ContentBlock::text("Second")]);
    let executor = shared(agent(MockModel::from_turns([turn])));
    let bus = RecordingBus::default();
    executor
        .execute(&request_context("Hello", "task-1"), &bus)
        .await
        .unwrap();

    let artifacts = bus.artifacts();
    assert_eq!(artifacts.len(), 3);
    let appends: Vec<_> = artifacts.iter().map(|update| update.append).collect();
    assert_eq!(appends, [Some(false), Some(true), Some(true)]);
    assert_eq!(artifacts[2].last_chunk, Some(true));
}

#[tokio::test]
async fn converts_a2a_parts_to_content_blocks_and_passes_to_stream() {
    let model = MockModel::from_turns(["Response"]);
    let executor = shared(agent(model.clone()));
    let message = Message::new(
        "msg-1",
        A2ARole::User,
        vec![
            Part::text("Line 1"),
            Part::file(FileWithUri::new("file://test.txt")),
            Part::text("Line 2"),
        ],
    );
    executor
        .execute(
            &RequestContext::new("task-1", "ctx-1", message),
            &RecordingBus::default(),
        )
        .await
        .unwrap();

    let request = &model.requests()[0];
    assert_eq!(
        request.messages.last().unwrap().content,
        vec![
            ContentBlock::text("Line 1"),
            ContentBlock::text("[File: file (file://test.txt)]"),
            ContentBlock::text("Line 2"),
        ]
    );
}

#[tokio::test]
async fn forwards_the_a2a_request_context_to_the_agent_via_invocation_state() {
    let agent = agent(MockModel::from_turns(["Response"]));
    let seen = Arc::new(StdMutex::new(None));
    let recorded = seen.clone();
    agent.add_hook(move |event: &mut BeforeInvocationEvent<'_>| {
        *recorded.lock().unwrap() = event.invocation_state().get::<RequestContext>();
    });
    let executor = shared(agent);
    let context = request_context("hello", "task-42");
    executor.execute(&context, &RecordingBus::default()).await.unwrap();
    assert_eq!(seen.lock().unwrap().as_ref(), Some(&context));
}

#[tokio::test]
async fn re_throws_when_agent_throws_publishing_only_the_initial_task_event() {
    let turn = MockTurn::error(|| Error::other("Agent failed"));
    let executor = shared(agent(MockModel::from_turns([turn])));
    let bus = RecordingBus::default();
    let error = executor
        .execute(&request_context("Hello", "task-1"), &bus)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("Agent failed"), "{error}");
    assert_eq!(
        bus.json(),
        [json!({"kind": "task", "id": "task-1", "contextId": "ctx-1", "status": {"state": "working"}})]
    );
}

#[test]
fn publishes_image_content_blocks_as_separate_file_artifacts() {
    // Rust providers stream text, not images, so the events come straight to the publisher, as
    // the TS test streams them from a stub agent.
    let image_bytes = vec![137, 80, 78, 71];
    let bus = RecordingBus::default();
    let mut publisher = ArtifactPublisher::new("task-1", "ctx-1");
    let delta = ModelStreamEvent::from(ModelContentBlockDeltaEvent::new(ContentBlockDelta::from(
        TextDelta::new("Here is the image:"),
    )));
    publisher.publish(
        &AgentStreamEvent::ModelStreamUpdate(ModelStreamUpdateEventData::new(delta)),
        &bus,
    );
    let image = ContentBlock::Image(ImageBlock::new(
        ImageFormat::Png,
        ImageSource::Bytes(image_bytes.clone()),
    ));
    publisher.publish(&AgentStreamEvent::ContentBlock(ContentBlockEventData::new(image)), &bus);
    publisher.publish(
        &AgentStreamEvent::ContentBlock(ContentBlockEventData::new(ContentBlock::text("Here is the image:"))),
        &bus,
    );
    publisher.finish(None, &bus);

    let artifacts = bus.artifacts();
    assert_eq!(artifacts.len(), 3);
    assert_eq!(artifacts[0].artifact.parts, vec![Part::text("Here is the image:")]);
    assert_ne!(artifacts[1].artifact.artifact_id, artifacts[0].artifact.artifact_id);
    assert_eq!(
        (artifacts[1].append, artifacts[1].last_chunk),
        (Some(false), Some(true))
    );
    assert_eq!(
        artifacts[1].artifact.parts,
        vec![Part::file(FileContent::Bytes(
            FileWithBytes::new(crate::types::media::base64_bytes::encode(&image_bytes)).with_mime_type("image/png")
        ))]
    );
    assert_eq!(artifacts[2].last_chunk, Some(true));
}

#[tokio::test]
async fn throws_invalid_request_when_parts_produce_no_content_blocks() {
    let executor = shared(agent(MockModel::from_turns(["Response"])));
    let bus = RecordingBus::default();
    let context = RequestContext::new("task-1", "ctx-1", Message::new("msg-1", A2ARole::User, Vec::new()));
    let error = executor.execute(&context, &bus).await.unwrap_err();
    assert_eq!(error.to_string(), "No content blocks available");
    let Error::A2A(error) = error else { panic!("{error:?}") };
    assert_eq!(error.code, crate::a2a::INVALID_REQUEST);
    assert!(bus.events().is_empty());
}

#[tokio::test]
async fn cancel_task_throws_unsupported_operation() {
    let executor = shared(agent(MockModel::from_turns([""])));
    let bus = RecordingBus::default();
    let error = executor.cancel_task("task-1", &bus).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Unsupported operation: Task cancellation is not supported"
    );
    assert!(bus.events().is_empty());
}

#[test]
fn throws_when_neither_agent_nor_agent_factory_is_provided() {
    let error = A2AExecutor::new(A2AExecutorOptions::default()).unwrap_err();
    assert_eq!(error.to_string(), "Provide exactly one of 'agent' or 'agentFactory'.");
}

#[test]
fn throws_when_both_agent_and_agent_factory_are_provided() {
    let options = A2AExecutorOptions::builder()
        .agent(agent(MockModel::new()))
        .agent_factory(|_| echo_agent())
        .build();
    let error = A2AExecutor::new(options).unwrap_err();
    assert_eq!(error.to_string(), "Provide exactly one of 'agent' or 'agentFactory'.");
}

#[test]
fn throws_when_max_contexts_is_less_than_1() {
    let options = A2AExecutorOptions::builder()
        .agent_factory(|_| echo_agent())
        .max_contexts(0)
        .build();
    let error = A2AExecutor::new(options).unwrap_err();
    assert!(error.to_string().contains("maxContexts must be at least 1"), "{error}");
}

#[tokio::test]
async fn builds_one_agent_per_context_and_reuses_it_within_a_context() {
    let built = Arc::new(StdMutex::new(Vec::new()));
    let calls = built.clone();
    let executor = A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |context_id| {
                calls.lock().unwrap().push(context_id.to_owned());
                echo_agent()
            })
            .build(),
    )
    .unwrap();
    for (context, task) in [("ctx-A", "a-1"), ("ctx-A", "a-2"), ("ctx-B", "b-1")] {
        executor
            .execute(&ctx_request(context, task, "hi"), &RecordingBus::default())
            .await
            .unwrap();
    }
    assert_eq!(*built.lock().unwrap(), ["ctx-A", "ctx-B"]);
}

async fn assert_isolates_contexts(executor: &A2AExecutor) {
    let bus = RecordingBus::default();
    executor
        .execute(&ctx_request("ctx-A", "a-1", "SECRET-AAAA"), &bus)
        .await
        .unwrap();
    assert!(
        bus.artifact_texts()
            .iter()
            .any(|text| text.contains("ECHO[1]:") && text.contains("SECRET-AAAA"))
    );

    let bus = RecordingBus::default();
    executor
        .execute(&ctx_request("ctx-A", "a-2", "again"), &bus)
        .await
        .unwrap();
    assert!(
        bus.artifact_texts().iter().any(|text| text.contains("ECHO[3]:")),
        "{:?}",
        bus.artifact_texts()
    );

    let bus = RecordingBus::default();
    executor
        .execute(&ctx_request("ctx-B", "b-1", "hello"), &bus)
        .await
        .unwrap();
    let texts = bus.artifact_texts();
    assert!(texts.iter().any(|text| text.contains("ECHO[1]:")), "{texts:?}");
    assert!(!texts.iter().any(|text| text.contains("SECRET-AAAA")), "{texts:?}");
}

#[tokio::test]
async fn isolates_history_across_contexts_and_continues_it_within_one() {
    let executor = A2AExecutor::new(A2AExecutorOptions::builder().agent_factory(|_| echo_agent()).build()).unwrap();
    assert_isolates_contexts(&executor).await;
}

#[tokio::test]
async fn evicts_the_least_recently_used_context_beyond_max_contexts() {
    let built = Arc::new(StdMutex::new(Vec::new()));
    let calls = built.clone();
    let executor = A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |context_id| {
                calls.lock().unwrap().push(context_id.to_owned());
                echo_agent()
            })
            .max_contexts(2)
            .build(),
    )
    .unwrap();
    for (context, task) in [
        ("ctx-A", "a-1"),
        ("ctx-B", "b-1"),
        ("ctx-A", "a-2"),
        ("ctx-C", "c-1"),
        ("ctx-B", "b-2"),
    ] {
        executor
            .execute(&ctx_request(context, task, "hi"), &RecordingBus::default())
            .await
            .unwrap();
    }
    assert_eq!(*built.lock().unwrap(), ["ctx-A", "ctx-B", "ctx-C", "ctx-B"]);
}

#[tokio::test]
async fn isolates_history_across_contexts_via_snapshot_swapping() {
    let executor = shared(echo_agent().unwrap());
    assert_isolates_contexts(&executor).await;
}

#[test]
fn throws_when_a_single_agent_has_a_session_manager() {
    let manager = SessionManager::new(SessionManagerConfig {
        storage: Some(Arc::new(InMemoryStorage::new())),
        ..SessionManagerConfig::default()
    })
    .unwrap();
    let agent = Agent::builder()
        .model(EchoModel)
        .printer(false)
        .session_manager(manager)
        .build()
        .unwrap();
    let error = A2AExecutor::new(A2AExecutorOptions::builder().agent(agent).build()).unwrap_err();
    assert!(error.to_string().contains("sessionManager is not supported"), "{error}");
}

#[tokio::test(start_paused = true)]
async fn serializes_requests_within_one_context() {
    let model = MockModel::from_turns([
        MockTurn::text("one").with_delay(std::time::Duration::from_millis(30)),
        MockTurn::text("two"),
    ]);
    let factory_model = model.clone();
    let executor = A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |_| Ok(agent(factory_model.clone())))
            .build(),
    )
    .unwrap();
    let (first, second) = (RecordingBus::default(), RecordingBus::default());
    let (one, two) = (
        ctx_request("ctx-A", "a-1", "first"),
        ctx_request("ctx-A", "a-2", "second"),
    );
    let (a, b) = tokio::join!(executor.execute(&one, &first), executor.execute(&two, &second));
    a.unwrap();
    b.unwrap();
    // The second model call saw the whole first turn: the requests ran one after the other.
    let requests = model.requests();
    assert_eq!(requests[1].messages.len(), 3);
}
