//! [`A2AExecutor`]: runs a Strands [`Agent`] for A2A requests and publishes its output as A2A
//! events.

use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};

use futures::StreamExt;
use indexmap::IndexMap;

use super::adapters::{content_blocks_to_parts, parts_to_content_blocks};
use super::error::A2AError;
use super::types::{
    A2AEventData, Artifact, Message, Part, Task, TaskArtifactUpdateEvent, TaskState, TaskStatus, TaskStatusUpdateEvent,
};
use crate::agent::{Agent, AgentResult, InvocationState, InvokeOptions, TakeSnapshotOptions};
use crate::error::{Error, Result};
use crate::hooks::AgentStreamEvent;
use crate::types::{ContentBlock, Snapshot};

/// Default cap on the A2A contexts an executor keeps (`DEFAULT_MAX_CONTEXTS`).
pub const DEFAULT_MAX_CONTEXTS: usize = 1000;

/// Builds a fresh agent for an A2A `contextId`; called once per context (`AgentFactory`).
pub type AgentFactory = Arc<dyn Fn(&str) -> Result<Agent> + Send + Sync>;

/// Receives the A2A events an execution publishes (`ExecutionEventBus`).
pub trait ExecutionEventBus: Send + Sync {
    /// Publishes one event.
    fn publish(&self, event: A2AEventData);
}

impl ExecutionEventBus for futures::channel::mpsc::UnboundedSender<A2AEventData> {
    fn publish(&self, event: A2AEventData) {
        // A closed receiver means nobody reads the events any more.
        let _ = self.unbounded_send(event);
    }
}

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
    /// The user's message, with `taskId` and `contextId` set.
    pub user_message: Message,
    /// The existing task the message continues, if any.
    pub task: Option<Task>,
    /// The tasks the message refers to that the store holds.
    pub reference_tasks: Option<Vec<Task>>,
}

impl RequestContext {
    /// A context for a new task.
    pub fn new(task_id: impl Into<String>, context_id: impl Into<String>, user_message: Message) -> Self {
        Self {
            task_id: task_id.into(),
            context_id: context_id.into(),
            user_message,
            task: None,
            reference_tasks: None,
        }
    }
}

/// Options for [`A2AExecutor::new`] (`A2AExecutorOptions`). Set exactly one of `agent` and
/// `agent_factory`.
#[derive(Default, bon::Builder)]
pub struct A2AExecutorOptions {
    /// One agent reused across contexts, each context's state swapped on and off it. Deprecated:
    /// it serializes every request; prefer `agent_factory`.
    pub agent: Option<Agent>,
    /// Builds a dedicated agent per `contextId`. Recommended.
    #[builder(setters(name = agent_factory_arc))]
    pub agent_factory: Option<AgentFactory>,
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
            .field("agent", &self.agent.as_ref().map(Agent::name))
            .field("agent_factory", &self.agent_factory.is_some())
            .field("max_contexts", &self.max_contexts)
            .finish()
    }
}

type SharedAgent = Arc<tokio::sync::Mutex<Agent>>;

#[allow(clippy::large_enum_variant, reason = "one per executor")]
enum Mode {
    /// A dedicated agent per context, each behind its own lock.
    Factory {
        factory: AgentFactory,
        contexts: Mutex<IndexMap<String, SharedAgent>>,
    },
    /// One agent; each context's session snapshot is loaded before and saved after a request.
    Shared {
        agent: tokio::sync::Mutex<Agent>,
        template: Snapshot,
        snapshots: Mutex<IndexMap<String, Snapshot>>,
    },
}

/// Serves a Strands [`Agent`] over A2A (`A2AExecutor`).
///
/// It converts the A2A message parts to content blocks, streams the agent and publishes its text
/// deltas as chunks of one text artifact, non-text content blocks as their own artifacts, and a
/// final `completed` status.
///
/// Conversation state is kept per A2A `contextId`. With `agent_factory` each context owns an
/// agent under its own lock, so contexts run concurrently. With the deprecated single `agent`,
/// every request takes one lock and swaps the context's session snapshot onto the agent.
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
pub struct A2AExecutor {
    mode: Mode,
    max_contexts: usize,
}

