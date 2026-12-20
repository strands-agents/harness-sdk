use strands_harness::{HarnessAgentOptions, create_harness};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let mut agent = create_harness(
        HarnessAgentOptions::builder()
            .instructions("Research the goal, fetch sources, cite them.")
            .build(),
    )
    .await?;

    agent
        .invoke("Summarize recent advances in solid-state batteries from Wikipedia.")
        .await?;
    agent.shutdown().await
}
