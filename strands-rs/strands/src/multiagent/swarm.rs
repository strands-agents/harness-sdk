//! The [`Swarm`] orchestration pattern: agents that hand work to each other, one at a time,
//! through a structured handoff decision.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, Mutex as StdMutex, Once, PoisonError};
use std::time::Duration;

use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;
use tracing::{Instrument, Span};

use super::events::{
    AfterMultiAgentInvocationEvent, AfterMultiAgentInvocationEventData, AfterNodeCallEvent, AfterNodeCallEventData,
    BeforeMultiAgentInvocationEvent, BeforeMultiAgentInvocationEventData, BeforeNodeCallEvent, BeforeNodeCallEventData,
    MultiAgentHandoffEvent, MultiAgentHandoffEventData, MultiAgentInitializedEvent, MultiAgentResultEvent,
    MultiAgentResultEventData, MultiAgentStreamEvent, NodeCancelEvent, NodeCancelEventData, NodeResultEvent,
    NodeResultEventData, NodeStreamUpdateEvent,
};
use super::multiagent::{
    Emitter, MultiAgent, MultiAgentInput, MultiAgentInvokeOptions, MultiAgentStream, apply_orchestrator_hook_responses,
    drop_stale_interrupted_result, group_interrupt_responses_by_node, record_hook_interrupt, sleep_until, span_input,
};
use super::nodes::{
    AGENT_NODE_TYPE, AgentNode, MultiAgentNode, Node, NodeDefinition, NodeEvents, NodeInputOptions, NodeMessage,
    NodeTimeout, run_node,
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
use crate::types::{ContentBlock, JsonObject, JsonSchema, JsonValue};

const DEFAULT_SWARM_ID: &str = "swarm";
const SESSION_MANAGER_PLUGIN_NAME: &str = "strands:session-manager";

static UNBOUNDED_WARNING: Once = Once::new();

/// Runtime limits of a swarm (`SwarmConfig`). The limits default to none and repetitive-handoff
/// detection to off.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, bon::Builder)]
pub struct SwarmConfig {
    /// The most agent executions, the start agent's included.
    pub max_steps: Option<u64>,
    /// How many of the latest completed executions repetitive-handoff detection looks at
    /// (`repetitiveHandoffDetectionWindow`); 0 turns it off. Set together with
    /// `repetitive_handoff_min_unique_agents`.
    #[builder(default)]
    pub repetitive_handoff_detection_window: usize,
    /// How many different agents the detection window must hold
    /// (`repetitiveHandoffMinUniqueAgents`); 0 turns detection off.
    #[builder(default)]
    pub repetitive_handoff_min_unique_agents: usize,
    /// The wall-clock ceiling of a run; a node still running when it passes is cancelled
    /// cooperatively.
    pub timeout: Option<Duration>,
    /// The wall-clock ceiling of each node that sets none of its own (`nodeTimeout`).
    pub node_timeout: Option<Duration>,
}

/// The decision each swarm agent returns as structured output (`HandoffResult`): hand off to
/// `agentId` with `message`, or end the run with `message` as the answer.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handoff {
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(default)]
    message: String,
    #[serde(default)]
    context: Option<JsonObject>,
}

impl Handoff {
    fn from_output(output: Option<&JsonValue>) -> Option<Self> {
        serde_json::from_value(output?.clone()).ok()
    }
}

/// Builds a [`Swarm`]: its agents, start agent, limits, plugins and session manager.
#[must_use = "a swarm builder does nothing until `build` is called"]
pub struct SwarmBuilder {
    id: Option<String>,
    nodes: Vec<AgentNode>,
    start: Option<String>,
    config: SwarmConfig,
    session_manager: Option<SessionManager>,
    plugins: Vec<Arc<dyn MultiAgentPlugin>>,
    trace_attributes: BTreeMap<String, AttributeValue>,
}

impl SwarmBuilder {
    /// Sets the swarm id; defaults to `swarm`.
    pub fn id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    /// Adds an agent: an [`Agent`](crate::Agent), or an [`AgentNode`] for a per-node timeout.
    /// Its description tells the other agents what it does.
    pub fn node(mut self, node: impl Into<AgentNode>) -> Self {
        self.nodes.push(node.into());
        self
    }

