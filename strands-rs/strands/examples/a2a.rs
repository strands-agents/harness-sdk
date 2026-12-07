//! A Strands agent served over A2A on localhost, then called through `A2AAgent`: invoked once
//! and streamed once. With `--serve` it keeps serving until stopped, for other A2A clients.
//!
//! ```text
//! cargo run -p strands --features a2a,bedrock --example a2a
//! PORT=9000 cargo run -p strands --features a2a,bedrock --example a2a -- --serve
//! ```
//!
//! The agent runs on Amazon Bedrock with the default AWS credential chain; `MODEL_ID` overrides
//! the model and `PORT` the port (default: any free port).

#![allow(clippy::print_stdout, reason = "an example reports to the terminal")]

#[path = "../tests/support/a2a_server.rs"]
mod a2a_server;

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
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|port| port.parse().ok())
        .unwrap_or(0);
    let (listener, url) = a2a_server::bind(port).await;
    let server = A2AServer::new(
        A2AServerConfig::builder()
            .name("Rust Strands Agent")
            .description("A Strands agent written in Rust")
            .http_url(url.as_str())
            .agent_factory(agent)
            .build(),
    )?;
    let http = a2a_server::spawn(listener, url, server);
    println!("A2A server on {}", http.url);
    if std::env::args().any(|arg| arg == "--serve") {
        std::future::pending::<()>().await;
    }

    let remote = A2AAgent::new(http.url.as_str());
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
    Ok(())
}