impl A2AExecutor {
    /// Creates an executor.
    ///
    /// # Errors
    ///
    /// Not exactly one of `agent` and `agent_factory` is set, `max_contexts` is 0, or the single
    /// agent has a session manager or cannot be snapshotted.
    pub fn new(options: A2AExecutorOptions) -> Result<Self> {
        let max_contexts = options.max_contexts.unwrap_or(DEFAULT_MAX_CONTEXTS);
        if max_contexts < 1 {
            return Err(Error::other(format!(
                "maxContexts must be at least 1, got {max_contexts}"
            )));
        }
        let mode = match (options.agent, options.agent_factory) {
            (None, Some(factory)) => Mode::Factory {
                factory,
                contexts: Mutex::default(),
            },
            (Some(agent), None) => {
                if agent.session_manager().is_some() {
                    return Err(Error::other(
                        "A single 'agent' with a sessionManager is not supported: the session manager persists every context's messages into one interleaved session. Use 'agentFactory' to build a per-context agent with its own sessionManager.",
                    ));
                }
                tracing::warn!(
                    "Passing a single 'agent' to A2AExecutor is deprecated and will be removed in a future version. A single agent serializes all requests; pass an agentFactory (a callable taking the contextId) instead to isolate conversations per context."
                );
                let template = agent.take_snapshot(TakeSnapshotOptions::session())?;
                Mode::Shared {
                    agent: tokio::sync::Mutex::new(agent),
                    template,
                    snapshots: Mutex::default(),
                }
            }
            _ => return Err(Error::other("Provide exactly one of 'agent' or 'agentFactory'.")),
        };
        Ok(Self { mode, max_contexts })
    }

    /// Runs the agent for an A2A request, publishing its events to `event_bus` (`execute`).
    ///
    /// # Errors
    ///
    /// The message has no convertible parts (an invalid-request [`A2AError`], published nothing),
    /// the agent factory or the agent fails.
    pub async fn execute(&self, context: &RequestContext, event_bus: &dyn ExecutionEventBus) -> Result<()> {
        let blocks = parts_to_content_blocks(&context.user_message.parts);
        if blocks.is_empty() {
            return Err(A2AError::invalid_request("No content blocks available").into());
        }
        // The first event registers the task with the request handler's result manager.
        event_bus.publish(
            Task::new(
                &context.task_id,
                &context.context_id,
                TaskStatus::new(TaskState::Working),
            )
            .into(),
        );
        match &self.mode {
            Mode::Factory { factory, contexts } => {
                let agent = self.context_agent(factory, contexts, &context.context_id)?;
                let mut agent = agent.lock().await;
                stream_agent(&mut agent, context, blocks, event_bus).await
            }
            Mode::Shared {
                agent,
                template,
                snapshots,
            } => {
                let mut agent = agent.lock().await;
                let saved = lock(snapshots).get(&context.context_id).cloned();
                agent.load_snapshot(saved.as_ref().unwrap_or(template))?;
                let outcome = stream_agent(&mut agent, context, blocks, event_bus).await;
                // The updated history is kept even when the run failed.
                match agent.take_snapshot(TakeSnapshotOptions::session()) {
                    Ok(snapshot) => {
                        let mut snapshots = lock(snapshots);
                        snapshots.shift_remove(&context.context_id);
                        snapshots.insert(context.context_id.clone(), snapshot);
                        self.evict(&mut snapshots);
                    }
                    Err(error) => {
                        tracing::warn!(
                            "context_id=<{}>, error=<{error}> | failed to save the A2A context",
                            context.context_id
                        );
                    }
                }
                if let Err(error) = agent.load_snapshot(template) {
                    tracing::warn!("error=<{error}> | failed to reset the shared A2A agent");
                }
                outcome
            }
        }
    }

    /// Cancels a running task. Not supported (`cancelTask`).
    ///
    /// # Errors
    ///
    /// Always: an unsupported-operation [`A2AError`].
    pub async fn cancel_task(&self, _task_id: &str, _event_bus: &dyn ExecutionEventBus) -> Result<()> {
        Err(A2AError::unsupported_operation("Task cancellation is not supported").into())
    }

    /// The context's agent, built on first use and moved to the most recently used end.
    fn context_agent(
        &self,
        factory: &AgentFactory,
        contexts: &Mutex<IndexMap<String, SharedAgent>>,
        context_id: &str,
    ) -> Result<SharedAgent> {
        if let Some(agent) = touch(&mut lock(contexts), context_id) {
            return Ok(agent);
        }
        let built = Arc::new(tokio::sync::Mutex::new(factory(context_id)?));
        let mut contexts = lock(contexts);
        if let Some(agent) = touch(&mut contexts, context_id) {
            return Ok(agent);
        }
        contexts.insert(context_id.to_owned(), built.clone());
        self.evict(&mut contexts);
        Ok(built)
    }

