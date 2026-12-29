// --8<-- [start:sdk_landing]
use strands::models::bedrock::BedrockModel;
use strands::{Agent, tool};

#[tool(description = "Convert Celsius to Fahrenheit.")]
async fn to_fahrenheit(celsius: f64) -> f64 {
    celsius * 1.8 + 32.0
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-4-6")
        .build();
    let mut agent = Agent::builder().model(model).tools([ToFahrenheit]).build()?;
    agent.invoke("Convert 20 degrees Celsius using the tool.").await?;
    agent.shutdown().await
}
// --8<-- [end:sdk_landing]
