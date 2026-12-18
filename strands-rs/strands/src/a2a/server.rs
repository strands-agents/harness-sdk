//! [`A2AServer`]: serves a Strands agent over A2A 1.0, its agent card and the JSON-RPC binding,
//! on the a2a-rs request handler.

use std::fmt;
use std::sync::Arc;

use ::a2a_server::agent_card::agent_card_router;
use ::a2a_server::jsonrpc::jsonrpc_router;
use ::a2a_server::task_store::TaskVersion;
use ::a2a_server::tls::axum_server;
use ::a2a_server::{DefaultRequestHandler, InMemoryTaskStore, StaticAgentCard, TaskStore};
use async_trait::async_trait;

use super::executor::{A2AExecutor, A2AExecutorOptions, AgentFactory};
use super::log_experimental_warning;
use super::types::{
    A2AError, AgentCapabilities, AgentCard, AgentInterface, AgentSkill, ListTasksRequest, ListTasksResponse,
    TRANSPORT_PROTOCOL_JSONRPC, Task,
};
use crate::agent::Agent;
use crate::error::{Error, Result};

/// The context id the factory is called with once at construction, to describe the agent.
const AGENT_CARD_CONTEXT_ID: &str = "__agent_card__";

/// Configuration of an [`A2AServer`] (`A2AServerConfig`).
#[derive(bon::Builder)]
pub struct A2AServerConfig {
    /// Builds a dedicated agent per A2A `contextId`. It is also called once at construction with
    /// a placeholder context id to read the card's description, so it should not allocate
    /// expensive resources unconditionally.
    #[builder(setters(name = agent_factory_arc))]
    pub agent_factory: AgentFactory,
    /// Maximum per-context agents to keep; the least recently used is evicted beyond it.
    pub max_contexts: Option<usize>,
    /// The agent's name on the card.
    #[builder(into)]
    pub name: String,
    /// The card's description. Defaults to the agent's description, then empty.
    #[builder(into)]
    pub description: Option<String>,
    /// The public URL of the JSON-RPC interface, written to the card. Defaults to the address
    /// [`A2AServer::serve`] listens on.
    #[builder(into)]
    pub http_url: Option<String>,
    /// The card's version. Defaults to `0.0.1`.
    #[builder(into)]
    pub version: Option<String>,
    /// Skills to advertise.
    pub skills: Option<Vec<AgentSkill>>,
    /// Where tasks are kept. Defaults to an [`InMemoryTaskStore`].
    pub task_store: Option<Arc<dyn TaskStore>>,
}

impl<S: a2_a_server_config_builder::State> A2AServerConfigBuilder<S> {
    /// Sets the agent factory.
    pub fn agent_factory(
        self,
        factory: impl Fn(&str) -> Result<Agent> + Send + Sync + 'static,
    ) -> A2AServerConfigBuilder<a2_a_server_config_builder::SetAgentFactory<S>>
    where
        S::AgentFactory: a2_a_server_config_builder::IsUnset,
    {
        self.agent_factory_arc(Arc::new(factory))
    }
}

impl fmt::Debug for A2AServerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AServerConfig")
            .field("name", &self.name)
            .field("http_url", &self.http_url)
            .finish_non_exhaustive()
    }
}

/// Serves a Strands agent over A2A 1.0 (`A2AServer`): its agent card at
/// `/.well-known/agent-card.json` and every A2A method over JSON-RPC on `/`, through the a2a-rs
/// request handler and an [`A2AExecutor`].
///
/// Clones share the executor, the task store and the card.
///
/// ```no_run
/// use strands::Agent;
/// use strands::a2a::{A2AServer, A2AServerConfig};
///
/// # async fn run() -> strands::Result<()> {
/// let server = A2AServer::new(
///     A2AServerConfig::builder()
///         .name("Greeter")
///         .agent_factory(|_context_id| Agent::builder().printer(false).build())
///         .build(),
/// )?;
/// let listener = tokio::net::TcpListener::bind("127.0.0.1:9000").await?;
/// server.serve(listener).await
/// # }
/// ```
#[derive(Clone)]
pub struct A2AServer {
    inner: Arc<Inner>,
}

struct Inner {
    card: AgentCard,
    handler: Arc<DefaultRequestHandler>,
}

