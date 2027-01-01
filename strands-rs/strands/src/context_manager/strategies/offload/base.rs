//! Base offload strategy: conditions, target routing, eager hooks, and the shared per-block and
//! message-level execution paths.
//!
//! Reading order: `apply` checks `reached`, then a block target runs `transform_blocks`, which
//! calls each strategy's `replace_block`, and target `All` runs the strategy's
//! `apply_per_message` on `removable_messages`, which hands them to `remove_messages` in
//! `message_trimming` before `repair_alternation` restores alternation.
//!
//! Messages are identified by their index into the history.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;

use super::conditions::{OffloadConditions, ResolvedConditions};
use super::target::{
    OffloadTarget, OffloadTargetMatcher, build_tool_name_map, is_media_block, is_media_content, is_protocol_block,
    target_json,
};
use crate::agent::{InvocationContext, LocalAgent};
use crate::context_manager::archive::Archive;
use crate::context_manager::compression::pin_message::is_pinned;
use crate::context_manager::message_trimming::{
    FormattedPlaceholder, collect_removable_with_pair, remove_messages, repair_alternation,
};
use crate::context_manager::placeholder::{
    carried_tokens, format_elided, is_offloaded, offload_placeholder, offloaded_content_of,
};
use crate::context_manager::retrieval_tool::RETRIEVAL_TOOL_NAME;
use crate::context_manager::types::{ContextState, ContextStrategy};
use crate::error::{Error, Result};
use crate::hooks::MessageAddedEvent;
use crate::logging::warn_once;
use crate::models::model_proxy::ModelProxy;
use crate::models::tool_references::holds_tool_reference;
use crate::models::{CountTokensOptions, is_js_whitespace};
use crate::types::{ContentBlock, JsonObject, JsonValue, Message, OffloadMethod, Role, TextBlock, ToolResultBlock};

/// How one offload method replaces a block and removes whole messages.
#[async_trait]
pub(crate) trait OffloadBehavior: Send + Sync + 'static {
    /// The replacement for a block, or `None` to leave it. `tokens` is the size the replacement
    /// stands for: the block's own tokens plus what a placeholder it holds already stood for.
    /// `archive_ref` is the reference the original is retrievable under; `tool_name` names the tool
    /// that produced a tool result, when its tool use is in the conversation.
    #[allow(clippy::too_many_arguments, reason = "mirrors the shared replace hook")]
    async fn replace_block(
        &self,
        core: &OffloadCore,
        block: &ContentBlock,
        tokens: u64,
        message: &Message,
        agent: &LocalAgent,
        archive_ref: Option<&str>,
        tool_name: Option<&str>,
        invocation_context: Option<&InvocationContext>,
    ) -> Result<Option<ContentBlock>>;

    /// Message-level execution for target `All`; `apply` restores alternation afterwards.
    async fn apply_per_message(&self, core: &OffloadCore, context: &mut ContextState<'_>) -> Result<bool>;
}

/// The state every offload strategy shares: conditions, firing, granularity, eager hooks and
/// `preserve_recent`.
pub(crate) struct OffloadCore {
    pub(crate) name: String,
    pub(crate) method: OffloadMethod,
    pub(crate) matcher: OffloadTargetMatcher,
    pub(crate) conditions: ResolvedConditions,
    /// Whether the eager hook processes each message as it arrives.
    runs_eagerly: bool,
    /// The conditions as given to `when`, for `Debug`.
    pub(crate) offload_conditions: Option<OffloadConditions>,
}

