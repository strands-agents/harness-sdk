//! The [`Graph`] orchestration pattern: agents as nodes of a directed graph, with fixed, parallel
//! and conditional edges.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, Mutex as StdMutex, Once, PoisonError};
use std::time::Duration;

use futures::StreamExt;
use futures::stream::FuturesUnordered;
use indexmap::{IndexMap, IndexSet};
use tokio::sync::mpsc;
use tracing::{Instrument, Span};

use super::edge::Edge;
use super::events::{
    AfterMultiAgentInvocationEvent, AfterMultiAgentInvocationEventData, AfterNodeCallEvent, AfterNodeCallEventData,
    BeforeMultiAgentInvocationEvent, BeforeMultiAgentInvocationEventData, BeforeNodeCallEvent, BeforeNodeCallEventData,
    MultiAgentHandoffEvent, MultiAgentHandoffEventData, MultiAgentInitializedEvent, MultiAgentResultEvent,
    MultiAgentResultEventData, MultiAgentStreamEvent, NodeCancelEvent, NodeCancelEventData, NodeResultEvent,
    NodeResultEventData, NodeStreamUpdateEvent,
};
use super::multiagent::{
    Emitter, MultiAgent, MultiAgentInput, MultiAgentInvokeOptions, MultiAgentStream, apply_orchestrator_hook_responses,
    drop_stale_interrupted_result, group_interrupt_responses_by_node, record_hook_interrupt,
};
use super::nodes::{
    MultiAgentNode, Node, NodeDefinition, NodeEvents, NodeInputOptions, NodeMessage, NodeTimeout, run_node,
};
use super::plugins::{MultiAgentPlugin, MultiAgentPluginRegistry};
use super::state::{MultiAgentResult, MultiAgentState, NodeResult, Status, now_millis};
use crate::agent::{InvocationContext, InvocationState};
use crate::cancel::{CancelHandle, CancelOptions, CancelSignal};
use crate::error::{Error, Result};
use crate::hooks::{ErrorData, HookCleanup, HookEvent, HookRegistry, IntoAsyncHook, IntoHookImpl, IntoSyncHook};
use crate::session::SessionManager;
use crate::telemetry::{
    AttributeValue, EndMultiAgentSpanOptions, EndNodeSpanOptions, StartMultiAgentSpanOptions, StartNodeSpanOptions,
    Tracer,
};
use crate::tools::STRUCTURED_OUTPUT_TOOL_NAME;
use crate::types::{ContentBlock, InterruptResponseContent};

const DEFAULT_GRAPH_ID: &str = "graph";
const SESSION_MANAGER_PLUGIN_NAME: &str = "strands:session-manager";

static UNBOUNDED_WARNING: Once = Once::new();

/// Runtime limits of a graph (`GraphConfig`). Every limit defaults to none.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, bon::Builder)]
pub struct GraphConfig {
    /// The most nodes that run at once.
    pub max_concurrency: Option<usize>,
    /// The most node executions in one run, which bounds cyclic graphs.
    pub max_steps: Option<u64>,
    /// The wall-clock ceiling of a run. It does not reach into nested orchestrators: a nested
    /// graph runs under its own limits, and this one fires once it returns.
    pub timeout: Option<Duration>,
    /// The wall-clock ceiling of each agent node that sets none of its own (`nodeTimeout`). It
    /// does not apply to nested orchestrators. Cancellation is cooperative.
    pub node_timeout: Option<Duration>,
}

/// Builds a [`Graph`]: its nodes, edges, sources, limits, plugins and session manager.
#[must_use = "a graph builder does nothing until `build` is called"]
pub struct GraphBuilder {
    id: Option<String>,
    nodes: Vec<NodeDefinition>,
    edges: Vec<Edge>,
    sources: Option<Vec<String>>,
    config: GraphConfig,
    session_manager: Option<SessionManager>,
    plugins: Vec<Arc<dyn MultiAgentPlugin>>,
    trace_attributes: BTreeMap<String, AttributeValue>,
}

impl GraphBuilder {
    /// Sets the graph id; defaults to `graph`.
    pub fn id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    /// Adds a node: an [`Agent`](crate::Agent), a [`Graph`], an
    /// [`AgentNode`](super::AgentNode), a [`MultiAgentNode`] or any other [`Node`].
    pub fn node(mut self, node: impl Into<NodeDefinition>) -> Self {
        self.nodes.push(node.into());
        self
    }

    /// Adds nodes of one kind; mix kinds with [`node`](Self::node).
    pub fn nodes(mut self, nodes: impl IntoIterator<Item = impl Into<NodeDefinition>>) -> Self {
        self.nodes.extend(nodes.into_iter().map(Into::into));
        self
    }

    /// Adds an edge from `source` to `target`, always traversed.
    pub fn edge(mut self, source: impl Into<String>, target: impl Into<String>) -> Self {
        self.edges.push(Edge::new(source, target));
        self
    }

    /// Adds an edge traversed when `handler` returns `true` for the run's state.
    pub fn conditional_edge(
        mut self,
        source: impl Into<String>,
        target: impl Into<String>,
        handler: impl Fn(&MultiAgentState) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.edges.push(Edge::with_handler(source, target, handler));
        self
    }

    /// Adds edges, such as `("a", "b")` pairs or [`Edge`]s.
    pub fn edges(mut self, edges: impl IntoIterator<Item = impl Into<Edge>>) -> Self {
        self.edges.extend(edges.into_iter().map(Into::into));
        self
    }

