//! The default retry strategy for model calls.

use std::fmt;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use async_trait::async_trait;

use super::backoff_strategy::{BackoffContext, BackoffStrategy, ExponentialBackoff, ExponentialBackoffOptions};
use super::model_retry_strategy::{ModelRetryContext, ModelRetryStrategy};
use super::retry_strategy::RetryDecision;
use crate::error::{Error, Result};

const DEFAULT_MAX_ATTEMPTS: u32 = 6;
const DEFAULT_BACKOFF_BASE: Duration = Duration::from_secs(4);
const DEFAULT_BACKOFF_MAX: Duration = Duration::from_secs(240);

fn default_backoff() -> Arc<dyn BackoffStrategy> {
    Arc::new(ExponentialBackoff::unchecked(
        ExponentialBackoffOptions::builder()
            .base(DEFAULT_BACKOFF_BASE)
            .max(DEFAULT_BACKOFF_MAX)
            .build(),
    ))
}

crate::callback::callback! {
    /// Classifies which errors a [`DefaultModelRetryStrategy`] retries.
    pub struct IsRetryable(Fn(&Error) -> bool);
}

/// Options for [`DefaultModelRetryStrategy`] (`DefaultModelRetryStrategyOptions`).
#[derive(Clone, bon::Builder)]
pub struct DefaultModelRetryStrategyOptions {
    /// Total model attempts before giving up and returning the error. Must be at least 1.
    /// Default 6.
    #[builder(default = DEFAULT_MAX_ATTEMPTS)]
    pub max_attempts: u32,
    /// Backoff between retries. Default: exponential from 4 s, capped at 240 s, with full jitter.
    pub backoff: Option<Arc<dyn BackoffStrategy>>,
    /// Replaces the classifier of retryable errors. Call
    /// [`DefaultModelRetryStrategy::is_default_retryable`] inside it to extend the default set.
    #[builder(into)]
    pub is_retryable: Option<IsRetryable>,
    /// Times to call the model again, at once, after a safety filter stops its response. Default 0.
    #[builder(default)]
    pub refusal_retries: u32,
}

impl Default for DefaultModelRetryStrategyOptions {
    fn default() -> Self {
        Self::builder().build()
    }
}

impl fmt::Debug for DefaultModelRetryStrategyOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DefaultModelRetryStrategyOptions")
            .field("max_attempts", &self.max_attempts)
            .field("backoff", &self.backoff.as_ref().map(|_| "BackoffStrategy"))
            .field("is_retryable", &self.is_retryable.as_ref().map(|_| "Fn"))
            .field("refusal_retries", &self.refusal_retries)
            .finish()
    }
}

#[derive(Debug, Default)]
struct BudgetState {
    last_delay: Option<Duration>,
    first_failure_at: Option<Instant>,
}

/// Retries model calls that fail with an error the SDK classifies as retryable
/// (`DefaultModelRetryStrategy`).
///
/// [`ModelThrottledError`](crate::ModelThrottledError) and
/// [`ModelNetworkError`](crate::ModelNetworkError) are retryable; set
/// [`DefaultModelRetryStrategyOptions::is_retryable`] to change the set. A response a safety
/// filter stopped is retried up to [`DefaultModelRetryStrategyOptions::refusal_retries`] times.
/// Backoff state belongs to a retry budget and resets on each budget's first attempt. One instance
/// tracks its own state, so give each agent its own instance.
///
/// ```
/// use strands::{DefaultModelRetryStrategy, DefaultModelRetryStrategyOptions};
///
/// let strategy = DefaultModelRetryStrategy::new(
///     DefaultModelRetryStrategyOptions::builder().max_attempts(4).build(),
/// )
/// .unwrap();
/// assert_eq!(strategy.max_attempts(), 4);
/// ```
pub struct DefaultModelRetryStrategy {
    max_attempts: u32,
    backoff: Arc<dyn BackoffStrategy>,
    is_retryable: Option<IsRetryable>,
    refusal_retries: u32,
    state: Mutex<BudgetState>,
}

