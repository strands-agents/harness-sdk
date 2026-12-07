//! Orchestration nodes: the [`Node`] trait, [`AgentNode`], which runs an agent, and
//! [`MultiAgentNode`], which runs a nested orchestrator.

use std::fmt;
use std::ops::DerefMut;
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use tokio::sync::{Mutex, mpsc};

use super::events::{MultiAgentStreamEvent, NodeStreamUpdateEventData, NodeStreamUpdateInner};
use super::multiagent::{MultiAgent, MultiAgentInput, MultiAgentInvokeOptions};
use super::state::{NodeResult, NodeResultUpdate, Status, now_millis};
use crate::agent::{Agent, AgentPrinter, InvocationContext, InvocationState, InvokeOptions, TakeSnapshotOptions};
use crate::cancel::CancelSignal;
use crate::error::{Error, Result};
use crate::types::{JsonSchema, Snapshot, StopReason};

/// The `nodeType` of an [`AgentNode`].
pub const AGENT_NODE_TYPE: &str = "agentNode";
/// The `nodeType` of a [`MultiAgentNode`].
pub const MULTI_AGENT_NODE_TYPE: &str = "multiAgentNode";

/// A node's wall-clock ceiling.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[non_exhaustive]
pub enum NodeTimeout {
    /// The orchestrator's node timeout applies (an [`AgentNode`] without its own).
    #[default]
    Inherit,
    /// No ceiling, even when the orchestrator sets one (`Infinity`).
    Unlimited,
    /// Cancel the node after this long.
    After(Duration),
}

/// What an orchestrator passes a node for one execution (`NodeInputOptions`).
#[derive(Debug, Clone, Default, bon::Builder)]
pub struct NodeInputOptions {
    /// The structured output schema of this execution, overriding the agent's
    /// (`structuredOutputSchema`); a swarm sets its handoff schema here.
    pub structured_output_schema: Option<JsonSchema>,
    /// The run's invocation state, shared by every node.
    #[builder(default)]
    pub invocation_state: InvocationState,
    /// Cancels the node: the orchestrator's timeouts and the caller's signal. Cooperative.
    pub cancel_signal: Option<CancelSignal>,
    /// Buffer the agent's printer output and write it when the node finishes, so parallel
    /// siblings do not interleave on stdout.
    #[builder(default)]
    pub buffer_output: bool,
    /// The request the node runs in.
    pub invocation_context: Option<InvocationContext>,
    /// The snapshot the node returned when it last interrupted, to resume from.
    pub interrupted_snapshot: Option<Snapshot>,
}

/// Message from a running node to its orchestrator.
#[allow(clippy::large_enum_variant, reason = "one result per node execution, moved once")]
pub(crate) enum NodeMessage {
    /// A streamed event.
    Update(NodeStreamUpdateEventData),
    /// The node finished; `failure` is an error of its execution outside the node.
    Done {
        node_id: String,
        result: NodeResult,
        interrupted_snapshot: Option<Snapshot>,
        failure: Option<Error>,
    },
}

/// Where a node sends the events it streams.
#[derive(Clone)]
pub struct NodeEvents {
    sender: mpsc::Sender<NodeMessage>,
}

impl NodeEvents {
    pub(crate) fn new(sender: mpsc::Sender<NodeMessage>) -> Self {
        Self { sender }
    }

    /// A sink with its receiving end, for running a node on its own.
    #[cfg(test)]
    pub(crate) fn channel() -> (Self, mpsc::Receiver<NodeMessage>) {
        let (sender, receiver) = mpsc::channel(1);
        (Self::new(sender), receiver)
    }

    /// Streams an event to the orchestrator; waits while the orchestrator has not taken the
    /// previous one. An event sent after the orchestrator stopped is dropped.
    pub async fn emit(&self, event: NodeStreamUpdateEventData) {
        let _ = self.sender.send(NodeMessage::Update(event)).await;
    }

    pub(crate) async fn finish(&self, message: NodeMessage) {
        let _ = self.sender.send(message).await;
    }
}

impl fmt::Debug for NodeEvents {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NodeEvents").finish_non_exhaustive()
    }
}

