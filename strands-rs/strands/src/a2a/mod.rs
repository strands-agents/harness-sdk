//! Agent-to-Agent (A2A) protocol support (feature `a2a`): call remote A2A agents and serve a
//! Strands agent to other A2A clients.
//!
//! Speaks A2A 1.0 through the official Rust SDK ([a2a-rs](https://github.com/a2aproject/a2a-rs)):
//! the agent card at `/.well-known/agent-card.json`, then `SendMessage`, `SendStreamingMessage`
//! (server-sent events), `GetTask`, `ListTasks`, `CancelTask` and `SubscribeToTask` over
//! JSON-RPC. a2a-rs speaks A2A 1.0 only, so peers that speak only A2A 0.3 cannot connect.
//!
//! The A2A protocol is experimental, so breaking changes in it may require breaking changes in
//! this module.
//!
//! - [`A2AAgent`] calls a remote agent like a local one, invoked or streamed.
//! - [`A2AServer`] publishes an agent card and serves every A2A method, with an
//!   [`A2AExecutor`] that runs the agent and keeps a conversation per A2A context, and a
//!   [`TaskStore`] that keeps the tasks.
//! - The [`a2a_client`](crate::vended_tools::a2a_client) tool lets a model call the remote agents
//!   you allow.
//!
//! [`types`] re-exports the A2A protocol types (`a2a-lf`), so you do not need a dependency on
//! a2a-rs for agent skills, cards or tasks. [`axum`](mod@axum) re-exports the axum crate whose
//! [`Router`](axum::Router) [`A2AServer::router`] returns, so you can name, extend and serve that
//! router without a dependency on axum.
//!
//! ```no_run
//! use strands::Agent;
//! use strands::a2a::{A2AAgent, A2AServer, A2AServerConfig};
//!
//! # async fn run() -> strands::Result<()> {
//! let remote = A2AAgent::new("http://127.0.0.1:9000");
//! println!("{}", remote.invoke("What is 2 + 2?").await?);
//!
//! let server = A2AServer::new(
//!     A2AServerConfig::builder()
//!         .name("Calculator")
//!         .port(9001)
//!         .agent_factory(|_context_id| Agent::builder().build())
//!         .build(),
//! )?;
//! server.serve().await?;
//! # Ok(())
//! # }
//! ```

mod a2a_agent;
mod adapters;
mod events;
mod executor;
mod server;

/// The A2A 1.0 protocol types: agent cards and skills, messages and parts, tasks, events and
/// errors (the `a2a-lf` crate).
pub use ::a2a as types;

/// The axum crate whose [`Router`](axum::Router) [`A2AServer::router`] returns. Use it through
/// this re-export so the versions match; an axum major version bump is a breaking release of
/// `strands`.
pub use ::axum;

pub use ::a2a::A2AError;
/// An A2A event (`A2AEventData`): a message, a task, a status update or an artifact update.
pub use ::a2a::StreamResponse as A2AEventData;
pub use ::a2a_server::{InMemoryTaskStore, TaskStore};
pub use a2a_agent::{A2AAgent, A2AAgentConfig, A2AAgentConfigBuilder};
pub use events::{A2AResultEvent, A2AStreamEvent, A2AStreamUpdateEvent};
pub use executor::{
    A2AExecutor, A2AExecutorOptions, A2AExecutorOptionsBuilder, AgentFactory, DEFAULT_MAX_CONTEXTS, RequestContext,
};
pub use server::{A2AServer, A2AServerConfig, A2AServerConfigBuilder, A2AServerSkill, A2AServerSkillBuilder};

/// Logs once that the A2A protocol is experimental.
fn log_experimental_warning() {
    crate::logging::warn_once(
        "protocol=<a2a> | experimental, breaking changes in the underlying sdk may require breaking changes in this module",
    );
}

/// The text parts joined by newlines.
pub(crate) fn text_from_parts(parts: &[types::Part]) -> String {
    parts
        .iter()
        .filter_map(types::Part::as_text)
        .collect::<Vec<_>>()
        .join("\n")
}

/// Ports the `textFromParts` cases of `strands-ts/src/a2a/__tests__/adapters.test.ts`.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn joins_the_text_parts_and_ignores_every_other_part() {
        let parts = [
            types::Part::text("one"),
            types::Part::data(json!({"a": 1})),
            types::Part::url("https://example.com/x"),
            types::Part::text("two"),
        ];
        assert_eq!(text_from_parts(&parts), "one\ntwo");
    }

    #[test]
    fn returns_an_empty_string_when_no_part_has_text() {
        assert_eq!(text_from_parts(&[types::Part::data(json!({"a": 1}))]), "");
    }
}
