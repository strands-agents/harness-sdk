//! [`A2AServer`]: serves a Strands agent over A2A 1.0, its agent card and the JSON-RPC binding,
//! on the a2a-rs request handler, standalone ([`A2AServer::serve`]) or mounted in your own axum
//! app ([`A2AServer::router`]).

use std::fmt;
use std::sync::Arc;

use ::a2a_server::agent_card::agent_card_router;
use ::a2a_server::jsonrpc::jsonrpc_router;
use ::a2a_server::task_store::TaskVersion;
use ::a2a_server::{DefaultRequestHandler, InMemoryTaskStore, StaticAgentCard, TaskStore};
use async_trait::async_trait;

use super::executor::{A2AExecutor, A2AExecutorOptions, AgentFactory};
use super::log_experimental_warning;
use super::types::{
    A2AError, AgentCapabilities, AgentCard, AgentInterface, AgentSkill, ListTasksRequest, ListTasksResponse,
    SecurityRequirement, TRANSPORT_PROTOCOL_JSONRPC, Task,
};
use crate::agent::Agent;
use crate::error::{Error, Result};

/// The context id the factory is called with once at construction, to describe the agent.
const AGENT_CARD_CONTEXT_ID: &str = "__agent_card__";

/// The host [`A2AServer::serve`] binds by default.
const DEFAULT_HOST: &str = "127.0.0.1";

/// The port [`A2AServer::serve`] binds by default.
const DEFAULT_PORT: u16 = 9000;

/// A skill to advertise on the agent card (`A2AServerSkill`): only `id`, `name` and
/// `description` are required. Build one with the builder, or as a struct literal ending in
/// `..Default::default()`.
///
/// ```
/// use strands::a2a::A2AServerSkill;
///
/// let skill = A2AServerSkill::builder()
///     .id("math")
///     .name("Math")
///     .description("Performs calculations")
///     .tags(["math"])
///     .build();
/// assert_eq!(skill.tags, ["math"]);
///
/// let dice = A2AServerSkill {
///     id: "dice".into(),
///     name: "Dice".into(),
///     description: "Rolls dice".into(),
///     ..Default::default()
/// };
/// assert!(dice.tags.is_empty());
/// ```
#[derive(Debug, Clone, Default, PartialEq, bon::Builder)]
pub struct A2AServerSkill {
    /// Unique identifier of the skill.
    #[builder(into)]
    pub id: String,
    /// Human-readable name.
    #[builder(into)]
    pub name: String,
    /// What the skill does.
    #[builder(into)]
    pub description: String,
    /// Keywords describing the skill. Defaults to none.
    #[builder(default, with = |tags: impl IntoIterator<Item = impl Into<String>>| tags.into_iter().map(Into::into).collect())]
    pub tags: Vec<String>,
    /// Example prompts.
    pub examples: Option<Vec<String>>,
    /// Media types the skill accepts, when they differ from the card's defaults.
    pub input_modes: Option<Vec<String>>,
    /// Media types the skill produces, when they differ from the card's defaults.
    pub output_modes: Option<Vec<String>>,
    /// Security requirements for calling the skill.
    pub security_requirements: Option<Vec<SecurityRequirement>>,
}

impl From<A2AServerSkill> for AgentSkill {
    fn from(skill: A2AServerSkill) -> Self {
        Self {
            id: skill.id,
            name: skill.name,
            description: skill.description,
            tags: skill.tags,
            examples: skill.examples,
            input_modes: skill.input_modes,
            output_modes: skill.output_modes,
            security_requirements: skill.security_requirements,
        }
    }
}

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
    /// The host [`A2AServer::serve`] binds. Defaults to `127.0.0.1`.
    #[builder(into)]
    pub host: Option<String>,
    /// The port [`A2AServer::serve`] binds; 0 picks a free one. Defaults to 9000.
    pub port: Option<u16>,
    /// The public URL of the JSON-RPC interface, written to the card. Defaults to
    /// `http://<host>:<port>`, the address [`A2AServer::serve`] listens on.
    #[builder(into)]
    pub http_url: Option<String>,
    /// The card's version. Defaults to `0.0.1`.
    #[builder(into)]
    pub version: Option<String>,
    /// Skills to advertise. Defaults to none.
    pub skills: Option<Vec<A2AServerSkill>>,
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
/// [`serve`](Self::serve) runs it standalone on `host:port`; [`router`](Self::router) returns
/// the routes to mount in your own axum app. Clones share the executor, the task store and the
/// card.
///
/// ```no_run
/// use strands::Agent;
/// use strands::a2a::{A2AServer, A2AServerConfig};
///
/// # async fn run() -> strands::Result<()> {
/// let server = A2AServer::new(
///     A2AServerConfig::builder()
///         .name("Greeter")
///         .port(9000)
///         .agent_factory(|_context_id| Agent::builder().printer(false).build())
///         .build(),
/// )?;
/// server.serve().await
/// # }
/// ```
#[derive(Clone)]
pub struct A2AServer {
    inner: Arc<Inner>,
}