impl OffloadCore {
    /// A core for `method` on `target`; with `conditions` given, they are checked to leave the
    /// strategy runnable.
    ///
    /// # Errors
    ///
    /// A target that matches nothing, an invalid condition value, or conditions that leave the
    /// strategy unable to run.
    pub(crate) fn new(
        method: OffloadMethod,
        target: OffloadTarget,
        conditions: Option<OffloadConditions>,
    ) -> Result<Self> {
        let matcher = OffloadTargetMatcher::new(target)?;
        let resolved = conditions
            .as_ref()
            .map(ResolvedConditions::new)
            .transpose()?
            .unwrap_or_default();
        let runs_eagerly = !matcher.matches_all() && !resolved.defers_arrival();
        let core = Self {
            name: format!("offload:{method}"),
            method,
            matcher,
            conditions: resolved,
            runs_eagerly,
            offload_conditions: conditions,
        };
        if core.offload_conditions.is_some() {
            core.check_runnable()?;
        }
        Ok(core)
    }

    pub(crate) fn target(&self) -> &OffloadTarget {
        &self.matcher.target
    }

    /// Rejects conditions that leave the strategy acting on every message, or removing media
    /// unseen.
    fn check_runnable(&self) -> Result<()> {
        let method = self.method;
        if self.matcher.matches_all() && self.conditions.is_empty() {
            return Err(Error::other(format!(
                "Offload.{method}(\"*\") would act on every message; use .when() to set contextUtilization, blockThreshold, or a preserveRecent above 0"
            )));
        }
        if self.matcher.target == OffloadTarget::Media && self.runs_eagerly {
            return Err(Error::other(format!(
                "Offload.{method}(\"media\") would remove media before the model sees it; use .when() to set contextUtilization or a preserveRecent above 0"
            )));
        }
        Ok(())
    }

