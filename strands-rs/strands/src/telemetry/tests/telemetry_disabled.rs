//! Ports `telemetry/__tests__/telemetry-disabled.test.node.ts`: the disable env vars, read when
//! the tracer and meter are built, through an injected lookup.

use std::collections::BTreeMap;
use std::sync::Arc;

use opentelemetry::metrics::MeterProvider;

use opentelemetry_sdk::metrics::{InMemoryMetricExporter, PeriodicReader, SdkMeterProvider};
use opentelemetry_sdk::trace::SpanData;
use serde_json::json;
use tracing::Instrument;

use crate::telemetry::AgentTrace;
use crate::telemetry::test_support::capture_spans;
use crate::telemetry::utils::{TracerSettings, agent_meter_from};
use crate::telemetry::{Meter, Tracer};
use crate::test_support::MockTool;
use crate::testing::{MockModel, MockTurn};
use crate::types::{ToolResultBlock, ToolUseBlock};
use crate::{Agent, AgentResult, ToolSource};

fn lookup(env: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
    let env: BTreeMap<String, String> = env
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect();
    move |key| env.get(key).cloned()
}

fn agent_with_env(model: MockModel, tools: Vec<ToolSource>, env: &[(&str, &str)]) -> Agent {
    let mut agent = Agent::builder()
        .model(model)
        .tools(tools)
        .printer(false)
        .build()
        .unwrap();
    let settings = TracerSettings::from_lookup(&lookup(env));
    agent
        .local_mut()
        .set_tracer(Tracer::with_settings(settings, BTreeMap::new(), BTreeMap::new()));
    agent
}

#[tokio::test]
async fn exports_strands_spans_to_the_host_owned_provider_when_no_disable_var_is_set() {
    let capture = capture_spans();
    let mut agent = agent_with_env(MockModel::new().with_turn("done"), vec![], &[]);
    agent.invoke("go").await.unwrap();
    assert!(capture.spans().iter().any(|span| span.name.starts_with("invoke_agent")));
}

/// Runs a host span around an agent whose `hostWork` tool records a host span of its own.
async fn run_host_request(env: &[(&str, &str)]) -> (Vec<SpanData>, AgentResult) {
    let capture = capture_spans();
    let host_work = MockTool::new("hostWork").with_result(|context| {
        drop(tracing::info_span!("host.inner"));
        ToolResultBlock::success(context.tool_use().tool_use_id.clone(), vec![]).into()
    });
    let model = MockModel::new()
        .with_turn(MockTurn::content([ToolUseBlock::new("hostWork", "tool-1", json!({}))]))
        .with_turn("finished");
    let mut agent = agent_with_env(model, vec![host_work.into()], env);
    let outer_span = tracing::info_span!("host.request");
    let result = agent.invoke("go").instrument(outer_span.clone()).await.unwrap();
    drop(outer_span);
    (capture.spans(), result)
}

fn trace_shape(trace: &AgentTrace) -> serde_json::Value {
    let children: Vec<_> = trace.children.iter().map(trace_shape).collect();
    json!({"name": trace.name, "children": children})
}

fn local_record(result: &AgentResult) -> serde_json::Value {
    let metrics = result.metrics().unwrap();
    let tools: Vec<_> = metrics
        .tool_metrics
        .iter()
        .map(|(name, tool)| json!([name, tool.call_count, tool.success_count]))
        .collect();
    let traces: Vec<_> = result.traces().unwrap().iter().map(trace_shape).collect();
    json!({"cycles": metrics.cycle_count, "tools": tools, "traces": traces})
}

#[tokio::test]
async fn keeps_host_spans_parented_and_exports_no_strands_spans_when_set() {
    let (_, enabled) = run_host_request(&[]).await;
    for disable_var in ["OTEL_SDK_DISABLED", "STRANDS_OTEL_DISABLED"] {
        let (mut spans, result) = run_host_request(&[(disable_var, "true")]).await;
        spans.sort_by(|a, b| a.name.cmp(&b.name));
        let names: Vec<&str> = spans.iter().map(|span| span.name.as_ref()).collect();
        assert_eq!(names, ["host.inner", "host.request"], "{disable_var}");
        let (inner, outer) = (&spans[0], &spans[1]);
        assert_eq!(
            inner.span_context.trace_id(),
            outer.span_context.trace_id(),
            "{disable_var}"
        );
        assert_eq!(inner.parent_span_id, outer.span_context.span_id(), "{disable_var}");
        assert_eq!(local_record(&result), local_record(&enabled), "{disable_var}");
    }
}

/// The instrumentation scopes `provider` exports after a meter built from `env` records an
/// invocation.
fn exported_scopes(env: &[(&str, &str)]) -> Vec<String> {
    let exporter = InMemoryMetricExporter::default();
    let provider = SdkMeterProvider::builder()
        .with_reader(PeriodicReader::builder(exporter.clone()).build())
        .build();
    let disabled = env.iter().any(|(key, _)| key.ends_with("_DISABLED"));
    let global = || -> Arc<dyn MeterProvider + Send + Sync> {
        assert!(!disabled, "consulted the meter provider while disabled");
        Arc::new(provider.clone())
    };
    let mut meter = Meter::with_otel_meter(&agent_meter_from(&lookup(env), global));
    meter.start_new_invocation();
    provider.force_flush().unwrap();
    exporter
        .get_finished_metrics()
        .unwrap()
        .iter()
        .flat_map(|metrics| metrics.scope_metrics())
        .map(|scope| scope.scope().name().to_owned())
        .collect()
}

#[test]
fn builds_meter_instruments_without_consulting_the_global_meter_provider_when_disabled() {
    assert!(exported_scopes(&[("STRANDS_OTEL_DISABLED", "true")]).is_empty());
}

#[test]
fn consults_the_global_meter_provider_when_no_disable_var_is_set() {
    let scopes = exported_scopes(&[("OTEL_SERVICE_NAME", "")]);
    assert!(!scopes.is_empty());
    assert!(scopes.iter().all(|scope| scope == "strands-agents"), "{scopes:?}");
}
