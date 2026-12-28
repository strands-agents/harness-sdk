//! [`A2AExecutor`]: runs a Strands [`Agent`] for A2A requests and streams its output as A2A
//! events.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};

use ::a2a_server::{AgentExecutor, ExecutorContext};
use futures::StreamExt;
use futures::stream::BoxStream;
use indexmap::IndexMap;

use super::A2AEventData;
use super::adapters::{content_blocks_to_parts, parts_to_content_blocks};
use super::types::{
    A2AError, Artifact, Message, Part, Role, Task, TaskArtifactUpdateEvent, TaskState, TaskStatus,
    TaskStatusUpdateEvent,
};
use crate::agent::{Agent, AgentResult, InvocationState, InvokeOptions};
use crate::cancel::{CancelHandle, CancelOptions, CancelSignal};
use crate::error::{Error, Result};
use crate::hooks::AgentStreamEvent;
use crate::types::{ContentBlock, StopReason};

/// The status message of a task whose agent stopped to ask for input.
const INTERRUPTED_MESSAGE: &str =
    "The agent stopped to ask for input, which this server cannot take over A2A yet. Send a new message to start over.";

/// The status message of a task a client canceled, and the agent's final message for its run.
const CANCELED_MESSAGE: &str = "Task cancelled by client request";

/// Default cap on the A2A contexts an executor keeps (`DEFAULT_MAX_CONTEXTS`).
pub const DEFAULT_MAX_CONTEXTS: usize = 1000;

/// Builds a fresh agent for an A2A `contextId`; called once per context (`AgentFactory`).
pub type AgentFactory = Arc<dyn Fn(&str) -> Result<Agent> + Send + Sync>;

/// The A2A request an execution serves (`RequestContext`).
///
/// [`A2AExecutor`] puts it in the agent's [`InvocationState`], so hooks and tools can read it
/// with `invocation_state.get::<RequestContext>()` (TS `invocationState.a2aRequestContext`).
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct RequestContext {
    /// The task the request runs as.
    pub task_id: String,
    /// The conversation the request belongs to. Client-supplied; not an authentication boundary.
    pub context_id: String,
    /// The user's message.
    pub user_message: Message,
    /// The existing task the message continues, if any.
    pub task: Option<Task>,
}

/// Options for [`A2AExecutor::new`] (`A2AExecutorOptions`).
#[derive(bon::Builder)]
pub struct A2AExecutorOptions {
    /// Builds a dedicated agent per `contextId`.
    #[builder(setters(name = agent_factory_arc))]
    pub agent_factory: AgentFactory,
    /// Maximum contexts to keep; the least recently used is evicted beyond it. At least 1;
    /// defaults to [`DEFAULT_MAX_CONTEXTS`].
    pub max_contexts: Option<usize>,
}

impl<S: a2_a_executor_options_builder::State> A2AExecutorOptionsBuilder<S> {
    /// Sets the agent factory.
    pub fn agent_factory(
        self,
        factory: impl Fn(&str) -> Result<Agent> + Send + Sync + 'static,
    ) -> A2AExecutorOptionsBuilder<a2_a_executor_options_builder::SetAgentFactory<S>>
    where
        S::AgentFactory: a2_a_executor_options_builder::IsUnset,
    {
        self.agent_factory_arc(Arc::new(factory))
    }
}

impl fmt::Debug for A2AExecutorOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AExecutorOptions")
            .field("max_contexts", &self.max_contexts)
            .finish_non_exhaustive()
    }
}

type SharedAgent = Arc<tokio::sync::Mutex<Agent>>;

/// Serves a Strands [`Agent`] over A2A (`A2AExecutor`): the a2a-rs `AgentExecutor` behind
/// [`A2AServer`](super::A2AServer).
///
/// It converts the A2A message parts to content blocks, streams the agent and emits the `working`
/// task, its text deltas as chunks of one text artifact, non-text content blocks as their own
/// artifacts, and a final `completed` status. A run that stops on an interrupt (for example the
/// `handoff_to_user` tool) ends `failed` instead, and the context's agent is dropped, so the next
/// message on that context starts a new conversation.
///
/// `CancelTask` cancels the task's run through the agent's cancel signal and ends the task
/// `canceled`; the context keeps its agent and history.
///
/// Conversation state is kept per A2A `contextId`: the agent factory builds a dedicated agent for
/// each context, under its own lock, so contexts run concurrently while one context's requests
/// run one after another.
///
/// `contextId` is client-supplied and is not an authentication boundary: a caller that knows
/// another caller's `contextId` can join that conversation. Authenticate at the transport.
///
/// ```
/// use strands::Agent;
/// use strands::a2a::{A2AExecutor, A2AExecutorOptions};
/// use strands::testing::MockModel;
///
/// let executor = A2AExecutor::new(
///     A2AExecutorOptions::builder()
///         .agent_factory(|_context_id| Agent::builder().model(MockModel::new()).printer(false).build())
///         .build(),
/// )?;
/// # let _ = executor;
/// # Ok::<(), strands::Error>(())
/// ```
#[derive(Clone)]
pub struct A2AExecutor {
    inner: Arc<Inner>,
}