    /// Checks the conditions can run on this agent, then registers the eager hook if this runs
    /// eagerly (`init`).
    ///
    /// # Errors
    ///
    /// A whole-message strategy with none of `context_utilization`, `block_threshold` or
    /// `preserve_recent`, a media strategy with neither `context_utilization` nor
    /// `preserve_recent`, or a token-count `context_utilization` larger than the model's context
    /// window.
    pub(crate) fn init(
        self: &Arc<Self>,
        behavior: Arc<dyn OffloadBehavior>,
        agent: &mut LocalAgent,
        archive: Option<&Archive>,
    ) -> Result<()> {
        self.check_runnable()?;
        self.conditions.check_fits(agent)?;
        if !self.runs_eagerly {
            return Ok(());
        }
        if self.conditions.is_empty() {
            let target = target_json(&self.matcher.target);
            warn_once(&format!(
                "strategy=<{}>, target=<{target}> | strategy has no conditions, so it acts on every matching block as it arrives, before the model reads it | use .when() to set blockThreshold, contextUtilization, or preserveRecent",
                self.name
            ));
        }
        let core = self.clone();
        // The archive of the agent being initialized, so a core shared by several agents writes
        // each one's arriving messages to its own archive.
        let hook_archive = archive.cloned();
        agent.add_async_hook::<MessageAddedEvent<'_>>(move |event| {
            let core = core.clone();
            let behavior = behavior.clone();
            let archive = hook_archive.clone();
            Box::pin(async move {
                let tracking_id = event.message().tracking_id().to_owned();
                let agent = event.agent_mut();
                let Some(index) = agent
                    .messages()
                    .iter()
                    .rposition(|message| message.tracking_id() == tracking_id)
                else {
                    return Ok::<(), Error>(());
                };
                if is_pinned(agent.messages(), index) {
                    return Ok(());
                }
                let threshold = core.conditions.threshold_tokens(agent);
                let tool_names = build_tool_name_map(agent.messages());
                core.transform_blocks(
                    behavior.as_ref(),
                    agent,
                    index,
                    &tool_names,
                    threshold,
                    archive.as_ref(),
                    None,
                )
                .await?;
                Ok(())
            })
        });
        Ok(())
    }

    /// Runs the strategy (`apply`).
    pub(crate) async fn apply(&self, behavior: &dyn OffloadBehavior, context: &mut ContextState<'_>) -> Result<bool> {
        if !self.conditions.reached(context) {
            return Ok(false);
        }
        if !self.matcher.matches_all() {
            return self.apply_per_block(behavior, context).await;
        }
        let before = tracking_ids(context.agent.messages());
        let acted = behavior.apply_per_message(self, context).await;
        // Repair alternation even when an error interrupts a multi-run pass after an earlier run was
        // spliced out, which would otherwise leave consecutive same-role messages behind.
        if tracking_ids(context.agent.messages()) != before {
            repair_alternation(context.agent.messages_mut());
        }
        acted
    }

    /// Per-block execution: walk each message and replace individual blocks above the threshold.
    async fn apply_per_block(&self, behavior: &dyn OffloadBehavior, context: &mut ContextState<'_>) -> Result<bool> {
        let invocation_context = context.invocation_context.clone();
        let archive = context.archive.clone();
        let agent = &mut *context.agent;
        let tool_names = build_tool_name_map(agent.messages());
        let threshold = self.conditions.threshold_tokens(agent);
        let last = agent.messages().len().saturating_sub(1);
        let mut acted = false;
        for index in self.unprotected_matches(agent.messages(), &tool_names) {
            // Without the eager hook, message 0 is the task and the last message is one the model
            // has not yet responded to.
            if !self.runs_eagerly && (index == 0 || index == last) {
                continue;
            }
            if self
                .transform_blocks(
                    behavior,
                    agent,
                    index,
                    &tool_names,
                    threshold,
                    archive.as_ref(),
                    invocation_context.as_ref(),
                )
                .await?
            {
                acted = true;
            }
        }
        Ok(acted)
    }

    /// Matching messages outside `preserve_recent`, without pinned ones, in history order.
    fn unprotected_matches(&self, messages: &[Message], tool_names: &HashMap<String, String>) -> Vec<usize> {
        let matching: Vec<usize> = (0..messages.len())
            .filter(|&index| self.matcher.matches_message(&messages[index], tool_names))
            .collect();
        self.conditions
            .without_preserved(&matching)
            .into_iter()
            .filter(|&index| !is_pinned(messages, index))
            .collect()
    }

    /// Messages outside `preserve_recent` and larger than `block_threshold`, excluding message 0,
    /// the user message that opened the current turn, pinned messages, and messages whose tool
    /// partner is protected, since removing a message removes its partner too. Removing the current
    /// turn's opener would leave the request the agent is working on only in an assistant-voiced
    /// summary, and the agent can then answer an earlier request instead.
    ///
    /// # Errors
    ///
    /// The model's token count error.
    pub(crate) async fn removable_messages(&self, agent: &LocalAgent) -> Result<Vec<usize>> {
        let messages = agent.messages();
        let unprotected = self.unprotected_matches(messages, &build_tool_name_map(messages));
        let unprotected_set: HashSet<usize> = unprotected.iter().copied().collect();
        let opener = current_turn_opener(messages);
        let removable: Vec<usize> = unprotected
            .into_iter()
            .filter(|&index| {
                index != 0
                    // The last message is never removed, so it is left to the existing checks.
                    && (Some(index) != opener || index == messages.len() - 1)
                    && collect_removable_with_pair(messages, index)
                        .iter()
                        .all(|removed| unprotected_set.contains(removed))
                    && !pairs_with_opener(messages, index, opener)
            })
            .collect();
        let Some(threshold) = self.conditions.threshold_tokens(agent) else {
            return Ok(removable);
        };
        let mut over = Vec::new();
        for index in removable {
            let size = agent
                .model()
                .count_tokens(std::slice::from_ref(&messages[index]), CountTokensOptions::default())
                .await?;
            if size > threshold {
                over.push(index);
            }
        }
        Ok(over)
    }

    /// The placeholder this strategy leaves for a block it replaced, recording the tokens it
    /// stands for.
    pub(crate) fn placeholder(&self, preview: &str, archive_ref: Option<&str>, tokens: u64) -> TextBlock {
        offload_placeholder(self.method, preview, archive_ref, tokens)
    }

    /// Whether a block in `message` is content this strategy may replace.
    fn is_offloadable(
        &self,
        block: &ContentBlock,
        message: &Message,
        tool_names: &HashMap<String, String>,
        archive: Option<&Archive>,
    ) -> bool {
        if is_protocol_block(block) || is_offloaded(block) {
            return false;
        }
        match block {
            ContentBlock::Text(text) if text.text.trim_matches(is_js_whitespace).is_empty() => return false,
            // Injected text is written after its message was archived, so a ref to it would point at
            // nothing.
            ContentBlock::Injected(_) => return false,
            // An empty result archives nothing, so a placeholder for it would carry a reference to
            // nothing.
            ContentBlock::ToolResult(result) if result.content.is_empty() => return false,
            ContentBlock::ToolResult(result) if self.is_protected_result(result, tool_names, archive) => return false,
            _ => {}
        }
        self.matcher.matches_block(block, message, tool_names)
    }

    /// Whether a tool result is the retrieval tool's output, holds a tool reference, or already
    /// holds a placeholder this strategy shouldn't replace. Only drop goes further, since truncate
    /// and summarize would read the placeholder as the content.
    fn is_protected_result(
        &self,
        block: &ToolResultBlock,
        tool_names: &HashMap<String, String>,
        archive: Option<&Archive>,
    ) -> bool {
        if archive.is_some() && tool_names.get(&block.tool_use_id).map(String::as_str) == Some(RETRIEVAL_TOOL_NAME) {
            return true;
        }
        // A tool reference is what keeps a loaded tool's schema in the model's context.
        if holds_tool_reference(block) {
            return true;
        }
        block
            .content
            .iter()
            .find_map(offloaded_content_of)
            .is_some_and(|placeholder| self.method != OffloadMethod::Drop || placeholder.method == OffloadMethod::Drop)
    }

    /// Replaces each eligible block of the message at `index` larger than `threshold` tokens, or
    /// every one when unset.
    #[allow(
        clippy::too_many_arguments,
        reason = "the per-block pass and the eager hook share it"
    )]
    pub(crate) async fn transform_blocks(
        &self,
        behavior: &dyn OffloadBehavior,
        agent: &mut LocalAgent,
        index: usize,
        tool_names: &HashMap<String, String>,
        threshold: Option<u64>,
        archive: Option<&Archive>,
        invocation_context: Option<&InvocationContext>,
    ) -> Result<bool> {
        let Some(message) = agent.messages().get(index).cloned() else {
            return Ok(false);
        };
        let mut acted = false;
        for (block_index, block) in message.content.iter().enumerate() {
            if !self.is_offloadable(block, &message, tool_names, archive) {
                continue;
            }
            let measured = count_block_tokens(agent, message.role, block).await?;
            // Only deferred strategies exempt unmeasured media from the size threshold.
            let exempt_from_threshold = measured == 0 && !self.runs_eagerly && holds_media(block);
            if threshold.is_some_and(|threshold| measured <= threshold) && !exempt_from_threshold {
                continue;
            }
            let archive_ref = match archive {
                Some(archive) => Some(archive.ensure_archived(block, &message, block_index).await?),
                None => None,
            };
            let tool_name = match block {
                ContentBlock::ToolResult(result) => tool_names.get(&result.tool_use_id).map(String::as_str),
                _ => None,
            };
            // The threshold measures what the block occupies now; the replacement stands for what is
            // behind it as well.
            let tokens = measured + carried_tokens([block]);
            let Some(replacement) = behavior
                .replace_block(
                    self,
                    block,
                    tokens,
                    &message,
                    agent,
                    archive_ref.as_deref(),
                    tool_name,
                    invocation_context,
                )
                .await?
            else {
                continue;
            };
            if &replacement == block {
                continue;
            }
            if let Some(slot) = agent
                .messages_mut()
                .get_mut(index)
                .and_then(|live| live.content.get_mut(block_index))
            {
                *slot = replacement;
                acted = true;
            }
        }
        Ok(acted)
    }
}

