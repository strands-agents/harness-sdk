use std::collections::HashMap;
use std::sync::Mutex as StdMutex;

use serde_json::json;

use super::*;
use crate::a2a::types::{Role as A2ARole, error_code};
use crate::hooks::{BeforeInvocationEvent, ContentBlockEventData, ModelStreamUpdateEventData};
use crate::models::BoxStream;
use crate::models::streaming::{
    ContentBlockDelta, ModelContentBlockDeltaEvent, ModelContentBlockStartEvent, ModelContentBlockStopEvent,
    ModelMessageStartEvent, ModelMessageStopEvent, ModelStreamEvent, TextDelta,
};
use crate::models::{BaseModelConfig, Model, ModelRequest};
use crate::testing::{MockModel, MockTurn};
use crate::types::{ImageBlock, ImageFormat, ImageSource, JsonValue, Role, StopReason};

/// The events and the error of one execution.
#[derive(Default)]
struct Run {
    events: Vec<A2AEventData>,
    error: Option<A2AError>,
}

impl Run {
    fn json(&self) -> Vec<JsonValue> {
        self.events
            .iter()
            .map(|event| serde_json::to_value(event).unwrap())
            .collect()
    }

    fn artifacts(&self) -> Vec<TaskArtifactUpdateEvent> {
        self.events
            .iter()
            .filter_map(|event| match event {
                A2AEventData::ArtifactUpdate(update) => Some(update.clone()),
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
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    fn unwrap(self) -> Self {
        if let Some(error) = &self.error {
            panic!("execution failed: {error}");
        }
        self
    }
}

async fn collect(mut events: BoxStream<'static, std::result::Result<A2AEventData, A2AError>>) -> Run {
    let mut run = Run::default();
    while let Some(event) = events.next().await {
        match event {
            Ok(event) => run.events.push(event),
            Err(error) => {
                run.error = Some(error);
                break;
            }
        }
    }
    run
}

fn executor_context(context_id: &str, task_id: &str, parts: Vec<Part>) -> ExecutorContext {
    ExecutorContext {
        message: Some(Message {
            message_id: format!("msg-{task_id}"),
            ..Message::new(A2ARole::User, parts)
        }),
        task_id: task_id.to_owned(),
        stored_task: None,
        context_id: context_id.to_owned(),
        metadata: None,
        user: None,
        service_params: HashMap::new(),
        tenant: None,
    }
}

fn ctx_request(context_id: &str, task_id: &str, text: &str) -> ExecutorContext {
    executor_context(context_id, task_id, vec![Part::text(text)])
}

fn request_context(text: &str, task_id: &str) -> ExecutorContext {
    ctx_request("ctx-1", task_id, text)
}

async fn run(executor: &A2AExecutor, context: ExecutorContext) -> Run {
    collect(executor.execute(context)).await
}

fn agent(model: MockModel) -> Agent {
    Agent::builder().model(model).printer(false).build().unwrap()
}

/// An executor whose agents all run on `model`.
fn executor(model: MockModel) -> A2AExecutor {
    A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |_| Ok(agent(model.clone())))
            .build(),
    )
    .unwrap()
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
    let executor = executor(MockModel::from_turns(["Agent response"]));
    let run = run(&executor, request_context("Hello agent", "task-1")).await.unwrap();

    let events = run.json();
    assert_eq!(
        events[0],
        json!({"task": {"id": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_WORKING"},
            "history": [{"messageId": "msg-task-1", "role": "ROLE_USER", "parts": [{"text": "Hello agent"}]}]}})
    );
    let artifacts = run.artifacts();
    assert!(artifacts.len() >= 2);
    let first = serde_json::to_value(&artifacts[0]).unwrap();
    let artifact_id = artifacts[0].artifact.artifact_id.clone();
    assert_eq!(
        first,
        json!({
            "taskId": "task-1", "contextId": "ctx-1",
            "artifact": {"artifactId": artifact_id, "parts": [{"text": "Agent response"}]},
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
    assert_eq!(
        events.last().unwrap(),
        &json!({"statusUpdate": {"taskId": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_COMPLETED"}}})
    );
}

#[tokio::test]
async fn sets_append_to_true_for_subsequent_chunks_after_the_first() {
    let turn = MockTurn::content([ContentBlock::text("First"), ContentBlock::text("Second")]);
    let executor = executor(MockModel::from_turns([turn]));
    let artifacts = run(&executor, request_context("Hello", "task-1"))
        .await
        .unwrap()
        .artifacts();
    assert_eq!(artifacts.len(), 3);
    let appends: Vec<_> = artifacts.iter().map(|update| update.append).collect();
    assert_eq!(appends, [Some(false), Some(true), Some(true)]);
    assert_eq!(artifacts[2].last_chunk, Some(true));
}

#[tokio::test]
async fn converts_a2a_parts_to_content_blocks_and_passes_to_stream() {
    let model = MockModel::from_turns(["Response"]);
    let executor = executor(model.clone());
    let parts = vec![Part::text("Line 1"), Part::url("file://test.txt"), Part::text("Line 2")];
    run(&executor, executor_context("ctx-1", "task-1", parts))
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
    let seen = Arc::new(StdMutex::new(None));
    let recorded = seen.clone();
    let executor = A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |_| {
                let agent = agent(MockModel::from_turns(["Response"]));
                let recorded = recorded.clone();
                agent.add_hook(move |event: &mut BeforeInvocationEvent<'_>| {
                    *recorded.lock().unwrap() = event.invocation_state().get::<RequestContext>();
                });
                Ok(agent)
            })
            .build(),
    )
    .unwrap();
    let context = request_context("hello", "task-42");
    let expected = RequestContext {
        task_id: "task-42".to_owned(),
        context_id: "ctx-1".to_owned(),
        user_message: context.message.clone().unwrap(),
        task: None,
    };
    run(&executor, context).await.unwrap();
    assert_eq!(seen.lock().unwrap().as_ref(), Some(&expected));
}

#[tokio::test]
async fn re_throws_when_agent_throws_publishing_only_the_initial_task_event() {
    let turn = MockTurn::error(|| Error::other("Agent failed"));
    let executor = executor(MockModel::from_turns([turn]));
    let run = run(&executor, request_context("Hello", "task-1")).await;
    let error = run.error.as_ref().unwrap();
    assert_eq!(error.code, error_code::INTERNAL_ERROR);
    assert!(error.message.contains("Agent failed"), "{error}");
    assert_eq!(
        run.json(),
        [
            json!({"task": {"id": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_WORKING"},
            "history": [{"messageId": "msg-task-1", "role": "ROLE_USER", "parts": [{"text": "Hello"}]}]}})
        ]
    );
}

#[test]
fn publishes_image_content_blocks_as_separate_file_artifacts() {
    // Rust providers stream text, not images, so the events come straight to the publisher, as
    // the TS test streams them from a stub agent.
    let image_bytes = vec![137, 80, 78, 71];
    let request = RequestContext {
        task_id: "task-1".to_owned(),
        context_id: "ctx-1".to_owned(),
        user_message: Message::new(A2ARole::User, vec![Part::text("Hi")]),
        task: None,
    };
    let mut publisher = ArtifactPublisher::new(&request);
    let mut events = Vec::new();
    let delta = ModelStreamEvent::from(ModelContentBlockDeltaEvent::new(ContentBlockDelta::from(
        TextDelta::new("Here is the image:"),
    )));
    events.extend(
        publisher.publish(&AgentStreamEvent::ModelStreamUpdate(ModelStreamUpdateEventData::new(
            delta,
        ))),
    );
    let image = ContentBlock::Image(ImageBlock::new(
        ImageFormat::Png,
        ImageSource::Bytes(image_bytes.clone()),
    ));
    events.extend(publisher.publish(&AgentStreamEvent::ContentBlock(ContentBlockEventData::new(image))));
    events.extend(
        publisher.publish(&AgentStreamEvent::ContentBlock(ContentBlockEventData::new(
            ContentBlock::text("Here is the image:"),
        ))),
    );
    events.extend(publisher.finish(None));

    let artifacts = Run { events, error: None }.artifacts();
    assert_eq!(artifacts.len(), 3);
    assert_eq!(artifacts[0].artifact.parts, vec![Part::text("Here is the image:")]);
    assert_ne!(artifacts[1].artifact.artifact_id, artifacts[0].artifact.artifact_id);
    assert_eq!(
        (artifacts[1].append, artifacts[1].last_chunk),
        (Some(false), Some(true))
    );
    assert_eq!(
        artifacts[1].artifact.parts,
        vec![Part::raw(image_bytes).with_media_type("image/png")]
    );
    assert_eq!(artifacts[2].last_chunk, Some(true));
}

#[tokio::test]
async fn throws_request_malformed_when_parts_produce_no_content_blocks() {
    let executor = executor(MockModel::from_turns(["Response"]));
    let run = run(&executor, executor_context("ctx-1", "task-1", Vec::new())).await;
    let error = run.error.unwrap();
    assert_eq!(error.to_string(), "No content blocks available");
    assert_eq!(error.code, error_code::INVALID_PARAMS);
    assert!(run.events.is_empty());
}

/// A model turn that would take an hour, so a run on it is still in its model call when canceled.
fn hanging_turn() -> MockTurn {
    MockTurn::text("never").with_delay(std::time::Duration::from_secs(3600))
}

/// A cancel request for a task, as the a2a-rs handler sends it: no message.
fn cancel_context(context_id: &str, task_id: &str) -> ExecutorContext {
    ExecutorContext {
        message: None,
        ..ctx_request(context_id, task_id, "")
    }
}

/// Waits, in real time, until `done` holds.
async fn eventually(done: impl Fn() -> bool) {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while !done() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("condition not reached");
}

/// The run of an execution started in the background.
async fn finished(execution: tokio::task::JoinHandle<Run>) -> Run {
    tokio::time::timeout(std::time::Duration::from_secs(10), execution)
        .await
        .expect("the canceled run did not stop")
        .unwrap()
}

/// Asserts `run` is exactly the one `canceled` status update `cancel` emits for the task.
fn assert_canceled_status(run: &Run, task_id: &str) {
    assert!(run.error.is_none(), "{:?}", run.error);
    let [A2AEventData::StatusUpdate(update)] = run.events.as_slice() else {
        panic!("{:?}", run.json())
    };
    assert_eq!(update.task_id, task_id);
    assert_eq!(update.status.state, TaskState::Canceled);
    let message = update.status.message.as_ref().unwrap();
    assert_eq!(message.parts[0].as_text(), Some("Task cancelled by client request"));
    assert_eq!(message.task_id.as_deref(), Some(task_id));
}

/// An executor whose agents run on `model`, with the `sleep` tool, and log `tool` when a tool
/// starts and the stop reason of each invocation.
fn recording_executor(model: MockModel) -> (A2AExecutor, Arc<StdMutex<Vec<String>>>) {
    let log = Arc::new(StdMutex::new(Vec::new()));
    let recorded = log.clone();
    let executor = A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |_| {
                let agent = Agent::builder()
                    .model(model.clone())
                    .tools([crate::vended_tools::sleep::sleep()])
                    .printer(false)
                    .build()?;
                let tools = recorded.clone();
                agent.add_hook(move |_: &mut crate::hooks::BeforeToolCallEvent| {
                    tools.lock().unwrap().push("tool".to_owned());
                });
                let stops = recorded.clone();
                agent.add_hook(move |event: &mut crate::hooks::AgentResultEvent<'_>| {
                    stops.lock().unwrap().push(event.result().stop_reason().to_string());
                });
                Ok(agent)
            })
            .build(),
    )
    .unwrap();
    (executor, log)
}

fn running_tasks(executor: &A2AExecutor) -> usize {
    lock(&executor.inner.running).len()
}

#[tokio::test]
async fn cancel_stops_the_running_model_call_and_the_context_answers_its_next_message() {
    let model = MockModel::from_turns([hanging_turn(), MockTurn::text("after")]);
    let (executor, log) = recording_executor(model.clone());
    let execution = tokio::spawn(collect(executor.execute(ctx_request("ctx-A", "a-1", "first"))));
    eventually(|| model.requests().len() == 1).await;

    assert_canceled_status(&collect(executor.cancel(cancel_context("ctx-A", "a-1"))).await, "a-1");
    let canceled = finished(execution).await.unwrap();
    assert!(
        matches!(canceled.events.as_slice(), [A2AEventData::Task(task)] if task.status.state == TaskState::Working),
        "the run emits nothing after its working task: {:?}",
        canceled.json()
    );
    assert_eq!(*log.lock().unwrap(), ["cancelled"]);
    assert_eq!(running_tasks(&executor), 0);

    let next = run(&executor, ctx_request("ctx-A", "a-2", "second")).await.unwrap();
    assert_eq!(final_state(&next), Some(TaskState::Completed));
    assert_eq!(next.artifact_texts().concat(), "after");
    let history = &model.requests()[1].messages;
    assert_eq!(history.len(), 3, "the context kept the canceled turn");
    assert_eq!(
        history[1].content[0].as_text(),
        Some("Task cancelled by client request")
    );
}

#[tokio::test]
async fn cancel_stops_a_running_tool() {
    let sleep_turn = MockTurn::content([ContentBlock::from(crate::types::ToolUseBlock::new(
        "sleep",
        "tool-1",
        json!({"duration": 60}),
    ))]);
    let model = MockModel::from_turns([sleep_turn]);
    let (executor, log) = recording_executor(model.clone());
    let execution = tokio::spawn(collect(executor.execute(ctx_request("ctx-A", "a-1", "nap"))));
    eventually(|| log.lock().unwrap().as_slice() == ["tool"]).await;

    assert_canceled_status(&collect(executor.cancel(cancel_context("ctx-A", "a-1"))).await, "a-1");
    let canceled = finished(execution).await.unwrap();
    assert_eq!(canceled.events.len(), 1, "only the working task: {:?}", canceled.json());
    assert_eq!(*log.lock().unwrap(), ["tool", "cancelled"]);
    assert_eq!(
        model.requests().len(),
        1,
        "the canceled tool never returned to the model"
    );
}

#[tokio::test]
async fn cancel_leaves_another_context_running() {
    let hanging = MockModel::from_turns([hanging_turn()]);
    let factory_model = hanging.clone();
    let executor = A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |context_id| {
                if context_id == "ctx-A" {
                    Ok(agent(factory_model.clone()))
                } else {
                    Ok(agent(MockModel::from_turns([
                        MockTurn::text("B done").with_delay(std::time::Duration::from_millis(200))
                    ])))
                }
            })
            .build(),
    )
    .unwrap();
    let a = tokio::spawn(collect(executor.execute(ctx_request("ctx-A", "a-1", "first"))));
    let b = tokio::spawn(collect(executor.execute(ctx_request("ctx-B", "b-1", "other"))));
    eventually(|| hanging.requests().len() == 1 && running_tasks(&executor) == 2).await;

    collect(executor.cancel(cancel_context("ctx-A", "a-1"))).await;
    assert_eq!(finished(a).await.unwrap().events.len(), 1);
    let b = finished(b).await.unwrap();
    assert_eq!(final_state(&b), Some(TaskState::Completed));
    assert_eq!(b.artifact_texts().concat(), "B done");
}

