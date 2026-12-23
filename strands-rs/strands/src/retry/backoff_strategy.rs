//! Backoff strategies: the delay between retry attempts.
//!
//! A [`BackoffStrategy`] is pure delay math: given a [`BackoffContext`], it returns how long to wait
//! before the next attempt. Whether to retry, attempt limits and time budgets belong to the retry
//! strategy.

use std::fmt;
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::Duration;

use crate::error::{Error, Result};
use crate::js::js_number;

type RandomSource = Arc<dyn Fn() -> f64 + Send + Sync>;

fn default_random() -> RandomSource {
    Arc::new(rand::random::<f64>)
}

/// Context passed to a [`BackoffStrategy`] for each retry decision (`BackoffContext`).
///
/// Fields may be added over time; existing fields are not removed or repurposed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct BackoffContext {
    /// 1-based count of the failures the retry strategy has retried with backoff, including the one
    /// that just failed. Retries requested by other hooks, and retries of errors whose
    /// [`Error::should_backoff`](crate::Error::should_backoff) is false, do not advance it.
    pub attempt: NonZeroU32,
    /// Time elapsed since the first failure retried with backoff in the current retry budget.
    pub elapsed: Duration,
    /// The previously computed delay, absent before the first retry.
    pub last_delay: Option<Duration>,
}

impl BackoffContext {
    /// Context for `attempt`, with no elapsed time and no previous delay.
    pub fn new(attempt: NonZeroU32) -> Self {
        Self {
            attempt,
            elapsed: Duration::ZERO,
            last_delay: None,
        }
    }

    /// Sets the elapsed time.
    #[must_use]
    pub fn with_elapsed(mut self, elapsed: Duration) -> Self {
        self.elapsed = elapsed;
        self
    }

    /// Sets the previous delay.
    #[must_use]
    pub fn with_last_delay(mut self, last_delay: Duration) -> Self {
        self.last_delay = Some(last_delay);
        self
    }
}

/// Computes the delay before the next retry attempt (`BackoffStrategy`).
pub trait BackoffStrategy: Send + Sync + 'static {
    /// The delay before the next attempt.
    fn next_delay(&self, context: &BackoffContext) -> Duration;
}

/// Jitter applied to the raw delay (`JitterKind`). For other jitter, implement [`BackoffStrategy`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum JitterKind {
    /// The raw delay, unchanged.
    None,
    /// Uniform in `[0, raw]`.
    #[default]
    Full,
    /// `raw / 2 + uniform(0, raw / 2)`: half fixed, half random.
    Equal,
    /// `uniform(base, min(max, last_delay * 3))`; full jitter on the first retry, when there is no
    /// previous delay.
    Decorrelated,
}

fn nanos(duration: Duration) -> f64 {
    duration.as_nanos() as f64
}

/// A duration from a count of nanoseconds, rounded; zero for negative or NaN input, saturating.
fn from_nanos(nanos: f64) -> Duration {
    if nanos.is_nan() || nanos <= 0.0 {
        return Duration::ZERO;
    }
    Duration::from_nanos(nanos.round() as u64)
}

struct JitterInput {
    raw: Duration,
    kind: JitterKind,
    base: Duration,
    max: Duration,
    last_delay: Option<Duration>,
}

fn jitter(input: &JitterInput, random: f64) -> Duration {
    let raw = nanos(input.raw);
    let full = || from_nanos(random * raw);
    match input.kind {
        JitterKind::None => input.raw,
        JitterKind::Full => full(),
        JitterKind::Equal => from_nanos(raw / 2.0 + random * (raw / 2.0)),
        JitterKind::Decorrelated => {
            let Some(last_delay) = input.last_delay else {
                return full();
            };
            // The max() guards against max < base, which would otherwise invert the range.
            let base = nanos(input.base);
            let upper = base.max(nanos(input.max).min(nanos(last_delay) * 3.0));
            from_nanos(base + random * (upper - base))
        }
    }
}

/// Options for [`ConstantBackoff`] (`ConstantBackoffOptions`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, bon::Builder)]
pub struct ConstantBackoffOptions {
    /// Delay returned for every retry. Default 1 s.
    #[builder(default = Duration::from_secs(1))]
    pub delay: Duration,
}

impl Default for ConstantBackoffOptions {
    fn default() -> Self {
        Self::builder().build()
    }
}

/// Constant backoff: the same delay for every retry (`ConstantBackoff`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConstantBackoff {
    options: ConstantBackoffOptions,
}

impl ConstantBackoff {
    /// Creates the strategy.
    pub fn new(options: ConstantBackoffOptions) -> Self {
        Self { options }
    }
}

impl BackoffStrategy for ConstantBackoff {
    fn next_delay(&self, _context: &BackoffContext) -> Duration {
        self.options.delay
    }
}

/// Options for [`LinearBackoff`] (`LinearBackoffOptions`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, bon::Builder)]
pub struct LinearBackoffOptions {
    /// Base delay; the delay grows as `base * attempt`. Default 1 s.
    #[builder(default = Duration::from_secs(1))]
    pub base: Duration,
    /// Upper bound applied before jitter; `Duration::MAX` disables the cap. Default 30 s.
    #[builder(default = Duration::from_secs(30))]
    pub max: Duration,
    /// Jitter mode. Default [`JitterKind::Full`].
    #[builder(default)]
    pub jitter: JitterKind,
}

