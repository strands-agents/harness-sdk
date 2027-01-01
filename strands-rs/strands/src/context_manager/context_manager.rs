//! The context manager: strategy-driven context reduction, offloading to the archive and overflow
//! recovery.

use std::collections::HashSet;
use std::fmt;
use std::str::FromStr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;

use super::archive::Archive;
use super::methods::truncate::TruncateConfig;
use super::presets::resolve_strategies;
use super::retrieval_tool::{RETRIEVAL_TOOL_NAME, create_retrieval_tool};
use super::strategies::deferred_tool_loading::DeferStrategy;
use super::strategies::offload::{
    EmergencyTruncateStrategy, Offload, OffloadConditions, OffloadTarget, SummarizeConfig, mark_turn_opener,
    mark_turn_opener_by_id, turn_opener_id,
};
use super::types::{ArchiveConfig, ContextManagerConfig, ContextState, ContextStrategy};
use crate::agent::{InvocationContext, LocalAgent};
use crate::error::{Error, Result};
use crate::hooks::{
    AfterModelCallEvent, BeforeInvocationEvent, BeforeModelCallEvent, HookCallbackOptions, HookOrder, MessageAddedEvent,
};
use crate::logging::warn_once;
use crate::models::Model;
use crate::models::model_proxy::{CallTools, count_request_tokens};
use crate::plugins::Plugin;
use crate::storage::{InMemoryStorage, Storage};
use crate::tools::{LOAD_TOOLS_TOOL_NAME, ToolRegistry, ToolSource};
use crate::types::{ContentBlock, Message, Toggle, ToolSpec};

const TRUNCATE_PREVIEW_TOKENS: f64 = 750.0;
const MAX_OVERFLOW_RETRIES: u32 = 3;

/// The tracking ID of the request a turn opened with, recorded before the invocation for a manager
/// that marks it later.
type TurnOpener = Arc<Mutex<Option<String>>>;

/// The plugin name (`name`).
pub(crate) const CONTEXT_MANAGER_NAME: &str = "strands:context-manager";

/// What `AgentConfig::context_manager` accepts (`ContextManagerStrategy`).
#[derive(Debug, Clone)]
#[non_exhaustive]
pub enum ContextManagerStrategy {
    /// Proactive truncation of tool results and summarization at 85% utilization (`'auto'`).
    Auto,
    /// Model-driven context management through the `summarize_context`, `truncate_context` and
    /// `pin_context` tools, a higher truncation threshold and summarization only on overflow
    /// (`'agentic'`, experimental).
    Agentic,
    /// A custom pipeline and archive.
    Config(ContextManagerConfig),
    /// An instance, used as is (a handle: clones share the manager).
    Instance(ContextManager),
    /// No context management: no compression, no offloading (`false`).
    Disabled,
}

impl From<ContextManagerConfig> for ContextManagerStrategy {
    fn from(config: ContextManagerConfig) -> Self {
        Self::Config(config)
    }
}

impl From<ContextManager> for ContextManagerStrategy {
    fn from(manager: ContextManager) -> Self {
        Self::Instance(manager)
    }
}

impl From<Arc<ContextManager>> for ContextManagerStrategy {
    fn from(manager: Arc<ContextManager>) -> Self {
        Self::Instance((*manager).clone())
    }
}

impl FromStr for ContextManagerStrategy {
    type Err = Error;

    /// Parses a preset name, `auto` or `agentic`.
    fn from_str(preset: &str) -> Result<Self> {
        match preset {
            "auto" => Ok(Self::Auto),
            "agentic" => Ok(Self::Agentic),
            other => Err(Error::other(format!(
                "Unknown contextManager preset: \"{other}\". Valid presets: \"auto\", \"agentic\""
            ))),
        }
    }
}

#[derive(Clone)]
enum ArchiveStorage {
    Default,
    Explicit(Arc<dyn Storage>),
    Disabled,
}

