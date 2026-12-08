#![allow(dead_code)]

// --8<-- [start:example]
use strands::Agent;
use strands::vended_tools::stop::stop;

async fn run() -> strands::Result<()> {
    let mut agent = Agent::builder()
        .system_prompt(
            "Complete the task. Call stop with a short summary when you are \
             done.",
        )
        .tools([stop()])
        .printer(false)
        .build()?;
    agent.invoke("Summarize the changes in ./CHANGELOG.md").await?;
    agent.shutdown().await
}
// --8<-- [end:example]
