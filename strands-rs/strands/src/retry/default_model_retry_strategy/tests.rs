use std::future::pending;
use std::sync::atomic::AtomicU32;

use super::*;
use crate::cancel::{CancelHandle, CancelOptions};
use crate::error::{ModelNetworkError, ModelThrottledError};
use crate::retry::backoff_strategy::{ConstantBackoff, ConstantBackoffOptions};
use crate::retry::model_retry_strategy::{ModelAttempt, Sleeper, TokioSleeper, retry_model};
use crate::types::StopReason;

#[derive(Default)]
struct RecordingSleeper(Mutex<Vec<Duration>>);

impl RecordingSleeper {
    fn calls(&self) -> Vec<Duration> {
        self.0.lock().unwrap().clone()
    }
}

#[async_trait]
impl Sleeper for RecordingSleeper {
    async fn sleep(&self, duration: Duration) {
        self.0.lock().unwrap().push(duration);
    }
}

struct NeverSleeper;

#[async_trait]
impl Sleeper for NeverSleeper {
    async fn sleep(&self, _duration: Duration) {
        pending::<()>().await;
    }
}

#[derive(Default)]
struct RecordingBackoff(Mutex<Vec<BackoffContext>>);

impl BackoffStrategy for RecordingBackoff {
    fn next_delay(&self, context: &BackoffContext) -> Duration {
        self.0.lock().unwrap().push(context.clone());
        Duration::from_millis(5)
    }
}

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

fn constant(max_attempts: u32, delay: Duration) -> DefaultModelRetryStrategy {
    DefaultModelRetryStrategy::new(
        DefaultModelRetryStrategyOptions::builder()
            .max_attempts(max_attempts)
            .backoff(Arc::new(ConstantBackoff::new(ConstantBackoffOptions { delay })))
            .build(),
    )
    .unwrap()
}

fn throttled(message: &str) -> Error {
    ModelThrottledError::new(message).into()
}

fn failed(error: &Error, attempt_count: u32) -> ModelAttempt<'_> {
    ModelAttempt {
        error: Some(error),
        stop_reason: None,
        attempt_count,
        retry: false,
        cancel_signal: None,
    }
}

async fn run(strategy: &dyn ModelRetryStrategy, attempt: ModelAttempt<'_>, sleeper: &RecordingSleeper) -> bool {
    retry_model(strategy, attempt, &AtomicU32::default(), sleeper)
        .await
        .unwrap()
}

fn stopped(stop_reason: &StopReason, attempt_count: u32) -> ModelAttempt<'_> {
    ModelAttempt {
        error: None,
        stop_reason: Some(stop_reason),
        attempt_count,
        retry: false,
        cancel_signal: None,
    }
}

fn retrying_refusals(refusal_retries: u32) -> DefaultModelRetryStrategy {
    DefaultModelRetryStrategy::new(
        DefaultModelRetryStrategyOptions::builder()
            .refusal_retries(refusal_retries)
            .build(),
    )
    .unwrap()
}

async fn retries_of(strategy: &dyn ModelRetryStrategy, attempts: Vec<ModelAttempt<'_>>) -> Vec<bool> {
    let refusals_retried = AtomicU32::default();
    let mut retries = Vec::new();
    for attempt in attempts {
        retries.push(
            retry_model(strategy, attempt, &refusals_retried, &NeverSleeper)
                .await
                .unwrap(),
        );
    }
    retries
}

fn contexts(backoff: &RecordingBackoff) -> Vec<(u32, Option<Duration>)> {
    backoff
        .0
        .lock()
        .unwrap()
        .iter()
        .map(|context| (context.attempt.get(), context.last_delay))
        .collect()
}