    /// Adds agents of one kind.
    pub fn nodes(mut self, nodes: impl IntoIterator<Item = impl Into<AgentNode>>) -> Self {
        self.nodes.extend(nodes.into_iter().map(Into::into));
        self
    }

    /// Sets the agent that receives the input; defaults to the first one.
    pub fn start(mut self, start: impl Into<String>) -> Self {
        self.start = Some(start.into());
        self
    }

    /// Sets every limit at once.
    pub fn config(mut self, config: SwarmConfig) -> Self {
        self.config = config;
        self
    }

    /// Sets the most agent executions in one run.
    pub fn max_steps(mut self, max_steps: u64) -> Self {
        self.config.max_steps = Some(max_steps);
        self
    }

    /// Sets the repetitive-handoff detection window (`repetitiveHandoffDetectionWindow`).
    pub fn repetitive_handoff_detection_window(mut self, window: usize) -> Self {
        self.config.repetitive_handoff_detection_window = window;
        self
    }

    /// Sets how many different agents the detection window must hold
    /// (`repetitiveHandoffMinUniqueAgents`).
    pub fn repetitive_handoff_min_unique_agents(mut self, minimum: usize) -> Self {
        self.config.repetitive_handoff_min_unique_agents = minimum;
        self
    }

    /// Sets the wall-clock ceiling of a run.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.config.timeout = Some(timeout);
        self
    }

    /// Sets the wall-clock ceiling of each node without its own.
    pub fn node_timeout(mut self, node_timeout: Duration) -> Self {
        self.config.node_timeout = Some(node_timeout);
        self
    }

    /// Sets the session manager that saves the run's state and restores it.
    pub fn session_manager(mut self, session_manager: SessionManager) -> Self {
        self.session_manager = Some(session_manager);
        self
    }

    /// Adds a plugin, by value or as an `Arc`.
    pub fn plugin(mut self, plugin: impl MultiAgentPlugin) -> Self {
        self.plugins.push(Arc::new(plugin));
        self
    }

    /// Adds attributes to every span the swarm opens (`traceAttributes`).
    pub fn trace_attributes(
        mut self,
        attributes: impl IntoIterator<Item = (impl Into<String>, AttributeValue)>,
    ) -> Self {
        self.trace_attributes
            .extend(attributes.into_iter().map(|(key, value)| (key.into(), value)));
        self
    }

    /// Builds the swarm.
    ///
    /// # Errors
    ///
    /// No agents (`nodes list is empty`), a repeated agent id, a limit under one, an invalid
    /// repetitive-handoff pair, an unknown start agent, or a session manager given both here and
    /// as a plugin.
    pub fn build(self) -> Result<Swarm> {
        if self.nodes.is_empty() {
            return Err(Error::other("nodes list is empty"));
        }
        let mut nodes: IndexMap<String, Arc<AgentNode>> = IndexMap::new();
        for node in self.nodes {
            let id = node.id().to_owned();
            if nodes.contains_key(&id) {
                return Err(Error::other(format!("agent_id=<{id}> | duplicate agent id")));
            }
            nodes.insert(id, Arc::new(node));
        }
        validate_config(&self.config, nodes.len())?;
        if self.config.max_steps.is_none() && self.config.timeout.is_none() {
            UNBOUNDED_WARNING
                .call_once(|| tracing::warn!("swarm has no maxSteps or timeout set; execution is unbounded"));
        }
        let start = match self.start {
            None => nodes.keys().next().cloned().unwrap_or_default(),
            Some(start) if nodes.contains_key(&start) => start,
            Some(start) => {
                return Err(Error::other(format!(
                    "start=<{start}> | start references unknown agent"
                )));
            }
        };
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
        Ok(Swarm {
            id: self.id.unwrap_or_else(|| DEFAULT_SWARM_ID.to_owned()),
            nodes,
            start,
            config: self.config,
            hooks: HookRegistry::new(),
            plugins: MultiAgentPluginRegistry::new(plugins),
            initialized: tokio::sync::Mutex::new(false),
            session_manager: self.session_manager,
            pending_interrupt_state: StdMutex::new(None),
            tracer: Tracer::new(self.trace_attributes, BTreeMap::new()),
        })
    }
}

