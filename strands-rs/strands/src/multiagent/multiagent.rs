//! The [`MultiAgent`] orchestrator interface, its input and options, the stream it returns and the
//! interrupt helpers Graph and Swarm share.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll};

use async_trait::async_trait;
use futures::{Stream, StreamExt};
use indexmap::IndexMap;

use super::events::MultiAgentStreamEvent;
use super::state::{MultiAgentResult, MultiAgentState, NodeResult, NodeState, Status, now_millis};
use crate::agent::{InvocationContext, InvocationState, InvokeArgs, InvokeLimits};
use crate::cancel::CancelSignal;
use crate::error::{Error, Result};
use crate::hooks::HookRegistry;
use crate::interrupt::InterruptSource;
use crate::types::{ContentBlock, InterruptResponse, InterruptResponseContent};

/// The input of an orchestrator invocation (`MultiAgentInput`).
///
/// Orchestrators route content between nodes, so there is no message-list form. Interrupt
/// responses resume an interrupted run: they go to the nodes that raised the interrupts.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum MultiAgentInput {
    /// A task as text.
    Text(String),
    /// A task as content blocks.
    ContentBlocks(Vec<ContentBlock>),
    /// Responses that resume an interrupted run.
    InterruptResponses(Vec<InterruptResponseContent>),
}

impl From<&str> for MultiAgentInput {
    fn from(text: &str) -> Self {
        Self::Text(text.to_owned())
    }
}

impl From<&String> for MultiAgentInput {
    fn from(text: &String) -> Self {
        Self::Text(text.clone())
    }
}

impl From<String> for MultiAgentInput {
    fn from(text: String) -> Self {
        Self::Text(text)
    }
}

impl From<Vec<ContentBlock>> for MultiAgentInput {
    fn from(blocks: Vec<ContentBlock>) -> Self {
        Self::ContentBlocks(blocks)
    }
}

impl From<Vec<InterruptResponseContent>> for MultiAgentInput {
    fn from(responses: Vec<InterruptResponseContent>) -> Self {
        Self::InterruptResponses(responses)
    }
}

impl From<Vec<InterruptResponse>> for MultiAgentInput {
    fn from(responses: Vec<InterruptResponse>) -> Self {
        Self::InterruptResponses(responses.into_iter().map(InterruptResponseContent::from).collect())
    }
}

impl From<MultiAgentInput> for InvokeArgs {
    fn from(input: MultiAgentInput) -> Self {
        match input {
            MultiAgentInput::Text(text) => Self::Text(text),
            MultiAgentInput::ContentBlocks(blocks) => Self::ContentBlocks(blocks),
            MultiAgentInput::InterruptResponses(responses) => Self::InterruptResponses(responses),
        }
    }
}

impl MultiAgentInput {
    /// The interrupt responses of a resume; `None` for a task. An empty list is a task.
    pub(crate) fn resume_responses(&self) -> Option<&[InterruptResponseContent]> {
        match self {
            Self::InterruptResponses(responses) if !responses.is_empty() => Some(responses),
            _ => None,
        }
    }
}

/// Options for one orchestrator invocation (`MultiAgentInvokeOptions`).
#[derive(Debug, Clone, Default, bon::Builder)]
pub struct MultiAgentInvokeOptions {
    /// Per-invocation state handed to every node's agent, so one node's hooks and tools see what
    /// an earlier node wrote. Defaults to empty state.
    pub invocation_state: Option<InvocationState>,
    /// A signal that cancels the run, forwarded to every node. A cancelled run fails with an error
    /// rather than returning a result, as an agent invocation does.
    pub cancel_signal: Option<CancelSignal>,
    /// Runs the orchestration inside an existing request, shared by every node.
    pub invocation_context: Option<InvocationContext>,
    /// Limits for the request this orchestration starts, shared by every node: `turns` counts
    /// turns across all nodes. A node whose agent reaches a limit fails, so no node that depends
    /// on it runs. Set beside `invocation_context`, they only add stricter limits.
    pub limits: Option<InvokeLimits>,
}