#[tokio::test]
async fn a_task_canceled_while_queued_behind_its_context_never_reaches_the_model() {
    let model = MockModel::from_turns([hanging_turn(), MockTurn::text("unused")]);
    let (executor, log) = recording_executor(model.clone());
    let first = tokio::spawn(collect(executor.execute(ctx_request("ctx-A", "a-1", "first"))));
    eventually(|| model.requests().len() == 1).await;
    let queued = tokio::spawn(collect(executor.execute(ctx_request("ctx-A", "a-2", "second"))));
    eventually(|| running_tasks(&executor) == 2).await;

    assert_canceled_status(&collect(executor.cancel(cancel_context("ctx-A", "a-2"))).await, "a-2");
    let queued = finished(queued).await.unwrap();
    assert_eq!(queued.events.len(), 1, "{:?}", queued.json());
    assert!(!first.is_finished(), "the running task is untouched");

    collect(executor.cancel(cancel_context("ctx-A", "a-1"))).await;
    finished(first).await.unwrap();
    assert_eq!(model.requests().len(), 1);
    assert_eq!(*log.lock().unwrap(), ["cancelled"]);
    assert_eq!(running_tasks(&executor), 0);
}

#[tokio::test]
async fn cancel_without_a_running_task_only_emits_canceled() {
    let model = MockModel::from_turns(["done"]);
    let (executor, log) = recording_executor(model);
    run(&executor, ctx_request("ctx-A", "a-1", "Hi")).await.unwrap();
    assert_eq!(running_tasks(&executor), 0);
    for task_id in ["a-1", "a-1", "unknown"] {
        assert_canceled_status(
            &collect(executor.cancel(cancel_context("ctx-A", task_id))).await,
            task_id,
        );
    }
    assert_eq!(*log.lock().unwrap(), ["endTurn"]);
    assert_eq!(running_tasks(&executor), 0);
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
        run(&executor, ctx_request(context, task, "hi")).await.unwrap();
    }
    assert_eq!(*built.lock().unwrap(), ["ctx-A", "ctx-B"]);
}