    /// Sets the source nodes, where a run starts. Without them the sources are the nodes no edge
    /// leads to.
    pub fn sources(mut self, sources: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.sources = Some(sources.into_iter().map(Into::into).collect());
        self
    }

    /// Sets every limit at once.
    pub fn config(mut self, config: GraphConfig) -> Self {
        self.config = config;
        self
    }

    /// Sets the most nodes that run at once.
    pub fn max_concurrency(mut self, max_concurrency: usize) -> Self {
        self.config.max_concurrency = Some(max_concurrency);
        self
    }

    /// Sets the most node executions in one run.
    pub fn max_steps(mut self, max_steps: u64) -> Self {
        self.config.max_steps = Some(max_steps);
        self
    }

    /// Sets the wall-clock ceiling of a run.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.config.timeout = Some(timeout);
        self
    }

    /// Sets the wall-clock ceiling of each agent node without its own.
    pub fn node_timeout(mut self, node_timeout: Duration) -> Self {
        self.config.node_timeout = Some(node_timeout);
        self
    }

    /// Sets the session manager that saves the run's state and restores it.
    pub fn session_manager(mut self, session_manager: SessionManager) -> Self {
        self.session_manager = Some(session_manager);
        self
    }

    /// Adds attributes to every span the graph opens (`traceAttributes`).
    pub fn trace_attributes(
        mut self,
        attributes: impl IntoIterator<Item = (impl Into<String>, AttributeValue)>,
    ) -> Self {
        self.trace_attributes
            .extend(attributes.into_iter().map(|(key, value)| (key.into(), value)));
        self
    }

    /// Adds a plugin, by value or as an `Arc`.
    pub fn plugin(mut self, plugin: impl MultiAgentPlugin) -> Self {
        self.plugins.push(Arc::new(plugin));
        self
    }

    /// Adds plugins of one kind, by value or as `Arc`s.
    pub fn plugins(mut self, plugins: impl IntoIterator<Item = impl MultiAgentPlugin>) -> Self {
        self.plugins.extend(
            plugins
                .into_iter()
                .map(|plugin| Arc::new(plugin) as Arc<dyn MultiAgentPlugin>),
        );
        self
    }

    /// Builds the graph.
    ///
    /// # Errors
    ///
    /// A limit under one (`max_steps=<0> | must be at least 1`), a repeated node id, an edge or
    /// source naming an unknown node, no source node, a node no source reaches, or a session
    /// manager given both here and as a plugin.
    pub fn build(self) -> Result<Graph> {
        validate_config(&self.config)?;
        if self.config.max_steps.is_none() && self.config.timeout.is_none() {
            UNBOUNDED_WARNING
                .call_once(|| tracing::warn!("graph has no maxSteps or timeout set; execution is unbounded"));
        }
        let mut nodes: IndexMap<String, Arc<dyn Node>> = IndexMap::new();
        for NodeDefinition(node) in self.nodes {
            let id = node.id().to_owned();
            if nodes.contains_key(&id) {
                return Err(Error::other(format!("node_id=<{id}> | duplicate node id")));
            }
            nodes.insert(id, node);
        }
        for edge in &self.edges {
            if !nodes.contains_key(edge.source()) {
                return Err(Error::other(format!(
                    "source=<{}> | edge references unknown source node",
                    edge.source()
                )));
            }
            if !nodes.contains_key(edge.target()) {
                return Err(Error::other(format!(
                    "target=<{}> | edge references unknown target node",
                    edge.target()
                )));
            }
        }
        let sources = resolve_sources(&nodes, &self.edges, self.sources)?;
        validate_reachability(&nodes, &self.edges, &sources)?;
        if self.session_manager.is_some()
            && self
                .plugins
                .iter()
                .any(|plugin| plugin.name() == SESSION_MANAGER_PLUGIN_NAME)
        {
            return Err(Error::other(
                "sessionManager was provided as both a constructor argument and in the plugins array",
            ));
        }
        let mut plugins = self.plugins;
        if let Some(session_manager) = &self.session_manager {
            plugins.push(Arc::new(session_manager.clone()));
        }
        let can_run_concurrently = can_run_concurrently(&self.config, &sources, &self.edges);
        Ok(Graph {
            id: self.id.unwrap_or_else(|| DEFAULT_GRAPH_ID.to_owned()),
            nodes,
            edges: self.edges,
            sources,
            config: self.config,
            hooks: HookRegistry::new(),
            plugins: MultiAgentPluginRegistry::new(plugins),
            initialized: tokio::sync::Mutex::new(false),
            can_run_concurrently,
            session_manager: self.session_manager,
            pending_interrupt_state: StdMutex::new(None),
            tracer: Tracer::new(self.trace_attributes, BTreeMap::new()),
        })
    }
}

impl fmt::Debug for GraphBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GraphBuilder")
            .field("id", &self.id)
            .field("nodes", &self.nodes)
            .field("edges", &self.edges)
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

fn validate_config(config: &GraphConfig) -> Result<()> {
    if config.max_concurrency == Some(0) {
        return Err(Error::other("max_concurrency=<0> | must be at least 1"));
    }
    if config.max_steps == Some(0) {
        return Err(Error::other("max_steps=<0> | must be at least 1"));
    }
    for (name, limit) in [("timeout", config.timeout), ("node_timeout", config.node_timeout)] {
        if let Some(limit) = limit
            && limit < Duration::from_millis(1)
        {
            return Err(Error::other(format!(
                "{name}=<{}> | must be at least 1",
                limit.as_millis()
            )));
        }
    }
    Ok(())
}