impl A2AServer {
    /// Creates a server and its agent card.
    ///
    /// # Errors
    ///
    /// The factory fails for the card, or the executor rejects the options
    /// ([`A2AExecutor::new`]).
    pub fn new(config: A2AServerConfig) -> Result<Self> {
        log_experimental_warning();
        let agent_description = (config.agent_factory)(AGENT_CARD_CONTEXT_ID)?
            .description()
            .map(str::to_owned);
        let capabilities = AgentCapabilities {
            streaming: Some(true),
            ..AgentCapabilities::default()
        };
        let card = AgentCard {
            name: config.name,
            description: config.description.or(agent_description).unwrap_or_default(),
            version: config.version.unwrap_or_else(|| "0.0.1".to_owned()),
            supported_interfaces: vec![AgentInterface {
                url: config.http_url.unwrap_or_default(),
                protocol_binding: TRANSPORT_PROTOCOL_JSONRPC.to_owned(),
                protocol_version: super::types::VERSION.to_owned(),
                tenant: None,
            }],
            capabilities: capabilities.clone(),
            default_input_modes: vec!["text/plain".to_owned()],
            default_output_modes: vec!["text/plain".to_owned()],
            skills: config.skills.unwrap_or_default(),
            provider: None,
            documentation_url: None,
            icon_url: None,
            security_schemes: None,
            security_requirements: None,
            signatures: None,
        };
        let executor = A2AExecutor::new(A2AExecutorOptions {
            agent_factory: config.agent_factory,
            max_contexts: config.max_contexts,
        })?;
        let handler = match config.task_store {
            Some(store) => DefaultRequestHandler::new(executor, SharedTaskStore(store)),
            None => DefaultRequestHandler::new(executor, InMemoryTaskStore::new()),
        }
        .with_capabilities(capabilities);
        Ok(Self {
            inner: Arc::new(Inner {
                card,
                handler: Arc::new(handler),
            }),
        })
    }

    /// The agent card (`agentCard`). Its interface URL is `http_url`, empty when unset.
    #[must_use]
    pub fn agent_card(&self) -> &AgentCard {
        &self.inner.card
    }

    /// Serves the agent card and the JSON-RPC binding on `listener` until the server fails
    /// (`serve`). Without `http_url`, the card advertises `http://<listener address>/`. Bind to
    /// `127.0.0.1` unless other machines must reach the agent, and put authentication in front
    /// of it when they do.
    ///
    /// # Errors
    ///
    /// The listener cannot be read or the server fails.
    pub async fn serve(&self, listener: tokio::net::TcpListener) -> Result<()> {
        log_experimental_warning();
        let address = listener.local_addr()?;
        let mut card = self.inner.card.clone();
        for interface in &mut card.supported_interfaces {
            if interface.url.is_empty() {
                interface.url = format!("http://{address}/");
            }
        }
        let router =
            jsonrpc_router(self.inner.handler.clone()).merge(agent_card_router(Arc::new(StaticAgentCard::new(card))));
        tracing::info!("a2a server listening on http://{address}");
        axum_server::from_tcp(listener.into_std()?)?
            .serve(router.into_make_service())
            .await
            .map_err(Error::from)
    }
}

impl fmt::Debug for A2AServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AServer")
            .field("name", &self.inner.card.name)
            .finish_non_exhaustive()
    }
}

/// A shared task store, as the a2a-rs request handler takes one by value.
struct SharedTaskStore(Arc<dyn TaskStore>);

#[async_trait]
impl TaskStore for SharedTaskStore {
    async fn create(&self, task: Task) -> std::result::Result<TaskVersion, A2AError> {
        self.0.create(task).await
    }

    async fn update(&self, task: Task) -> std::result::Result<TaskVersion, A2AError> {
        self.0.update(task).await
    }

    async fn get(&self, task_id: &str) -> std::result::Result<Option<Task>, A2AError> {
        self.0.get(task_id).await
    }

    async fn list(&self, request: &ListTasksRequest) -> std::result::Result<ListTasksResponse, A2AError> {
        self.0.list(request).await
    }

    async fn begin_cancel(&self, task_id: &str) -> std::result::Result<Task, A2AError> {
        self.0.begin_cancel(task_id).await
    }
}

/// Ports `strands-ts/src/a2a/__tests__/server.test.ts`.
#[cfg(test)]
mod tests;