async fn assert_isolates_contexts(executor: &A2AExecutor) {
    let bus = run(executor, ctx_request("ctx-A", "a-1", "SECRET-AAAA")).await.unwrap();
    assert!(
        bus.artifact_texts()
            .iter()
            .any(|text| text.contains("ECHO[1]:") && text.contains("SECRET-AAAA"))
    );

    let bus = run(executor, ctx_request("ctx-A", "a-2", "again")).await.unwrap();
    assert!(
        bus.artifact_texts().iter().any(|text| text.contains("ECHO[3]:")),
        "{:?}",
        bus.artifact_texts()
    );

    let bus = run(executor, ctx_request("ctx-B", "b-1", "hello")).await.unwrap();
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
        run(&executor, ctx_request(context, task, "hi")).await.unwrap();
    }
    assert_eq!(*built.lock().unwrap(), ["ctx-A", "ctx-B", "ctx-C", "ctx-B"]);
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
    let (one, two) = (
        ctx_request("ctx-A", "a-1", "first"),
        ctx_request("ctx-A", "a-2", "second"),
    );
    let (a, b) = tokio::join!(run(&executor, one), run(&executor, two));
    a.unwrap();
    b.unwrap();
    // The second model call saw the whole first turn: the requests ran one after the other.
    let requests = model.requests();
    assert_eq!(requests[1].messages.len(), 3);
}

