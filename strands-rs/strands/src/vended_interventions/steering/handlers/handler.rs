//! The [`SteeringHandler`] trait and its narrowed [`ToolSteeringAction`] / [`ModelSteeringAction`].

use std::sync::Arc;

use async_trait::async_trait;

use crate::agent::LocalAgent;
use crate::error::{BoxError, Result};
use crate::hooks::{AfterModelCallEvent, BeforeToolCallEvent};
use crate::interventions::{
    Confirm, Guide, InterventionAction, InterventionHandler, InterventionResult, OnError, Proceed,
};

use super::super::providers::{SteeringContextData, SteeringContextProvider};

/// The narrowed contract for [`SteeringHandler::steer_before_tool_call`]: the wider
/// [`InterventionAction`] vocabulary (`Deny`, `Transform`) is excluded, so out-of-contract actions
/// cannot be returned.
#[derive(Debug)]
#[non_exhaustive]
pub enum ToolSteeringAction {
    /// Let the tool call run unchanged.
    Proceed(Proceed),
    /// Steer the model with feedback.
    Guide(Guide),
    /// Ask a human before the call runs.
    Confirm(Confirm),
}

impl ToolSteeringAction {
    /// Let the tool call run unchanged.
    #[must_use]
    pub fn proceed() -> Self {
        Self::Proceed(Proceed::new())
    }

    /// Steer the model with feedback.
    #[must_use]
    pub fn guide(feedback: impl Into<String>) -> Self {
        Self::Guide(Guide::new(feedback))
    }

    /// Ask a human before the call runs, with the default approval test and no pre-collected
    /// answer. Build a [`Confirm`] directly for the options.
    #[must_use]
    pub fn confirm(prompt: impl Into<String>) -> Self {
        Self::Confirm(Confirm::new(prompt))
    }
}

impl From<Proceed> for ToolSteeringAction {
    fn from(action: Proceed) -> Self {
        Self::Proceed(action)
    }
}

impl From<Guide> for ToolSteeringAction {
    fn from(action: Guide) -> Self {
        Self::Guide(action)
    }
}

impl From<Confirm> for ToolSteeringAction {
    fn from(action: Confirm) -> Self {
        Self::Confirm(action)
    }
}

impl From<ToolSteeringAction> for InterventionAction<BeforeToolCallEvent> {
    fn from(action: ToolSteeringAction) -> Self {
        match action {
            ToolSteeringAction::Proceed(proceed) => Self::Proceed(proceed),
            ToolSteeringAction::Guide(guide) => Self::Guide(guide),
            ToolSteeringAction::Confirm(confirm) => Self::Confirm(confirm),
        }
    }
}

/// The narrowed contract for [`SteeringHandler::steer_after_model_call`]: the wider
/// [`InterventionAction`] vocabulary is excluded, so out-of-contract actions cannot be returned.
#[derive(Debug)]
#[non_exhaustive]
pub enum ModelSteeringAction {
    /// Accept the model output unchanged.
    Proceed(Proceed),
    /// Discard the output and retry with the feedback appended.
    Guide(Guide),
}

impl ModelSteeringAction {
    /// Accept the model output unchanged.
    #[must_use]
    pub fn proceed() -> Self {
        Self::Proceed(Proceed::new())
    }

    /// Discard the output and retry with the feedback appended.
    #[must_use]
    pub fn guide(feedback: impl Into<String>) -> Self {
        Self::Guide(Guide::new(feedback))
    }
}

impl From<Proceed> for ModelSteeringAction {
    fn from(action: Proceed) -> Self {
        Self::Proceed(action)
    }
}

impl From<Guide> for ModelSteeringAction {
    fn from(action: Guide) -> Self {
        Self::Guide(action)
    }
}

impl<'a> From<ModelSteeringAction> for InterventionAction<AfterModelCallEvent<'a>> {
    fn from(action: ModelSteeringAction) -> Self {
        match action {
            ModelSteeringAction::Proceed(proceed) => Self::Proceed(proceed),
            ModelSteeringAction::Guide(guide) => Self::Guide(guide),
        }
    }
}