struct Inner {
    factory: AgentFactory,
    contexts: Mutex<IndexMap<String, SharedAgent>>,
    max_contexts: usize,
    /// The cancel handle of each task whose execution is under way, by task id.
    running: Mutex<HashMap<String, CancelHandle>>,
}

impl A2AExecutor {
    /// Creates an executor.
    ///
    /// # Errors
    ///
    /// `max_contexts` is 0.
    pub fn new(options: A2AExecutorOptions) -> Result<Self> {
        let max_contexts = options.max_contexts.unwrap_or(DEFAULT_MAX_CONTEXTS);
        if max_contexts < 1 {
            return Err(Error::other(format!(
                "maxContexts must be at least 1, got {max_contexts}"
            )));
        }
        Ok(Self {
            inner: Arc::new(Inner {
                factory: options.agent_factory,
                contexts: Mutex::default(),
                max_contexts,
                running: Mutex::default(),
            }),
        })
    }
}

impl AgentExecutor for A2AExecutor {
    /// Runs the agent for an A2A request and streams its events (`execute`). A message without
    /// convertible parts fails with an invalid-params [`A2AError`] (TS `RequestMalformedError`) before anything is emitted.
    fn execute(&self, context: ExecutorContext) -> BoxStream<'static, std::result::Result<A2AEventData, A2AError>> {
        let inner = self.inner.clone();
        Box::pin(async_stream::stream! {
            let Some(user_message) = context.message else {
                yield Err(A2AError::invalid_params("No message provided"));
                return;
            };
            let blocks = parts_to_content_blocks(&user_message.parts);
            if blocks.is_empty() {
                yield Err(A2AError::invalid_params("No content blocks available"));
                return;
            }
            let request = RequestContext {
                task_id: context.task_id,
                context_id: context.context_id,
                user_message,
                task: context.stored_task,
            };
            // Registered before the task is first stored as working, so a `CancelTask` that finds
            // it working finds this handle too.
            let running = Running::register(&inner, &request.task_id);
            let canceled = running.signal();
            yield Ok(working_task(&request));
            // A request queued behind a run that stopped on an interrupt would otherwise get the
            // interrupted agent, which refuses any input but interrupt responses.
            let (shared, mut agent) = loop {
                let shared = match inner.context_agent(&request.context_id) {
                    Ok(agent) => agent,
                    Err(error) => {
                        yield Err(to_a2a_error(error));
                        return;
                    }
                };
                // A task canceled while queued behind its context's running request never starts.
                let agent = tokio::select! {
                    agent = shared.clone().lock_owned() => agent,
                    () = canceled.cancelled() => return,
                };
                if !agent.local.interrupt_state().activated() {
                    break (shared, agent);
                }
                inner.forget(&request.context_id, &shared);
            };
            let invocation_state = InvocationState::new();
            invocation_state.insert(request.clone());
            let options = InvokeOptions {
                invocation_state: Some(invocation_state),
                cancel_signal: Some(canceled.clone()),
                ..InvokeOptions::default()
            };
            let mut publisher = ArtifactPublisher::new(&request);
            let mut stream = agent.stream_with(blocks, options);
            while let Some(event) = stream.next().await {
                match event {
                    Ok(event) => {
                        if let Some(update) = publisher.publish(&event) {
                            yield Ok(update);
                        }
                    }
                    Err(error) => {
                        tracing::error!(
                            "task_id=<{}>, error=<{error}> | error in streaming execution",
                            request.task_id
                        );
                        yield Err(to_a2a_error(error));
                        return;
                    }
                }
            }
            let result = stream.into_result();
            if result.as_ref().is_some_and(|result| result.stop_reason() == StopReason::Interrupt) {
                inner.forget(&request.context_id, &shared);
            }
            // `CancelTask` emitted the task's terminal status.
            if canceled.is_cancelled() {
                return;
            }
            for event in publisher.finish(result.as_ref()) {
                yield Ok(event);
            }
        })
    }

    /// Cancels a task (`cancelTask`): fires the cancel signal of its run, if one is under way, and
    /// emits the `canceled` status. The run stops at its next cancellation point, in a model call
    /// or a tool, and emits nothing more; a task still queued behind its context never starts.
    ///
    /// The a2a-rs request handler calls it only for a task it has just moved to `canceled`, and
    /// answers a task that is unknown, finished or already canceled itself.
    fn cancel(&self, context: ExecutorContext) -> BoxStream<'static, std::result::Result<A2AEventData, A2AError>> {
        if let Some(handle) = lock(&self.inner.running).get(&context.task_id) {
            handle.cancel(CancelOptions::builder().message(CANCELED_MESSAGE).build());
            tracing::debug!("task_id=<{}> | canceled the running A2A task", context.task_id);
        }
        let message = agent_message(&context.task_id, &context.context_id, CANCELED_MESSAGE);
        let status = status_update(
            &context.task_id,
            &context.context_id,
            TaskState::Canceled,
            Some(message),
        );
        Box::pin(futures::stream::once(async { Ok(status) }))
    }
}