/// The history's shape, so a pass that spliced messages out before failing is told apart from one
/// that left the history alone.
fn tracking_ids(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .map(|message| message.tracking_id().to_owned())
        .collect()
}

/// Whether a block is media, or a tool result holding media.
fn holds_media(block: &ContentBlock) -> bool {
    match block {
        ContentBlock::ToolResult(result) => result.content.iter().any(is_media_content),
        other => is_media_block(other),
    }
}

/// The tokens of one block sent alone in a message of `role`.
///
/// # Errors
///
/// The model's token count error.
pub(crate) async fn count_block_tokens(agent: &LocalAgent, role: Role, block: &ContentBlock) -> Result<u64> {
    agent
        .model()
        .count_tokens(
            &[Message::new(role, vec![block.clone()])],
            CountTokensOptions::default(),
        )
        .await
}

const EMERGENCY_REMOVAL_RATIO: f64 = 0.2;

/// The last-resort strategy the context manager appends: it drops the oldest 20% of the messages
/// after message 0 on an overflow the model reported, and in the pre-model pass on a count of its
/// own that puts the estimate at the limit. Pins are ignored so an all-pinned overflow is still
/// recoverable, but the user message that opened the current turn is kept
/// (`EmergencyTruncateStrategy`).
#[derive(Debug, Default)]
pub struct EmergencyTruncateStrategy;