impl DefaultModelRetryStrategy {
    /// The strategy's name (`name`).
    pub const NAME: &'static str = "strands:default-model-retry-strategy";

    /// Creates the strategy.
    ///
    /// # Errors
    ///
    /// Returns an error when `max_attempts` is below 1.
    pub fn new(options: DefaultModelRetryStrategyOptions) -> Result<Self> {
        if options.max_attempts < 1 {
            return Err(Error::other(format!(
                "DefaultModelRetryStrategy: maxAttempts must be an integer >= 1 (got {})",
                options.max_attempts
            )));
        }
        Ok(Self {
            max_attempts: options.max_attempts,
            backoff: options.backoff.unwrap_or_else(default_backoff),
            is_retryable: options.is_retryable,
            refusal_retries: options.refusal_retries,
            state: Mutex::default(),
        })
    }

    /// Total model attempts before giving up.
    #[must_use]
    pub fn max_attempts(&self) -> u32 {
        self.max_attempts
    }

    /// Whether the default classifier retries `error`: a throttle or a network failure.
    #[must_use]
    pub fn is_default_retryable(error: &Error) -> bool {
        matches!(error, Error::ModelThrottled(_) | Error::ModelNetwork(_))
    }

    /// Whether `error` is retried: the configured classifier, or the default one.
    #[must_use]
    pub fn is_retryable(&self, error: &Error) -> bool {
        self.is_retryable
            .as_ref()
            .map_or_else(|| Self::is_default_retryable(error), |classify| classify(error))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BudgetState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn context(&self, attempt_count: u32) -> BackoffContext {
        let mut state = self.lock();
        let first_failure_at = *state.first_failure_at.get_or_insert_with(Instant::now);
        let attempt = NonZeroU32::new(attempt_count).unwrap_or(NonZeroU32::MIN);
        let mut context = BackoffContext::new(attempt).with_elapsed(first_failure_at.elapsed());
        context.last_delay = state.last_delay;
        context
    }
}

impl Default for DefaultModelRetryStrategy {
    fn default() -> Self {
        Self {
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            backoff: default_backoff(),
            is_retryable: None,
            refusal_retries: 0,
            state: Mutex::default(),
        }
    }
}

impl fmt::Debug for DefaultModelRetryStrategy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DefaultModelRetryStrategy")
            .field("max_attempts", &self.max_attempts)
            .field("refusal_retries", &self.refusal_retries)
            .finish_non_exhaustive()
    }
}

#[async_trait]
impl ModelRetryStrategy for DefaultModelRetryStrategy {
    fn name(&self) -> &str {
        Self::NAME
    }

    async fn compute_retry_decision(&self, context: &ModelRetryContext<'_>) -> Result<RetryDecision> {
        let attempt_count = context.attempt_count;
        if !self.is_retryable(context.error) {
            return Ok(RetryDecision::NoRetry);
        }
        if attempt_count >= self.max_attempts {
            tracing::debug!(
                "attempt_count=<{attempt_count}> max_attempts=<{}> | max retry attempts reached",
                self.max_attempts
            );
            return Ok(RetryDecision::NoRetry);
        }
        let wait = self.backoff.next_delay(&self.context(attempt_count));
        tracing::debug!(
            "retry_delay_ms=<{}> attempt_count=<{attempt_count}> max_attempts=<{}> | retryable model error, delaying before retry",
            wait.as_secs_f64() * 1000.0,
            self.max_attempts
        );
        self.lock().last_delay = Some(wait);
        Ok(RetryDecision::retry(wait))
    }

    fn on_first_model_attempt(&self) {
        *self.lock() = BudgetState::default();
    }

    fn refusal_retries(&self) -> u32 {
        self.refusal_retries
    }
}

/// Ports `src/retry/__tests__/default-model-retry-strategy.test.ts`.
///
/// These call the retry orchestration (`retry_model`) directly, with a recording sleeper in place of
/// real sleeps. The agent hook wiring is tested in `plugin.rs`.
#[cfg(test)]
mod tests;