impl fmt::Debug for SwarmBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SwarmBuilder")
            .field("id", &self.id)
            .field("nodes", &self.nodes)
            .field("start", &self.start)
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

fn validate_config(config: &SwarmConfig, node_count: usize) -> Result<()> {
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
    let window = config.repetitive_handoff_detection_window;
    let minimum = config.repetitive_handoff_min_unique_agents;
    if (window == 0) != (minimum == 0) {
        return Err(Error::other(format!(
            "repetitive_handoff_detection_window=<{window}>, repetitive_handoff_min_unique_agents=<{minimum}> | must both be 0 or both be positive"
        )));
    }
    if minimum > window {
        return Err(Error::other(format!(
            "repetitive_handoff_min_unique_agents=<{minimum}>, repetitive_handoff_detection_window=<{window}> | minimum unique agents cannot exceed detection window"
        )));
    }
    if minimum > node_count {
        return Err(Error::other(format!(
            "repetitive_handoff_min_unique_agents=<{minimum}>, nodes=<{node_count}> | minimum unique agents cannot exceed node count"
        )));
    }
    Ok(())
}

/// A swarm of agents that hand work to each other (`Swarm`).
///
/// One agent runs at a time. Each answers with a structured decision: the id of the agent to
/// hand off to with a message (and optional context, passed on as JSON text), or no id and the
/// final answer. The swarm ends on a final answer, a failed or interrupted agent, `max_steps`
/// (an error while a handoff is still pending), its timeout (an error), or repetitive handoffs
/// (a failed result).
///
/// ```
/// use serde_json::json;
/// use strands::multiagent::{MultiAgent, Status, Swarm};
/// use strands::testing::{MockModel, MockTurn};
/// use strands::{Agent, ContentBlock, ToolUseBlock};
///
/// # #[tokio::main(flavor = "current_thread")]
/// # async fn main() -> strands::Result<()> {
/// let decide = |handoff: serde_json::Value| {
///     MockTurn::content([ContentBlock::from(ToolUseBlock::new("strands_structured_output", "t-1", handoff))])
/// };
/// let researcher = Agent::builder()
///     .id("researcher")
///     .description("Finds facts")
///     .model(MockModel::new().with_turn(decide(json!({"agentId": "writer", "message": "Write it up"}))))
///     .printer(false)
///     .build()?;
/// let writer = Agent::builder()
///     .id("writer")
///     .description("Writes the answer")
///     .model(MockModel::new().with_turn(decide(json!({"message": "Qubits hold superpositions."}))))
///     .printer(false)
///     .build()?;
/// let swarm = Swarm::builder().node(researcher).node(writer).max_steps(5).build()?;
///
/// let result = swarm.invoke("Explain quantum computing".into(), Default::default()).await?;
/// assert_eq!(result.status, Status::Completed);
/// assert_eq!(result.content[0].as_text(), Some("Qubits hold superpositions."));
/// # Ok(())
/// # }
/// ```
pub struct Swarm {
    id: String,
    nodes: IndexMap<String, Arc<AgentNode>>,
    start: String,
    config: SwarmConfig,
    hooks: HookRegistry,
    plugins: MultiAgentPluginRegistry,
    initialized: tokio::sync::Mutex<bool>,
    session_manager: Option<SessionManager>,
    pending_interrupt_state: StdMutex<Option<MultiAgentState>>,
    tracer: Tracer,
}

impl Swarm {
    /// Starts a swarm builder.
    pub fn builder() -> SwarmBuilder {
        SwarmBuilder {
            id: None,
            nodes: Vec::new(),
            start: None,
            config: SwarmConfig::default(),
            session_manager: None,
            plugins: Vec::new(),
            trace_attributes: BTreeMap::new(),
        }
    }

