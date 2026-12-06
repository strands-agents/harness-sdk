//! Fixtures shared by the multi-agent tests.

use futures::StreamExt;

use super::multiagent::Emitter;
use super::{
    MultiAgent, MultiAgentInput, MultiAgentInvokeOptions, MultiAgentResult, MultiAgentStream, MultiAgentStreamEvent,
};
use crate::agent::Agent;
use crate::error::{Error, Result};
use crate::hooks::HookRegistry;
use crate::testing::MockModel;

/// An orchestrator with an id and hooks that is never run (`createMockOrchestrator`).
pub(crate) struct MockOrchestrator {
    pub(crate) id: String,
    pub(crate) hooks: HookRegistry,
}

impl MockOrchestrator {
    pub(crate) fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            hooks: HookRegistry::new(),
        }
    }
}

impl MultiAgent for MockOrchestrator {
    fn id(&self) -> &str {
        &self.id
    }

    fn hook_registry(&self) -> &HookRegistry {
        &self.hooks
    }

    fn stream(&self, _: MultiAgentInput, _: MultiAgentInvokeOptions) -> MultiAgentStream<'_> {
        MultiAgentStream::new(&Emitter::default(), async { Err(Error::other("not runnable")) })
    }
}

/// An agent with the id `id` whose model answers `text` once.
pub(crate) fn make_agent(id: &str, text: &str) -> Agent {
    agent_with(id, MockModel::new().with_turn(text))
}

/// An agent with the id `id` on `model`.
pub(crate) fn agent_with(id: &str, model: MockModel) -> Agent {
    Agent::builder().id(id).model(model).printer(false).build().unwrap()
}

/// Runs `orchestrator` and collects its events and result.
pub(crate) async fn collect(
    orchestrator: &dyn MultiAgent,
    input: impl Into<MultiAgentInput>,
    options: MultiAgentInvokeOptions,
) -> (Vec<MultiAgentStreamEvent>, Result<MultiAgentResult>) {
    let mut stream = orchestrator.stream(input.into(), options);
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        match event {
            Ok(event) => events.push(event),
            Err(error) => return (events, Err(error)),
        }
    }
    let result = stream.into_result().ok_or_else(|| Error::other("no result"));
    (events, result)
}

/// The `type` tags of `events`.
pub(crate) fn event_types(events: &[MultiAgentStreamEvent]) -> Vec<&'static str> {
    events.iter().map(MultiAgentStreamEvent::event_type).collect()
}

/// The node ids of a result's node results, in order.
pub(crate) fn node_ids(result: &MultiAgentResult) -> Vec<&str> {
    result.results.iter().map(|result| result.node_id.as_str()).collect()
}
