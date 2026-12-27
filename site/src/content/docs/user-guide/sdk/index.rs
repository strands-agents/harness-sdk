#![allow(dead_code)]

// --8<-- [start:basic]
use strands::Agent;

#[tokio::main]
async fn main() -> strands::Result<()> {
    let mut agent = Agent::builder().build()?;

    agent.invoke("Explain the agent loop in one sentence.").await?;
    agent.shutdown().await
}
// --8<-- [end:basic]
