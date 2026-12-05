//! Directed edges between graph nodes (`Edge`).

use std::fmt;
use std::sync::Arc;

use super::state::MultiAgentState;

/// Decides from the run's state whether an edge is traversed (`EdgeHandler`).
pub type EdgeHandler = Arc<dyn Fn(&MultiAgentState) -> bool + Send + Sync>;

/// A directed edge between two nodes (`Edge`), traversed when its handler returns `true`; an
/// edge without a handler is always traversed.
#[derive(Clone)]
pub struct Edge {
    source: String,
    target: String,
    handler: Option<EdgeHandler>,
}

impl Edge {
    /// An edge from `source` to `target`, always traversed.
    pub fn new(source: impl Into<String>, target: impl Into<String>) -> Self {
        Self {
            source: source.into(),
            target: target.into(),
            handler: None,
        }
    }

    /// An edge traversed when `handler` returns `true` for the run's state.
    pub fn with_handler(
        source: impl Into<String>,
        target: impl Into<String>,
        handler: impl Fn(&MultiAgentState) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            source: source.into(),
            target: target.into(),
            handler: Some(Arc::new(handler)),
        }
    }

    /// The id of the node the edge starts at.
    #[must_use]
    pub fn source(&self) -> &str {
        &self.source
    }

    /// The id of the node the edge leads to.
    #[must_use]
    pub fn target(&self) -> &str {
        &self.target
    }

    /// Whether the edge is traversed for `state`.
    #[must_use]
    pub fn is_traversed(&self, state: &MultiAgentState) -> bool {
        self.handler.as_ref().is_none_or(|handler| handler(state))
    }
}

impl<S: Into<String>, T: Into<String>> From<(S, T)> for Edge {
    fn from((source, target): (S, T)) -> Self {
        Self::new(source, target)
    }
}

impl fmt::Debug for Edge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Edge")
            .field("source", &self.source)
            .field("target", &self.target)
            .field("conditional", &self.handler.is_some())
            .finish()
    }
}