/// A model turn that calls `handoff_to_user`, so the run stops on an interrupt.
fn handoff_turn() -> MockTurn {
    MockTurn::content([ContentBlock::from(crate::types::ToolUseBlock::new(
        "handoff_to_user",
        "tool-1",
        json!({"message": "Which city?"}),
    ))])
}

/// An agent on `model` that can hand off to the user.
fn handoff_agent(model: MockModel) -> Result<Agent> {
    Agent::builder()
        .model(model)
        .tools([crate::vended_tools::handoff_to_user::handoff_to_user()])
        .printer(false)
        .build()
}

fn final_state(run: &Run) -> Option<TaskState> {
    run.events.iter().rev().find_map(|event| match event {
        A2AEventData::StatusUpdate(update) => Some(update.status.state.clone()),
        _ => None,
    })
}

/// An executor where `ctx-A` runs on `model` with the handoff tool and every other context echoes;
/// it records each context it builds an agent for.
fn handoff_executor(model: MockModel) -> (A2AExecutor, Arc<StdMutex<Vec<String>>>) {
    let built = Arc::new(StdMutex::new(Vec::new()));
    let calls = built.clone();
    let executor = A2AExecutor::new(
        A2AExecutorOptions::builder()
            .agent_factory(move |context_id| {
                calls.lock().unwrap().push(context_id.to_owned());
                if context_id == "ctx-A" {
                    handoff_agent(model.clone())
                } else {
                    echo_agent()
                }
            })
            .build(),
    )
    .unwrap();
    (executor, built)
}