/// An orchestrator that runs nodes and streams their events (`MultiAgent`).
///
/// [`Graph`](super::Graph) implements it; implement it for a custom orchestration pattern, which
/// can then run as a node of another orchestrator through [`MultiAgentNode`](super::MultiAgentNode).
#[async_trait]
pub trait MultiAgent: Send + Sync + 'static {
    /// The orchestrator's id.
    fn id(&self) -> &str;

    /// The registry of the orchestrator's hook callbacks (`addHook`).
    fn hook_registry(&self) -> &HookRegistry;

    /// Runs the orchestrator and streams its events. The stream ends with a
    /// [`MultiAgentResult`](MultiAgentStreamEvent::MultiAgentResult) event, and
    /// [`MultiAgentStream::into_result`] returns the result.
    fn stream(&self, input: MultiAgentInput, options: MultiAgentInvokeOptions) -> MultiAgentStream<'_>;

    /// Runs the orchestrator to completion and returns the aggregate result.
    ///
    /// # Errors
    ///
    /// The errors [`stream`](Self::stream) ends with.
    async fn invoke(&self, input: MultiAgentInput, options: MultiAgentInvokeOptions) -> Result<MultiAgentResult> {
        let mut stream = self.stream(input, options);
        while let Some(event) = stream.next().await {
            event?;
        }
        stream
            .into_result()
            .ok_or_else(|| Error::other("the orchestrator stream ended without a result"))
    }
}

impl fmt::Debug for dyn MultiAgent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MultiAgent")
            .field("id", &self.id())
            .finish_non_exhaustive()
    }
}

type Slot = Arc<Mutex<Option<MultiAgentStreamEvent>>>;
type RunFuture<'a> = Pin<Box<dyn Future<Output = Result<MultiAgentResult>> + Send + 'a>>;

/// Hands events from an orchestrator run to its [`MultiAgentStream`].
#[derive(Clone, Default)]
pub(crate) struct Emitter {
    slot: Slot,
}

impl Emitter {
    /// Yields `event` to the consumer; completes once the consumer has taken it.
    pub(crate) async fn emit(&self, event: MultiAgentStreamEvent) {
        *self.slot.lock().unwrap_or_else(PoisonError::into_inner) = Some(event);
        YieldOnce(false).await;
    }
}

struct YieldOnce(bool);

impl Future for YieldOnce {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if self.0 {
            return Poll::Ready(());
        }
        self.0 = true;
        cx.waker().wake_by_ref();
        Poll::Pending
    }
}

/// The event stream of an orchestrator run (`MultiAgent.stream()`). The run advances only as the
/// stream is polled, and dropping the stream stops it, its running nodes included. An error ends
/// the stream as its last item.
#[must_use = "streams do nothing unless polled"]
pub struct MultiAgentStream<'a> {
    future: Option<RunFuture<'a>>,
    slot: Slot,
    result: Option<MultiAgentResult>,
    error: Option<Error>,
}

impl<'a> MultiAgentStream<'a> {
    /// A stream over a run that emits through `emitter`.
    pub(crate) fn new(emitter: &Emitter, future: impl Future<Output = Result<MultiAgentResult>> + Send + 'a) -> Self {
        Self {
            future: Some(Box::pin(future)),
            slot: emitter.slot.clone(),
            result: None,
            error: None,
        }
    }

    /// The run's result once the stream has ended; `None` while it runs and when it failed.
    #[must_use]
    pub fn into_result(mut self) -> Option<MultiAgentResult> {
        self.result.take()
    }

    fn take_event(&self) -> Option<MultiAgentStreamEvent> {
        self.slot.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
}

impl Stream for MultiAgentStream<'_> {
    type Item = Result<MultiAgentStreamEvent>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if let Some(error) = self.error.take() {
            return Poll::Ready(Some(Err(error)));
        }
        let Some(future) = self.future.as_mut() else {
            return Poll::Ready(None);
        };
        let polled = future.as_mut().poll(cx);
        let event = self.take_event();
        if let Poll::Ready(output) = polled {
            self.future = None;
            match output {
                Ok(result) => self.result = Some(result),
                Err(error) => self.error = Some(error),
            }
        }
        if let Some(event) = event {
            return Poll::Ready(Some(Ok(event)));
        }
        match self.error.take() {
            Some(error) => Poll::Ready(Some(Err(error))),
            None if self.future.is_none() => Poll::Ready(None),
            None => Poll::Pending,
        }
    }
}

