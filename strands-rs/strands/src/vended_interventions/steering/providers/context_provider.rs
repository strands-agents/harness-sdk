//! The [`SteeringContextProvider`] trait and [`SteeringContextData`] type.

use async_trait::async_trait;

use crate::agent::LocalAgent;
use crate::error::Result;
use crate::types::{JsonObject, JsonValue};

/// A snapshot a [`SteeringContextProvider`] exposes to its owning
/// [`SteeringHandler`](super::super::handlers::SteeringHandler): a provider discriminator and the
/// provider's fields.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct SteeringContextData {
    /// Identifies the provider that produced the data.
    pub r#type: String,
    /// The provider's accumulated fields.
    pub fields: JsonObject,
}

impl SteeringContextData {
    /// A snapshot tagged with the provider's discriminator and an empty field set.
    pub fn new(r#type: impl Into<String>) -> Self {
        Self {
            r#type: r#type.into(),
            fields: JsonObject::new(),
        }
    }

    /// Sets the provider's fields.
    #[must_use]
    pub fn with_fields(mut self, fields: JsonObject) -> Self {
        self.fields = fields;
        self
    }

    /// Adds one field.
    #[must_use]
    pub fn with_field(mut self, key: impl Into<String>, value: impl Into<JsonValue>) -> Self {
        self.fields.insert(key.into(), value.into());
        self
    }
}

/// A passive observer that accumulates data from agent lifecycle events for a
/// [`SteeringHandler`](super::super::handlers::SteeringHandler).
///
/// Providers self-register hook callbacks via [`observe_agent`](Self::observe_agent), which the
/// owning handler invokes once during agent build. Providers expose accumulated state through
/// [`context`](Self::context), which the handler reads when making steering decisions.
#[async_trait]
pub trait SteeringContextProvider: Send + Sync + 'static {
    /// The provider's identifier; also the `type` tag of its [`SteeringContextData`].
    fn name(&self) -> &str;

    /// Subscribes the provider's hooks to the owning agent.
    ///
    /// Implementations should be idempotent: the blanket
    /// [`InterventionHandler`](crate::interventions::InterventionHandler) impl of
    /// [`SteeringHandler`](super::super::handlers::SteeringHandler) calls `observe_agent` on every
    /// provider, and short-circuits the loop on error, so a later provider's failure may leave the
    /// handler's own `init_agent` in a partial state that the agent retries on the next
    /// `initialize` attempt. Re-subscribing the same hook twice is the failure mode to guard
    /// against — gate the registration with a flag, or key the subscription on the provider
    /// identity.
    ///
    /// # Errors
    ///
    /// A setup failure propagates through the handler's `init_agent`.
    async fn observe_agent(&self, agent: &mut LocalAgent) -> Result<()>;

    /// The provider's current snapshot.
    fn context(&self) -> SteeringContextData;
}
