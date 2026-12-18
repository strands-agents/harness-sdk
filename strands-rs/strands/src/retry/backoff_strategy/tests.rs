use super::*;

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

fn ctx(attempt: u32) -> BackoffContext {
    BackoffContext::new(NonZeroU32::new(attempt).unwrap())
}

fn linear(options: LinearBackoffOptions) -> LinearBackoff {
    LinearBackoff::new(options).with_random(|| 0.5)
}

fn exponential(options: ExponentialBackoffOptions) -> ExponentialBackoff {
    ExponentialBackoff::new(options).unwrap().with_random(|| 0.5)
}

#[test]
fn returns_the_configured_delay_regardless_of_attempt() {
    let backoff = ConstantBackoff::new(ConstantBackoffOptions { delay: ms(250) });
    assert_eq!(backoff.next_delay(&ctx(1)), ms(250));
    assert_eq!(backoff.next_delay(&ctx(5)), ms(250));
}

#[test]
fn defaults_delay_ms_to_1000() {
    assert_eq!(ConstantBackoff::default().next_delay(&ctx(1)), ms(1000));
}

#[test]
fn grows_as_base_ms_times_attempt() {
    let backoff = linear(
        LinearBackoffOptions::builder()
            .base(ms(100))
            .jitter(JitterKind::None)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(1)), ms(100));
    assert_eq!(backoff.next_delay(&ctx(2)), ms(200));
    assert_eq!(backoff.next_delay(&ctx(3)), ms(300));
}

#[test]
fn clamps_to_max_ms_before_jitter() {
    let backoff = linear(
        LinearBackoffOptions::builder()
            .base(ms(1000))
            .max(ms(2500))
            .jitter(JitterKind::None)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(10)), ms(2500));
}

#[test]
fn applies_full_jitter_by_default_math_random_times_raw() {
    let backoff = linear(LinearBackoffOptions::builder().base(ms(100)).build());
    assert_eq!(backoff.next_delay(&ctx(4)), ms(200));
}

#[test]
fn grows_as_base_ms_times_multiplier_to_the_attempt_minus_1() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .jitter(JitterKind::None)
            .build(),
    );
    let delays: Vec<_> = (1..=4).map(|attempt| backoff.next_delay(&ctx(attempt))).collect();
    assert_eq!(delays, [ms(100), ms(200), ms(400), ms(800)]);
}

#[test]
fn honors_custom_multiplier() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .multiplier(3.0)
            .jitter(JitterKind::None)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(3)), ms(900));
}

#[test]
fn clamps_to_max_ms() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .max(ms(500))
            .jitter(JitterKind::None)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(10)), ms(500));
}

#[test]
fn applies_full_jitter_by_default() {
    let backoff = exponential(ExponentialBackoffOptions::builder().base(ms(100)).build());
    assert_eq!(backoff.next_delay(&ctx(3)), ms(200));
}

#[test]
fn applies_equal_jitter_as_raw_half_plus_random_times_raw_half() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .jitter(JitterKind::Equal)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(2)), ms(150));
}

#[test]
fn applies_no_jitter_when_set_to_none() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .jitter(JitterKind::None)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(3)), ms(400));
}

#[test]
fn falls_back_to_full_jitter_for_decorrelated_when_last_delay_ms_missing() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .jitter(JitterKind::Decorrelated)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(3)), ms(200));
}

#[test]
fn applies_decorrelated_jitter_as_uniform_base_ms_to_min_max_ms_last_delay_ms_times_3() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .max(ms(10_000))
            .jitter(JitterKind::Decorrelated)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(2).with_last_delay(ms(200))), ms(350));
}

#[test]
fn caps_decorrelated_upper_at_max_ms() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .max(ms(500))
            .jitter(JitterKind::Decorrelated)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(2).with_last_delay(ms(1000))), ms(300));
}

#[test]
fn floors_decorrelated_upper_at_base_ms_when_last_delay_times_3_is_below_base_ms() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .max(ms(500))
            .jitter(JitterKind::Decorrelated)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(2).with_last_delay(ms(10))), ms(100));
}

#[test]
fn saturates_instead_of_overflowing_for_huge_attempts() {
    let backoff = exponential(ExponentialBackoffOptions::builder().jitter(JitterKind::None).build());
    assert_eq!(backoff.next_delay(&ctx(u32::MAX)), Duration::from_secs(30));
}

#[test]
fn default_jitter_stays_within_the_raw_delay() {
    let backoff = ExponentialBackoff::default();
    for attempt in 1..=10 {
        assert!(backoff.next_delay(&ctx(attempt)) <= Duration::from_secs(30));
    }
}

#[test]
fn exponential_backoff_multiplier_rejects() {
    for (multiplier, got) in [(-1.0, "-1"), (f64::INFINITY, "Infinity"), (f64::NAN, "NaN")] {
        let error =
            ExponentialBackoff::new(ExponentialBackoffOptions::builder().multiplier(multiplier).build()).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("ExponentialBackoff: multiplier must be a non-negative finite number (got {got})"),
        );
    }
}

#[test]
fn accepts_infinity_as_no_cap() {
    let linear = linear(
        LinearBackoffOptions::builder()
            .base(ms(100))
            .max(Duration::MAX)
            .jitter(JitterKind::None)
            .build(),
    );
    let exponential = exponential(
        ExponentialBackoffOptions::builder()
            .base(ms(100))
            .max(Duration::MAX)
            .jitter(JitterKind::None)
            .build(),
    );
    let backoffs: [&dyn BackoffStrategy; 2] = [&linear, &exponential];
    for backoff in backoffs {
        assert_eq!(
            [1, 2].map(|attempt| backoff.next_delay(&ctx(attempt))),
            [ms(100), ms(200)]
        );
    }
}

#[test]
fn returns_max_ms_for_multiplier() {
    for multiplier in [2.0, 1.5] {
        let backoff = exponential(
            ExponentialBackoffOptions::builder()
                .base(ms(500))
                .max(ms(60_000))
                .multiplier(multiplier)
                .jitter(JitterKind::None)
                .build(),
        );
        assert_eq!(backoff.next_delay(&ctx(2000)), ms(60_000), "multiplier {multiplier}");
    }
}

#[test]
fn stays_finite_for_multiplier_with_uncapped_max_ms() {
    let jitters = [
        JitterKind::None,
        JitterKind::Full,
        JitterKind::Equal,
        JitterKind::Decorrelated,
    ];
    for jitter in jitters {
        for multiplier in [2.0, 10.0] {
            let backoff = exponential(
                ExponentialBackoffOptions::builder()
                    .max(Duration::MAX)
                    .multiplier(multiplier)
                    .jitter(jitter)
                    .build(),
            );
            let delay = backoff.next_delay(&ctx(2000).with_last_delay(Duration::MAX));
            assert!(delay > Duration::ZERO, "{jitter:?} multiplier {multiplier}");
        }
    }
}

#[test]
fn keeps_a_zero_base_ms_at_zero() {
    let backoff = exponential(
        ExponentialBackoffOptions::builder()
            .base(Duration::ZERO)
            .max(ms(60_000))
            .multiplier(1.5)
            .jitter(JitterKind::None)
            .build(),
    );
    assert_eq!(backoff.next_delay(&ctx(2000)), Duration::ZERO);
}