fn resolve_sources(
    nodes: &IndexMap<String, Arc<dyn Node>>,
    edges: &[Edge],
    sources: Option<Vec<String>>,
) -> Result<Vec<String>> {
    if let Some(sources) = sources {
        if let Some(unknown) = sources.iter().find(|id| !nodes.contains_key(*id)) {
            return Err(Error::other(format!(
                "source=<{unknown}> | source references unknown node"
            )));
        }
        return Ok(sources);
    }
    Ok(nodes
        .keys()
        .filter(|id| !edges.iter().any(|edge| edge.target() == id.as_str()))
        .cloned()
        .collect())
}

fn validate_reachability(nodes: &IndexMap<String, Arc<dyn Node>>, edges: &[Edge], sources: &[String]) -> Result<()> {
    if sources.is_empty() {
        return Err(Error::other("graph has no source nodes"));
    }
    let mut visited: IndexSet<&str> = IndexSet::new();
    let mut queue: Vec<&str> = sources.iter().map(String::as_str).collect();
    while let Some(id) = queue.pop() {
        if !visited.insert(id) {
            continue;
        }
        queue.extend(edges.iter().filter(|edge| edge.source() == id).map(Edge::target));
    }
    match nodes.keys().find(|id| !visited.contains(id.as_str())) {
        Some(id) => Err(Error::other(format!(
            "node_id=<{id}> | unreachable from any source node"
        ))),
        None => Ok(()),
    }
}

/// Whether two nodes can ever run at once: not with a concurrency of one, a single source and no
/// node with two outgoing edges.
fn can_run_concurrently(config: &GraphConfig, sources: &[String], edges: &[Edge]) -> bool {
    if config.max_concurrency.is_some_and(|max| max < 2) {
        return false;
    }
    if sources.len() > 1 {
        return true;
    }
    let mut fan_out: IndexMap<&str, usize> = IndexMap::new();
    for edge in edges {
        *fan_out.entry(edge.source()).or_default() += 1;
    }
    fan_out.values().any(|count| *count > 1)
}

/// A directed-graph orchestration of agents (`Graph`).
///
/// Nodes run once every incoming edge is satisfied: its source completed and its condition holds.
/// Source nodes run first; nodes whose dependencies are met run in parallel, up to
/// `max_concurrency`. Agent nodes start from the same state on every visit unless they preserve
/// context. A failed node does not stop parallel branches; exceeding `max_steps` or the graph's
/// timeout fails the run with an error.
///
/// ```
/// use strands::Agent;
/// use strands::multiagent::{Graph, MultiAgent, Status};
/// use strands::testing::MockModel;
///
/// # #[tokio::main(flavor = "current_thread")]
/// # async fn main() -> strands::Result<()> {
/// let agent = |id: &str, reply: &str| {
///     Agent::builder().id(id).model(MockModel::new().with_turn(reply)).printer(false).build()
/// };
/// let graph = Graph::builder()
///     .node(agent("researcher", "Quantum bits can be 0 and 1 at once.")?)
///     .node(agent("writer", "Qubits hold superpositions.")?)
///     .edge("researcher", "writer")
///     .max_steps(10)
///     .build()?;
///
/// let result = graph.invoke("Explain quantum computing".into(), Default::default()).await?;
/// assert_eq!(result.status, Status::Completed);
/// assert_eq!(result.results.iter().map(|r| r.node_id.as_str()).collect::<Vec<_>>(), ["researcher", "writer"]);
/// # Ok(())
/// # }
/// ```
pub struct Graph {
    id: String,
    nodes: IndexMap<String, Arc<dyn Node>>,
    edges: Vec<Edge>,
    sources: Vec<String>,
    config: GraphConfig,
    hooks: HookRegistry,
    plugins: MultiAgentPluginRegistry,
    initialized: tokio::sync::Mutex<bool>,
    can_run_concurrently: bool,
    session_manager: Option<SessionManager>,
    pending_interrupt_state: StdMutex<Option<MultiAgentState>>,
    tracer: Tracer,
}

impl Graph {
    /// Starts a graph builder.
    pub fn builder() -> GraphBuilder {
        GraphBuilder {
            id: None,
            nodes: Vec::new(),
            edges: Vec::new(),
            sources: None,
            config: GraphConfig::default(),
            session_manager: None,
            plugins: Vec::new(),
            trace_attributes: BTreeMap::new(),
        }
    }

    /// The node `id`.
    #[must_use]
    pub fn node(&self, id: &str) -> Option<&Arc<dyn Node>> {
        self.nodes.get(id)
    }

    /// Every node, in the order they were added.
    pub fn nodes(&self) -> impl Iterator<Item = &Arc<dyn Node>> {
        self.nodes.values()
    }

    /// The edges, in the order they were added.
    #[must_use]
    pub fn edges(&self) -> &[Edge] {
        &self.edges
    }

    /// The source nodes' ids.
    #[must_use]
    pub fn sources(&self) -> &[String] {
        &self.sources
    }

    /// The limits.
    #[must_use]
    pub fn config(&self) -> &GraphConfig {
        &self.config
    }

    /// The session manager.
    #[must_use]
    pub fn session_manager(&self) -> Option<&SessionManager> {
        self.session_manager.as_ref()
    }