fn recording(max_attempts: u32) -> (Arc<RecordingBackoff>, DefaultModelRetryStrategy) {
    let backoff = Arc::new(RecordingBackoff::default());
    let strategy = DefaultModelRetryStrategy::new(
        DefaultModelRetryStrategyOptions::builder()
            .max_attempts(max_attempts)
            .backoff(Arc::clone(&backoff) as Arc<dyn BackoffStrategy>)
            .build(),
    )
    .unwrap();
    (backoff, strategy)
}

#[test]
fn exposes_the_plugin_name() {
    assert_eq!(
        DefaultModelRetryStrategy::default().name(),
        "strands:default-model-retry-strategy"
    );
}

#[test]
fn is_a_model_retry_strategy() {
    let strategy: Arc<dyn ModelRetryStrategy> = Arc::new(DefaultModelRetryStrategy::default());
    assert_eq!(strategy.name(), DefaultModelRetryStrategy::NAME);
}

#[test]
fn rejects_max_attempts_below_1() {
    let error = DefaultModelRetryStrategy::new(DefaultModelRetryStrategyOptions::builder().max_attempts(0).build())
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "DefaultModelRetryStrategy: maxAttempts must be an integer >= 1 (got 0)"
    );
}

#[test]
fn defaults_to_six_attempts() {
    assert_eq!(DefaultModelRetryStrategy::default().max_attempts(), 6);
    assert_eq!(
        DefaultModelRetryStrategy::new(DefaultModelRetryStrategyOptions::default())
            .unwrap()
            .max_attempts(),
        6
    );
}

#[tokio::test]
async fn sets_retry_true_on_model_throttled_error_and_sleeps_for_the_configured_delay() {
    let strategy = constant(3, ms(500));
    let sleeper = RecordingSleeper::default();
    let error = throttled("rate limited");
    assert!(run(&strategy, failed(&error, 1), &sleeper).await);
    assert_eq!(sleeper.calls(), [ms(500)]);
}

#[tokio::test(start_paused = true)]
async fn keeps_waiting_when_the_delay_exceeds_the_set_timeout_limit() {
    let strategy = constant(3, ms(3_000_000_000));
    let error = throttled("rate limited");
    let started = tokio::time::Instant::now();
    assert!(
        retry_model(&strategy, failed(&error, 1), &AtomicU32::default(), &TokioSleeper)
            .await
            .unwrap()
    );
    assert!(started.elapsed() >= ms(3_000_000_000));
}

#[tokio::test]
async fn sets_retry_true_on_model_network_error() {
    let strategy = constant(3, ms(500));
    let sleeper = RecordingSleeper::default();
    let error = ModelNetworkError::new("connection dropped").into();
    assert!(run(&strategy, failed(&error, 1), &sleeper).await);
    assert_eq!(sleeper.calls(), [ms(500)]);
}

#[tokio::test]
async fn does_not_schedule_a_backoff_timer_when_cancellation_was_already_requested() {
    let strategy = constant(3, ms(500));
    let sleeper = RecordingSleeper::default();
    let handle = CancelHandle::new();
    handle.cancel(CancelOptions::default());
    let signal = handle.signal();
    let error = throttled("rate limited");
    let attempt = ModelAttempt {
        cancel_signal: Some(&signal),
        ..failed(&error, 1)
    };
    assert!(run(&strategy, attempt, &sleeper).await);
    assert!(sleeper.calls().is_empty());
}

#[tokio::test]
async fn ends_the_wait_early_when_cancellation_fires() {
    let strategy = constant(3, ms(500));
    let handle = CancelHandle::new();
    let signal = handle.signal();
    let error = throttled("rate limited");
    let attempt = ModelAttempt {
        cancel_signal: Some(&signal),
        ..failed(&error, 1)
    };
    let refusals_retried = AtomicU32::default();
    let retry = retry_model(&strategy, attempt, &refusals_retried, &NeverSleeper);
    let cancel = async {
        tokio::task::yield_now().await;
        handle.cancel(CancelOptions::default());
    };
    let (retry, ()) = tokio::join!(retry, cancel);
    assert!(retry.unwrap());
}