    /// The agent node `id`.
    #[must_use]
    pub fn node(&self, id: &str) -> Option<&Arc<AgentNode>> {
        self.nodes.get(id)
    }

    /// Every agent node, in the order they were added.
    pub fn nodes(&self) -> impl Iterator<Item = &Arc<AgentNode>> {
        self.nodes.values()
    }

    /// The id of the agent that receives the input.
    #[must_use]
    pub fn start(&self) -> &str {
        &self.start
    }

    /// The limits.
    #[must_use]
    pub fn config(&self) -> &SwarmConfig {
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

    /// Initializes the plugins and fires [`MultiAgentInitializedEvent`], once. Invoking the swarm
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
        let recorded_input = span_input(&input);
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
            orchestrator_type: "swarm",
            input: recorded_input.as_deref(),
        });

        let mut before = BeforeMultiAgentInvocationEvent::new(self, &mut state, invocation_state.clone());
        self.hooks.invoke(&mut before).await?;
        emitter
            .emit(MultiAgentStreamEvent::BeforeMultiAgentInvocation(
                BeforeMultiAgentInvocationEventData::new(),
            ))
            .await;

        let routed = input
            .resume_responses()
            .map(|responses| group_interrupt_responses_by_node(responses, &state))
            .transpose()?;
        if routed.is_none() {
            state.pending_input = Some(input.clone());
        }
        let (node, handoff, first_input) = match routed {
            Some(routed) => self.resume_target(routed, &mut state)?,
            None => match self.find_resume_node(&state) {
                Some((node, handoff)) => (node, Some(handoff), input.clone()),
                None => (self.start_node()?, None, input.clone()),
            },
        };

        let run = Run {
            swarm: self,
            emitter,
            multi_agent_span: multi_agent_span.clone(),
            invocation_state: invocation_state.clone(),
            invocation_context: invocation_context.clone(),
            exec_cancel: CancelHandle::new(),
            external_cancel: options.cancel_signal,
            deadline: self.config.timeout.map(|timeout| tokio::time::Instant::now() + timeout),
        };
        let outcome = run
            .execute(&mut state, node, handoff, first_input, input)
            .instrument(multi_agent_span.clone())
            .await;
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

    fn start_node(&self) -> Result<Arc<AgentNode>> {
        self.nodes
            .get(&self.start)
            .cloned()
            .ok_or_else(|| Error::other(format!("start=<{}> | start references unknown agent", self.start)))
    }

    /// The interrupted node a resume goes to and its input: the responses its agent still awaits,
    /// else the saved task. A swarm runs one node at a time, so one node at most is interrupted.
    fn resume_target(
        &self,
        routed: IndexMap<String, Vec<crate::types::InterruptResponseContent>>,
        state: &mut MultiAgentState,
    ) -> Result<(Arc<AgentNode>, Option<Handoff>, MultiAgentInput)> {
        if routed.len() > 1 {
            let ids: Vec<&str> = routed.keys().map(String::as_str).collect();
            return Err(Error::other(format!(
                "swarm_id=<{}>, interrupted_nodes=<{}> | swarm cannot have multiple interrupted nodes simultaneously",
                self.id,
                ids.join(",")
            )));
        }
        let Some((node_id, responses)) = routed.into_iter().next() else {
            return Err(Error::other(format!(
                "swarm_id=<{}> | no interrupt responses to route",
                self.id
            )));
        };
        let Some(node) = self.nodes.get(&node_id).cloned() else {
            return Err(Error::other(format!(
                "node_id=<{node_id}>, swarm_id=<{}> | resume response targets a node missing from the swarm; topology changed between save and resume?",
                self.id
            )));
        };
        let pending_input = state.pending_input.clone();
        let Some(node_state) = state.node_mut(&node_id) else {
            return Err(Error::other(format!(
                "node_id=<{node_id}>, swarm_id=<{}> | routed interrupt response targets a node missing from state; topology changed between save and resume?",
                self.id
            )));
        };
        let forwarded = apply_orchestrator_hook_responses(node_state, &responses);
        let input = if forwarded.is_empty() {
            pending_input.unwrap_or_else(|| MultiAgentInput::Text(String::new()))
        } else {
            MultiAgentInput::InterruptResponses(forwarded)
        };
        Ok((node, None, input))
    }

    /// The handoff target of a restored run that stopped before running it; `None` for a fresh
    /// start, a run that ended with a final answer, or a target no longer in the swarm.
    fn find_resume_node(&self, state: &MultiAgentState) -> Option<(Arc<AgentNode>, Handoff)> {
        let last = state.results.last()?;
        let handoff = Handoff::from_output(last.structured_output.as_ref())?;
        let target = handoff.agent_id.as_deref()?;
        let Some(node) = self.nodes.get(target).cloned() else {
            tracing::warn!("node_id=<{target}> | resume target not found in swarm, starting fresh");
            return None;
        };
        tracing::debug!(
            "node_id=<{target}>, prior_steps=<{}> | resuming swarm from restored state",
            state.steps
        );
        Some((node, handoff))
    }

    /// The structured output schema of `node_id`'s decision: any other agent, or none.
    fn handoff_schema(&self, node_id: &str) -> JsonSchema {
        let others: Vec<&str> = self
            .nodes
            .keys()
            .filter(|id| id.as_str() != node_id)
            .map(String::as_str)
            .collect();
        let agent_id = if others.is_empty() {
            json!({"not": {}, "description": "No other agents available. Omit this field to end the conversation."})
        } else {
            let listing: Vec<String> = others
                .iter()
                .map(|id| match self.nodes.get(*id).and_then(|node| node.description()) {
                    Some(description) => format!("- {id}: {description}"),
                    None => format!("- {id}"),
                })
                .collect();
            json!({
                "type": "string",
                "enum": others,
                "description": format!(
                    "Target agent to hand off to. Omit to end the conversation.\n\nAvailable agents:\n{}",
                    listing.join("\n")
                ),
            })
        };
        json!({
            "type": "object",
            "properties": {
                "agentId": agent_id,
                "message": {
                    "type": "string",
                    "description": "Instructions for the next agent, or the final response if no handoff.",
                },
                "context": {
                    "type": "object",
                    "additionalProperties": {},
                    "description": "Structured data to pass to the next agent.",
                },
            },
            "required": ["message"],
            "additionalProperties": false,
            "description": "Decide whether to hand off to another agent or produce a final response.",
        })
    }
}

