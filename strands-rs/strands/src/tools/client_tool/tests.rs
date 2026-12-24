//! Ports `strands-ts/src/tools/__tests__/client-tool.test.ts`.

use schemars::JsonSchema as SchemarsJsonSchema;
use serde::Deserialize;
use serde_json::json;

use super::*;
use crate::Agent;
use crate::interrupt::Interrupt;
use crate::testing::{MockModel, MockTurn};
use crate::types::{ContentBlock, InterruptResponse, StopReason, ToolUseBlock};

#[derive(Deserialize, SchemarsJsonSchema)]
#[allow(dead_code, reason = "only the schema is used")]
struct Forecast {
    city: String,
    #[serde(default = "three")]
    days: f64,
}

fn three() -> f64 {
    3.0
}

fn weather_tool() -> ClientTool {
    ClientTool::new(
        ClientToolConfig::builder()
            .name("get_weather")
            .description("Get weather.")
            .build(),
    )
}

fn create_agent(tool: ClientTool, tool_uses: &[(&str, JsonValue)]) -> Agent {
    let calls = tool_uses
        .iter()
        .map(|(id, input)| ContentBlock::ToolUse(ToolUseBlock::new("get_weather", *id, input.clone())));
    let model = MockModel::new()
        .with_turn(MockTurn::content(calls.collect::<Vec<_>>()))
        .with_turn("done");
    Agent::builder()
        .model(model)
        .tools([tool])
        .printer(false)
        .build()
        .unwrap()
}

async fn respond(agent: &mut Agent, response: JsonValue) {
    let result = agent.invoke("weather?").await.unwrap();
    let id = result.interrupts()[0].id.clone();
    agent.invoke(vec![InterruptResponse::new(id, response)]).await.unwrap();
}