    /// Registers a plain closure for a multi-agent event; annotate the argument so the event type
    /// is inferred.
    pub fn add_hook<K: HookEvent>(&self, callback: impl IntoSyncHook<K>) -> HookCleanup {
        self.hooks.add_hook(callback)
    }

    /// Registers an async closure for a multi-agent event; name the event type.
    pub fn add_async_hook<K: HookEvent>(&self, callback: impl IntoAsyncHook<K>) -> HookCleanup {
        self.hooks.add_async_hook::<K>(callback)
    }

    /// Registers a [`Hook`](crate::hooks::Hook) implementation for a multi-agent event; name the
    /// event type.
    pub fn add_hook_impl<K: HookEvent>(&self, hook: impl IntoHookImpl<K>) -> HookCleanup {
        self.hooks.add_hook_impl(hook)
    }

    /// Initializes the plugins and fires [`MultiAgentInitializedEvent`], once. Invoking the graph
    /// calls it.
    ///
    /// # Errors
    ///
    /// A plugin's error, on every call; a hook's error, until a call succeeds.
    pub async fn initialize(&self) -> Result<()> {
        let mut initialized = self.initialized.lock().await;
        if *initialized {
            return Ok(());
        }
        self.plugins.initialize(self).await?;
        let mut event = MultiAgentInitializedEvent::new(self);
        self.hooks.invoke(&mut event).await?;
        *initialized = true;
        Ok(())
    }

    async fn run(
        &self,
        input: MultiAgentInput,
        options: MultiAgentInvokeOptions,
        emitter: &Emitter,
    ) -> Result<MultiAgentResult> {
        self.initialize().await?;
        let span_input = span_input(&input);
        let invocation_state = options.invocation_state.unwrap_or_default();
        let invocation_context = InvocationContext::resolve(options.limits, options.invocation_context.as_ref())?;
        let pending = self
            .pending_interrupt_state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        let mut state = pending.unwrap_or_else(|| MultiAgentState::new(self.nodes.keys()));
        state.bind_invocation_context(invocation_context.clone());
        let multi_agent_span = self.tracer.start_multi_agent_span(StartMultiAgentSpanOptions {
            orchestrator_id: &self.id,
            orchestrator_type: "graph",
            input: span_input.as_deref(),
        });

        let mut before = BeforeMultiAgentInvocationEvent::new(self, &mut state, invocation_state.clone());
        self.hooks.invoke(&mut before).await?;
        emitter
            .emit(MultiAgentStreamEvent::BeforeMultiAgentInvocation(
                BeforeMultiAgentInvocationEventData::new(),
            ))
            .await;

        let input = match input {
            MultiAgentInput::InterruptResponses(responses) if responses.is_empty() => {
                MultiAgentInput::ContentBlocks(Vec::new())
            }
            input => input,
        };
        let routed = input
            .resume_responses()
            .map(|responses| group_interrupt_responses_by_node(responses, &state))
            .transpose()?;
        let content_input = if routed.is_some() {
            state.pending_input.clone()
        } else {
            state.pending_input = Some(input.clone());
            Some(input)
        };
        let targets = match &routed {
            Some(routed) => routed
                .keys()
                .map(|id| {
                    self.nodes.get(id).cloned().ok_or_else(|| {
                        Error::other(format!(
                            "node_id=<{id}>, graph_id=<{}> | resume response targets a node missing from the graph; topology changed between save and resume?",
                            self.id
                        ))
                    })
                })
                .collect::<Result<Vec<_>>>()?,
            None => self.find_resume_targets(&state).unwrap_or_else(|| {
                self.sources
                    .iter()
                    .filter_map(|id| self.nodes.get(id).cloned())
                    .collect()
            }),
        };

        let mut run = Run {
            graph: self,
            multi_agent_span: multi_agent_span.clone(),
            emitter,
            invocation_state: invocation_state.clone(),
            invocation_context: invocation_context.clone(),
            routed: routed.unwrap_or_default(),
            content_input,
            exec_cancel: CancelHandle::new(),
            external_cancel: options.cancel_signal,
            in_flight: IndexSet::new(),
            interrupted: false,
        };
        let (sender, receiver) = mpsc::channel(1);
        let mut running = FuturesUnordered::new();
        let outcome = run
            .execute(&mut state, targets, sender, receiver, &mut running)
            .instrument(multi_agent_span.clone())
            .await;
        while running.next().await.is_some() {}
        let error = outcome.as_ref().err().map(ToString::to_string);
        self.tracer.end_multi_agent_span(
            &multi_agent_span,
            EndMultiAgentSpanOptions {
                duration: Some(now_millis().saturating_sub(state.start_time())),
                usage: outcome.as_ref().ok().map(|result| &result.usage),
                error: error.as_deref(),
            },
        );
        if outcome
            .as_ref()
            .is_ok_and(|result| result.status != Status::Interrupted)
        {
            state.pending_input = None;
        }

        let mut after = AfterMultiAgentInvocationEvent::new(self, &mut state, invocation_state.clone());
        let after_outcome = self.hooks.invoke(&mut after).await;
        emitter
            .emit(MultiAgentStreamEvent::AfterMultiAgentInvocation(
                AfterMultiAgentInvocationEventData::new(),
            ))
            .await;
        let result = outcome?;
        after_outcome?;

        let result = result.with_invocation_context(invocation_context);
        if result.status == Status::Interrupted {
            *self
                .pending_interrupt_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = Some(state);
        }
        let mut result_event = MultiAgentResultEvent::new(result, invocation_state);
        self.hooks.invoke(&mut result_event).await?;
        let result = result_event.into_result();
        emitter
            .emit(MultiAgentStreamEvent::MultiAgentResult(MultiAgentResultEventData::new(
                result.clone(),
            )))
            .await;
        Ok(result)
    }