/// The input of the agent a handoff goes to: the message, then the context as JSON text.
fn resolve_node_input(input: MultiAgentInput, handoff: Option<&Handoff>) -> MultiAgentInput {
    let Some(handoff) = handoff else {
        return input;
    };
    let mut blocks = vec![ContentBlock::text(handoff.message.clone())];
    if let Some(context) = &handoff.context {
        let text = serde_json::to_string_pretty(context).unwrap_or_default();
        blocks.push(ContentBlock::text(format!("Context:\n{text}")));
    }
    MultiAgentInput::ContentBlocks(blocks)
}

/// The run's answer: the last decision's message, else the last node's content. The last node is
/// where the run ended.
fn resolve_content(state: &mut MultiAgentState) -> Vec<ContentBlock> {
    let Some(last) = state.results.last().cloned() else {
        return Vec::new();
    };
    state.node_entry(&last.node_id).terminus = true;
    match Handoff::from_output(last.structured_output.as_ref()) {
        Some(handoff) if !handoff.message.is_empty() => vec![ContentBlock::text(handoff.message)],
        _ => last.content,
    }
}

impl From<Swarm> for NodeDefinition {
    fn from(swarm: Swarm) -> Self {
        Self(Arc::new(MultiAgentNode::new(swarm)))
    }
}

impl MultiAgent for Swarm {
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

impl fmt::Debug for Swarm {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Swarm")
            .field("id", &self.id)
            .field("nodes", &self.nodes.keys().collect::<Vec<_>>())
            .field("start", &self.start)
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

/// One run's state outside the [`MultiAgentState`].
struct Run<'s> {
    swarm: &'s Swarm,
    emitter: &'s Emitter,
    multi_agent_span: Span,
    invocation_state: InvocationState,
    invocation_context: InvocationContext,
    exec_cancel: CancelHandle,
    external_cancel: Option<CancelSignal>,
    deadline: Option<tokio::time::Instant>,
}

impl Run<'_> {
    fn timeout_millis(&self) -> u128 {
        self.swarm.config.timeout.unwrap_or_default().as_millis()
    }