#[tokio::test]
async fn does_not_retry_non_retryable_errors() {
    let strategy = constant(6, ms(10));
    let sleeper = RecordingSleeper::default();
    let error = Error::other("boom");
    assert!(!run(&strategy, failed(&error, 1), &sleeper).await);
    assert!(sleeper.calls().is_empty());
}

#[tokio::test]
async fn does_nothing_for_a_successful_call() {
    let strategy = constant(6, ms(10));
    let sleeper = RecordingSleeper::default();
    let attempt = ModelAttempt {
        error: None,
        stop_reason: None,
        attempt_count: 1,
        retry: false,
        cancel_signal: None,
    };
    assert!(!run(&strategy, attempt, &sleeper).await);
}

#[tokio::test]
async fn should_retry_a_stop_at_once_until_refusal_retries_is_used_up() {
    for stop_reason in [StopReason::Refusal, StopReason::ContentFiltered] {
        let strategy = retrying_refusals(2);
        let attempts = vec![
            stopped(&stop_reason, 1),
            stopped(&stop_reason, 2),
            stopped(&stop_reason, 3),
        ];
        assert_eq!(
            retries_of(&strategy, attempts).await,
            [true, true, false],
            "{stop_reason:?}"
        );
    }
}

#[tokio::test]
async fn should_not_retry_the_stop_when_refusal_retries_is_not_set() {
    let strategy = DefaultModelRetryStrategy::default();
    assert_eq!(
        retries_of(&strategy, vec![stopped(&StopReason::Refusal, 1)]).await,
        [false]
    );
}

#[tokio::test]
async fn should_start_a_fresh_refusal_budget_when_a_new_model_call_begins() {
    let strategy = retrying_refusals(1);
    let refusal = StopReason::Refusal;
    let attempts = vec![stopped(&refusal, 1), stopped(&refusal, 2), stopped(&refusal, 1)];
    assert_eq!(retries_of(&strategy, attempts).await, [true, false, true]);
}

#[tokio::test]
async fn should_not_use_the_refusal_budget_when_another_hook_already_asked_for_a_retry() {
    let strategy = retrying_refusals(1);
    let refusal = StopReason::Refusal;
    let retried_elsewhere = ModelAttempt {
        retry: true,
        ..stopped(&refusal, 1)
    };
    let attempts = vec![retried_elsewhere, stopped(&refusal, 2)];
    assert_eq!(retries_of(&strategy, attempts).await, [true, true]);
}

#[tokio::test]
async fn should_leave_a_stop_alone() {
    let strategy = retrying_refusals(3);
    for stop_reason in [
        StopReason::EndTurn,
        StopReason::MaxTokens,
        StopReason::GuardrailIntervened,
    ] {
        assert_eq!(
            retries_of(&strategy, vec![stopped(&stop_reason, 1)]).await,
            [false],
            "{stop_reason:?}"
        );
    }
}

#[tokio::test]
async fn stops_retrying_once_max_attempts_is_reached() {
    let strategy = constant(3, ms(1));
    let sleeper = RecordingSleeper::default();
    let error = throttled("x");
    assert!(run(&strategy, failed(&error, 1), &sleeper).await);
    assert!(run(&strategy, failed(&error, 2), &sleeper).await);
    assert!(!run(&strategy, failed(&error, 3), &sleeper).await);
    assert_eq!(sleeper.calls().len(), 2);
}

#[tokio::test]
async fn skips_work_if_another_hook_already_requested_retry() {
    let (backoff, strategy) = recording(5);
    let sleeper = RecordingSleeper::default();
    let error = throttled("x");
    let attempt = ModelAttempt {
        retry: true,
        ..failed(&error, 1)
    };
    assert!(run(&strategy, attempt, &sleeper).await);
    assert!(sleeper.calls().is_empty());
    assert!(contexts(&backoff).is_empty());
}