    /// The nodes to run when resuming from a restored state: every node not completed whose
    /// dependencies are met. `None` when nothing completed (a fresh start) or everything did.
    fn find_resume_targets(&self, state: &MultiAgentState) -> Option<Vec<Arc<dyn Node>>> {
        let completed = |id: &str| state.node(id).is_some_and(|node| node.status == Status::Completed);
        if !state.nodes().any(|(id, _)| completed(id)) {
            return None;
        }
        let ready: Vec<Arc<dyn Node>> = self
            .nodes
            .iter()
            .filter(|(id, _)| !completed(id))
            .filter(|(id, _)| self.dependencies_satisfied(id, state))
            .map(|(_, node)| node.clone())
            .collect();
        if ready.is_empty() {
            tracing::debug!("all nodes completed in restored state | starting fresh");
            return None;
        }
        let ids: Vec<&str> = ready.iter().map(|node| node.id()).collect();
        tracing::debug!(
            "resume_targets=<{}>, prior_steps=<{}> | resuming graph from restored state",
            ids.join(", "),
            state.steps
        );
        Some(ready)
    }

    /// Whether every edge into `id` has a completed source and a condition that holds. A node no
    /// edge leads to is always ready.
    fn dependencies_satisfied(&self, id: &str, state: &MultiAgentState) -> bool {
        self.edges.iter().filter(|edge| edge.target() == id).all(|edge| {
            state
                .node(edge.source())
                .is_some_and(|node| node.status == Status::Completed)
                && edge.is_traversed(state)
        })
    }

    /// Marks where execution paths ended and returns those nodes' content: a node that failed or
    /// was cancelled, or completed with no downstream node started.
    fn resolve_content(&self, state: &mut MultiAgentState) -> Vec<ContentBlock> {
        let statuses: IndexMap<String, Status> = state.nodes().map(|(id, node)| (id.to_owned(), node.status)).collect();
        for (id, node) in state.nodes_mut() {
            match node.status {
                Status::Failed | Status::Cancelled => node.terminus = true,
                Status::Completed => {
                    node.terminus = !self.edges.iter().filter(|edge| edge.source() == id).any(|edge| {
                        statuses
                            .get(edge.target())
                            .is_some_and(|status| *status != Status::Pending)
                    });
                }
                _ => {}
            }
        }
        state
            .nodes()
            .filter(|(_, node)| node.terminus)
            .flat_map(|(_, node)| node.content().iter().cloned())
            .collect()
    }

    /// The task followed by each dependency's output, labelled `[node: <id>]`. Reasoning and tool
    /// results stay out; a structured output is forwarded once as JSON text.
    fn resolve_node_input(&self, node_id: &str, input: &MultiAgentInput, state: &MultiAgentState) -> MultiAgentInput {
        let mut deps: Vec<ContentBlock> = Vec::new();
        for edge in self.edges.iter().filter(|edge| edge.target() == node_id) {
            let Some(source) = state.node(edge.source()) else {
                continue;
            };
            let validated = source
                .results
                .last()
                .and_then(|result| result.structured_output.as_ref());
            let mut content = Vec::new();
            let mut validated_emitted = false;
            for block in source.content() {
                match block {
                    ContentBlock::Reasoning(_) | ContentBlock::ToolResult(_) => {}
                    ContentBlock::ToolUse(tool_use) => {
                        if tool_use.name != STRUCTURED_OUTPUT_TOOL_NAME {
                            continue;
                        }
                        match validated {
                            Some(validated) if !validated_emitted => {
                                content.push(ContentBlock::text(validated.to_string()));
                                validated_emitted = true;
                            }
                            Some(_) => {}
                            None => content.push(ContentBlock::text(tool_use.input.to_string())),
                        }
                    }
                    block => content.push(block.clone()),
                }
            }
            if !content.is_empty() {
                deps.push(ContentBlock::text(format!("[node: {}]", edge.source())));
                deps.extend(content);
            }
        }
        if deps.is_empty() {
            return input.clone();
        }
        let mut blocks = match input {
            MultiAgentInput::Text(text) => vec![ContentBlock::text(text.clone())],
            MultiAgentInput::ContentBlocks(blocks) => blocks.clone(),
            MultiAgentInput::InterruptResponses(_) => Vec::new(),
        };
        blocks.extend(deps);
        MultiAgentInput::ContentBlocks(blocks)
    }
}

impl From<Graph> for NodeDefinition {
    fn from(graph: Graph) -> Self {
        Self(Arc::new(MultiAgentNode::new(graph)))
    }
}

impl MultiAgent for Graph {
    fn id(&self) -> &str {
        &self.id
    }

    fn hook_registry(&self) -> &HookRegistry {
        &self.hooks
    }

    fn stream(&self, input: MultiAgentInput, options: MultiAgentInvokeOptions) -> MultiAgentStream<'_> {
        let emitter = Emitter::default();
        let run_emitter = emitter.clone();
        MultiAgentStream::new(&emitter, async move { self.run(input, options, &run_emitter).await })
    }
}