impl EmergencyTruncateStrategy {
    /// Creates the strategy.
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl ContextStrategy for EmergencyTruncateStrategy {
    fn name(&self) -> &str {
        "offload:emergency-truncate"
    }

    async fn apply(&self, context: &mut ContextState<'_>) -> Result<bool> {
        let length = context.agent.messages().len();
        if length <= 3 {
            return Ok(false);
        }
        if !context.overflow {
            // Only what this strategy can remove, never the pipeline's whole-request utilization:
            // that also carries the system prompt and tool specs, which dropping messages cannot
            // shrink, and it is anchored on the last call's usage, which an earlier strategy in the
            // pass has already invalidated.
            let model = context.agent.model().clone();
            let tokens = ModelProxy::new(model.clone())
                .count_tokens(context.agent.messages(), CountTokensOptions::default())
                .await?;
            if model.estimate_utilization(tokens) < 1.0 {
                return Ok(false);
            }
        }
        let opener = current_turn_opener(context.agent.messages());
        if truncate(context, opener).await? {
            return Ok(true);
        }
        if context.overflow
            && let Some(opener) = opener
        {
            tracing::warn!(
                "opener_index=<{opener}> | cannot reduce context without removing the current request, keeping it"
            );
        }
        Ok(false)
    }
}

/// Elides the oldest fifth of the messages, keeping message 0, the `opener` and the last message.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    reason = "message counts are small"
)]
async fn truncate(context: &mut ContextState<'_>, opener: Option<usize>) -> Result<bool> {
    let messages = context.agent.messages();
    let mut remove_count = (((messages.len() - 1) as f64 * EMERGENCY_REMOVAL_RATIO).floor() as usize).max(1);
    // With an opener kept, a message of only placeholders would come back as a fresh marker, so it
    // is skipped.
    let removable: Vec<usize> = (1..messages.len())
        .filter(|&index| {
            Some(index) != opener
                && !pairs_with_opener(messages, index, opener)
                && (opener.is_none() || !messages[index].content.iter().all(is_offloaded))
        })
        .collect();
    if removable.len() <= remove_count {
        return Ok(false);
    }
    // Cut just before an assistant message, which holds no tool result to orphan and never merges
    // into message 0.
    if messages[removable[remove_count]].role != Role::Assistant {
        remove_count += 1;
    }
    let text_for = FormattedPlaceholder::new(format_elided);
    let archive = context.archive.clone();
    if !remove_messages(
        context.agent,
        &removable[..remove_count],
        &text_for,
        OffloadMethod::Truncate,
        archive.as_ref(),
    )
    .await?
    {
        return Ok(false);
    }
    repair_alternation(context.agent.messages_mut());
    Ok(true)
}