struct Inner {
    card: AgentCard,
    handler: Arc<DefaultRequestHandler>,
    host: String,
    port: u16,
    /// Whether `http_url` was set, so [`A2AServer::serve`] keeps it.
    fixed_url: bool,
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
        let host = config.host.unwrap_or_else(|| DEFAULT_HOST.to_owned());
        let port = config.port.unwrap_or(DEFAULT_PORT);
        let fixed_url = config.http_url.is_some();
        let card = AgentCard {
            name: config.name,
            description: config.description.or(agent_description).unwrap_or_default(),
            version: config.version.unwrap_or_else(|| "0.0.1".to_owned()),
            supported_interfaces: vec![AgentInterface {
                url: config.http_url.unwrap_or_else(|| format!("http://{host}:{port}")),
                protocol_binding: TRANSPORT_PROTOCOL_JSONRPC.to_owned(),
                protocol_version: super::types::VERSION.to_owned(),
                tenant: None,
            }],
            capabilities: capabilities.clone(),
            default_input_modes: vec!["text/plain".to_owned()],
            default_output_modes: vec!["text/plain".to_owned()],
            skills: config.skills.into_iter().flatten().map(AgentSkill::from).collect(),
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
                host,
                port,
                fixed_url,
            }),
        })
    }

    /// The agent card (`agentCard`).
    #[must_use]
    pub fn agent_card(&self) -> &AgentCard {
        &self.inner.card
    }

    /// The A2A routes, to mount in your own axum app (`createMiddleware`): `GET
    /// /.well-known/agent-card.json` serves the card and `POST /` takes every JSON-RPC method.
    /// Nest it under a path with [`Router::nest`](axum::Router::nest) and set `http_url` to the
    /// public URL of that path, without a trailing `/` (axum's nested `/` route answers `/path`).
    /// Name and serve the router through the [`strands::a2a::axum`](mod@super::axum) re-export,
    /// so the axum version is the one this crate was built with.
    ///
    /// ```no_run
    /// use strands::Agent;
    /// use strands::a2a::axum::{self, Router};
    /// use strands::a2a::{A2AServer, A2AServerConfig};
    ///
    /// # async fn run() -> strands::Result<()> {
    /// let server = A2AServer::new(
    ///     A2AServerConfig::builder()
    ///         .name("Greeter")
    ///         .http_url("http://127.0.0.1:9000/greeter")
    ///         .agent_factory(|_context_id| Agent::builder().printer(false).build())
    ///         .build(),
    /// )?;
    /// let a2a: Router = server.router();
    /// let app = Router::new()
    ///     .route("/health", axum::routing::get(|| async { "ok" }))
    ///     .nest("/greeter", a2a);
    /// let listener = tokio::net::TcpListener::bind("127.0.0.1:9000").await?;
    /// axum::serve(listener, app).await?;
    /// # Ok(())
    /// # }
    /// ```
    pub fn router(&self) -> axum::Router {
        log_experimental_warning();
        self.router_with(self.inner.card.clone())
    }

    fn router_with(&self, card: AgentCard) -> axum::Router {
        jsonrpc_router(self.inner.handler.clone()).merge(agent_card_router(Arc::new(StaticAgentCard::new(card))))
    }

    /// Binds `host:port` and serves [`router`](Self::router) until the server fails (`serve`).
    /// With port 0 and no `http_url`, the card advertises the port the system picked. The host
    /// defaults to `127.0.0.1`: bind another one only when other machines must reach the agent,
    /// and put authentication in front of it when they do.
    ///
    /// # Errors
    ///
    /// The address cannot be bound, or the server fails.
    pub async fn serve(&self) -> Result<()> {
        log_experimental_warning();
        let listener = tokio::net::TcpListener::bind((self.inner.host.as_str(), self.inner.port)).await?;
        let address = listener.local_addr()?;
        let mut card = self.inner.card.clone();
        if !self.inner.fixed_url {
            for interface in &mut card.supported_interfaces {
                interface.url = format!("http://{address}");
            }
        }
        tracing::info!("a2a server listening on http://{address}");
        axum::serve(listener, self.router_with(card)).await.map_err(Error::from)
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
