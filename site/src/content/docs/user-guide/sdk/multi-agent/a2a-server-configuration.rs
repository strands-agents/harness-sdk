#![allow(dead_code)]

pub mod server_config {
    // --8<-- [start:server_config]
    use strands::Agent;
    use strands::a2a::types::AgentSkill;
    use strands::a2a::{A2AServer, A2AServerConfig};

    pub fn server() -> strands::Result<A2AServer> {
        A2AServer::new(
            A2AServerConfig::builder()
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt("You are a helpful agent.")
                        .printer(false)
                        .build()
                })
                .name("My Agent")
                .description("A helpful agent")
                // Retain at most 1000 per context agents; evict least recently used
                .max_contexts(1000)
                .version("1.0.0")
                // The URL clients reach, written to the agent card
                .http_url("https://my-agent.example.com/")
                .skills(vec![AgentSkill::new(
                    "math",
                    "Math",
                    "Performs calculations",
                    ["math"],
                )])
                .build(),
        )
    }
    // --8<-- [end:server_config]
}

pub mod axum_router {
    // --8<-- [start:axum_router]
    use std::convert::Infallible;

    use axum::body::{Body, Bytes};
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::http::header::CONTENT_TYPE;
    use axum::response::{IntoResponse, Response};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use futures::StreamExt;
    use strands::Agent;
    use strands::a2a::{
        A2AServer, A2AServerConfig, AGENT_CARD_PATH, JsonRpcResponse, SSE_CONTENT_TYPE,
        format_sse_event,
    };

    async fn agent_card(State(server): State<A2AServer>) -> Response {
        Json(server.agent_card().clone()).into_response()
    }

    async fn json_rpc(State(server): State<A2AServer>, body: Bytes) -> Response {
        match server.handle_json_rpc(&body).await {
            JsonRpcResponse::Json(response) => Json(response).into_response(),
            JsonRpcResponse::Stream(responses) => {
                let frames = responses
                    .map(|response| Ok::<_, Infallible>(format_sse_event(&response)));
                ([(CONTENT_TYPE, SSE_CONTENT_TYPE)], Body::from_stream(frames))
                    .into_response()
            }
            _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    }

    /// The A2A routes: the agent card and every JSON-RPC method on one URL.
    pub fn a2a_routes(server: A2AServer) -> Router {
        Router::new()
            .route(AGENT_CARD_PATH, get(agent_card))
            .route("/", post(json_rpc))
            .with_state(server)
    }

    #[tokio::main]
    pub async fn main() -> strands::Result<()> {
        let server = A2AServer::new(
            A2AServerConfig::builder()
                .name("My Agent")
                .description("A customizable agent")
                .http_url("http://127.0.0.1:9000/")
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt("You are a customizable agent.")
                        .printer(false)
                        .build()
                })
                .build(),
        )?;

        // Your own routes and middleware sit beside the A2A routes
        let app = a2a_routes(server).route("/health", get(|| async { "ok" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:9000").await?;
        axum::serve(listener, app).await?;
        Ok(())
    }
    // --8<-- [end:axum_router]

    // --8<-- [start:path_mounting]
    pub fn calculator_app() -> strands::Result<Router> {
        let server = A2AServer::new(
            A2AServerConfig::builder()
                .name("Calculator Agent")
                // The agent will be reachable at http://my-alb.amazonaws.com/calculator/
                .http_url("http://my-alb.amazonaws.com/calculator/")
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt("A calculator agent.")
                        .printer(false)
                        .build()
                })
                .build(),
        )?;
        // Serve the agent card and the JSON-RPC handler under the public path. A load
        // balancer that strips the prefix needs `a2a_routes(server)` at the root instead.
        Ok(Router::new()
            .route("/calculator/.well-known/agent-card.json", get(agent_card))
            .route("/calculator/", post(json_rpc))
            .with_state(server))
    }
    // --8<-- [end:path_mounting]
}

pub mod task_store {
    // --8<-- [start:task_store]
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use strands::a2a::types::Task;
    use strands::a2a::{A2AServer, A2AServerConfig, TaskStore};
    use strands::{Agent, async_trait};

    /// Keeps tasks in a map; replace it with your database.
    #[derive(Default)]
    struct CustomTaskStore {
        tasks: Mutex<HashMap<String, Task>>,
    }

    fn poisoned() -> strands::Error {
        strands::Error::other("the task store lock is poisoned")
    }

    #[async_trait]
    impl TaskStore for CustomTaskStore {
        async fn save(&self, task: &Task) -> strands::Result<()> {
            let mut tasks = self.tasks.lock().map_err(|_| poisoned())?;
            tasks.insert(task.id.clone(), task.clone());
            Ok(())
        }

        async fn load(&self, task_id: &str) -> strands::Result<Option<Task>> {
            let tasks = self.tasks.lock().map_err(|_| poisoned())?;
            Ok(tasks.get(task_id).cloned())
        }
    }

    pub fn server() -> strands::Result<A2AServer> {
        A2AServer::new(
            A2AServerConfig::builder()
                .name("My Agent")
                .task_store(Arc::new(CustomTaskStore::default()))
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt("You are a helpful agent.")
                        .printer(false)
                        .build()
                })
                .build(),
        )
    }
    // --8<-- [end:task_store]
}