/// The `metadata.custom` key set on the user message a caller's prompt became.
pub(crate) const TURN_OPENER_KEY: &str = "turn_opener";

/// Whether `message` is a user message holding no tool result, which is what a caller's prompt
/// becomes.
fn is_request(message: &Message) -> bool {
    message.role == Role::User
        && !message
            .content
            .iter()
            .any(|block| matches!(block, ContentBlock::ToolResult(_)))
}

/// Whether `message` is marked as the opener of a turn (`isTurnOpener`).
pub(crate) fn is_turn_opener(message: &Message) -> bool {
    message
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.custom.as_ref())
        .and_then(|custom| custom.get(TURN_OPENER_KEY))
        == Some(&JsonValue::Bool(true))
}

/// Marks the last user message in `messages` that holds no tool result as the turn's opener
/// (`markTurnOpener`). Messages the SDK adds later in the turn, such as a structured output
/// prompt, are not marked. A prompt an `AfterInvocationEvent` resume adds goes through
/// `BeforeInvocationEvent` again, so it takes the mark.
pub(crate) fn mark_turn_opener(messages: &mut [Message]) {
    mark_turn_opener_by_id(messages, None);
}

/// The tracking ID of the message [`mark_turn_opener`] would mark, for a caller that records the
/// opener when the turn starts and marks it later, once the history has moved on.
pub(crate) fn turn_opener_id(messages: &[Message]) -> Option<String> {
    messages
        .iter()
        .rev()
        .find(|message| is_request(message))
        .map(|message| message.tracking_id().to_owned())
}

/// Marks the message carrying `tracking_id` as the turn's opener, falling back to the last user
/// message holding no tool result when there is no ID or the history no longer holds it.
pub(crate) fn mark_turn_opener_by_id(messages: &mut [Message], tracking_id: Option<&str>) {
    let recorded = tracking_id.and_then(|id| messages.iter().position(|message| message.tracking_id() == id));
    let Some(index) = recorded.or_else(|| messages.iter().rposition(is_request)) else {
        return;
    };
    let message = &mut messages[index];
    let mut metadata = message.metadata.take().unwrap_or_default();
    metadata
        .custom
        .get_or_insert_with(JsonObject::new)
        .insert(TURN_OPENER_KEY.to_owned(), JsonValue::Bool(true));
    message.metadata = Some(metadata);
}

/// The index of the user message that opened the current turn (`currentTurnOpener`).
///
/// That is the last message the agent marked as a turn's opener. A history holding no mark, such
/// as one restored from a session saved before marks existed, falls back to the last user message
/// holding no tool result. `None` when the opener is message 0, which is protected already, or
/// when there is none.
pub(crate) fn current_turn_opener(messages: &[Message]) -> Option<usize> {
    if let Some(marked) = messages.iter().rposition(is_turn_opener) {
        return Some(marked).filter(|&index| index > 0);
    }
    messages.iter().rposition(is_request).filter(|&index| index > 0)
}

/// How many of messages `1..end` are the current turn's opener or its tool partner. They are
/// never eligible, yet a server-side summary covers them, since it stands in for the
/// conversation's start.
pub(crate) fn opener_messages_before(messages: &[Message], end: usize) -> usize {
    let opener = current_turn_opener(messages);
    if opener.is_none() {
        return 0;
    }
    (1..end.min(messages.len()))
        .filter(|&index| Some(index) == opener || pairs_with_opener(messages, index, opener))
        .count()
}

/// Whether the message at `index` is the opener's tool partner. A prompt that follows a tool
/// result can be merged into it, so the opener can hold a tool result whose tool use precedes it,
/// and removing that tool use would orphan the result.
fn pairs_with_opener(messages: &[Message], index: usize, opener: Option<usize>) -> bool {
    opener.is_some_and(|opener| collect_removable_with_pair(messages, index).contains(&opener))
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

#[cfg(test)]
#[path = "current_turn_opener_tests.rs"]
mod current_turn_opener_tests;
