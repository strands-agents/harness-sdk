//! Multi-agent orchestration: the [`MultiAgent`] interface, the [`Graph`] and [`Swarm`] patterns, their nodes,
//! edges, hook events, state and results, and the authority-mode policies of the agent spec that
//! the [`subagent`](crate::vended_tools::subagent) tool uses.
//!
//! A [`Graph`] runs agents as nodes joined by edges. A node runs once all its incoming edges are
//! satisfied; independent branches run in parallel, conditional edges route on the run's state,
//! and a conditional edge back to an earlier node makes a loop. A run can pause for human input
//! ([`BeforeNodeCallEvent::interrupt`] or an agent's own interrupts) and resume from the
//! interrupt responses, on the same graph or through a [`SessionManager`](crate::SessionManager).
//!
//! A [`Swarm`] runs one agent at a time; each answers with a structured decision that hands the
//! work to another agent, with a message and optional context, or ends the run with the answer.
//!
//! ```
//! use strands::Agent;
//! use strands::multiagent::{Graph, MultiAgent, MultiAgentState, Status};
//! use strands::testing::MockModel;
//!
//! # #[tokio::main(flavor = "current_thread")]
//! # async fn main() -> strands::Result<()> {
//! let agent = |id: &str, reply: &str| {
//!     Agent::builder().id(id).model(MockModel::new().with_turn(reply)).printer(false).build()
//! };
//! let graph = Graph::builder()
//!     .node(agent("research", "notes")?)
//!     .node(agent("review", "looks good")?)
//!     .node(agent("publish", "published")?)
//!     .edge("research", "review")
//!     .conditional_edge("review", "publish", |state: &MultiAgentState| {
//!         state.node("review").is_some_and(|review| review.status == Status::Completed)
//!     })
//!     .max_steps(10)
//!     .build()?;
//! let result = graph.invoke("Write a release note".into(), Default::default()).await?;
//! assert_eq!(result.status, Status::Completed);
//! # Ok(())
//! # }
//! ```

mod edge;
mod events;
mod graph;
#[allow(clippy::module_inception, reason = "mirrors strands-ts/src/multiagent/multiagent.ts")]
mod multiagent;
mod nodes;
mod plugins;
pub(crate) mod snapshot;
pub(crate) mod spec;
mod state;
mod swarm;
#[cfg(test)]
pub(crate) mod test_support;

pub use edge::{Edge, EdgeHandler};
pub use events::{
    AfterMultiAgentInvocationEvent, AfterMultiAgentInvocationEventData, AfterNodeCallEvent, AfterNodeCallEventData,
    BeforeMultiAgentInvocationEvent, BeforeMultiAgentInvocationEventData, BeforeNodeCallEvent, BeforeNodeCallEventData,
    MultiAgentHandoffEvent, MultiAgentHandoffEventData, MultiAgentInitializedEvent, MultiAgentInitializedEventData,
    MultiAgentResultEvent, MultiAgentResultEventData, MultiAgentStreamEvent, NodeCancelEvent, NodeCancelEventData,
    NodeResultEvent, NodeResultEventData, NodeStreamUpdateEvent, NodeStreamUpdateEventData, NodeStreamUpdateInner,
};
pub use graph::{Graph, GraphBuilder, GraphConfig};
pub use multiagent::{MultiAgent, MultiAgentInput, MultiAgentInvokeOptions, MultiAgentStream};
pub use nodes::{
    AGENT_NODE_TYPE, AgentNode, AgentNodeOptions, MULTI_AGENT_NODE_TYPE, MultiAgentNode, Node, NodeDefinition,
    NodeEvents, NodeInputOptions, NodeTimeout,
};
pub use plugins::MultiAgentPlugin;
pub use spec::{AgentSpec, Axis, ChildAgentBuilder, Choice, ChoiceOption, Fixed, Inherit, Open, Preset, SpecValue};
pub use state::{MultiAgentResult, MultiAgentState, NodeResult, NodeResultUpdate, NodeState, Status};
pub use swarm::{Swarm, SwarmBuilder, SwarmConfig};
