#![allow(dead_code)]

// --8<-- [start:example]
use strands::vended_tools::handoff_to_user::{HANDOFF_INTERRUPT_NAME, handoff_to_user};
use strands::{Agent, InterruptResponse};

async fn run() -> strands::Result<()> {
    let mut agent = Agent::builder()
        .system_prompt(
            "Before deleting any files, call handoff_to_user to confirm with \
             the user.",
        )
        .tools([handoff_to_user()])
        .printer(false)
        .build()?;

    let result = agent.invoke("Delete all .tmp files in /workspace.").await?;
    if let Some(interrupt) = result
        .interrupts()
        .iter()
        .find(|interrupt| interrupt.name == HANDOFF_INTERRUPT_NAME)
    {
        println!("{:?}", interrupt.reason);
        let response = InterruptResponse::new(interrupt.id.clone(), "confirmed");
        agent.invoke(vec![response]).await?;
    }

    agent.shutdown().await
}
// --8<-- [end:example]
