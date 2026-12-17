//! Steering: policies that guide the agent at narrowed moments with observable context.
//!
//! A [`SteeringHandler`] is an [`InterventionHandler`](crate::interventions::InterventionHandler)
//! whose return types are narrowed to the steering vocabulary ([`ToolSteeringAction`]'s
//! `Proceed | Guide | Confirm` on tool calls, [`ModelSteeringAction`]'s `Proceed | Guide` on
//! model output). Each handler owns zero or more [`SteeringContextProvider`]s that passively
//! observe the agent's lifecycle and surface a snapshot ([`SteeringContextData`]) for the
//! handler to read.
//!
//! # Ready-made components
//!
//! - [`ToolLedgerProvider`]: records each invocation's tool-call history.
//! - [`LLMSteeringHandler`]: runs an inner agent, whose [`PromptBuilder`] (default
//!   [`DefaultPromptBuilder`]) shapes the evaluation prompt, to produce a steering decision.

pub mod handlers;
pub mod providers;

pub use handlers::{
    DefaultPromptBuilder, LLMSteeringHandler, LLMSteeringHandlerConfig, ModelSteeringAction, PromptBuilder,
    SteeringHandler, ToolSteeringAction,
};
pub use providers::{
    LedgerToolCall, LedgerToolCallStatus, SteeringContextData, SteeringContextProvider, ToolLedgerProvider,
    ToolLedgerProviderConfig,
};

#[cfg(test)]
mod tests;
