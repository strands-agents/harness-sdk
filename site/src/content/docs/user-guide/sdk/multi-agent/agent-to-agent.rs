#![allow(dead_code)]

pub mod basic_usage {
    // --8<-- [start:basic_usage]
    use strands::a2a::A2AAgent;

    pub async fn run() -> strands::Result<()> {
        // Point an A2AAgent at a remote A2A server
        let a2a_agent = A2AAgent::new("http://127.0.0.1:9000");

        // Invoke it just like a regular Agent
        let result = a2a_agent.invoke("Show me 10 ^ 6").await?;
        println!("{result}");
        Ok(())
    }
    // --8<-- [end:basic_usage]
}

pub mod streaming {
    // --8<-- [start:streaming]
    use futures::StreamExt;
    use strands::a2a::{A2AAgent, A2AEventData, A2AStreamEvent};

    pub async fn run() -> strands::Result<()> {
        let a2a_agent = A2AAgent::new("http://127.0.0.1:9000");

        let mut stream = a2a_agent.stream("Explain quantum computing");
        while let Some(event) = stream.next().await {
            match event? {
                // One update for each A2A protocol event
                A2AStreamEvent::A2AStreamUpdate(update) => {
                    if let A2AEventData::ArtifactUpdate(chunk) = &update.event {
                        for part in &chunk.artifact.parts {
                            print!("{}", part.as_text().unwrap_or_default());
                        }
                    }
                }
                // The final result comes last
                A2AStreamEvent::A2AResult(done) => {
                    println!("\nstop reason: {:?}", done.result.stop_reason());
                }
                _ => {}
            }
        }
        Ok(())
    }
    // --8<-- [end:streaming]
}

pub mod agent_card {
    // --8<-- [start:agent_card]
    use strands::a2a::A2AAgent;

    pub async fn run() -> strands::Result<()> {
        let a2a_agent = A2AAgent::new("http://127.0.0.1:9000");
        let card = a2a_agent.get_agent_card().await?;
        println!("Agent: {}", card.name);
        println!("Description: {}", card.description);
        println!("Skills: {:?}", card.skills);
        Ok(())
    }
    // --8<-- [end:agent_card]
}

pub mod as_tool {
    // --8<-- [start:as_tool]
    use strands::Agent;
    use strands::vended_tools::a2a_client::{make_a2a_client, MakeA2AClientOptions};

    pub fn orchestrator() -> strands::Result<Agent> {
        // The model can reach only the endpoints listed here
        let a2a_client = make_a2a_client(
            MakeA2AClientOptions::builder()
                .allowed_endpoints(["http://127.0.0.1:9000"])
                .build(),
        )?;
        Agent::builder()
            .system_prompt(
                "You are a helpful assistant. For math, send the question to the \
                 calculator agent at http://127.0.0.1:9000 with the a2a_client tool.",
            )
            .tools([a2a_client])
            .printer(false)
            .build()
    }
    // --8<-- [end:as_tool]
}

pub mod basic_server {
    // --8<-- [start:basic_server]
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
            // message/stream answers with server-sent events
            JsonRpcResponse::Stream(responses) => {
                let frames = responses
                    .map(|response| Ok::<_, Infallible>(format_sse_event(&response)));
                ([(CONTENT_TYPE, SSE_CONTENT_TYPE)], Body::from_stream(frames))
                    .into_response()
            }
            _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    }

    #[tokio::main]
    pub async fn main() -> strands::Result<()> {
        // Build a fresh agent for each A2A context so callers stay isolated
        let server = A2AServer::new(
            A2AServerConfig::builder()
                .name("Calculator Agent")
                .description(
                    "A calculator agent that can perform basic arithmetic operations.",
                )
                .http_url("http://127.0.0.1:9000/")
                .agent_factory(|_context_id| {
                    Agent::builder()
                        .system_prompt(
                            "You are a calculator agent that can perform basic \
                             arithmetic.",
                        )
                        .printer(false)
                        .build()
                })
                .build(),
        )?;

        let app = Router::new()
            .route(AGENT_CARD_PATH, get(agent_card))
            .route("/", post(json_rpc))
            .with_state(server);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:9000").await?;
        axum::serve(listener, app).await?;
        Ok(())
    }
    // --8<-- [end:basic_server]
}

pub mod factory_server {
    // --8<-- [start:factory_server]
    use std::sync::Arc;

    use strands::a2a::{A2AServer, A2AServerConfig};
    use strands::storage::LocalFileStorage;
    use strands::{Agent, SessionManager};

    pub fn server() -> strands::Result<A2AServer> {
        // The factory runs once per context id and returns a dedicated agent, so each
        // conversation is isolated. Its session manager persists that conversation's
        // history under the context id.
        let storage = Arc::new(LocalFileStorage::new("./sessions"));
        A2AServer::new(
            A2AServerConfig::builder()
                .name("Calculator Agent")
                .max_contexts(1000)
                .agent_factory(move |context_id| {
                    let session = SessionManager::builder()
                        .session_id(context_id)
                        .storage(storage.clone())
                        .build()?;
                    Agent::builder()
                        .name("Calculator Agent")
                        .description("A calculator agent.")
                        .session_manager(session)
                        .printer(false)
                        .build()
                })
                .build(),
        )
    }
    // --8<-- [end:factory_server]
}