#[tokio::test]
async fn fails_an_interrupted_run_and_gives_the_next_message_a_new_agent() {
    let model = MockModel::from_turns([handoff_turn(), MockTurn::text("fresh")]);
    let (executor, built) = handoff_executor(model.clone());
    let interrupted = run(&executor, ctx_request("ctx-A", "a-1", "Book a trip"))
        .await
        .unwrap();
    assert_eq!(final_state(&interrupted), Some(TaskState::Failed));
    assert!(!interrupted.events.iter().any(
        |event| matches!(event, A2AEventData::StatusUpdate(update) if update.status.state == TaskState::Completed)
    ));

    let next = run(&executor, ctx_request("ctx-A", "a-2", "Paris")).await.unwrap();
    assert_eq!(final_state(&next), Some(TaskState::Completed));
    assert_eq!(next.artifact_texts().concat(), "fresh");
    assert_eq!(
        model.requests()[1].messages.len(),
        1,
        "the new agent starts with no history"
    );
    assert_eq!(*built.lock().unwrap(), ["ctx-A", "ctx-A"]);
}

#[tokio::test]
async fn an_interrupt_leaves_other_contexts_and_their_history_alone() {
    let model = MockModel::from_turns([handoff_turn()]);
    let (executor, built) = handoff_executor(model);
    run(&executor, ctx_request("ctx-B", "b-1", "hello")).await.unwrap();
    let interrupted = run(&executor, ctx_request("ctx-A", "a-1", "Book a trip"))
        .await
        .unwrap();
    assert_eq!(final_state(&interrupted), Some(TaskState::Failed));
    let after = run(&executor, ctx_request("ctx-B", "b-2", "again")).await.unwrap();
    assert!(
        after.artifact_texts().concat().starts_with("ECHO[3]:"),
        "{:?}",
        after.artifact_texts()
    );
    assert_eq!(*built.lock().unwrap(), ["ctx-B", "ctx-A"]);
}