impl fmt::Debug for Graph {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Graph")
            .field("id", &self.id)
            .field("nodes", &self.nodes.keys().collect::<Vec<_>>())
            .field("edges", &self.edges)
            .field("sources", &self.sources)
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

type NodeFuture<'a> = futures::future::BoxFuture<'a, ()>;

/// One run's scheduling state.
struct Run<'g> {
    graph: &'g Graph,
    multi_agent_span: Span,
    emitter: &'g Emitter,
    invocation_state: InvocationState,
    invocation_context: InvocationContext,
    routed: IndexMap<String, Vec<InterruptResponseContent>>,
    content_input: Option<MultiAgentInput>,
    exec_cancel: CancelHandle,
    external_cancel: Option<CancelSignal>,
    in_flight: IndexSet<String>,
    interrupted: bool,
}

impl<'g> Run<'g> {
    fn cancel_signal(&self) -> CancelSignal {
        match &self.external_cancel {
            Some(external) => CancelSignal::any(&self.exec_cancel.signal(), external),
            None => self.exec_cancel.signal(),
        }
    }

    async fn execute(
        &mut self,
        state: &mut MultiAgentState,
        mut targets: Vec<Arc<dyn Node>>,
        sender: mpsc::Sender<NodeMessage>,
        mut receiver: mpsc::Receiver<NodeMessage>,
        running: &mut FuturesUnordered<NodeFuture<'g>>,
    ) -> Result<MultiAgentResult> {
        let graph = self.graph;
        let deadline = graph
            .config
            .timeout
            .map(|timeout| tokio::time::Instant::now() + timeout);
        let mut timed_out = false;
        let max_concurrency = graph.config.max_concurrency.unwrap_or(usize::MAX);
        // Once a node interrupted, queued nodes no longer start: the run ends when the running ones
        // finish, and the queued ones stay pending.
        while (!targets.is_empty() && !self.interrupted) || !self.in_flight.is_empty() {
            if timed_out {
                let timeout = graph.config.timeout.unwrap_or_default().as_millis();
                return Err(Error::other(format!(
                    "timeout=<{timeout}>, graph_id=<{}> | graph exceeded wall-clock budget",
                    graph.id
                )));
            }
            if self.external_cancel.as_ref().is_some_and(CancelSignal::is_cancelled) {
                return Err(Error::other(format!(
                    "graph_id=<{}> | graph cancelled by external signal",
                    graph.id
                )));
            }
            let mut gated = Vec::new();
            while !self.interrupted && !targets.is_empty() && self.in_flight.len() < max_concurrency {
                let node = targets.remove(0);
                if let Some(max_steps) = graph.config.max_steps
                    && state.steps >= max_steps
                {
                    return Err(Error::other(format!("steps=<{}> | max steps reached", state.steps)));
                }
                state.steps += 1;
                let node_input = self.resolve_input_for_scheduling(node.id(), state)?;
                let node_span = graph.tracer.start_node_span(
                    &self.multi_agent_span,
                    StartNodeSpanOptions {
                        node_id: node.id(),
                        node_type: node.node_type(),
                    },
                );
                if let Some(result) = self.run_before_node_call(node.as_ref(), state, &node_span).await? {
                    gated.push(result);
                    continue;
                }
                running.push(self.launch(node, node_input, state, NodeEvents::new(sender.clone()), node_span));
            }
            if !gated.is_empty() {
                for result in gated {
                    self.record_gated(result, state);
                }
                continue;
            }
            if self.in_flight.is_empty() {
                continue;
            }
            let message = loop {
                tokio::select! {
                    biased;
                    Some(message) = receiver.recv() => break message,
                    Some(()) = running.next(), if !running.is_empty() => {}
                    () = sleep_until(deadline), if deadline.is_some() && !timed_out => {
                        timed_out = true;
                        self.exec_cancel.cancel(CancelOptions::default());
                    }
                    else => return Err(Error::other(format!("graph_id=<{}> | node streams ended without a result", graph.id))),
                }
            };
            self.handle_message(message, state, &mut targets).await?;
        }
        drop(receiver);
        let content = graph.resolve_content(state);
        let duration = now_millis().saturating_sub(state.start_time());
        Ok(MultiAgentResult::new(state.results.clone(), content, duration))
    }

    /// The input for a node about to run: the responses its child agent still awaits on a resume,
    /// else the task (the saved one on a resume) with its dependencies' output.
    fn resolve_input_for_scheduling(&self, node_id: &str, state: &mut MultiAgentState) -> Result<MultiAgentInput> {
        let graph = self.graph;
        if let Some(routed) = self.routed.get(node_id) {
            let Some(node_state) = state.node_mut(node_id) else {
                return Err(Error::other(format!(
                    "node_id=<{node_id}>, graph_id=<{}> | routed interrupt response targets a node missing from state; topology changed between save and resume?",
                    graph.id
                )));
            };
            let forwarded = apply_orchestrator_hook_responses(node_state, routed);
            if !forwarded.is_empty() {
                return Ok(MultiAgentInput::InterruptResponses(forwarded));
            }
        }
        let input = match &self.content_input {
            Some(input) => input.clone(),
            None => {
                tracing::warn!(
                    "node_id=<{node_id}>, graph_id=<{}> | no pending input on resume; using empty",
                    graph.id
                );
                MultiAgentInput::Text(String::new())
            }
        };
        Ok(graph.resolve_node_input(node_id, &input, state))
    }