/// A unit of work an orchestrator schedules (`Node`).
///
/// The orchestrator measures the execution, records its status and turns an error from
/// [`handle`](Self::handle) into a failed (or, once cancelled, cancelled) [`NodeResult`].
#[async_trait]
pub trait Node: Send + Sync + 'static {
    /// The node's id, unique within its orchestration.
    fn id(&self) -> &str;

    /// The node type, such as `agentNode`. Defaults to `node`.
    fn node_type(&self) -> &str {
        "node"
    }

    /// What the node does.
    fn description(&self) -> Option<&str> {
        None
    }

    /// The node's wall-clock ceiling. Defaults to [`NodeTimeout::Unlimited`]: only agent nodes take
    /// the orchestrator's node timeout.
    fn timeout(&self) -> NodeTimeout {
        NodeTimeout::Unlimited
    }

    /// Runs the node: streams its events through `events` and returns its part of the result.
    ///
    /// # Errors
    ///
    /// Any error; the node's result is then failed, or cancelled once its signal fired.
    async fn handle(
        &self,
        input: MultiAgentInput,
        options: NodeInputOptions,
        events: &NodeEvents,
    ) -> Result<NodeResultUpdate>;
}

impl fmt::Debug for dyn Node {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Node")
            .field("id", &self.id())
            .field("node_type", &self.node_type())
            .finish_non_exhaustive()
    }
}

/// Runs `node` as `Node.stream` does: times it and maps its outcome to a [`NodeResult`].
pub(crate) async fn run_node(
    node: &dyn Node,
    input: MultiAgentInput,
    options: NodeInputOptions,
    events: &NodeEvents,
) -> (NodeResult, Option<Snapshot>) {
    let start = now_millis();
    let cancel_signal = options.cancel_signal.clone();
    let outcome = node.handle(input, options, events).await;
    let duration = now_millis().saturating_sub(start);
    match outcome {
        Ok(update) => {
            let default_status = if update.interrupts.is_empty() {
                Status::Completed
            } else {
                Status::Interrupted
            };
            let mut result = NodeResult::new(node.id(), update.status.unwrap_or(default_status), duration)
                .with_content(update.content)
                .with_interrupts(update.interrupts);
            result.error = update.error;
            result.structured_output = update.structured_output;
            result.usage = update.usage;
            (result, update.interrupted_snapshot)
        }
        Err(error) => {
            let cancelled = cancel_signal.is_some_and(|signal| signal.is_cancelled());
            let status = if cancelled { Status::Cancelled } else { Status::Failed };
            if status == Status::Failed {
                tracing::warn!("node_id=<{}>, error=<{error}> | node execution failed", node.id());
            }
            (NodeResult::new(node.id(), status, duration).with_error(error), None)
        }
    }
}

/// Options for an [`AgentNode`] (`AgentNodeOptions`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, bon::Builder)]
pub struct AgentNodeOptions {
    /// The node's wall-clock ceiling, overriding the orchestrator's node timeout. Cancellation is
    /// cooperative: a tool that neither checks its cancel signal nor forwards it can run past it.
    #[builder(default)]
    pub timeout: NodeTimeout,
    /// Keep the agent's messages and state across executions (`preserveContext`). By default the
    /// agent is snapshotted before each execution and restored after, so a revisited node starts
    /// from the same state.
    #[builder(default)]
    pub preserve_context: bool,
}

/// A node that runs an [`Agent`] (`AgentNode`); its id and description are the agent's.
///
/// Each agent event streams as a [`NodeStreamUpdateEvent`](super::NodeStreamUpdateEvent).
pub struct AgentNode {
    id: String,
    description: Option<String>,
    agent: Arc<Mutex<Agent>>,
    timeout: NodeTimeout,
    preserve_context: bool,
}

impl AgentNode {
    /// A node running `agent` with the default options.
    pub fn new(agent: Agent) -> Self {
        Self {
            id: agent.id().to_owned(),
            description: agent.description().map(str::to_owned),
            agent: Arc::new(Mutex::new(agent)),
            timeout: NodeTimeout::Inherit,
            preserve_context: false,
        }
    }

    /// A node running `agent` with `options`.
    ///
    /// # Errors
    ///
    /// `timeout=<ms>, node_id=<id> | must be at least 1` for a timeout under one millisecond.
    pub fn with_options(agent: Agent, options: AgentNodeOptions) -> Result<Self> {
        if let NodeTimeout::After(timeout) = options.timeout
            && timeout < Duration::from_millis(1)
        {
            return Err(Error::other(format!(
                "timeout=<{}>, node_id=<{}> | must be at least 1",
                timeout.as_millis(),
                agent.id()
            )));
        }
        let mut node = Self::new(agent);
        node.timeout = options.timeout;
        node.preserve_context = options.preserve_context;
        Ok(node)
    }