/// Manages context reduction for an agent's conversation (`ContextManager`).
///
/// Before each model call it runs its strategy pipeline; on a context window overflow it runs
/// the pipeline in recovery mode and retries the call, up to three times. An emergency truncation
/// always runs last, on an overflow the configured strategies could not resolve and on a history
/// the estimate alone puts at the limit. Offloaded content is archived, and the `retrieve_context`
/// tool lets the model read it back.
///
/// Configure it through `AgentConfig::context_manager`; unset, the agent resolves one that removes
/// messages, only on an overflow. Cheap to clone: clones are handles to the same manager and
/// compare equal; separately built managers never do.
///
/// ```
/// use strands::Agent;
/// use strands::context_manager::ContextManagerStrategy;
/// use strands::testing::MockModel;
///
/// let agent = Agent::builder()
///     .model(MockModel::new().with_turn("Hi"))
///     .context_manager(ContextManagerStrategy::Auto)
///     .printer(false)
///     .build()?;
/// # let _ = agent;
/// # Ok::<(), strands::Error>(())
/// ```
#[derive(Clone)]
pub struct ContextManager {
    strategies: Arc<[Arc<dyn ContextStrategy>]>,
    archive_storage: ArchiveStorage,
    enable_retrieval_tool: bool,
    /// Set only by [`Self::fallback`], the manager an agent that configured nothing resolves. It
    /// initializes none of its strategies and registers no pre-model pass, and it records the
    /// turn's opener before an invocation rather than marking it, so such an agent's messages and
    /// token counting stay untouched until the model reports an overflow.
    is_fallback: bool,
    last_archive: Arc<Mutex<Option<Archive>>>,
}

impl PartialEq for ContextManager {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.last_archive, &other.last_archive)
    }
}

impl Eq for ContextManager {}

impl fmt::Debug for ContextManager {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let strategies: Vec<&str> = self.strategies.iter().map(|strategy| strategy.name()).collect();
        f.debug_struct("ContextManager")
            .field("strategies", &strategies)
            .field("archive", &self.archive())
            .finish_non_exhaustive()
    }
}

/// The retrieval tool calls answered by the message at `index`. Their results are copies of archived
/// content, so the archive leaves them out. A tool result follows the message that called it.
fn retrieval_calls_before(messages: &[Message], index: usize) -> HashSet<String> {
    let Some(previous) = index.checked_sub(1).and_then(|previous| messages.get(previous)) else {
        return HashSet::new();
    };
    previous
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::ToolUse(tool_use) if tool_use.name == RETRIEVAL_TOOL_NAME => {
                Some(tool_use.tool_use_id.clone())
            }
            _ => None,
        })
        .collect()
}

/// The strategy pipeline of a preset: tool results over `truncate_threshold` tokens truncated to a
/// 750-token preview, then summarization at `summarize_utilization`. `auto` is also the default
/// for a config that names none.
fn preset_strategies(truncate_threshold: u64, summarize_utilization: &str) -> Result<Vec<Arc<dyn ContextStrategy>>> {
    let truncate = Offload::truncate(
        OffloadTarget::ToolResults,
        TruncateConfig {
            preview_tokens: Some(TRUNCATE_PREVIEW_TOKENS),
            ..TruncateConfig::default()
        },
    )?
    .when(OffloadConditions {
        block_threshold: Some(truncate_threshold.into()),
        ..OffloadConditions::default()
    })?;
    let summarize = Offload::summarize(OffloadTarget::All, SummarizeConfig::default())?.when(OffloadConditions {
        context_utilization: Some(summarize_utilization.into()),
        preserve_recent: Some(4.into()),
        ..OffloadConditions::default()
    })?;
    Ok(vec![Arc::new(truncate), Arc::new(summarize)])
}

fn auto_strategies() -> Result<Vec<Arc<dyn ContextStrategy>>> {
    preset_strategies(1_500, "85%")
}

fn agentic_strategies() -> Result<Vec<Arc<dyn ContextStrategy>>> {
    preset_strategies(8_000, "100%")
}

/// The warning logged once when a count the provider cannot give leaves a turn unreduced. It
/// carries no agent id or error text: `warn_once` keys on the whole message, so a key holding
/// either would warn once per agent and keep a process-global entry per distinct text.
const COUNT_FAILURE_WARNING: &str = "token count failed, not reducing ahead of the limit";

