//! Tests for the steering trait, its narrowed actions, and the blanket `InterventionHandler` impl.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use serde_json::json;

use crate::agent::{InvocationState, LocalAgent};
use crate::error::{BoxError, Result};
use crate::hooks::{AfterModelCallEvent, BeforeToolCallEvent, ModelStopResponse};
use crate::interventions::{InterventionAction, InterventionHandler};
use crate::test_support::local_agent;
use crate::testing::MockModel;
use crate::types::{ContentBlock, JsonValue, Message, Role, StopReason, ToolUse};

use super::handlers::{ModelSteeringAction, SteeringHandler, ToolSteeringAction};
use super::providers::{SteeringContextData, SteeringContextProvider};

#[derive(Default)]
struct CountingProvider {
    name: &'static str,
    observed: AtomicUsize,
}

impl CountingProvider {
    fn new(name: &'static str) -> Self {
        Self {
            name,
            observed: AtomicUsize::new(0),
        }
    }

    fn observed(&self) -> usize {
        self.observed.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl SteeringContextProvider for CountingProvider {
    fn name(&self) -> &str {
        self.name
    }

    async fn observe_agent(&self, _agent: &mut LocalAgent) -> Result<()> {
        self.observed.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn context(&self) -> SteeringContextData {
        SteeringContextData::new(self.name).with_field("observed", self.observed() as u64)
    }
}

struct SampleSteering {
    providers: Vec<Arc<dyn SteeringContextProvider>>,
    tool_action: fn() -> ToolSteeringAction,
    model_action: fn() -> ModelSteeringAction,
}

impl Default for SampleSteering {
    fn default() -> Self {
        Self {
            providers: Vec::new(),
            tool_action: ToolSteeringAction::proceed,
            model_action: ModelSteeringAction::proceed,
        }
    }
}

#[async_trait]
impl SteeringHandler for SampleSteering {
    fn name(&self) -> &str {
        "sample-steering"
    }

    fn context_providers(&self) -> &[Arc<dyn SteeringContextProvider>] {
        &self.providers
    }

    async fn steer_before_tool_call(
        &self,
        _event: &mut BeforeToolCallEvent,
    ) -> std::result::Result<ToolSteeringAction, BoxError> {
        Ok((self.tool_action)())
    }

    async fn steer_after_model_call<'a>(
        &self,
        _event: &mut AfterModelCallEvent<'a>,
    ) -> std::result::Result<ModelSteeringAction, BoxError> {
        Ok((self.model_action)())
    }
}

fn tool_event() -> (crate::agent::ToolAgent, BeforeToolCallEvent) {
    let tool_agent = local_agent().tool_agent();
    let event = BeforeToolCallEvent::new(
        tool_agent.clone(),
        InvocationState::new(),
        ToolUse::new("sample", "id-1", json!({})),
        None,
    );
    (tool_agent, event)
}

fn after_model_event(agent: &mut LocalAgent) -> AfterModelCallEvent<'_> {
    let message = Message::new(Role::Assistant, vec![ContentBlock::text("response")]);
    AfterModelCallEvent::new(agent, InvocationState::new(), Arc::new(MockModel::new()), 0)
        .with_stop_data(ModelStopResponse::new(message, StopReason::EndTurn))
}

#[test]
fn context_data_builders_set_fields() {
    let data = SteeringContextData::new("provider")
        .with_field("calls", 2_u64)
        .with_field("tool", "shell");
    assert_eq!(data.r#type, "provider");
    assert_eq!(data.fields["calls"], JsonValue::from(2_u64));
    assert_eq!(data.fields["tool"], JsonValue::from("shell"));
}

#[test]
fn tool_action_into_intervention_preserves_variant() {
    assert_eq!(
        InterventionAction::<BeforeToolCallEvent>::from(ToolSteeringAction::proceed()).action_type(),
        "proceed"
    );
    assert_eq!(
        InterventionAction::<BeforeToolCallEvent>::from(ToolSteeringAction::guide("steer")).action_type(),
        "guide"
    );
    assert_eq!(
        InterventionAction::<BeforeToolCallEvent>::from(ToolSteeringAction::confirm("ok?")).action_type(),
        "confirm"
    );
}

#[test]
fn model_action_into_intervention_preserves_variant() {
    assert_eq!(
        InterventionAction::<AfterModelCallEvent<'_>>::from(ModelSteeringAction::proceed()).action_type(),
        "proceed"
    );
    assert_eq!(
        InterventionAction::<AfterModelCallEvent<'_>>::from(ModelSteeringAction::guide("retry")).action_type(),
        "guide"
    );
}

#[tokio::test]
async fn blanket_impl_forwards_to_steer_methods() {
    let handler = SampleSteering {
        tool_action: || ToolSteeringAction::guide("steer"),
        model_action: || ModelSteeringAction::guide("retry"),
        ..Default::default()
    };

    assert_eq!(InterventionHandler::name(&handler), "sample-steering");

    let (_agent, mut event) = tool_event();
    let action = handler.before_tool_call(&mut event).await.unwrap();
    assert_eq!(action.action_type(), "guide");

    let mut local = local_agent();
    let mut after = after_model_event(&mut local);
    let action = handler.after_model_call(&mut after).await.unwrap();
    assert_eq!(action.action_type(), "guide");
}

#[tokio::test]
async fn blanket_impl_defaults_proceed() {
    let handler = SampleSteering::default();

    let (_agent, mut event) = tool_event();
    assert_eq!(
        handler.before_tool_call(&mut event).await.unwrap().action_type(),
        "proceed"
    );

    let mut local = local_agent();
    let mut after = after_model_event(&mut local);
    assert_eq!(
        handler.after_model_call(&mut after).await.unwrap().action_type(),
        "proceed"
    );
}

#[tokio::test]
async fn init_agent_observes_each_provider_once() {
    let first = Arc::new(CountingProvider::new("first"));
    let second = Arc::new(CountingProvider::new("second"));
    let handler = SampleSteering {
        providers: vec![
            first.clone() as Arc<dyn SteeringContextProvider>,
            second.clone() as Arc<dyn SteeringContextProvider>,
        ],
        ..Default::default()
    };

    let mut agent = local_agent();
    handler.init_agent(&mut agent).await.unwrap();

    assert_eq!(first.observed(), 1);
    assert_eq!(second.observed(), 1);

    let snapshots = handler.steering_context();
    assert_eq!(snapshots.len(), 2);
    assert_eq!(snapshots[0].r#type, "first");
    assert_eq!(snapshots[1].r#type, "second");
    assert_eq!(snapshots[0].fields["observed"], JsonValue::from(1_u64));
}

#[tokio::test]
async fn init_agent_propagates_provider_errors() {
    struct Failing;

    #[async_trait]
    impl SteeringContextProvider for Failing {
        fn name(&self) -> &str {
            "failing"
        }

        async fn observe_agent(&self, _agent: &mut LocalAgent) -> Result<()> {
            Err(crate::error::Error::other("boom"))
        }

        fn context(&self) -> SteeringContextData {
            SteeringContextData::new("failing")
        }
    }

    struct FailingHandler {
        providers: Vec<Arc<dyn SteeringContextProvider>>,
    }

    #[async_trait]
    impl SteeringHandler for FailingHandler {
        fn name(&self) -> &str {
            "failing-handler"
        }

        fn context_providers(&self) -> &[Arc<dyn SteeringContextProvider>] {
            &self.providers
        }
    }

    let handler = FailingHandler {
        providers: vec![Arc::new(Failing) as Arc<dyn SteeringContextProvider>],
    };
    let mut agent = local_agent();
    let result = handler.init_agent(&mut agent).await;
    assert!(result.is_err(), "expected observe_agent failure to propagate");
}
