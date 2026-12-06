//! Plugins that extend an orchestrator ([`MultiAgentPlugin`]) and the registry that initializes
//! them once.

use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::Mutex;

use super::multiagent::MultiAgent;
use crate::error::{Error, Result};

/// Adds behaviour to an orchestrator, usually by registering hooks (`MultiAgentPlugin`).
///
/// ```
/// use strands::multiagent::{BeforeNodeCallEvent, MultiAgent, MultiAgentPlugin};
///
/// struct Logging;
///
/// #[strands::async_trait]
/// impl MultiAgentPlugin for Logging {
///     fn name(&self) -> &str {
///         "logging-plugin"
///     }
///
///     async fn init_multi_agent(&self, orchestrator: &dyn MultiAgent) -> strands::Result<()> {
///         orchestrator
///             .hook_registry()
///             .add_hook(|event: &mut BeforeNodeCallEvent<'_>| println!("node {} starting", event.node_id()));
///         Ok(())
///     }
/// }
/// ```
#[async_trait]
pub trait MultiAgentPlugin: Send + Sync + 'static {
    /// A stable id, unique among an orchestrator's plugins.
    fn name(&self) -> &str;

    /// Attaches the plugin to the orchestrator, on its first invocation (`initMultiAgent`).
    ///
    /// # Errors
    ///
    /// Any error fails the invocation, and every later one with the same message.
    async fn init_multi_agent(&self, orchestrator: &dyn MultiAgent) -> Result<()>;
}

/// The plugins of an orchestrator, initialized once (`MultiAgentPluginRegistry`).
pub(crate) struct MultiAgentPluginRegistry {
    pending: Mutex<Option<Vec<Arc<dyn MultiAgentPlugin>>>>,
    outcome: Mutex<Option<std::result::Result<(), String>>>,
}

impl MultiAgentPluginRegistry {
    pub(crate) fn new(plugins: Vec<Arc<dyn MultiAgentPlugin>>) -> Self {
        Self {
            pending: Mutex::new(Some(plugins)),
            outcome: Mutex::new(None),
        }
    }

    /// Initializes every plugin with the orchestrator. Later calls return the first call's
    /// outcome, a failure included.
    ///
    /// # Errors
    ///
    /// `plugin_name=<name> | plugin already registered` for a repeated name, or a plugin's error.
    pub(crate) async fn initialize(&self, orchestrator: &dyn MultiAgent) -> Result<()> {
        let mut outcome = self.outcome.lock().await;
        if let Some(outcome) = outcome.as_ref() {
            return outcome.clone().map_err(Error::other);
        }
        let plugins = self.pending.lock().await.take().unwrap_or_default();
        let result = init_all(&plugins, orchestrator).await;
        *outcome = Some(result.as_ref().map(|_| ()).map_err(ToString::to_string));
        result
    }
}

async fn init_all(plugins: &[Arc<dyn MultiAgentPlugin>], orchestrator: &dyn MultiAgent) -> Result<()> {
    let mut names: Vec<&str> = Vec::new();
    for plugin in plugins {
        if names.contains(&plugin.name()) {
            return Err(Error::other(format!(
                "plugin_name=<{}> | plugin already registered",
                plugin.name()
            )));
        }
        names.push(plugin.name());
        plugin.init_multi_agent(orchestrator).await?;
    }
    Ok(())
}

/// Ports `strands-ts/src/multiagent/__tests__/plugins.test.ts`.
#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::multiagent::test_support::MockOrchestrator;

    struct Failing(Arc<AtomicUsize>);

    #[async_trait]
    impl MultiAgentPlugin for Failing {
        fn name(&self) -> &str {
            "failing"
        }

        async fn init_multi_agent(&self, _: &dyn MultiAgent) -> Result<()> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(Error::other("init failed"))
        }
    }

    #[tokio::test]
    async fn preserves_init_multi_agent_failures_across_initialization_attempts() {
        let calls = Arc::new(AtomicUsize::new(0));
        let registry = MultiAgentPluginRegistry::new(vec![Arc::new(Failing(calls.clone()))]);
        let orchestrator = MockOrchestrator::new("orchestrator");
        let first = registry.initialize(&orchestrator).await.unwrap_err();
        let second = registry.initialize(&orchestrator).await.unwrap_err();
        assert_eq!(first.to_string(), "init failed");
        assert_eq!(second.to_string(), "init failed");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    struct Named;

    #[async_trait]
    impl MultiAgentPlugin for Named {
        fn name(&self) -> &str {
            "named"
        }

        async fn init_multi_agent(&self, _: &dyn MultiAgent) -> Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn rejects_a_repeated_plugin_name() {
        let registry = MultiAgentPluginRegistry::new(vec![Arc::new(Named), Arc::new(Named)]);
        let orchestrator = MockOrchestrator::new("orchestrator");
        let error = registry.initialize(&orchestrator).await.unwrap_err();
        assert_eq!(error.to_string(), "plugin_name=<named> | plugin already registered");
    }
}