/// A count the provider cannot give runs the pipeline on a zero count rather than failing the
/// turn. An overflow pass needs no measurement, so there it changes nothing; ahead of one it means
/// no reduction until the model refuses a request, which is worth saying but not worth repeating
/// every turn for an outage that persists.
fn log_count_failure(agent_id: &str, error: &Error, overflow: bool) {
    if overflow {
        tracing::debug!("agent_id=<{agent_id}>, error=<{error}> | token count failed, reducing unmeasured");
        return;
    }
    tracing::debug!("agent_id=<{agent_id}>, error=<{error}> | token count failed");
    warn_once(COUNT_FAILURE_WARNING);
}

/// Runs the pipeline once; a failing strategy is logged and the next runs.
async fn run_strategies(
    strategies: &[Arc<dyn ContextStrategy>],
    archive: Option<Archive>,
    agent: &mut LocalAgent,
    precomputed_input_tokens: Option<u64>,
    overflow: bool,
    invocation_context: Option<&InvocationContext>,
) -> Result<bool> {
    let model = agent.model().clone();
    let agent_id = agent.id().to_owned();
    let input_tokens = match precomputed_input_tokens {
        Some(tokens) => Ok(tokens),
        None => count_request_tokens(agent, agent.messages()).await,
    };
    if let Err(error) = &input_tokens {
        log_count_failure(&agent_id, error, overflow);
    }
    let mut state = ContextState::new(agent, model.estimate_utilization(input_tokens.unwrap_or(0)))
        .with_overflow(overflow)
        .with_archive(archive)
        .with_invocation_context(InvocationContext::auxiliary(invocation_context));
    let mut any_acted = false;
    for strategy in strategies {
        if any_acted && strategy.name() == "offload:emergency-truncate" {
            state.overflow = false;
        }
        let applied = apply_strategy(strategy.as_ref(), &mut state, &model, &mut any_acted).await;
        if let Err(error) = applied {
            tracing::warn!(
                "strategy=<{}>, agent_id=<{agent_id}>, error=<{error}> | strategy failed, continuing",
                strategy.name()
            );
        }
    }
    Ok(any_acted)
}

/// Applies one strategy and, when it acted, recounts the utilization; a recount that fails counts
/// as the strategy failing, after it acted.
async fn apply_strategy(
    strategy: &dyn ContextStrategy,
    state: &mut ContextState<'_>,
    model: &Arc<dyn Model>,
    any_acted: &mut bool,
) -> Result<()> {
    if !strategy.apply(state).await? {
        return Ok(());
    }
    *any_acted = true;
    let tokens = count_request_tokens(state.agent, state.agent.messages()).await?;
    state.utilization = model.estimate_utilization(tokens);
    tracing::debug!(
        "strategy=<{}>, agent_id=<{}> | strategy applied",
        strategy.name(),
        state.agent.id()
    );
    Ok(())
}

impl ContextManager {
    /// Creates a context manager (`new ContextManager(config)`).
    ///
    /// # Errors
    ///
    /// A preset that does not resolve.
    pub fn new(config: ContextManagerConfig) -> Result<Self> {
        let mut strategies = match &config.strategies {
            Some(entries) => resolve_strategies(entries)?,
            None => auto_strategies()?,
        };
        check_one_tool_loading_strategy(&strategies)?;
        strategies.push(Arc::new(EmergencyTruncateStrategy::new()));
        let archive = config.archive.unwrap_or_else(|| Toggle::On(ArchiveConfig::default()));
        let (archive_storage, enable_retrieval_tool) = match archive.into_option() {
            None => (ArchiveStorage::Disabled, false),
            Some(archive) => (
                archive
                    .storage
                    .map_or(ArchiveStorage::Default, ArchiveStorage::Explicit),
                archive.retrieval_tool != Some(false),
            ),
        };
        Ok(Self {
            strategies: strategies.into(),
            archive_storage,
            enable_retrieval_tool,
            is_fallback: false,
            last_archive: Arc::default(),
        })
    }