    /// Fires `BeforeNodeCallEvent` and returns the node's result when a hook interrupted or
    /// cancelled it, after emitting the events a finished node emits.
    async fn run_before_node_call(
        &self,
        node: &dyn Node,
        state: &mut MultiAgentState,
        node_span: &Span,
    ) -> Result<Option<NodeResult>> {
        let graph = self.graph;
        let node_id = node.id();
        let mut event = BeforeNodeCallEvent::new(graph, state, node_id, self.invocation_state.clone());
        let outcome = graph.hooks.invoke(&mut event).await;
        let cancel = event.cancel().clone();
        let before = MultiAgentStreamEvent::BeforeNodeCall(BeforeNodeCallEventData::new(node_id.to_owned()));
        match outcome {
            Ok(()) => {}
            Err(Error::Interrupt(error)) => {
                let node_state = state.node_entry(node_id);
                for interrupt in error.into_interrupts() {
                    if !node_state.interrupts.iter().any(|known| known.id == interrupt.id) {
                        node_state.interrupts.push(interrupt);
                    }
                }
                let result = record_hook_interrupt(node_id, node_state);
                self.emitter.emit(before).await;
                self.emit_node_result(node, result.clone(), state).await?;
                self.emit_after_node_call(node_id, None, state).await?;
                graph.tracer.end_node_span(
                    node_span,
                    EndNodeSpanOptions {
                        status: Some(Status::Interrupted.as_str()),
                        duration: Some(result.duration),
                        ..EndNodeSpanOptions::default()
                    },
                );
                return Ok(Some(result));
            }
            Err(error) => return Err(error),
        }
        self.emitter.emit(before).await;
        let Some(message) = cancel.message_or("node cancelled by hook") else {
            return Ok(None);
        };
        let message = message.to_owned();
        drop_stale_interrupted_result(node_id, state);
        let result = NodeResult::new(node_id, Status::Cancelled, 0);
        let node_state = state.node_entry(node_id);
        node_state.status = Status::Cancelled;
        node_state.results.push(result.clone());
        let mut cancel_event = NodeCancelEvent::new(state, node_id, message.clone(), self.invocation_state.clone());
        graph.hooks.invoke(&mut cancel_event).await?;
        self.emitter
            .emit(MultiAgentStreamEvent::NodeCancel(NodeCancelEventData::new(
                node_id.to_owned(),
                message,
            )))
            .await;
        self.emit_after_node_call(node_id, None, state).await?;
        graph.tracer.end_node_span(
            node_span,
            EndNodeSpanOptions {
                status: Some(Status::Cancelled.as_str()),
                duration: Some(0),
                ..EndNodeSpanOptions::default()
            },
        );
        Ok(Some(result))
    }