    /// Whether the agent keeps its messages and state across executions.
    #[must_use]
    pub fn preserve_context(&self) -> bool {
        self.preserve_context
    }

    /// The wrapped agent, locked until the guard drops; waits while the node runs.
    pub async fn agent(&self) -> impl DerefMut<Target = Agent> + '_ {
        self.agent.lock().await
    }

    async fn run(
        &self,
        agent: &mut Agent,
        input: MultiAgentInput,
        options: NodeInputOptions,
        events: &NodeEvents,
    ) -> Result<NodeResultUpdate> {
        let invoke_options = InvokeOptions {
            structured_output_schema: options.structured_output_schema,
            invocation_state: Some(options.invocation_state),
            cancel_signal: options.cancel_signal,
            invocation_context: options.invocation_context,
            ..InvokeOptions::default()
        };
        let mut stream = agent.stream_with(input, invoke_options);
        while let Some(event) = stream.next().await {
            let inner = NodeStreamUpdateInner::Agent(Box::new(event?));
            events
                .emit(NodeStreamUpdateEventData::new(
                    self.id.clone(),
                    AGENT_NODE_TYPE.to_owned(),
                    inner,
                ))
                .await;
        }
        let result = stream.into_result().ok_or_else(|| {
            Error::other(format!(
                "node_id=<{}> | the agent stream ended without a result",
                self.id
            ))
        })?;
        let usage = result.metrics().map(|metrics| metrics.accumulated_usage);
        let stop_reason = result.stop_reason();
        if stop_reason.is_limit() {
            return Ok(NodeResultUpdate {
                status: Some(Status::Failed),
                error: Some(Arc::new(Error::other(format!(
                    "Agent '{}' stopped early ({stop_reason}): a limit on this call was reached, so its answer is incomplete",
                    self.id
                )))),
                usage,
                ..NodeResultUpdate::default()
            });
        }
        let interrupted = stop_reason == StopReason::Interrupt && !result.interrupts().is_empty();
        let interrupted_snapshot = if interrupted {
            Some(agent.take_snapshot(TakeSnapshotOptions::session())?)
        } else {
            None
        };
        Ok(NodeResultUpdate {
            content: result.last_message().content.clone(),
            structured_output: result.structured_output_value().cloned(),
            usage,
            interrupts: if interrupted {
                result.interrupts().to_vec()
            } else {
                Vec::new()
            },
            interrupted_snapshot,
            ..NodeResultUpdate::default()
        })
    }
}

impl From<Agent> for AgentNode {
    fn from(agent: Agent) -> Self {
        Self::new(agent)
    }
}

#[async_trait]
impl Node for AgentNode {
    fn id(&self) -> &str {
        &self.id
    }

    fn node_type(&self) -> &str {
        AGENT_NODE_TYPE
    }

    fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    fn timeout(&self) -> NodeTimeout {
        self.timeout
    }

    /// Runs the agent, restoring its state afterwards unless it preserves context. A snapshot
    /// from an interrupted run is loaded first, so the agent resumes where it stopped.
    async fn handle(
        &self,
        input: MultiAgentInput,
        mut options: NodeInputOptions,
        events: &NodeEvents,
    ) -> Result<NodeResultUpdate> {
        let mut agent = self.agent.lock().await;
        let pre_run = if self.preserve_context {
            None
        } else {
            Some(agent.take_snapshot(TakeSnapshotOptions::session())?)
        };
        if let Some(snapshot) = options.interrupted_snapshot.take() {
            agent.load_snapshot(&snapshot)?;
        }
        let buffer = (options.buffer_output && agent.printer.is_some()).then(|| {
            let buffer = Arc::new(StdMutex::new(String::new()));
            let sink = buffer.clone();
            let original = agent.printer.replace(AgentPrinter::new(Box::new(move |text| {
                sink.lock().unwrap_or_else(PoisonError::into_inner).push_str(text);
            })));
            (buffer, original)
        });
        let outcome = self.run(&mut agent, input, options, events).await;
        let restored = match &pre_run {
            Some(snapshot) => agent.load_snapshot(snapshot),
            None => Ok(()),
        };
        if let Some((buffer, original)) = buffer {
            agent.printer = original;
            let text = std::mem::take(&mut *buffer.lock().unwrap_or_else(PoisonError::into_inner));
            if let Some(printer) = agent.printer.as_mut()
                && !text.is_empty()
            {
                printer.write_text(&text);
            }
        }
        let update = outcome?;
        restored?;
        Ok(update)
    }
}