    /// The manager an agent that set no `context_manager` resolves: the emergency truncation
    /// alone, run only on an overflow the model reports, and no archive, so no retrieval tool and
    /// no model calls of its own.
    ///
    /// Unlike a manager the agent was given, it neither initializes its strategies nor registers a
    /// pre-model pass, so it does not count tokens before a call or reduce a history the heuristic
    /// estimate puts over the limit — an agent that configures nothing sends and stores every
    /// message its caller passed, whole, until the model refuses one. It writes no turn-opener
    /// mark before an invocation either; it records which request the turn opened with and marks
    /// that one in its overflow recovery, so the truncation keeps the request the turn is working
    /// on rather than one a resumed session carries a mark from or one a hook pushed mid-turn.
    ///
    /// Removing whole messages is all it does, so two overflows it cannot recover: a single
    /// message over the window on its own, a large prompt or the tool result of one call reading a
    /// big file, which survives as message 0, the turn's opener or the last message, and a history
    /// far enough over that three passes of 20% cannot get it under. An agent whose prompts or
    /// tool results can be that large configures a strategy.
    ///
    /// # Errors
    ///
    /// The configuration, which is fixed here, so in practice never.
    pub(crate) fn fallback() -> Result<Self> {
        let mut manager = Self::new(ContextManagerConfig {
            strategies: Some(Vec::new()),
            archive: Some(Toggle::Off),
        })?;
        manager.is_fallback = true;
        Ok(manager)
    }

    /// The `agentic` preset's manager: tool results truncated over 8,000 tokens and
    /// summarization only on overflow.
    fn agentic() -> Result<Self> {
        let mut manager = Self::new(ContextManagerConfig::default())?;
        let mut strategies = agentic_strategies()?;
        strategies.push(Arc::new(EmergencyTruncateStrategy::new()));
        manager.strategies = strategies.into();
        Ok(manager)
    }

    /// Resolves a strategy value to a manager (`ContextManager.from`): an instance as is, a new
    /// manager for a preset or a configuration, and `None` for `Disabled` or no value.
    ///
    /// # Errors
    ///
    /// A configuration whose presets do not resolve.
    pub fn from_strategy(strategy: Option<ContextManagerStrategy>) -> Result<Option<Self>> {
        Ok(match strategy {
            None | Some(ContextManagerStrategy::Disabled) => None,
            Some(ContextManagerStrategy::Instance(manager)) => Some(manager),
            Some(ContextManagerStrategy::Auto) => Some(Self::new(ContextManagerConfig::default())?),
            Some(ContextManagerStrategy::Agentic) => Some(Self::agentic()?),
            Some(ContextManagerStrategy::Config(config)) => Some(Self::new(config)?),
        })
    }

    /// The tools an agent's model call with these tool specs on this model sends, so a count or a
    /// summary replay of the request carries the same tools (`callTools`): the specs and the names
    /// of the ones it defers, or every spec without an `Offload.defer` strategy.
    pub(crate) fn call_tools(
        &self,
        _agent_id: &str,
        registry: &ToolRegistry,
        tool_specs: &[ToolSpec],
        model: &Arc<dyn Model>,
    ) -> CallTools {
        match self.tool_loading_strategy() {
            Some(strategy) => strategy.call_tools(registry, tool_specs, model),
            None => CallTools {
                tool_specs: tool_specs.to_vec(),
                ..CallTools::default()
            },
        }
    }

    /// The `Offload.defer` strategy among the strategies, if there is one.
    fn tool_loading_strategy(&self) -> Option<&DeferStrategy> {
        self.strategies.iter().find_map(|strategy| strategy.as_defer_strategy())
    }

    /// A manager whose archive is `archive`, for session tests that stand in for an attached one.
    #[cfg(test)]
    pub(crate) fn with_test_archive(archive: Archive) -> Result<Self> {
        let manager = Self::new(ContextManagerConfig::default())?;
        *manager.lock_last_archive() = Some(archive);
        Ok(manager)
    }

    /// The archive, once the manager is attached to an agent and the archive is enabled (`archive`).
    ///
    /// A manager shared by several agents gives each agent its own archive; this returns the one
    /// made for the agent attached last.
    #[must_use]
    pub fn archive(&self) -> Option<Archive> {
        self.lock_last_archive().clone()
    }

    /// Whether the archive is on storage that outlives the process, so session snapshots need not
    /// embed its data. For a shared manager, of the agent attached last.
    #[must_use]
    pub fn archive_is_durable(&self) -> bool {
        self.lock_last_archive().as_ref().is_some_and(Archive::is_durable)
    }

