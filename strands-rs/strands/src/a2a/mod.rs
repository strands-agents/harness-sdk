//! Agent-to-Agent (A2A) protocol support (feature `a2a`): call remote A2A agents and serve a
//! Strands agent to other A2A clients.
//!
//! Speaks A2A 0.3 over JSON-RPC, as the Python (`a2a-sdk` 0.3) and TypeScript (`@a2a-js/sdk`
//! 0.3) Strands SDKs do: the agent card at `/.well-known/agent-card.json`, then `message/send`,
//! `message/stream` (server-sent events), `tasks/get` and `tasks/cancel` on the card's `url`.
//!
//! The A2A protocol is experimental, so breaking changes in it may require breaking changes in
//! this module.
//!
//! - [`A2AAgent`] calls a remote agent like a local one, invoked or streamed.
//! - [`A2AServer`] publishes an agent card and handles every JSON-RPC method on one URL, with any
//!   HTTP server: it has no HTTP server dependency. [`A2AExecutor`] runs the agent, keeping a
//!   conversation per A2A context, and a [`TaskStore`] keeps the tasks.
//! - The [`a2a_client`](crate::vended_tools::a2a_client) tool lets a model call the remote agents
//!   you allow.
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
//!         .http_url("http://127.0.0.1:9001/")
//!         .agent_factory(|_context_id| Agent::builder().build())
//!         .build(),
//! )?;
//! // Serve `GET /.well-known/agent-card.json` with `server.agent_card()` and `POST /` with
//! // `server.handle_json_rpc(body).await`.
//! # let _ = server;
//! # Ok(())
//! # }
//! ```

mod a2a_agent;
mod adapters;
mod client;
mod error;
mod events;
mod executor;
mod server;
mod task_store;
pub mod types;

pub use a2a_agent::{A2AAgent, A2AAgentConfig, A2AAgentConfigBuilder};
pub use adapters::{content_blocks_to_parts, parts_to_content_blocks};
pub use client::DEFAULT_AGENT_CARD_PATH;
pub use error::{
    A2AError, AUTHENTICATED_EXTENDED_CARD_NOT_CONFIGURED, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST,
    METHOD_NOT_FOUND, PARSE_ERROR, PUSH_NOTIFICATION_NOT_SUPPORTED, TASK_NOT_CANCELABLE, TASK_NOT_FOUND,
    UNSUPPORTED_OPERATION,
};
pub use events::{A2AResultEvent, A2AStreamEvent, A2AStreamUpdateEvent};
pub use executor::{
    A2AExecutor, A2AExecutorOptions, A2AExecutorOptionsBuilder, AgentFactory, DEFAULT_MAX_CONTEXTS, ExecutionEventBus,
    RequestContext,
};
pub use server::{
    A2AServer, A2AServerConfig, A2AServerConfigBuilder, AGENT_CARD_PATH, JsonRpcResponse, PROTOCOL_VERSION,
    SSE_CONTENT_TYPE, format_sse_event,
};
pub use task_store::{InMemoryTaskStore, TaskStore};
pub use types::A2AEventData;

/// Logs once that the A2A protocol is experimental.
fn log_experimental_warning() {
    crate::logging::warn_once(
        "protocol=<a2a> | experimental, breaking changes in the underlying sdk may require breaking changes in this module",
    );
}