fn tool_results(agent: &Agent) -> Vec<ToolResultBlock> {
    agent
        .messages()
        .iter()
        .flat_map(|message| &message.content)
        .filter_map(|block| match block {
            ContentBlock::ToolResult(result) => Some(result.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn uses_a_json_schema_as_is() {
    let schema = json!({"type": "object", "properties": {"city": {"type": "string"}}});
    let tool = ClientTool::new(
        ClientToolConfig::builder()
            .name("get_weather")
            .description("Get weather.")
            .input_schema(schema.clone())
            .build(),
    );
    assert_eq!(
        serde_json::to_value(tool.tool_spec()).unwrap(),
        json!({"name": "get_weather", "description": "Get weather.", "inputSchema": schema})
    );
}

#[test]
fn converts_a_zod_schema() {
    let tool = weather_tool().input_schema_for::<Forecast>();
    assert_eq!(tool.tool_spec().input_schema, Some(schema_for::<Forecast>()));
}

#[test]
fn defaults_to_an_empty_object_schema() {
    assert_eq!(
        weather_tool().tool_spec().input_schema,
        Some(json!({"type": "object", "properties": {}, "additionalProperties": false}))
    );
}

#[tokio::test]
async fn interrupts_with_the_tool_use_and_returns_the_response_as_the_tool_result() {
    let mut agent = create_agent(weather_tool(), &[("t1", json!({"city": "Seattle"}))]);

    let result = agent.invoke("weather?").await.unwrap();

    assert_eq!(result.stop_reason(), StopReason::Interrupt);
    let interrupt = &result.interrupts()[0];
    assert_eq!(interrupt.name, CLIENT_TOOL_INTERRUPT_NAME);
    assert_eq!(
        serde_json::to_string(interrupt.reason.as_ref().unwrap()).unwrap(),
        r#"{"toolUseId":"t1","name":"get_weather","input":{"city":"Seattle"}}"#
    );

    let response = InterruptResponse::new(interrupt.id.clone(), json!({"tempF": 61}));
    let resumed = agent.invoke(vec![response]).await.unwrap();

    assert_eq!(resumed.stop_reason(), StopReason::EndTurn);
    assert_eq!(
        tool_results(&agent),
        vec![ToolResultBlock::success(
            "t1",
            vec![ToolResultContent::json(json!({"tempF": 61}))]
        )]
    );
}

#[tokio::test]
async fn wraps_values_as_data() {
    let cases = [
        ("a string", json!("sunny"), ToolResultContent::text("sunny")),
        (
            "data with status and content keys",
            json!({"status": 200, "content": "x"}),
            ToolResultContent::json(json!({"status": 200, "content": "x"})),
        ),
        (
            "a tool result with unknown content",
            json!({"status": "success", "content": [{"id": 1}]}),
            ToolResultContent::json(json!({"status": "success", "content": [{"id": 1}]})),
        ),
        (
            "a tool result with empty content",
            json!({"status": "success", "content": []}),
            ToolResultContent::json(json!({"status": "success", "content": []})),
        ),
    ];
    for (label, response, expected) in cases {
        let mut agent = create_agent(weather_tool(), &[("t1", json!({}))]);

        respond(&mut agent, response).await;

        assert_eq!(
            tool_results(&agent),
            vec![ToolResultBlock::success("t1", vec![expected])],
            "{label}"
        );
    }
}

#[tokio::test]
async fn passes_a_tool_result_response_through_including_error_status() {
    let mut agent = create_agent(weather_tool(), &[("t1", json!({}))]);

    respond(
        &mut agent,
        json!({"status": "error", "content": [{"text": "permission denied"}], "extra": 1}),
    )
    .await;

    assert_eq!(
        tool_results(&agent),
        vec![ToolResultBlock::error(
            "t1",
            vec![ToolResultContent::text("permission denied")]
        )]
    );
}

#[tokio::test]
async fn returns_an_error_without_interrupting_when_validation_fails() {
    for input in [json!({}), json!({"city": 3}), json!({"city": "Oslo", "days": "many"})] {
        let mut agent = create_agent(weather_tool().input_schema_for::<Forecast>(), &[("t1", input.clone())]);

        let result = agent.invoke("weather?").await.unwrap();

        assert_eq!(result.stop_reason(), StopReason::EndTurn, "{input}");
        assert!(result.interrupts().is_empty(), "{input}");
        assert_eq!(tool_results(&agent)[0].status, ToolResultStatus::Error, "{input}");
    }
}

#[tokio::test]
async fn forwards_the_validated_input() {
    let tool = weather_tool().input_schema_for::<Forecast>();
    let mut agent = create_agent(tool, &[("t1", json!({"city": "Oslo"}))]);

    let result = agent.invoke("weather?").await.unwrap();

    assert_eq!(
        result.interrupts()[0].reason,
        Some(json!({"toolUseId": "t1", "name": "get_weather", "input": {"city": "Oslo"}}))
    );
}

#[tokio::test]
async fn interrupts_once_per_parallel_call_and_resumes_with_all_responses() {
    let tool = weather_tool();
    let mut agent = create_agent(
        tool.clone(),
        &[("a", json!({"city": "Oslo"})), ("b", json!({"city": "Rome"}))],
    );

    let result = agent.invoke("weather?").await.unwrap();

    let calls: Vec<&Interrupt> = result.interrupts().iter().filter(|i| tool.is_interrupt(i)).collect();
    let mut ids: Vec<&str> = calls
        .iter()
        .filter_map(|i| i.reason.as_ref()?["toolUseId"].as_str())
        .collect();
    ids.sort_unstable();
    assert_eq!(ids, ["a", "b"]);
    let responses: Vec<InterruptResponse> = calls
        .iter()
        .map(|i| InterruptResponse::new(i.id.clone(), i.reason.as_ref().unwrap()["input"]["city"].clone()))
        .collect();
    let resumed = agent.invoke(responses).await.unwrap();
    assert_eq!(resumed.stop_reason(), StopReason::EndTurn);
    let mut content: Vec<(String, Vec<ToolResultContent>)> = tool_results(&agent)
        .into_iter()
        .map(|result| (result.tool_use_id, result.content))
        .collect();
    content.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        content,
        [
            ("a".to_owned(), vec![ToolResultContent::text("Oslo")]),
            ("b".to_owned(), vec![ToolResultContent::text("Rome")]),
        ]
    );
}

#[tokio::test]
async fn defaults_to_client_tool_interrupt_name_and_can_be_overridden() {
    let tool = ClientTool::new(
        ClientToolConfig::builder()
            .name("get_weather")
            .description("Get weather.")
            .interrupt_name("app:weather")
            .build(),
    );
    let mut agent = create_agent(tool.clone(), &[("t1", json!({}))]);

    let result = agent.invoke("weather?").await.unwrap();

    assert_eq!(weather_tool().interrupt_name(), CLIENT_TOOL_INTERRUPT_NAME);
    assert_eq!(tool.interrupt_name(), "app:weather");
    assert_eq!(result.interrupts()[0].name, "app:weather");
}

#[test]
fn matches_interrupts() {
    let cases = [
        (
            "its own call",
            CLIENT_TOOL_INTERRUPT_NAME,
            json!({"toolUseId": "t1", "name": "get_weather", "input": {}}),
            true,
        ),
        (
            "another client tool",
            CLIENT_TOOL_INTERRUPT_NAME,
            json!({"toolUseId": "t1", "name": "get_location", "input": {}}),
            false,
        ),
        (
            "another interrupt name",
            "approve",
            json!({"toolUseId": "t1", "name": "get_weather", "input": {}}),
            false,
        ),
        (
            "a non-object reason",
            CLIENT_TOOL_INTERRUPT_NAME,
            json!("get_weather"),
            false,
        ),
    ];
    for (label, name, reason, expected) in cases {
        let mut interrupt = Interrupt::new("1", name);
        interrupt.reason = Some(reason);
        assert_eq!(weather_tool().is_interrupt(&interrupt), expected, "{label}");
    }
}
