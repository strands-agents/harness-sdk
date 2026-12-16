//! Steering: policies that guide the agent at narrowed moments with observable context.
//!
//! A [`SteeringHandler`](handlers::SteeringHandler) is an
//! [`InterventionHandler`](crate::interventions::InterventionHandler) whose return types are
//! narrowed to the steering vocabulary (`Proceed | Guide | Confirm` on tool calls, `Proceed |
//! Guide` on model output). Each handler owns zero or more
//! [`SteeringContextProvider`](providers::SteeringContextProvider)s that passively observe the
//! agent's lifecycle and surface a snapshot for the handler to read.

pub mod handlers;
pub mod providers;

#[cfg(test)]
mod tests;
