#![allow(dead_code)]

pub mod server_config {
    // --8<-- [start:server_config]
    use strands::Agent;
    use strands::a2a::{A2AServer, A2AServerConfig, A2AServerSkill};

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
                .host("127.0.0.1")
                .port(9000)
                .version("1.0.0")
                // The URL clients reach, written to the agent card
                .http_url("https://my-agent.example.com/")
                .skills(vec![
                    A2AServerSkill::builder()
                        .id("math")
                        .name("Math")
                        .description("Performs calculations")
                        .tags(vec!["math".to_owned()])
                        .build(),
                ])
                .build(),
        )
    }
    // --8<-- [end:server_config]
}

pub mod axum_router {
    // --8<-- [start:axum_router]
    use axum::Router;
    use axum::routing::get;
    use strands::Agent;
    use strands::a2a::{A2AServer, A2AServerConfig};

    #[tokio::main]
    pub async fn main() -> strands::Result<()> {
        let server = A2AServer::new(
            A2AServerConfig::builder()
                .name("My Agent")
                .description("A customizable agent")
                .http_url("http://127.0.0.1:9000")
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt("You are a customizable agent.")
                        .printer(false)
                        .build()
                })
                .build(),
        )?;

        // Your own routes and middleware sit beside the A2A routes
        let app = server.router().route("/health", get(|| async { "ok" }));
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
                // The agent will be reachable at http://my-alb.amazonaws.com/calculator
                .http_url("http://my-alb.amazonaws.com/calculator")
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt("A calculator agent.")
                        .printer(false)
                        .build()
                })
                .build(),
        )?;
        // Serve the agent card and the JSON-RPC handler under the public path. A load
        // balancer that strips the prefix needs `server.router()` at the root instead.
        Ok(Router::new().nest("/calculator", server.router()))
    }
    // --8<-- [end:path_mounting]
}

pub mod task_store {
    // --8<-- [start:task_store]
    use std::sync::Arc;

    use strands::a2a::types::{A2AError, ListTasksRequest, ListTasksResponse, Task};
    use strands::a2a::{A2AServer, A2AServerConfig, InMemoryTaskStore, TaskStore};
    use strands::{Agent, async_trait};

    /// Logs every write and keeps the tasks in memory; replace the inner store with
    /// your database.
    #[derive(Default)]
    struct CustomTaskStore {
        tasks: InMemoryTaskStore,
    }

    #[async_trait]
    impl TaskStore for CustomTaskStore {
        async fn create(&self, task: Task) -> Result<u64, A2AError> {
            println!("create task {}", task.id);
            self.tasks.create(task).await
        }

        async fn update(&self, task: Task) -> Result<u64, A2AError> {
            println!("update task {}", task.id);
            self.tasks.update(task).await
        }

        async fn get(&self, task_id: &str) -> Result<Option<Task>, A2AError> {
            self.tasks.get(task_id).await
        }

        async fn list(&self, request: &ListTasksRequest) -> Result<ListTasksResponse, A2AError> {
            self.tasks.list(request).await
        }

        async fn begin_cancel(&self, task_id: &str) -> Result<Task, A2AError> {
            self.tasks.begin_cancel(task_id).await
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
