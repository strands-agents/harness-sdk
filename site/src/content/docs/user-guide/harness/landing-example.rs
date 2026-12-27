// --8<-- [start:harness_landing]
use strands_harness::{HarnessAgentOptions, create_harness};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let mut agent = create_harness(HarnessAgentOptions::default()).await?;
    agent.invoke("Summarize what this repository does.").await?;
    agent.shutdown().await
}
// --8<-- [end:harness_landing]