/// A policy that steers the model at narrowed moments with context from
/// [`SteeringContextProvider`]s.
///
/// Implementors override [`steer_before_tool_call`](Self::steer_before_tool_call) and/or
/// [`steer_after_model_call`](Self::steer_after_model_call); the narrowed return types reject
/// out-of-contract actions at compile time. A [`SteeringHandler`] is an [`InterventionHandler`] via
/// a blanket impl, so pass it to the builder's `interventions(..)` like any handler.
///
/// # Example
///
/// ```
/// use strands::async_trait;
/// use strands::hooks::BeforeToolCallEvent;
/// use strands::vended_interventions::steering::handlers::{SteeringHandler, ToolSteeringAction};
///
/// struct GuardShell;
///
/// #[async_trait]
/// impl SteeringHandler for GuardShell {
///     fn name(&self) -> &str {
///         "guard-shell"
///     }
///
///     async fn steer_before_tool_call(
///         &self,
///         event: &mut BeforeToolCallEvent,
///     ) -> Result<ToolSteeringAction, strands::error::BoxError> {
///         if event.tool_use().name == "shell" {
///             return Ok(ToolSteeringAction::guide("shell needs a safer alternative"));
///         }
///         Ok(ToolSteeringAction::proceed())
///     }
/// }
/// ```
#[async_trait]
pub trait SteeringHandler: Send + Sync + 'static {
    /// The handler's name, unique among an agent's handlers.
    fn name(&self) -> &str;

    /// What to do when this handler fails. Defaults to [`OnError::Throw`].
    fn on_error(&self) -> OnError {
        OnError::Throw
    }

    /// The handler's context providers. The blanket [`InterventionHandler`] impl forwards
    /// `init_agent` to each provider's
    /// [`observe_agent`](SteeringContextProvider::observe_agent). Defaults to none.
    fn context_providers(&self) -> &[Arc<dyn SteeringContextProvider>] {
        &[]
    }

    /// Collects a snapshot from each registered [`context_providers`](Self::context_providers).
    /// Subclasses and tests may call it to inspect the accumulated provider state.
    fn steering_context(&self) -> Vec<SteeringContextData> {
        self.context_providers()
            .iter()
            .map(|provider| provider.context())
            .collect()
    }

    /// Evaluates a tool call before it runs; returns a narrowed steering action.
    ///
    /// # Errors
    ///
    /// Any error is resolved by [`on_error`](Self::on_error).
    async fn steer_before_tool_call(
        &self,
        _event: &mut BeforeToolCallEvent,
    ) -> std::result::Result<ToolSteeringAction, BoxError> {
        Ok(ToolSteeringAction::proceed())
    }

    /// Evaluates a model response; returns a narrowed steering action.
    ///
    /// # Errors
    ///
    /// Any error is resolved by [`on_error`](Self::on_error).
    async fn steer_after_model_call<'a>(
        &self,
        _event: &mut AfterModelCallEvent<'a>,
    ) -> std::result::Result<ModelSteeringAction, BoxError> {
        Ok(ModelSteeringAction::proceed())
    }
}

#[async_trait]
impl<S: SteeringHandler> InterventionHandler for S {
    fn name(&self) -> &str {
        <S as SteeringHandler>::name(self)
    }

    fn on_error(&self) -> OnError {
        <S as SteeringHandler>::on_error(self)
    }

    async fn init_agent(&self, agent: &mut LocalAgent) -> Result<()> {
        for provider in self.context_providers() {
            provider.observe_agent(agent).await?;
        }
        Ok(())
    }

    async fn before_tool_call(&self, event: &mut BeforeToolCallEvent) -> InterventionResult<BeforeToolCallEvent> {
        self.steer_before_tool_call(event).await.map(Into::into)
    }

    async fn after_model_call<'a>(
        &self,
        event: &mut AfterModelCallEvent<'a>,
    ) -> InterventionResult<AfterModelCallEvent<'a>> {
        self.steer_after_model_call(event).await.map(Into::into)
    }
}
