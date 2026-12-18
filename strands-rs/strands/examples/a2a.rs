//! A Strands agent served over A2A 1.0 on localhost, then called through `A2AAgent`: invoked once
//! and streamed once. `--serve` only serves, until stopped, for other A2A clients; `--send` only
//! sends one message to the agent at `A2A_URL` and prints the reply.
//!
//! ```text
//! cargo run -p strands --features a2a,bedrock --example a2a
//! A2A_PORT=9000 cargo run -p strands --features a2a,bedrock --example a2a -- --serve
//! A2A_URL=http://127.0.0.1:9000/ cargo run -p strands --features a2a --example a2a -- --send
//! ```
//!
//! The agent runs on Amazon Bedrock with the default AWS credential chain; `MODEL_ID` overrides
//! the model and `A2A_PORT` the port (default: any free port).

#![allow(clippy::print_stdout, reason = "an example reports to the terminal")]

use std::io::Write;

use futures::StreamExt;
use strands::Agent;
use strands::a2a::{A2AAgent, A2AEventData, A2AServer, A2AServerConfig, A2AStreamEvent};
use strands::models::bedrock::{BedrockModel, BedrockModelConfig};

const DEFAULT_MODEL_ID: &str = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

fn agent(_context_id: &str) -> strands::Result<Agent> {
    let model_id = std::env::var("MODEL_ID").unwrap_or_else(|_| DEFAULT_MODEL_ID.to_owned());
    Agent::builder()
        .model(BedrockModel::new(BedrockModelConfig {
            model_id: Some(model_id),
            ..BedrockModelConfig::default()
        }))
        .system_prompt("You are a Rust agent served over A2A. Answer in one or two sentences.")
        .printer(false)
        .build()
}

async fn run() -> strands::Result<()> {
    if std::env::args().any(|arg| arg == "--send") {
        let url = std::env::var("A2A_URL").map_err(|_| strands::Error::other("set A2A_URL"))?;
        let remote = A2AAgent::new(url);
        let result = remote.invoke("Hello from a Rust A2A client! Who are you?").await?;
        println!("{} said: {result}", remote.name().unwrap_or("the agent"));
        return Ok(());
    }

    let port: u16 = std::env::var("A2A_PORT")
        .ok()
        .and_then(|port| port.parse().ok())
        .unwrap_or(0);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let url = format!("http://{}/", listener.local_addr()?);
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Rust Strands Agent")
            .description("A Strands agent written in Rust")
            .agent_factory(agent)
            .build(),
    )?;
    println!("A2A server on {url}");
    if std::env::args().any(|arg| arg == "--serve") {
        return server.serve(listener).await;
    }
    let serving = tokio::spawn(async move { server.serve(listener).await });

    let remote = A2AAgent::new(url.as_str());
    let result = remote.invoke("What is the A2A protocol, in one sentence?").await?;
    println!("{} said: {result}", remote.name().unwrap_or("the agent"));

    let mut stream = remote.stream("Count from one to five.");
    while let Some(event) = stream.next().await {
        if let A2AStreamEvent::A2AStreamUpdate(update) = event?
            && let A2AEventData::ArtifactUpdate(update) = update.event
        {
            for text in update.artifact.parts.iter().filter_map(|part| part.as_text()) {
                print!("{text}");
            }
            std::io::stdout().flush().ok();
        }
    }
    println!();
    serving.abort();
    Ok(())
}