    fn evict<T>(&self, contexts: &mut IndexMap<String, T>) {
        while contexts.len() > self.max_contexts {
            if let Some((evicted, _)) = contexts.shift_remove_index(0) {
                tracing::debug!("context_id=<{evicted}> | evicted least-recently-used A2A context");
            }
        }
    }
}

impl fmt::Debug for A2AExecutor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mode = match self.mode {
            Mode::Factory { .. } => "agentFactory",
            Mode::Shared { .. } => "agent",
        };
        f.debug_struct("A2AExecutor")
            .field("mode", &mode)
            .field("max_contexts", &self.max_contexts)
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

/// Streams one invocation and publishes its output as artifact updates and a final status.
async fn stream_agent(
    agent: &mut Agent,
    context: &RequestContext,
    blocks: Vec<ContentBlock>,
    event_bus: &dyn ExecutionEventBus,
) -> Result<()> {
    let invocation_state = InvocationState::new();
    invocation_state.insert(context.clone());
    let options = InvokeOptions {
        invocation_state: Some(invocation_state),
        ..InvokeOptions::default()
    };
    let mut publisher = ArtifactPublisher::new(&context.task_id, &context.context_id);
    let mut stream = agent.stream_with(blocks, options);
    while let Some(event) = stream.next().await {
        let event = event.inspect_err(|error| {
            tracing::error!(
                "task_id=<{}>, error=<{error}> | error in streaming execution",
                context.task_id
            );
        })?;
        publisher.publish(&event, event_bus);
    }
    publisher.finish(stream.into_result().as_ref(), event_bus);
    Ok(())
}

/// Turns agent stream events into A2A artifact updates: text deltas stream into one text
/// artifact, other content blocks become artifacts of their own.
struct ArtifactPublisher<'a> {
    task_id: &'a str,
    context_id: &'a str,
    artifact_id: String,
    is_first_chunk: bool,
}

impl<'a> ArtifactPublisher<'a> {
    fn new(task_id: &'a str, context_id: &'a str) -> Self {
        Self {
            task_id,
            context_id,
            artifact_id: uuid::Uuid::new_v4().to_string(),
            is_first_chunk: true,
        }
    }

    fn update(&self, artifact: Artifact) -> TaskArtifactUpdateEvent {
        TaskArtifactUpdateEvent::new(self.task_id, self.context_id, artifact)
    }

    fn publish(&mut self, event: &AgentStreamEvent, event_bus: &dyn ExecutionEventBus) {
        match event {
            AgentStreamEvent::ModelStreamUpdate(update) => {
                let Some(text) = update.text_delta() else { return };
                let artifact = Artifact::new(&self.artifact_id, vec![Part::text(text)]);
                event_bus.publish(self.update(artifact).with_append(!self.is_first_chunk).into());
                self.is_first_chunk = false;
            }
            AgentStreamEvent::ContentBlock(block) if !matches!(block.content_block, ContentBlock::Text(_)) => {
                let parts = content_blocks_to_parts(std::slice::from_ref(&block.content_block));
                if parts.is_empty() {
                    return;
                }
                let artifact = Artifact::new(uuid::Uuid::new_v4().to_string(), parts);
                event_bus.publish(self.update(artifact).with_append(false).with_last_chunk(true).into());
            }
            _ => {}
        }
    }

    /// Closes the text artifact and publishes the final `completed` status. Without streamed
    /// deltas the closing chunk carries the whole answer.
    fn finish(self, result: Option<&AgentResult>, event_bus: &dyn ExecutionEventBus) {
        let text = match result {
            Some(result) if self.is_first_chunk => result.to_string(),
            _ => String::new(),
        };
        let artifact = Artifact::new(&self.artifact_id, vec![Part::text(text)]);
        event_bus.publish(
            self.update(artifact)
                .with_append(!self.is_first_chunk)
                .with_last_chunk(true)
                .into(),
        );
        event_bus.publish(
            TaskStatusUpdateEvent::new(
                self.task_id,
                self.context_id,
                TaskStatus::new(TaskState::Completed),
                true,
            )
            .into(),
        );
    }
}

/// Ports `strands-ts/src/a2a/__tests__/executor.test.ts`.
#[cfg(test)]
mod tests;