    fn timed_out(&self) -> bool {
        self.exec_cancel.signal().is_cancelled()
            || self
                .deadline
                .is_some_and(|deadline| tokio::time::Instant::now() >= deadline)
    }

    async fn execute(
        &self,
        state: &mut MultiAgentState,
        mut node: Arc<AgentNode>,
        mut handoff: Option<Handoff>,
        mut next_input: MultiAgentInput,
        input: MultiAgentInput,
    ) -> Result<MultiAgentResult> {
        let swarm = self.swarm;
        let mut history: Vec<String> = Vec::new();
        let mut repetitive = None;
        while swarm.config.max_steps.is_none_or(|max_steps| state.steps < max_steps) {
            repetitive = check_repetitive_handoff(&swarm.config, &history);
            if let Some(reason) = &repetitive {
                tracing::debug!("reason=<{reason}> | stopping swarm execution");
                break;
            }
            if self.timed_out() {
                return Err(Error::other(format!(
                    "timeout=<{}>, swarm_id=<{}> | swarm exceeded wall-clock budget",
                    self.timeout_millis(),
                    swarm.id
                )));
            }
            if self.external_cancel.as_ref().is_some_and(CancelSignal::is_cancelled) {
                return Err(Error::other(format!(
                    "swarm_id=<{}> | swarm cancelled by external signal",
                    swarm.id
                )));
            }
            state.steps += 1;
            let result = self
                .stream_node(
                    &node,
                    std::mem::replace(&mut next_input, input.clone()),
                    state,
                    handoff.as_ref(),
                )
                .await?;
            handoff = Handoff::from_output(result.structured_output.as_ref());
            if result.status == Status::Completed {
                history.push(result.node_id.clone());
            }
            if self.exec_cancel.signal().is_cancelled() {
                return Err(Error::other(format!(
                    "timeout=<{}>, swarm_id=<{}>, node_id=<{}> | swarm exceeded wall-clock budget during node execution",
                    self.timeout_millis(),
                    swarm.id,
                    node.id()
                )));
            }
            let target = match handoff.as_ref().and_then(|handoff| handoff.agent_id.as_deref()) {
                Some(target) if !matches!(result.status, Status::Failed | Status::Interrupted) => target,
                _ => break,
            };
            let Some(next) = swarm.nodes.get(target).cloned() else {
                return Err(Error::other(format!(
                    "node_id=<{target}>, swarm_id=<{}> | handoff targets an unknown agent",
                    swarm.id
                )));
            };
            let mut event = MultiAgentHandoffEvent::new(
                state,
                node.id(),
                vec![next.id().to_owned()],
                self.invocation_state.clone(),
            );
            swarm.hooks.invoke(&mut event).await?;
            self.emitter
                .emit(MultiAgentStreamEvent::MultiAgentHandoff(
                    MultiAgentHandoffEventData::new(node.id().to_owned(), vec![next.id().to_owned()]),
                ))
                .await;
            tracing::debug!("source=<{}>, target=<{}> | swarm handoff", node.id(), next.id());
            node = next;
        }
        if let Some(max_steps) = swarm.config.max_steps
            && handoff.as_ref().is_some_and(|handoff| handoff.agent_id.is_some())
            && state.steps >= max_steps
        {
            return Err(Error::other(format!(
                "max_steps=<{max_steps}> | swarm reached step limit"
            )));
        }
        let content = resolve_content(state);
        let duration = now_millis().saturating_sub(state.start_time());
        let result = MultiAgentResult::new(state.results.clone(), content, duration);
        Ok(match repetitive {
            Some(reason) => result.with_status(Status::Failed).with_error(Error::other(reason)),
            None => result,
        })
    }