    fn lock_last_archive(&self) -> MutexGuard<'_, Option<Archive>> {
        self.last_archive.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn resolve_archive(&self, agent: &LocalAgent) -> Result<Option<Archive>> {
        let (storage, custom_namespace): (Arc<dyn Storage>, bool) = match &self.archive_storage {
            ArchiveStorage::Disabled => return Ok(None),
            ArchiveStorage::Explicit(storage) => (storage.clone(), true),
            ArchiveStorage::Default => (
                agent
                    .storage()
                    .cloned()
                    .unwrap_or_else(|| Arc::new(InMemoryStorage::new())),
                false,
            ),
        };
        let archive = Archive::with_namespace(storage, agent.session_id(), agent.id(), custom_namespace)?;
        Ok(Some(archive))
    }
}

/// Overflow recovery: reruns the pipeline and retries the call, at most three times in a row.
///
/// `opener` is set for the fallback alone and holds the request the turn opened with.
async fn on_overflow(
    strategies: Arc<[Arc<dyn ContextStrategy>]>,
    archive: Option<Archive>,
    retries: Arc<AtomicU32>,
    opener: Option<TurnOpener>,
    event: &mut AfterModelCallEvent<'_>,
) -> Result<()> {
    if !matches!(event.error(), Some(Error::ContextWindowOverflow(_))) {
        retries.store(0, Ordering::Relaxed);
        return Ok(());
    }
    let agent_id = event.agent().id().to_owned();
    if retries.load(Ordering::Relaxed) >= MAX_OVERFLOW_RETRIES {
        tracing::warn!("agent_id=<{agent_id}> | overflow retry limit reached, giving up");
        retries.store(0, Ordering::Relaxed);
        return Ok(());
    }
    // The fallback writes no mark before an invocation, so a session it resumes can still carry
    // the mark another manager left on an earlier request. Marking here, where its strategies
    // first act, keeps the truncation on the request the turn is working on — by tracking ID,
    // because a hook or an intervention can push a user message mid-turn that the "last request"
    // rule would mark instead.
    if let Some(opener) = opener {
        let recorded = opener.lock().unwrap_or_else(PoisonError::into_inner).clone();
        mark_turn_opener_by_id(event.agent_mut().messages_mut(), recorded.as_deref());
    }
    let invocation_context = event.invocation_context().cloned();
    let acted = run_strategies(
        &strategies,
        archive,
        event.agent_mut(),
        None,
        true,
        invocation_context.as_ref(),
    )
    .await?;
    if !acted {
        tracing::warn!("agent_id=<{agent_id}> | no strategy made progress, skipping retry");
        return Ok(());
    }
    retries.fetch_add(1, Ordering::Relaxed);
    event.set_retry(true);
    Ok(())
}

#[async_trait]
impl Plugin for ContextManager {
    fn name(&self) -> &str {
        CONTEXT_MANAGER_NAME
    }

    fn get_tools(&self) -> Vec<ToolSource> {
        let retrieval = self
            .archive()
            .filter(|_| self.enable_retrieval_tool)
            .map(|archive| ToolSource::from(create_retrieval_tool(archive)));
        let loader = self
            .tool_loading_strategy()
            .map(|strategy| ToolSource::from(strategy.load_tools()));
        retrieval.into_iter().chain(loader).collect()
    }

