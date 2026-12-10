#![allow(dead_code)]

async fn harness_fetch() -> strands::Result<()> {
    // --8<-- [start:harness_fetch]
    use strands_harness::{BuiltinToolsConfig, HarnessAgentOptions, WebFetchConfig, create_harness};

    let web_fetch = WebFetchConfig::builder()
        .model("bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0")
        .build();
    let tools = BuiltinToolsConfig::builder().web_fetch(web_fetch).build();
    let _agent = create_harness(HarnessAgentOptions::builder().builtin_tools(tools).build()).await?;
    // --8<-- [end:harness_fetch]
    Ok(())
}

fn sdk_fetch() -> strands::Result<()> {
    // --8<-- [start:sdk_fetch]
    use std::sync::Arc;

    use strands::Agent;
    use strands::models::Model;
    use strands::models::bedrock::BedrockModel;
    use strands::vended_tools::web_fetch::{MakeWebFetchOptions, make_web_fetch};

    let analyst = Arc::new(
        BedrockModel::builder()
            .model_id("global.anthropic.claude-haiku-4-5-20251001-v1:0")
            .build(),
    ) as Arc<dyn Model>;
    let fetch = make_web_fetch(MakeWebFetchOptions::builder().model(analyst).build())?;
    let _agent = Agent::builder().tools([fetch]).build()?;
    // --8<-- [end:sdk_fetch]
    Ok(())
}

fn main() {}