    /// Runs one node: its `BeforeNodeCallEvent` (which may interrupt or cancel it), then the
    /// agent with the handoff schema, under the node and swarm timeouts.
    async fn stream_node(
        &self,
        node: &Arc<AgentNode>,
        input: MultiAgentInput,
        state: &mut MultiAgentState,
        handoff: Option<&Handoff>,
    ) -> Result<NodeResult> {
        let swarm = self.swarm;
        let node_id = node.id().to_owned();
        let schema = swarm.handoff_schema(&node_id);
        let node_span = swarm.tracer.start_node_span(
            &self.multi_agent_span,
            StartNodeSpanOptions {
                node_id: &node_id,
                node_type: AGENT_NODE_TYPE,
            },
        );
        if let Some(result) = self.run_before_node_call(node.as_ref(), state, &node_span).await? {
            return Ok(result);
        }

        let input = resolve_node_input(input, handoff);
        let timeout = match node.timeout() {
            NodeTimeout::Inherit => swarm.config.node_timeout,
            NodeTimeout::After(timeout) => Some(timeout),
            NodeTimeout::Unlimited => None,
        };
        drop_stale_interrupted_result(&node_id, state);
        let node_state = state.node_entry(&node_id);
        node_state.status = Status::Executing;
        node_state.start_time = now_millis();
        let interrupted_snapshot = node_state.interrupted_snapshot.clone();
        let node_cancel = CancelHandle::new();
        let run_cancel = match &self.external_cancel {
            Some(external) => CancelSignal::any(&self.exec_cancel.signal(), external),
            None => self.exec_cancel.signal(),
        };
        let options = NodeInputOptions {
            structured_output_schema: Some(schema),
            invocation_state: self.invocation_state.clone(),
            cancel_signal: Some(CancelSignal::any(&run_cancel, &node_cancel.signal())),
            buffer_output: false,
            invocation_context: Some(self.invocation_context.clone()),
            interrupted_snapshot,
        };

        let (sender, mut receiver) = mpsc::channel(1);
        let events = NodeEvents::new(sender);
        let node_deadline = timeout.map(|timeout| tokio::time::Instant::now() + timeout);
        let mut node_timed_out = false;
        let execution = run_node(node.as_ref(), input, options, &events).instrument(node_span.clone());
        let mut execution = std::pin::pin!(execution);
        let (result, interrupted_snapshot) = loop {
            tokio::select! {
                biased;
                Some(message) = receiver.recv() => self.forward(message, state).await?,
                outcome = &mut execution => break outcome,
                () = sleep_until(node_deadline), if node_deadline.is_some() && !node_timed_out => {
                    node_timed_out = true;
                    node_cancel.cancel(CancelOptions::default());
                }
                () = sleep_until(self.deadline), if self.deadline.is_some() && !self.exec_cancel.signal().is_cancelled() => {
                    self.exec_cancel.cancel(CancelOptions::default());
                }
            }
        };
        while let Ok(message) = receiver.try_recv() {
            self.forward(message, state).await?;
        }

        let node_state = state.node_entry(&node_id);
        node_state.status = result.status;
        node_state.results.push(result.clone());
        node_state.interrupts = result.interrupts.clone();
        node_state.interrupted_snapshot = match result.status {
            Status::Interrupted => interrupted_snapshot,
            _ => None,
        };
        self.emit_node_result(&node_id, result.clone(), state).await?;

        if node_timed_out {
            let failure = format!(
                "node_timeout=<{}>, node_id=<{node_id}>, swarm_id=<{}> | node exceeded wall-clock budget",
                timeout.unwrap_or_default().as_millis(),
                swarm.id
            );
            swarm.tracer.end_node_span(
                &node_span,
                EndNodeSpanOptions {
                    error: Some(&failure),
                    ..EndNodeSpanOptions::default()
                },
            );
            self.emit_after_node_call(&node_id, Some(failure.clone()), state)
                .await?;
            return Err(Error::other(failure));
        }
        swarm.tracer.end_node_span(
            &node_span,
            EndNodeSpanOptions {
                status: Some(result.status.as_str()),
                duration: Some(result.duration),
                usage: result.usage.as_ref(),
                error: None,
            },
        );
        state.results.push(result.clone());
        self.emit_after_node_call(&node_id, None, state).await?;
        Ok(result)
    }