/// A task's entry in [`Inner::running`], removed when the execution ends or is dropped.
struct Running {
    inner: Arc<Inner>,
    task_id: String,
    handle: CancelHandle,
}

impl Running {
    fn register(inner: &Arc<Inner>, task_id: &str) -> Self {
        let handle = CancelHandle::new();
        lock(&inner.running).insert(task_id.to_owned(), handle.clone());
        Self {
            inner: inner.clone(),
            task_id: task_id.to_owned(),
            handle,
        }
    }

    fn signal(&self) -> CancelSignal {
        self.handle.signal()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        lock(&self.inner.running).remove(&self.task_id);
    }
}

impl Inner {
    /// The context's agent, built on first use and moved to the most recently used end.
    fn context_agent(&self, context_id: &str) -> Result<SharedAgent> {
        if let Some(agent) = touch(&mut lock(&self.contexts), context_id) {
            return Ok(agent);
        }
        let built = Arc::new(tokio::sync::Mutex::new((self.factory)(context_id)?));
        let mut contexts = lock(&self.contexts);
        if let Some(agent) = touch(&mut contexts, context_id) {
            return Ok(agent);
        }
        contexts.insert(context_id.to_owned(), built.clone());
        while contexts.len() > self.max_contexts {
            if let Some((evicted, _)) = contexts.shift_remove_index(0) {
                tracing::debug!("context_id=<{evicted}> | evicted least-recently-used A2A context");
            }
        }
        Ok(built)
    }

    /// Drops the context's agent if it is still `agent`, so the next message builds a new one.
    fn forget(&self, context_id: &str, agent: &SharedAgent) {
        let mut contexts = lock(&self.contexts);
        if contexts
            .get(context_id)
            .is_some_and(|current| Arc::ptr_eq(current, agent))
        {
            contexts.shift_remove(context_id);
            tracing::debug!("context_id=<{context_id}> | dropped interrupted A2A context");
        }
    }
}

impl fmt::Debug for A2AExecutor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AExecutor")
            .field("contexts", &lock(&self.inner.contexts).len())
            .field("max_contexts", &self.inner.max_contexts)
            .finish_non_exhaustive()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn touch(contexts: &mut IndexMap<String, SharedAgent>, context_id: &str) -> Option<SharedAgent> {
    let agent = contexts.shift_remove(context_id)?;
    contexts.insert(context_id.to_owned(), agent.clone());
    Some(agent)
}

/// A Strands error as the A2A error the request fails with.
fn to_a2a_error(error: Error) -> A2AError {
    match error {
        Error::A2A(error) => error,
        error => A2AError::internal(error.to_string()),
    }
}

/// The `working` task an execution opens with, its history ending with the user's message. The
/// a2a-rs request handler stores a task event as it is, so the history and artifacts the task
/// already holds are kept.
fn working_task(request: &RequestContext) -> A2AEventData {
    let mut task = request.task.clone().unwrap_or_else(|| Task {
        id: request.task_id.clone(),
        context_id: request.context_id.clone(),
        status: TaskStatus {
            state: TaskState::Working,
            message: None,
            timestamp: None,
        },
        artifacts: None,
        history: None,
        metadata: None,
    });
    task.status = TaskStatus {
        state: TaskState::Working,
        message: None,
        timestamp: None,
    };
    let history = task.history.get_or_insert_with(Vec::new);
    let message_id = &request.user_message.message_id;
    if history.iter().all(|message| &message.message_id != message_id) {
        history.push(request.user_message.clone());
    }
    A2AEventData::Task(task)
}