#[tokio::test]
async fn clears_backoff_state_at_the_start_of_each_new_turn() {
    let (backoff, strategy) = recording(5);
    let sleeper = RecordingSleeper::default();
    let error = throttled("x");
    run(&strategy, failed(&error, 1), &sleeper).await;
    run(&strategy, failed(&error, 1), &sleeper).await;
    assert_eq!(contexts(&backoff)[1], (1, None));
}

#[tokio::test]
async fn passes_backoff_context_with_attempt_and_last_delay_ms_to_the_backoff_strategy() {
    let (backoff, strategy) = recording(5);
    let sleeper = RecordingSleeper::default();
    let error = throttled("x");
    run(&strategy, failed(&error, 1), &sleeper).await;
    assert_eq!(contexts(&backoff), [(1, None)]);
    run(&strategy, failed(&error, 2), &sleeper).await;
    assert_eq!(contexts(&backoff), [(1, None), (2, Some(ms(5)))]);
}

#[tokio::test]
async fn clears_per_turn_state_on_attempt_1_even_when_a_prior_hook_already_set_event_retry() {
    let (backoff, strategy) = recording(5);
    let sleeper = RecordingSleeper::default();
    let error = throttled("x");
    run(&strategy, failed(&error, 1), &sleeper).await;
    let already = ModelAttempt {
        retry: true,
        ..failed(&error, 1)
    };
    run(&strategy, already, &sleeper).await;
    run(&strategy, failed(&error, 2), &sleeper).await;
    assert_eq!(contexts(&backoff)[1], (2, None));
}

#[tokio::test]
async fn lets_the_retryable_classifier_expand_the_retryable_set() {
    let classify: IsRetryable = IsRetryable::new(|error: &Error| {
        DefaultModelRetryStrategy::is_default_retryable(error) || error.to_string() == "custom"
    });
    let strategy = DefaultModelRetryStrategy::new(
        DefaultModelRetryStrategyOptions::builder()
            .max_attempts(3)
            .backoff(Arc::new(ConstantBackoff::new(ConstantBackoffOptions { delay: ms(10) })))
            .is_retryable(classify)
            .build(),
    )
    .unwrap();
    let sleeper = RecordingSleeper::default();
    let error = Error::other("custom");
    assert!(run(&strategy, failed(&error, 1), &sleeper).await);
    let throttle = throttled("x");
    assert!(run(&strategy, failed(&throttle, 1), &sleeper).await);
}

struct PickyStrategy(DefaultModelRetryStrategy);

#[async_trait]
impl ModelRetryStrategy for PickyStrategy {
    fn name(&self) -> &str {
        "test:picky"
    }

    async fn compute_retry_decision(&self, context: &ModelRetryContext<'_>) -> Result<RetryDecision> {
        if context.error.to_string() == "skip" {
            return Ok(RetryDecision::NoRetry);
        }
        self.0.compute_retry_decision(context).await
    }

    fn on_first_model_attempt(&self) {
        self.0.on_first_model_attempt();
    }
}

#[tokio::test]
async fn short_circuits_without_retry_when_compute_retry_decision_returns_retry_false_for_a_non_max_reason() {
    let strategy = PickyStrategy(constant(5, ms(10)));
    let sleeper = RecordingSleeper::default();
    let skip = throttled("skip");
    assert!(!run(&strategy, failed(&skip, 1), &sleeper).await);
    let other = throttled("other");
    assert!(run(&strategy, failed(&other, 1), &sleeper).await);
}

#[tokio::test]
async fn the_default_backoff_grows_from_four_seconds() {
    let strategy = DefaultModelRetryStrategy::default();
    let error = throttled("x");
    let context = ModelRetryContext::new(&error, 1);
    let RetryDecision::Retry { wait, .. } = strategy.compute_retry_decision(&context).await.unwrap() else {
        panic!("expected a retry");
    };
    assert!(wait <= Duration::from_secs(4));
}