    /// Marks the node executing and returns the future that runs it under its timeout.
    fn launch(
        &mut self,
        node: Arc<dyn Node>,
        input: MultiAgentInput,
        state: &mut MultiAgentState,
        events: NodeEvents,
        node_span: Span,
    ) -> NodeFuture<'g> {
        let graph = self.graph;
        let node_id = node.id().to_owned();
        drop_stale_interrupted_result(&node_id, state);
        let node_state = state.node_entry(&node_id);
        node_state.status = Status::Executing;
        node_state.start_time = now_millis();
        let interrupted_snapshot = node_state.interrupted_snapshot.clone();
        self.in_flight.insert(node_id.clone());
        let timeout = match node.timeout() {
            NodeTimeout::Inherit => graph.config.node_timeout,
            NodeTimeout::After(timeout) => Some(timeout),
            NodeTimeout::Unlimited => None,
        };
        let node_cancel = CancelHandle::new();
        let cancel_signal = match timeout {
            Some(_) => CancelSignal::any(&self.cancel_signal(), &node_cancel.signal()),
            None => self.cancel_signal(),
        };
        let options = NodeInputOptions {
            invocation_state: self.invocation_state.clone(),
            cancel_signal: Some(cancel_signal),
            buffer_output: graph.can_run_concurrently,
            invocation_context: Some(self.invocation_context.clone()),
            interrupted_snapshot,
        };
        let instrument_span = node_span.clone();
        let future = async move {
            let execution = run_node(node.as_ref(), input, options, &events);
            let ((result, interrupted_snapshot), timed_out) = match timeout {
                None => (execution.await, false),
                Some(timeout) => {
                    let mut execution = std::pin::pin!(execution);
                    tokio::select! {
                        outcome = &mut execution => (outcome, false),
                        () = tokio::time::sleep(timeout) => {
                            node_cancel.cancel(CancelOptions::default());
                            (execution.await, true)
                        }
                    }
                }
            };
            let failure = timed_out.then(|| {
                Error::other(format!(
                    "node_timeout=<{}>, node_id=<{node_id}>, graph_id=<{}> | node exceeded wall-clock budget",
                    timeout.unwrap_or_default().as_millis(),
                    graph.id
                ))
            });
            let failure_text = failure.as_ref().map(ToString::to_string);
            let end = match &failure_text {
                Some(failure) => EndNodeSpanOptions {
                    error: Some(failure),
                    ..EndNodeSpanOptions::default()
                },
                None => EndNodeSpanOptions {
                    status: Some(result.status.as_str()),
                    duration: Some(result.duration),
                    usage: result.usage.as_ref(),
                    error: None,
                },
            };
            graph.tracer.end_node_span(&node_span, end);
            events
                .finish(NodeMessage::Done {
                    node_id,
                    result,
                    interrupted_snapshot,
                    failure,
                })
                .await;
        };
        Box::pin(future.instrument(instrument_span))
    }

    async fn handle_message(
        &mut self,
        message: NodeMessage,
        state: &mut MultiAgentState,
        targets: &mut Vec<Arc<dyn Node>>,
    ) -> Result<()> {
        let graph = self.graph;
        let (node_id, result, interrupted_snapshot, failure) = match message {
            NodeMessage::Update(data) => {
                let mut event = NodeStreamUpdateEvent::new(state, data, self.invocation_state.clone());
                graph.hooks.invoke(&mut event).await?;
                self.emitter
                    .emit(MultiAgentStreamEvent::NodeStreamUpdate(event.into_data()))
                    .await;
                return Ok(());
            }
            NodeMessage::Done {
                node_id,
                result,
                interrupted_snapshot,
                failure,
            } => (node_id, result, interrupted_snapshot, failure),
        };
        let node_state = state.node_entry(&node_id);
        node_state.status = result.status;
        node_state.results.push(result.clone());
        node_state.interrupts = result.interrupts.clone();
        node_state.interrupted_snapshot = match result.status {
            Status::Interrupted => interrupted_snapshot,
            _ => None,
        };
        let Some(node) = graph.nodes.get(&node_id).cloned() else {
            return Err(Error::other(format!("node_id=<{node_id}> | node not found")));
        };
        self.emit_node_result(node.as_ref(), result.clone(), state).await?;
        self.in_flight.shift_remove(&node_id);
        if let Some(failure) = failure {
            self.emit_after_node_call(&node_id, Some(failure.to_string()), state)
                .await?;
            return Err(failure);
        }
        state.results.push(result.clone());
        if !self.interrupted {
            if result.status == Status::Interrupted {
                self.interrupted = true;
            } else {
                self.hand_off(&node_id, state, targets).await?;
            }
        }
        self.emit_after_node_call(&node_id, None, state).await
    }

    /// Queues the nodes downstream of a completed node whose dependencies are now all met.
    async fn hand_off(
        &self,
        node_id: &str,
        state: &mut MultiAgentState,
        targets: &mut Vec<Arc<dyn Node>>,
    ) -> Result<()> {
        let graph = self.graph;
        if state.node(node_id).is_none_or(|node| node.status != Status::Completed) {
            return Ok(());
        }
        let mut ready: Vec<Arc<dyn Node>> = Vec::new();
        for edge in graph.edges.iter().filter(|edge| edge.source() == node_id) {
            let target = edge.target();
            let queued =
                self.in_flight.contains(target) || targets.iter().chain(ready.iter()).any(|node| node.id() == target);
            if queued || !graph.dependencies_satisfied(target, state) {
                continue;
            }
            if let Some(node) = graph.nodes.get(target) {
                ready.push(node.clone());
            }
        }
        if ready.is_empty() {
            return Ok(());
        }
        let ids: Vec<String> = ready.iter().map(|node| node.id().to_owned()).collect();
        let mut event = MultiAgentHandoffEvent::new(state, node_id, ids.clone(), self.invocation_state.clone());
        graph.hooks.invoke(&mut event).await?;
        self.emitter
            .emit(MultiAgentStreamEvent::MultiAgentHandoff(
                MultiAgentHandoffEventData::new(node_id.to_owned(), ids),
            ))
            .await;
        targets.extend(ready);
        Ok(())
    }

    fn record_gated(&mut self, result: NodeResult, state: &mut MultiAgentState) {
        let interrupted = result.status == Status::Interrupted;
        state.results.push(result);
        if interrupted {
            self.interrupted = true;
        }
    }

    async fn emit_node_result(&self, node: &dyn Node, result: NodeResult, state: &mut MultiAgentState) -> Result<()> {
        let node_type = node.node_type().to_owned();
        let mut event = NodeResultEvent::new(
            state,
            node.id(),
            node_type.clone(),
            result.clone(),
            self.invocation_state.clone(),
        );
        self.graph.hooks.invoke(&mut event).await?;
        self.emitter
            .emit(MultiAgentStreamEvent::NodeResult(NodeResultEventData::new(
                node.id().to_owned(),
                node_type,
                result,
            )))
            .await;
        Ok(())
    }

    async fn emit_after_node_call(
        &self,
        node_id: &str,
        error: Option<String>,
        state: &mut MultiAgentState,
    ) -> Result<()> {
        let graph = self.graph;
        let mut event = AfterNodeCallEvent::new(graph, state, node_id, self.invocation_state.clone(), error.clone());
        graph.hooks.invoke(&mut event).await?;
        let mut data = AfterNodeCallEventData::new(node_id.to_owned(), None);
        data.error = error.map(ErrorData::new);
        self.emitter.emit(MultiAgentStreamEvent::AfterNodeCall(data)).await;
        Ok(())
    }
}

/// The run's input as the span records it (`JSON.stringify(input)`); none for empty text.
fn span_input(input: &MultiAgentInput) -> Option<String> {
    let json = match input {
        MultiAgentInput::Text(text) if text.is_empty() => return None,
        MultiAgentInput::Text(text) => serde_json::to_string(text),
        MultiAgentInput::ContentBlocks(blocks) => serde_json::to_string(blocks),
        MultiAgentInput::InterruptResponses(responses) => serde_json::to_string(responses),
    };
    json.ok()
}

async fn sleep_until(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod run_tests;

#[cfg(all(test, feature = "otel"))]
mod tracer_tests;
