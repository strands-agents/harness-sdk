//! The harness `shell`.

use serde_json::{Value, json};
use strands::agent::DirectToolCallOptions;
use strands::testing::MockModel;
use strands::types::{ToolResultBlock, ToolResultContent};
use strands::{Agent, Tool};

use super::*;

fn agent_with(tools: Vec<FunctionTool>) -> Agent {
    Agent::builder()
        .model(MockModel::new())
        .tools(tools)
        .printer(false)
        .build()
        .unwrap()
}

async fn call(agent: &mut Agent, name: &str, input: Value) -> ToolResultBlock {
    agent
        .tool(name)
        .invoke_with(
            input,
            DirectToolCallOptions {
                record_direct_tool_call: Some(false),
            },
        )
        .await
        .unwrap()
}

#[test]
fn exposes_only_command_and_timeout_with_no_mode_discriminator() {
    let spec = shell_tool(None).unwrap().tool_spec();
    let schema = spec.input_schema.unwrap();
    let mut keys: Vec<&String> = schema["properties"].as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["command", "timeout"]);
    assert_eq!(schema["required"], json!(["command"]));
    assert!(schema["properties"].get("mode").is_none());
}

#[tokio::test]
async fn runs_a_command_through_the_agent_sandbox() {
    let mut agent = agent_with(vec![shell_tool(None).unwrap()]);
    let result = call(&mut agent, "shell", json!({"command": "echo hello"})).await;
    let output: Value = match result.content.as_slice() {
        [ToolResultContent::Json(json)] => json.json.clone(),
        other => panic!("expected json, got {other:?}"),
    };
    assert!(output["output"].as_str().unwrap().contains("hello"));
}

#[tokio::test]
async fn is_stateless_state_does_not_persist_across_calls() {
    let mut agent = agent_with(vec![shell_tool(None).unwrap()]);
    call(&mut agent, "shell", json!({"command": "export STRANDS_CLI_TEST=42"})).await;
    let result = call(&mut agent, "shell", json!({"command": "echo \"[$STRANDS_CLI_TEST]\""})).await;
    let [ToolResultContent::Json(json)] = result.content.as_slice() else {
        panic!("expected json, got {result:?}");
    };
    assert!(json.json["output"].as_str().unwrap().contains("[]"));
}

#[test]
fn shell_takes_the_configured_description() {
    let shell = shell_tool(Some("Run it.".to_owned())).unwrap();
    assert_eq!(shell.description(), "Run it.");
}
