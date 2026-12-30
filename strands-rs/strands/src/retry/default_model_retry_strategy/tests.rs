use std::future::pending;

use super::*;
use crate::cancel::{CancelHandle, CancelOptions};
use crate::error::{EmptyToolUseError, ModelNetworkError, ModelThrottledError};
use crate::retry::backoff_strategy::{ConstantBackoff, ConstantBackoffOptions};
use crate::retry::model_retry_strategy::{ModelAttempt, Sleeper, TokioSleeper, retry_model};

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
        attempt_count,
        retry: false,
        cancel_signal: None,
    }
}

async fn run(strategy: &dyn ModelRetryStrategy, attempt: ModelAttempt<'_>, sleeper: &RecordingSleeper) -> bool {
    retry_model(strategy, attempt, sleeper).await.unwrap()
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
    assert!(retry_model(&strategy, failed(&error, 1), &TokioSleeper).await.unwrap());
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
async fn retries_an_error_without_backoff_at_once_counting_it_toward_max_attempts() {
    let (backoff, strategy) = recording(4);
    let sleeper = RecordingSleeper::default();
    let empty = EmptyToolUseError::new().into();
    let throttle = throttled("x");
    assert!(run(&strategy, failed(&throttle, 1), &sleeper).await);
    assert!(run(&strategy, failed(&empty, 2), &sleeper).await);
    assert!(run(&strategy, failed(&throttle, 3), &sleeper).await);
    assert!(!run(&strategy, failed(&empty, 4), &sleeper).await);
    assert_eq!(sleeper.calls(), [ms(5), Duration::ZERO, ms(5)]);
    // The immediate retry advances neither the backoff attempt nor the last delay.
    assert_eq!(contexts(&backoff), [(1, None), (2, Some(ms(5)))]);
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
    let retry = retry_model(&strategy, attempt, &NeverSleeper);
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
        attempt_count: 1,
        retry: false,
        cancel_signal: None,
    };
    assert!(!run(&strategy, attempt, &sleeper).await);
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
    // The other hook's retry does not advance the backoff attempt.
    assert_eq!(contexts(&backoff)[1], (1, None));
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
            .should_backoff(ShouldBackoff::new(|error: &Error| error.to_string() != "custom"))
            .build(),
    )
    .unwrap();
    let sleeper = RecordingSleeper::default();
    let error = Error::other("custom");
    assert!(run(&strategy, failed(&error, 1), &sleeper).await);
    let throttle = throttled("x");
    assert!(run(&strategy, failed(&throttle, 1), &sleeper).await);
    // The should_backoff option lets the custom error skip the wait.
    assert_eq!(sleeper.calls(), [Duration::ZERO, ms(10)]);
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

#[tokio::test]
async fn does_not_retry_connection_refused_model_network_error() {
    let refused: Error = ModelNetworkError::new("Connection error (http://127.0.0.1:9/v1): connection refused.")
        .with_source(std::io::Error::from(std::io::ErrorKind::ConnectionRefused))
        .into();
    assert!(!DefaultModelRetryStrategy::is_default_retryable(&refused));
    let strategy = DefaultModelRetryStrategy::default();
    let context = ModelRetryContext::new(&refused, 1);
    assert_eq!(
        strategy.compute_retry_decision(&context).await.unwrap(),
        RetryDecision::NoRetry
    );

    // Transient network errors (e.g. connection reset) remain retryable.
    let reset: Error = ModelNetworkError::new("Connection error (http://127.0.0.1:8080/v1).")
        .with_source(std::io::Error::from(std::io::ErrorKind::ConnectionReset))
        .into();
    assert!(DefaultModelRetryStrategy::is_default_retryable(&reset));
}