impl fmt::Debug for AgentNode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AgentNode")
            .field("id", &self.id)
            .field("timeout", &self.timeout)
            .field("preserve_context", &self.preserve_context)
            .finish_non_exhaustive()
    }
}

/// A node that runs a nested orchestrator (`MultiAgentNode`); its id is the orchestrator's.
///
/// The nested orchestrator's node stream updates pass through unchanged, keeping their node's
/// identity; its other events stream wrapped in a stream update of this node.
pub struct MultiAgentNode {
    id: String,
    description: Option<String>,
    orchestrator: Arc<dyn MultiAgent>,
}

impl MultiAgentNode {
    /// A node running `orchestrator`.
    pub fn new(orchestrator: impl MultiAgent) -> Self {
        Self::from_arc(Arc::new(orchestrator))
    }

    /// A node running a shared orchestrator.
    pub fn from_arc(orchestrator: Arc<dyn MultiAgent>) -> Self {
        Self {
            id: orchestrator.id().to_owned(),
            description: None,
            orchestrator,
        }
    }

    /// Sets the description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    /// The wrapped orchestrator.
    #[must_use]
    pub fn orchestrator(&self) -> &Arc<dyn MultiAgent> {
        &self.orchestrator
    }
}

#[async_trait]
impl Node for MultiAgentNode {
    fn id(&self) -> &str {
        &self.id
    }

    fn node_type(&self) -> &str {
        MULTI_AGENT_NODE_TYPE
    }

    fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    async fn handle(
        &self,
        input: MultiAgentInput,
        options: NodeInputOptions,
        events: &NodeEvents,
    ) -> Result<NodeResultUpdate> {
        let nested = MultiAgentInvokeOptions {
            invocation_state: Some(options.invocation_state),
            cancel_signal: options.cancel_signal,
            invocation_context: options.invocation_context,
            limits: None,
        };
        let mut stream = self.orchestrator.stream(input, nested);
        while let Some(event) = stream.next().await {
            let update = match event? {
                MultiAgentStreamEvent::NodeStreamUpdate(update) => update,
                other => NodeStreamUpdateEventData::new(
                    self.id.clone(),
                    MULTI_AGENT_NODE_TYPE.to_owned(),
                    NodeStreamUpdateInner::MultiAgent(Box::new(other)),
                ),
            };
            events.emit(update).await;
        }
        let result = stream.into_result().ok_or_else(|| {
            Error::other(format!(
                "node_id=<{}> | the orchestrator stream ended without a result",
                self.id
            ))
        })?;
        Ok(NodeResultUpdate {
            status: (result.status != Status::Completed).then_some(result.status),
            content: result.content,
            error: result.error,
            usage: Some(result.usage),
            interrupts: result.interrupts,
            ..NodeResultUpdate::default()
        })
    }
}

impl fmt::Debug for MultiAgentNode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MultiAgentNode")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

/// A node as orchestrator builders take it (`NodeDefinition`): an [`Agent`], an orchestrator,
/// an [`AgentNode`], a [`MultiAgentNode`] or any other [`Node`].
#[derive(Clone)]
pub struct NodeDefinition(pub(crate) Arc<dyn Node>);

impl NodeDefinition {
    /// The node.
    #[must_use]
    pub fn node(&self) -> &Arc<dyn Node> {
        &self.0
    }
}

impl From<Agent> for NodeDefinition {
    fn from(agent: Agent) -> Self {
        Self(Arc::new(AgentNode::new(agent)))
    }
}

impl<N: Node> From<N> for NodeDefinition {
    fn from(node: N) -> Self {
        Self(Arc::new(node))
    }
}

impl<N: Node> From<Arc<N>> for NodeDefinition {
    fn from(node: Arc<N>) -> Self {
        Self(node)
    }
}

impl From<Arc<dyn Node>> for NodeDefinition {
    fn from(node: Arc<dyn Node>) -> Self {
        Self(node)
    }
}

impl fmt::Debug for NodeDefinition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[cfg(test)]
mod tests;