#[tokio::test]
async fn repeated_interrupts_never_reuse_an_interrupted_agent() {
    let model = MockModel::from_turns([handoff_turn(), handoff_turn(), MockTurn::text("done")]);
    let (executor, built) = handoff_executor(model.clone());
    for task in ["a-1", "a-2"] {
        let interrupted = run(&executor, ctx_request("ctx-A", task, "Book a trip")).await.unwrap();
        assert_eq!(final_state(&interrupted), Some(TaskState::Failed), "{task}");
    }
    let last = run(&executor, ctx_request("ctx-A", "a-3", "Paris")).await.unwrap();
    assert_eq!(final_state(&last), Some(TaskState::Completed));
    assert!(model.requests().iter().all(|request| request.messages.len() == 1));
    assert_eq!(*built.lock().unwrap(), ["ctx-A", "ctx-A", "ctx-A"]);
}

#[tokio::test(start_paused = true)]
async fn a_message_queued_behind_an_interrupted_run_gets_a_new_agent() {
    let model = MockModel::from_turns([
        handoff_turn().with_delay(std::time::Duration::from_millis(30)),
        MockTurn::text("fresh"),
    ]);
    let (executor, built) = handoff_executor(model.clone());
    let (interrupted, queued) = tokio::join!(
        run(&executor, ctx_request("ctx-A", "a-1", "Book a trip")),
        run(&executor, ctx_request("ctx-A", "a-2", "Paris")),
    );
    assert_eq!(final_state(&interrupted.unwrap()), Some(TaskState::Failed));
    let queued = queued.unwrap();
    assert_eq!(final_state(&queued), Some(TaskState::Completed));
    assert_eq!(queued.artifact_texts().concat(), "fresh");
    assert_eq!(
        model.requests()[1].messages.len(),
        1,
        "the queued message ran on a new agent"
    );
    assert_eq!(*built.lock().unwrap(), ["ctx-A", "ctx-A"]);
}