    async fn init_agent(&self, agent: &mut LocalAgent) -> Result<()> {
        if self.tool_loading_strategy().is_some() && agent.tool_registry().get(LOAD_TOOLS_TOOL_NAME).is_some() {
            return Err(Error::other(format!(
                "contextManager adds a tool named '{LOAD_TOOLS_TOOL_NAME}' for Offload.defer and the 'deferredToolLoading' preset, and the agent already has one; rename the agent's tool"
            )));
        }
        let archive = self.resolve_archive(agent)?;
        agent.set_context_archive(archive.clone());
        *self.lock_last_archive() = archive.clone();
        if let Some(archive) = archive.clone() {
            let stored_keys: HashSet<String> = archive.list("").await?.into_iter().collect();
            let messages = agent.messages().to_vec();
            for (index, message) in messages.iter().enumerate() {
                let skip = retrieval_calls_before(&messages, index);
                archive.store_message(message, Some(&skip), Some(&stored_keys)).await;
            }
            agent.add_async_hook::<MessageAddedEvent<'_>>(move |event| {
                let archive = archive.clone();
                Box::pin(async move {
                    let message = event.message().clone();
                    let messages = event.agent().messages();
                    let index = messages
                        .iter()
                        .rposition(|candidate| candidate.tracking_id() == message.tracking_id())
                        .unwrap_or(messages.len());
                    let skip = retrieval_calls_before(messages, index);
                    archive.store_message(&message, Some(&skip), None).await;
                })
            });
        }
        // The fallback reaches its strategies only on an overflow the model reports, so it skips
        // everything that acts before one: `init`, which is where a strategy registers a hook of
        // its own, the pre-model pass, and the mark, which its recovery writes instead. It still
        // records which request the turn opened with, in its own state rather than in the message.
        let opener = self.is_fallback.then(|| {
            let opener = TurnOpener::default();
            let recorded = opener.clone();
            agent.add_hook_with(
                move |event: &mut BeforeInvocationEvent<'_>| {
                    *recorded.lock().unwrap_or_else(PoisonError::into_inner) = turn_opener_id(event.messages());
                },
                HookCallbackOptions {
                    order: HookOrder::SDK_LAST,
                },
            );
            opener
        });
        if !self.is_fallback {
            for strategy in self.strategies.iter() {
                strategy.init(agent, archive.as_ref())?;
            }
            // Last, so a later hook that rebuilds the prompt does not drop the mark, which lets the
            // strategies keep the request the turn works on.
            agent.add_hook_with(
                |event: &mut BeforeInvocationEvent<'_>| mark_turn_opener(event.messages_mut()),
                HookCallbackOptions {
                    order: HookOrder::SDK_LAST,
                },
            );
            let strategies = self.strategies.clone();
            let before_archive = archive.clone();
            agent.add_async_hook::<BeforeModelCallEvent<'_>>(move |event| {
                let strategies = strategies.clone();
                let archive = before_archive.clone();
                Box::pin(async move {
                    let projected = event.projected_input_tokens();
                    let invocation_context = event.invocation_context().cloned();
                    run_strategies(
                        &strategies,
                        archive,
                        event.agent_mut(),
                        projected,
                        false,
                        invocation_context.as_ref(),
                    )
                    .await
                    .map(drop)
                })
            });
        }
        let strategies = self.strategies.clone();
        let retries = Arc::new(AtomicU32::new(0));
        agent.add_async_hook::<AfterModelCallEvent<'_>>(move |event| {
            let strategies = strategies.clone();
            let archive = archive.clone();
            let retries = retries.clone();
            let opener = opener.clone();
            Box::pin(async move { on_overflow(strategies, archive, retries, opener, event).await })
        });
        Ok(())
    }
}

/// Two `Offload.defer` strategies can't share an agent's tools list, which holds one `load_tools`.
fn check_one_tool_loading_strategy(strategies: &[Arc<dyn ContextStrategy>]) -> Result<()> {
    let count = strategies
        .iter()
        .filter(|strategy| strategy.as_defer_strategy().is_some())
        .count();
    if count < 2 {
        return Ok(());
    }
    Err(Error::other(
        "contextManager takes one Offload.defer strategy, and the 'deferredToolLoading' preset is one; to change what the preset defers or when, use Offload.defer(target).when(conditions) in its place",
    ))
}

impl crate::Agent {
    /// The resolved context manager: the preset, configuration or instance
    /// `AgentConfig::context_manager` set, or the SDK's own fallback when it set nothing. It
    /// answers "which manager does the agent own", not "did the caller configure one", so it is
    /// `Some` for a stateless model unless the manager is `Disabled` or the caller registered its
    /// own through `plugins`. Experimental, like the
    /// [`context_manager`](crate::context_manager) module: it may change in a minor release.
    #[must_use]
    pub fn context_manager(&self) -> Option<&ContextManager> {
        self.local.context_manager()
    }
}

#[cfg(test)]
#[path = "context_manager/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "context_manager/agent_tests.rs"]
mod agent_tests;