impl Default for LinearBackoffOptions {
    fn default() -> Self {
        Self::builder().build()
    }
}

/// Linear backoff: `base * attempt`, capped at `max`, then jittered (`LinearBackoff`).
#[derive(Clone)]
pub struct LinearBackoff {
    options: LinearBackoffOptions,
    random: RandomSource,
}

impl LinearBackoff {
    /// Creates the strategy.
    pub fn new(options: LinearBackoffOptions) -> Self {
        Self {
            options,
            random: default_random(),
        }
    }

    /// Replaces the source of uniform `[0, 1)` samples used for jitter, for deterministic tests.
    #[must_use]
    pub fn with_random(mut self, random: impl Fn() -> f64 + Send + Sync + 'static) -> Self {
        self.random = Arc::new(random);
        self
    }
}

impl Default for LinearBackoff {
    fn default() -> Self {
        Self::new(LinearBackoffOptions::default())
    }
}

impl fmt::Debug for LinearBackoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinearBackoff")
            .field("options", &self.options)
            .finish_non_exhaustive()
    }
}

impl BackoffStrategy for LinearBackoff {
    fn next_delay(&self, context: &BackoffContext) -> Duration {
        let options = &self.options;
        let raw = from_nanos(nanos(options.base) * f64::from(context.attempt.get())).min(options.max);
        let input = JitterInput {
            raw,
            kind: options.jitter,
            base: options.base,
            max: options.max,
            last_delay: context.last_delay,
        };
        jitter(&input, (self.random)())
    }
}

/// Options for [`ExponentialBackoff`] (`ExponentialBackoffOptions`).
#[derive(Debug, Clone, Copy, PartialEq, bon::Builder)]
pub struct ExponentialBackoffOptions {
    /// Base delay; the delay grows as `base * multiplier^(attempt - 1)`. Default 1 s.
    #[builder(default = Duration::from_secs(1))]
    pub base: Duration,
    /// Upper bound applied before jitter; `Duration::MAX` disables the cap. Default 30 s.
    #[builder(default = Duration::from_secs(30))]
    pub max: Duration,
    /// Growth factor per attempt. Must be finite and non-negative. Default 2.
    #[builder(default = 2.0)]
    pub multiplier: f64,
    /// Jitter mode. Default [`JitterKind::Full`].
    #[builder(default)]
    pub jitter: JitterKind,
}

impl Default for ExponentialBackoffOptions {
    fn default() -> Self {
        Self::builder().build()
    }
}

/// Exponential backoff: `base * multiplier^(attempt - 1)`, capped at `max`, then jittered
/// (`ExponentialBackoff`).
#[derive(Clone)]
pub struct ExponentialBackoff {
    options: ExponentialBackoffOptions,
    random: RandomSource,
}

impl ExponentialBackoff {
    /// Creates the strategy.
    ///
    /// # Errors
    ///
    /// Returns an error when `multiplier` is negative or not finite.
    pub fn new(options: ExponentialBackoffOptions) -> Result<Self> {
        let multiplier = options.multiplier;
        if !multiplier.is_finite() || multiplier < 0.0 {
            return Err(Error::other(format!(
                "ExponentialBackoff: multiplier must be a non-negative finite number (got {})",
                js_number(multiplier)
            )));
        }
        Ok(Self::unchecked(options))
    }

    /// Creates the strategy from options known to be valid.
    pub(crate) fn unchecked(options: ExponentialBackoffOptions) -> Self {
        Self {
            options,
            random: default_random(),
        }
    }

    /// Replaces the source of uniform `[0, 1)` samples used for jitter, for deterministic tests.
    #[must_use]
    pub fn with_random(mut self, random: impl Fn() -> f64 + Send + Sync + 'static) -> Self {
        self.random = Arc::new(random);
        self
    }
}

impl Default for ExponentialBackoff {
    fn default() -> Self {
        Self::unchecked(ExponentialBackoffOptions::default())
    }
}

impl fmt::Debug for ExponentialBackoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExponentialBackoff")
            .field("options", &self.options)
            .finish_non_exhaustive()
    }
}

impl BackoffStrategy for ExponentialBackoff {
    fn next_delay(&self, context: &BackoffContext) -> Duration {
        let options = &self.options;
        let exponent = i32::try_from(context.attempt.get() - 1).unwrap_or(i32::MAX);
        let raw = from_nanos(nanos(options.base) * options.multiplier.powi(exponent)).min(options.max);
        let input = JitterInput {
            raw,
            kind: options.jitter,
            base: options.base,
            max: options.max,
            last_delay: context.last_delay,
        };
        jitter(&input, (self.random)())
    }
}

/// Ports `src/retry/__tests__/backoff-strategy.test.ts`.
///
/// Jitter draws a fixed sample of 0.5. Attempt validation needs no tests: `attempt` is a `NonZeroU32`.
#[cfg(test)]
mod tests;