fn status_update(task_id: &str, context_id: &str, state: TaskState, message: Option<Message>) -> A2AEventData {
    A2AEventData::StatusUpdate(TaskStatusUpdateEvent {
        task_id: task_id.to_owned(),
        context_id: context_id.to_owned(),
        status: TaskStatus {
            state,
            message,
            timestamp: None,
        },
        metadata: None,
    })
}

/// An agent message with this text, on this task.
fn agent_message(task_id: &str, context_id: &str, text: &str) -> Message {
    let mut message = Message::new(Role::Agent, vec![Part::text(text)]);
    message.context_id = Some(context_id.to_owned());
    message.task_id = Some(task_id.to_owned());
    message
}

fn artifact(artifact_id: String, parts: Vec<Part>) -> Artifact {
    Artifact {
        artifact_id,
        name: None,
        description: None,
        parts,
        metadata: None,
        extensions: None,
    }
}

/// Turns agent stream events into A2A artifact updates: text deltas stream into one text
/// artifact, other content blocks become artifacts of their own.
struct ArtifactPublisher<'a> {
    request: &'a RequestContext,
    artifact_id: String,
    is_first_chunk: bool,
}

impl<'a> ArtifactPublisher<'a> {
    fn new(request: &'a RequestContext) -> Self {
        Self {
            request,
            artifact_id: uuid::Uuid::new_v4().to_string(),
            is_first_chunk: true,
        }
    }

    fn update(&self, artifact: Artifact, append: bool, last_chunk: Option<bool>) -> A2AEventData {
        A2AEventData::ArtifactUpdate(TaskArtifactUpdateEvent {
            task_id: self.request.task_id.clone(),
            context_id: self.request.context_id.clone(),
            artifact,
            append: Some(append),
            last_chunk,
            metadata: None,
        })
    }

    fn publish(&mut self, event: &AgentStreamEvent) -> Option<A2AEventData> {
        match event {
            AgentStreamEvent::ModelStreamUpdate(update) => {
                let text = update.text_delta()?;
                let artifact = artifact(self.artifact_id.clone(), vec![Part::text(text)]);
                let update = self.update(artifact, !self.is_first_chunk, None);
                self.is_first_chunk = false;
                Some(update)
            }
            AgentStreamEvent::ContentBlock(block) if !matches!(block.content_block, ContentBlock::Text(_)) => {
                let parts = content_blocks_to_parts(std::slice::from_ref(&block.content_block));
                if parts.is_empty() {
                    return None;
                }
                let artifact = artifact(uuid::Uuid::new_v4().to_string(), parts);
                Some(self.update(artifact, false, Some(true)))
            }
            _ => None,
        }
    }

    /// Closes the text artifact and emits the final `completed` status. Without streamed deltas
    /// the closing chunk carries the whole answer.
    ///
    /// An interrupted run ends `failed` with a status message saying so; its interrupts are not
    /// an answer, so the text artifact is closed only when text was streamed.
    fn finish(self, result: Option<&AgentResult>) -> Vec<A2AEventData> {
        if result.is_some_and(|result| result.stop_reason() == StopReason::Interrupt) {
            let request = self.request;
            let message = agent_message(&request.task_id, &request.context_id, INTERRUPTED_MESSAGE);
            let status = status_update(&request.task_id, &request.context_id, TaskState::Failed, Some(message));
            if self.is_first_chunk {
                return vec![status];
            }
            let artifact = artifact(self.artifact_id.clone(), vec![Part::text("")]);
            return vec![self.update(artifact, true, Some(true)), status];
        }
        let text = match result {
            Some(result) if self.is_first_chunk => result.to_string(),
            _ => String::new(),
        };
        let artifact = artifact(self.artifact_id.clone(), vec![Part::text(text)]);
        vec![
            self.update(artifact, !self.is_first_chunk, Some(true)),
            status_update(
                &self.request.task_id,
                &self.request.context_id,
                TaskState::Completed,
                None,
            ),
        ]
    }
}

/// Ports `strands-ts/src/a2a/__tests__/executor.test.ts`.
#[cfg(test)]
mod tests;
