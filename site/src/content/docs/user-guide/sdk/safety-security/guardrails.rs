#![allow(dead_code)]

fn main() -> strands::Result<()> {
    // --8<-- [start:bedrock_guardrail]
    use strands::Agent;
    use strands::models::bedrock::{
        BedrockGuardrailConfig, BedrockGuardrailRedactionConfig, BedrockGuardrailTrace,
        BedrockModel,
    };

    let guardrail = BedrockGuardrailConfig {
        guardrail_identifier: "your-guardrail-id".into(),
        guardrail_version: "1".into(),
        trace: Some(BedrockGuardrailTrace::Enabled),
        redaction: Some(BedrockGuardrailRedactionConfig {
            input: Some(true),
            input_message: Some("Blocked input".into()),
            output: Some(true),
            output_message: Some("Blocked output".into()),
        }),
        ..Default::default()
    };

    let model = BedrockModel::builder().guardrail_config(guardrail).build();
    let _agent = Agent::builder().model(model).printer(false).build()?;
    // --8<-- [end:bedrock_guardrail]
    Ok(())
}
