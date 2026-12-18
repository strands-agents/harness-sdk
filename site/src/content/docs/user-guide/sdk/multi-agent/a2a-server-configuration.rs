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
                .skills(vec![AgentSkill {
                    id: "math".to_owned(),
                    name: "Math".to_owned(),
                    description: "Performs calculations".to_owned(),
                    tags: vec!["math".to_owned()],
                    examples: None,
                    input_modes: None,
                    output_modes: None,
                    security_requirements: None,
                }])
                .build(),
        )
    }
    // --8<-- [end:server_config]
}

pub mod serve {
    // --8<-- [start:serve]
    use strands::Agent;
    use strands::a2a::{A2AServer, A2AServerConfig};

    #[tokio::main]
    pub async fn main() -> strands::Result<()> {
        let server = A2AServer::new(
            A2AServerConfig::builder()
                .name("My Agent")
                .description("A customizable agent")
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt("You are a customizable agent.")
                        .printer(false)
                        .build()
                })
                .build(),
        )?;

        // Clones share the executor, the task store and the card
        let listener = tokio::net::TcpListener::bind("127.0.0.1:9000").await?;
        let serving = tokio::spawn({
            let server = server.clone();
            async move { server.serve(listener).await }
        });
        println!("Serving {} on http://127.0.0.1:9000/", server.agent_card().name);

        // Stop on Ctrl+C
        tokio::signal::ctrl_c().await?;
        serving.abort();
        Ok(())
    }
    // --8<-- [end:serve]
}

pub mod path_mounting {
    // --8<-- [start:path_mounting]
    use strands::Agent;
    use strands::a2a::{A2AServer, A2AServerConfig};

    pub async fn calculator() -> strands::Result<()> {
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
        // The load balancer strips /calculator, so the server listens at the root
        let listener = tokio::net::TcpListener::bind("127.0.0.1:9000").await?;
        server.serve(listener).await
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
