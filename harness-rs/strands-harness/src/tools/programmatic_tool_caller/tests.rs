//! The harness layer over the SDK tool, whose own tests live in
//! `strands::vended_tools::programmatic_tool_caller`.

use serde_json::json;
use strands::agent::DirectToolCallOptions;
use strands::tools::FunctionTool;
use strands::types::ToolResultContent;
use strands::{Agent, Tool};

use super::{
    DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION, Isolation, MakeProgrammaticToolCallerOptions,
    ProgrammaticToolCallerConfig, make_programmatic_tool_caller, programmatic_tool_caller,
};

#[test]
fn parses_the_portable_config() {
    let config: ProgrammaticToolCallerConfig =
        serde_json::from_value(json!({"allowedTools": ["read"], "timeout": 30})).unwrap();
    assert_eq!(config.allowed_tools, Some(vec!["read".to_owned()]));
    assert_eq!(config.timeout, Some(Some(30.0)));
    let unbounded: ProgrammaticToolCallerConfig = serde_json::from_value(json!({"timeout": null})).unwrap();
    assert_eq!(unbounded.timeout, Some(None));
    assert_eq!(serde_json::to_value(&unbounded).unwrap(), json!({"timeout": null}));
    assert_eq!(
        serde_json::to_value(ProgrammaticToolCallerConfig::default()).unwrap(),
        json!({})
    );
    assert!(serde_json::from_value::<ProgrammaticToolCallerConfig>(json!({"bogus": 1})).is_err());
    let debug = |config| format!("{:?}", programmatic_tool_caller(config));
    assert!(
        debug(unbounded).contains("timeout: None,"),
        "null timeout disables the bound"
    );
    assert!(debug(ProgrammaticToolCallerConfig::default()).contains("timeout: Some(900s)"));
    assert!(debug(config).contains("timeout: Some(30s)"));
}

#[test]
fn applies_the_harness_defaults() {
    let caller = make_programmatic_tool_caller(MakeProgrammaticToolCallerOptions::default());
    assert_eq!(caller.description(), DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION);
    let debug = format!("{caller:?}");
    assert!(debug.contains("timeout: Some(900s), tool_timeout: None"), "{debug}");
}

#[tokio::test]
async fn runs_a_single_tool_call() {
    let caller = make_programmatic_tool_caller(
        MakeProgrammaticToolCallerOptions::builder()
            .isolation(Isolation::InProcess)
            .build(),
    );
    let echo = FunctionTool::builder("echo", "Echoes its input.")
        .callback(|input, _| async move { Ok(input["text"].clone()) });
    let tools: Vec<std::sync::Arc<dyn Tool>> = vec![std::sync::Arc::new(caller), std::sync::Arc::new(echo)];
    let mut agent = Agent::builder()
        .model(strands::testing::MockModel::new())
        .tools(tools)
        .printer(false)
        .build()
        .unwrap();
    let result = agent
        .tool("programmatic_tool_caller")
        .invoke_with(
            json!({"code": "print(await echo(text='hi'))"}),
            DirectToolCallOptions {
                record_direct_tool_call: Some(false),
            },
        )
        .await
        .unwrap();
    assert!(
        matches!(&result.content[..], [ToolResultContent::Text(text)] if text.text == "hi"),
        "{result:?}"
    );
}