    /// Fires `BeforeNodeCallEvent` and returns the node's result when a hook interrupted or
    /// cancelled it, after emitting the events a finished node emits.
    async fn run_before_node_call(
        &self,
        node: &dyn Node,
        state: &mut MultiAgentState,
        node_span: &Span,
    ) -> Result<Option<NodeResult>> {
        let swarm = self.swarm;
        let node_id = node.id();
        let mut event = BeforeNodeCallEvent::new(swarm, state, node_id, self.invocation_state.clone());
        let outcome = swarm.hooks.invoke(&mut event).await;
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
                state.results.push(result.clone());
                self.emitter.emit(before).await;
                self.emit_node_result(node_id, result.clone(), state).await?;
                self.emit_after_node_call(node_id, None, state).await?;
                swarm.tracer.end_node_span(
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
        state.results.push(result.clone());
        let mut cancel_event = NodeCancelEvent::new(state, node_id, message.clone(), self.invocation_state.clone());
        swarm.hooks.invoke(&mut cancel_event).await?;
        self.emitter
            .emit(MultiAgentStreamEvent::NodeCancel(NodeCancelEventData::new(
                node_id.to_owned(),
                message,
            )))
            .await;
        self.emit_after_node_call(node_id, None, state).await?;
        swarm.tracer.end_node_span(
            node_span,
            EndNodeSpanOptions {
                status: Some(Status::Cancelled.as_str()),
                duration: Some(0),
                ..EndNodeSpanOptions::default()
            },
        );
        Ok(Some(result))
    }

    /// Fires `NodeStreamUpdateEvent` for a streamed node event and yields it.
    async fn forward(&self, message: NodeMessage, state: &mut MultiAgentState) -> Result<()> {
        let NodeMessage::Update(data) = message else {
            return Ok(());
        };
        let mut event = NodeStreamUpdateEvent::new(state, data, self.invocation_state.clone());
        self.swarm.hooks.invoke(&mut event).await?;
        self.emitter
            .emit(MultiAgentStreamEvent::NodeStreamUpdate(event.into_data()))
            .await;
        Ok(())
    }

    async fn emit_node_result(&self, node_id: &str, result: NodeResult, state: &mut MultiAgentState) -> Result<()> {
        let mut event = NodeResultEvent::new(
            state,
            node_id,
            AGENT_NODE_TYPE,
            result.clone(),
            self.invocation_state.clone(),
        );
        self.swarm.hooks.invoke(&mut event).await?;
        self.emitter
            .emit(MultiAgentStreamEvent::NodeResult(NodeResultEventData::new(
                node_id.to_owned(),
                AGENT_NODE_TYPE.to_owned(),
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
        let swarm = self.swarm;
        let mut event = AfterNodeCallEvent::new(swarm, state, node_id, self.invocation_state.clone(), error.clone());
        swarm.hooks.invoke(&mut event).await?;
        let mut data = AfterNodeCallEventData::new(node_id.to_owned(), None);
        data.error = error.map(ErrorData::new);
        self.emitter.emit(MultiAgentStreamEvent::AfterNodeCall(data)).await;
        Ok(())
    }
}

/// The reason to stop when the latest completed executions hold too few different agents.
fn check_repetitive_handoff(config: &SwarmConfig, history: &[String]) -> Option<String> {
    let window = config.repetitive_handoff_detection_window;
    if window == 0 || history.len() < window {
        return None;
    }
    let mut recent: Vec<&str> = history.iter().rev().take(window).map(String::as_str).collect();
    recent.sort_unstable();
    recent.dedup();
    let unique = recent.len();
    (unique < config.repetitive_handoff_min_unique_agents)
        .then(|| format!("Repetitive handoff: {unique} unique nodes out of {window} recent iterations"))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod run_tests;

#[cfg(test)]
#[cfg(feature = "otel")]
mod tracer_tests;
