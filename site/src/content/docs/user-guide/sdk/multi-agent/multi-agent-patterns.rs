#![allow(dead_code)]

async fn agents_as_tools_hub() -> strands::Result<()> {
    // --8<-- [start:agents_as_tools_hub]
    let weather = strands::Agent::builder()
        .name("weather_agent")
        .description("Answers questions about the weather.")
        .system_prompt("You are a weather specialist.")
        .printer(false)
        .build()?;

    let mut orchestrator = strands::Agent::builder()
        .system_prompt(
            "Route weather questions to weather_agent; \
             answer the rest yourself.",
        )
        .tools([weather])
        .build()?;

    orchestrator
        .invoke("What should I pack for Seattle this weekend?")
        .await?;
    orchestrator.shutdown().await
    // --8<-- [end:agents_as_tools_hub]
}