impl fmt::Debug for MultiAgentStream<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MultiAgentStream")
            .field("finished", &self.future.is_none())
            .finish_non_exhaustive()
    }
}

/// Groups resume responses by the node whose interrupts hold each response's interrupt id
/// (`groupInterruptResponsesByNode`). A nested orchestrator's interrupts sit on its node, so its
/// responses go to it whole.
///
/// # Errors
///
/// `interrupt_id=<id> | no node found with matching interrupt` for a response no node raised.
pub(crate) fn group_interrupt_responses_by_node(
    responses: &[InterruptResponseContent],
    state: &MultiAgentState,
) -> Result<IndexMap<String, Vec<InterruptResponseContent>>> {
    let mut grouped: IndexMap<String, Vec<InterruptResponseContent>> = IndexMap::new();
    for response in responses {
        let id = &response.interrupt_response.interrupt_id;
        let target = state
            .nodes()
            .find(|(_, node_state)| node_state.interrupts.iter().any(|interrupt| &interrupt.id == id))
            .map(|(node_id, _)| node_id.to_owned());
        let Some(target) = target else {
            return Err(Error::other(format!(
                "interrupt_id=<{id}> | no node found with matching interrupt"
            )));
        };
        grouped.entry(target).or_default().push(response.clone());
    }
    Ok(grouped)
}

/// Removes an interrupted node's stale result from its history and from the aggregate, so the
/// result of its resume or cancel replaces it (`dropStaleInterruptedResult`).
pub(crate) fn drop_stale_interrupted_result(node_id: &str, state: &mut MultiAgentState) {
    let Some(node_state) = state.node_mut(node_id) else {
        return;
    };
    if node_state.status != Status::Interrupted {
        return;
    }
    if node_state
        .results
        .last()
        .is_some_and(|result| result.status == Status::Interrupted)
    {
        node_state.results.pop();
    }
    if let Some(index) = state
        .results
        .iter()
        .position(|result| result.node_id == node_id && result.status == Status::Interrupted)
    {
        state.results.remove(index);
    }
}

/// Records a hook interrupt on a node that had not started (`recordHookInterrupt`).
pub(crate) fn record_hook_interrupt(node_id: &str, node_state: &mut NodeState) -> NodeResult {
    let result = NodeResult::new(
        node_id,
        Status::Interrupted,
        now_millis().saturating_sub(node_state.start_time),
    )
    .with_interrupts(node_state.interrupts.clone());
    node_state.status = Status::Interrupted;
    node_state.results.push(result.clone());
    result
}

/// Answers the node's own orchestrator-hook interrupts and returns the responses left for its
/// child agent (`applyOrchestratorHookResponses`). The hook runs again on resume and reads the
/// stored response.
pub(crate) fn apply_orchestrator_hook_responses(
    node_state: &mut NodeState,
    responses: &[InterruptResponseContent],
) -> Vec<InterruptResponseContent> {
    let mut forwarded = Vec::new();
    for response in responses {
        let local = node_state.interrupts.iter_mut().find(|interrupt| {
            interrupt.id == response.interrupt_response.interrupt_id
                && interrupt.source == InterruptSource::MultiagentHook
        });
        match local {
            Some(interrupt) => interrupt.response = Some(response.interrupt_response.response.clone()),
            None => forwarded.push(response.clone()),
        }
    }
    forwarded
}

/// The run's input as the span records it (`JSON.stringify(input)`); none for empty text.
pub(crate) fn span_input(input: &MultiAgentInput) -> Option<String> {
    let json = match input {
        MultiAgentInput::Text(text) if text.is_empty() => return None,
        MultiAgentInput::Text(text) => serde_json::to_string(text),
        MultiAgentInput::ContentBlocks(blocks) => serde_json::to_string(blocks),
        MultiAgentInput::InterruptResponses(responses) => serde_json::to_string(responses),
    };
    json.ok()
}

pub(crate) async fn sleep_until(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}
