//! `auto_reconnect`: rebuilding a dropped session around a tool call and resending it once, with
//! per-call cancellation. Ports strands-py `test_mcp_client_reconnect.py` and
//! `test_mcp_client_reconnect_cancellation.py`.

use std::sync::atomic::Ordering;
use std::time::Duration;

use tokio::sync::Notify;
use tokio::time::Instant;

use super::*;
use crate::mcp::{McpCallToolOptions, McpConnectionState, McpToolConfig};
use crate::test_support::record_logs;

/// A restartable server: every connect opens a duplex proxy to a fresh session that
/// [`drop_sessions`](Self::drop_sessions) cuts. Connects can be refused or slowed, and each is
/// served by the next queued server, then by the default one.
#[derive(Clone)]
struct Restartable(Arc<RestartState>);

struct RestartState {
    server: TestServer,
    queued: Mutex<VecDeque<TestServer>>,
    starts: AtomicUsize,
    refusals: Mutex<usize>,
    connect_delay: Mutex<Duration>,
    drops: Notify,
}

impl Restartable {
    fn new(server: TestServer) -> Self {
        Self(Arc::new(RestartState {
            server,
            queued: Mutex::default(),
            starts: AtomicUsize::new(0),
            refusals: Mutex::new(0),
            connect_delay: Mutex::default(),
            drops: Notify::new(),
        }))
    }

    fn transport(&self) -> McpTransport {
        let state = self.0.clone();
        McpTransport::from_fn(move || {
            let state = state.clone();
            async move {
                state.starts.fetch_add(1, Ordering::SeqCst);
                let delay = *state.connect_delay.lock().unwrap();
                tokio::time::sleep(delay).await;
                let refused = {
                    let mut left = state.refusals.lock().unwrap();
                    let refused = *left > 0;
                    if refused && *left != usize::MAX {
                        *left -= 1;
                    }
                    refused
                };
                if refused {
                    return Err::<DuplexStream, BoxError>("connection refused".into());
                }
                let server = state.queued.lock().unwrap().pop_front();
                let mut server_end = serve_duplex(server.unwrap_or_else(|| state.server.clone()));
                let (client_end, mut proxy_end) = tokio::io::duplex(1 << 16);
                tokio::spawn(async move {
                    tokio::select! {
                        _ = tokio::io::copy_bidirectional(&mut proxy_end, &mut server_end) => {}
                        () = state.drops.notified() => {}
                    }
                });
                Ok(client_end)
            }
        })
    }

    fn client(&self) -> McpClient {
        self.client_with(McpClientOptions {
            auto_reconnect: true,
            ..McpClientOptions::default()
        })
    }

    fn client_with(&self, options: McpClientOptions) -> McpClient {
        McpClient::new(McpClientConfig {
            transport: Some(self.transport()),
            options,
            ..McpClientConfig::default()
        })
        .unwrap()
    }

    fn starts(&self) -> usize {
        self.0.starts.load(Ordering::SeqCst)
    }

    /// Refuses the next `count` connects; `usize::MAX` refuses them all.
    fn refuse(&self, count: usize) {
        *self.0.refusals.lock().unwrap() = count;
    }

    fn slow_connects(&self, delay: Duration) {
        *self.0.connect_delay.lock().unwrap() = delay;
    }

    fn serve_next(&self, server: TestServer) {
        self.0.queued.lock().unwrap().push_back(server);
    }

    /// Cuts every open session and waits until `client` sees its transport close.
    async fn drop_sessions(&self, client: &McpClient) {
        self.0.drops.notify_waiters();
        let peer = client.client().unwrap();
        while !peer.is_transport_closed() {
            tokio::task::yield_now().await;
        }
    }
}

fn echo_tool(client: &McpClient) -> McpTool {
    McpTool::new(McpToolConfig {
        name: "echo".to_owned(),
        description: String::new(),
        input_schema: json!({}),
        output_schema: None,
        annotations: None,
        client: client.clone(),
    })
}

async fn call(client: &McpClient) -> crate::Result<JsonValue> {
    call_with(client, McpCallToolOptions::default()).await
}

async fn call_with(client: &McpClient, options: McpCallToolOptions) -> crate::Result<JsonValue> {
    client
        .call_tool(&echo_tool(client), json!({"value": "hi"}), options)
        .await
}

fn spawn_call(client: &McpClient, signal: Option<CancelSignal>) -> tokio::task::JoinHandle<crate::Result<JsonValue>> {
    let client = client.clone();
    tokio::spawn(async move {
        let options = McpCallToolOptions {
            cancel_signal: signal,
            ..McpCallToolOptions::default()
        };
        call_with(&client, options).await
    })
}

fn with_signal() -> (CancelHandle, McpCallToolOptions) {
    let handle = CancelHandle::new();
    let options = McpCallToolOptions {
        cancel_signal: Some(handle.signal()),
        ..McpCallToolOptions::default()
    };
    (handle, options)
}

fn session_ready(client: &McpClient) -> bool {
    client.connection_state() == McpConnectionState::Connected
        && client.client().is_some_and(|peer| !peer.is_transport_closed())
}

async fn connected(restartable: &Restartable) -> McpClient {
    let client = restartable.client();
    client.connect(false).await.unwrap();
    client
}

#[tokio::test(start_paused = true)]
async fn dropped_session_raises_without_auto_reconnect() {
    let restartable = Restartable::new(TestServer::new());
    let client = restartable.client_with(McpClientOptions::default());
    client.connect(false).await.unwrap();
    restartable.drop_sessions(&client).await;

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "Connection closed");
    assert_eq!(restartable.starts(), 1);
}

#[tokio::test(start_paused = true)]
async fn never_connected_client_is_not_rebuilt_even_with_auto_reconnect() {
    let restartable = Restartable::new(TestServer::new());
    restartable.refuse(usize::MAX);
    let client = restartable.client();
    let started = Instant::now();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "connection refused");
    assert_eq!(restartable.starts(), 1);
    assert_eq!(started.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn call_tool_reconnects_when_session_dropped_between_calls() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;

    let result = call(&client).await.unwrap();

    assert_eq!(first_text(&result), "hi");
    assert!(session_ready(&client));
    assert_eq!(restartable.starts(), 2);
    assert_eq!(server.calls(), ["echo"]);
}

#[tokio::test(start_paused = true)]
async fn call_tool_retries_once_after_mid_call_drop() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    server.script_calls([CallScript::Hold]);
    let pending = spawn_call(&client, None);
    while server.calls().is_empty() {
        tokio::task::yield_now().await;
    }

    restartable.drop_sessions(&client).await;

    assert_eq!(first_text(&pending.await.unwrap().unwrap()), "hi");
    assert_eq!(server.calls(), ["echo", "echo"]);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn typescript_server_session_not_found_triggers_reconnect() {
    let server = TestServer::new();
    server.script_calls([CallScript::Fail(-32001, "Session not found")]);
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;

    let result = call(&client).await.unwrap();

    assert_eq!(first_text(&result), "hi");
    assert_eq!(server.calls().len(), 2);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn session_terminated_error_triggers_reconnect() {
    let server = TestServer::new();
    server.script_calls([CallScript::Fail(-32600, "Session terminated")]);
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;

    let result = call(&client).await.unwrap();

    assert_eq!(first_text(&result), "hi");
    assert_eq!(server.calls().len(), 2);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn retries_at_most_once() {
    let server = TestServer::new();
    let terminated = CallScript::Fail(-32600, "Session terminated");
    server.script_calls([terminated.clone(), terminated.clone(), terminated]);
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "Session terminated");
    assert_eq!(server.calls().len(), 2);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn tool_errors_are_not_retried() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    let fail = tool_named(&client, "fail").await;
    let protocol_error = tool_named(&client, "protocol_error").await;

    let result = client
        .call_tool(&fail, empty_args(), McpCallToolOptions::default())
        .await
        .unwrap();
    let error = client
        .call_tool(&protocol_error, empty_args(), McpCallToolOptions::default())
        .await
        .unwrap_err();

    assert_eq!(result["isError"], json!(true));
    assert_eq!(error.to_string(), "boom");
    assert_eq!(server.calls(), ["fail", "protocol_error"]);
    assert_eq!(restartable.starts(), 1);
}

#[tokio::test(start_paused = true)]
async fn closed_connection_on_a_live_session_is_not_rebuilt() {
    let server = TestServer::new();
    let closed = CallScript::Fail(-32000, "Connection closed");
    server.script_calls([closed.clone(), closed]);
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    let (logs, _guard) = record_logs();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "Connection closed");
    assert_eq!(server.calls().len(), 2);
    assert_eq!(restartable.starts(), 1);
    assert!(
        logs.text()
            .contains("tool_name=<echo>, error=<Connection closed> | mcp session lost, retrying tool call once")
    );
}

#[tokio::test(start_paused = true)]
async fn failed_reconnect_returns_error_result_and_next_call_tries_again() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "connection refused");
    assert!(!session_ready(&client));
    assert!(server.calls().is_empty());

    restartable.refuse(0);
    let result = call(&client).await.unwrap();

    assert_eq!(first_text(&result), "hi");
    assert!(session_ready(&client));
    assert_eq!(restartable.starts(), 1 + 4 + 1);
}

#[tokio::test(start_paused = true)]
async fn reconnect_backs_off_while_server_is_still_restarting() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(2);
    let started = Instant::now();

    let result = call(&client).await.unwrap();

    assert_eq!(first_text(&result), "hi");
    assert_eq!(started.elapsed(), Duration::from_millis(500 + 1000));
    assert_eq!(restartable.starts(), 4);
    assert_eq!(server.calls().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn reconnect_gives_up_after_max_attempts() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let started = Instant::now();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "connection refused");
    assert_eq!(started.elapsed(), Duration::from_millis(500 + 1000 + 2000));
    assert_eq!(restartable.starts(), 1 + 4);
    assert!(!session_ready(&client));
    assert!(server.calls().is_empty());
}

#[tokio::test(start_paused = true)]
async fn callers_queued_behind_a_failed_reconnect_fail_fast() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let started = Instant::now();

    let calls: Vec<_> = (0..4).map(|_| spawn_call(&client, None)).collect();
    for pending in calls {
        assert_eq!(pending.await.unwrap().unwrap_err().to_string(), "connection refused");
    }

    assert_eq!(started.elapsed(), Duration::from_millis(3500));
    assert_eq!(restartable.starts(), 1 + 4);

    // Within the cooldown a rebuild makes a single attempt.
    call(&client).await.unwrap_err();
    assert_eq!(restartable.starts(), 1 + 4 + 1);
    assert_eq!(started.elapsed(), Duration::from_millis(3500));

    // Once the cooldown has passed the next call backs off again.
    tokio::time::sleep(Duration::from_secs(5)).await;
    let later = Instant::now();
    call(&client).await.unwrap_err();
    assert_eq!(restartable.starts(), 1 + 4 + 1 + 4);
    assert_eq!(later.elapsed(), Duration::from_millis(3500));

    // A successful connect (here a manual one) disarms the cooldown.
    restartable.refuse(0);
    client.connect(true).await.unwrap();
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let disarmed = Instant::now();
    call(&client).await.unwrap_err();
    assert_eq!(disarmed.elapsed(), Duration::from_millis(3500));
}

#[tokio::test(start_paused = true)]
async fn concurrent_calls_share_one_reconnect() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;

    let calls: Vec<_> = (0..8).map(|_| spawn_call(&client, None)).collect();
    for pending in calls {
        assert_eq!(first_text(&pending.await.unwrap().unwrap()), "hi");
    }

    assert_eq!(restartable.starts(), 2);
    assert_eq!(server.calls().len(), 8);
}

#[tokio::test(start_paused = true)]
async fn call_tool_waits_for_another_callers_reconnect() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.slow_connects(Duration::from_secs(1));

    let first = spawn_call(&client, None);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let second = spawn_call(&client, None);

    assert_eq!(first_text(&first.await.unwrap().unwrap()), "hi");
    assert_eq!(first_text(&second.await.unwrap().unwrap()), "hi");
    assert_eq!(restartable.starts(), 2);
    assert_eq!(server.calls().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn stop_during_reconnect_leaves_client_stopped() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.slow_connects(Duration::from_secs(1));
    let pending = spawn_call(&client, None);
    tokio::time::sleep(Duration::from_millis(500)).await;

    client.disconnect().await.unwrap();

    assert_eq!(
        pending.await.unwrap().unwrap_err().to_string(),
        "MCP client disconnected"
    );
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert_eq!(client.connection_state(), McpConnectionState::Disconnected);
    assert!(client.client().is_none());
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn user_stop_is_not_undone_by_reconnect() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected(&restartable).await;
    client.disconnect().await.unwrap();
    restartable.refuse(usize::MAX);
    let started = Instant::now();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "connection refused");
    assert_eq!(restartable.starts(), 2);
    assert_eq!(started.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn concurrent_session_terminated_failures_share_one_reconnect() {
    let terminated = TestServer::new();
    terminated.script_calls((0..8).map(|_| CallScript::Fail(-32600, "Session terminated")));
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    restartable.serve_next(terminated.clone());
    let client = connected(&restartable).await;

    let calls: Vec<_> = (0..4).map(|_| spawn_call(&client, None)).collect();
    for pending in calls {
        assert_eq!(first_text(&pending.await.unwrap().unwrap()), "hi");
    }

    assert_eq!(restartable.starts(), 2);
    assert_eq!(terminated.calls().len(), 4);
    assert_eq!(server.calls().len(), 4);
}

#[tokio::test(start_paused = true)]
async fn tool_error_mentioning_session_is_not_treated_as_lost_session() {
    let server = TestServer::new();
    server.script_calls([CallScript::Fail(-32603, "browser session not found")]);
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "browser session not found");
    assert_eq!(server.calls().len(), 1);
    assert_eq!(restartable.starts(), 1);
}

#[tokio::test(start_paused = true)]
async fn in_flight_call_survives_another_callers_reconnect() {
    let first_session = TestServer::new();
    first_session.script_calls([CallScript::Hold, CallScript::Fail(-32600, "Session terminated")]);
    let restartable = Restartable::new(TestServer::new());
    restartable.serve_next(first_session.clone());
    let client = connected(&restartable).await;
    let slow = spawn_call(&client, None);
    while first_session.calls().is_empty() {
        tokio::task::yield_now().await;
    }

    let reconnecting = call(&client).await.unwrap();

    assert_eq!(first_text(&reconnecting), "hi");
    let slow = tokio::time::timeout(Duration::from_secs(60), slow).await.unwrap();
    assert_eq!(first_text(&slow.unwrap().unwrap()), "hi");
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn lists_tools_during_a_rebuild() {
    let restartable = Restartable::new(TestServer::new());
    let client = restartable.client_with(McpClientOptions {
        auto_reconnect: true,
        continue_on_error: true,
        ..McpClientOptions::default()
    });
    let listed = names(&client.list_tools().await.unwrap());
    restartable.drop_sessions(&client).await;
    restartable.slow_connects(Duration::from_secs(1));
    let pending = spawn_call(&client, None);
    tokio::time::sleep(Duration::from_millis(500)).await;

    assert_eq!(names(&client.list_tools().await.unwrap()), listed);
    pending.await.unwrap().unwrap();
    assert_eq!(client.connection_state(), McpConnectionState::Connected);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn rebuilds_a_failed_session_under_continue_on_error() {
    let restartable = Restartable::new(TestServer::new());
    let client = restartable.client_with(McpClientOptions {
        auto_reconnect: true,
        continue_on_error: true,
        ..McpClientOptions::default()
    });
    client.connect(false).await.unwrap();
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);

    let error = call(&client).await.unwrap_err();

    assert_eq!(
        error.to_string(),
        "MCP server failed to connect. Call connect(true) to retry."
    );
    assert_eq!(client.connection_state(), McpConnectionState::Failed);
    restartable.refuse(0);
    assert_eq!(first_text(&call(&client).await.unwrap()), "hi");
    assert_eq!(client.connection_state(), McpConnectionState::Connected);
}

#[tokio::test(start_paused = true)]
async fn one_shot_transport_cannot_be_rebuilt() {
    let client = McpClient::new(McpClientConfig {
        transport: Some(McpTransport::new(serve_duplex(TestServer::new()))),
        options: McpClientOptions {
            auto_reconnect: true,
            ..McpClientOptions::default()
        },
        ..McpClientConfig::default()
    })
    .unwrap();
    client.connect(false).await.unwrap();
    let manual = client.connect(true).await.unwrap_err().to_string();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), manual);
}

// test_mcp_client_reconnect_cancellation.py

#[tokio::test(start_paused = true)]
async fn call_tool_presignalled_cancellation_skips_reconnect() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let (_handle, signal) = cancelled("cancelled");

    let error = spawn_call(&client, Some(signal)).await.unwrap().unwrap_err();

    assert_eq!(error.to_string(), "cancelled");
    assert_eq!(restartable.starts(), 1);
    assert!(server.calls().is_empty());

    restartable.refuse(0);
    let (_handle, options) = with_signal();
    assert_eq!(first_text(&call_with(&client, options).await.unwrap()), "hi");
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn call_tool_cancellation_during_failed_reconnect() {
    for session_dropped in [false, true] {
        let server = TestServer::new();
        let restartable = Restartable::new(server.clone());
        let client = connected(&restartable).await;
        if session_dropped {
            restartable.drop_sessions(&client).await;
        } else {
            server.script_calls([CallScript::Fail(-32600, "Session terminated")]);
        }
        restartable.slow_connects(Duration::from_secs(1));
        restartable.refuse(1);
        let (handle, options) = with_signal();
        let pending = {
            let client = client.clone();
            tokio::spawn(async move { call_with(&client, options).await })
        };
        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel(&handle, "cancelled");

        let error = pending.await.unwrap().unwrap_err();

        assert_eq!(error.to_string(), "cancelled", "session_dropped={session_dropped}");
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert_eq!(restartable.starts(), 2, "session_dropped={session_dropped}");

        // The cancelled rebuild armed no cooldown: the next caller gets the full backoff.
        restartable.slow_connects(Duration::ZERO);
        restartable.refuse(1);
        let started = Instant::now();
        assert_eq!(first_text(&call(&client).await.unwrap()), "hi");
        assert_eq!(restartable.starts(), 4, "session_dropped={session_dropped}");
        assert_eq!(started.elapsed(), Duration::from_millis(500));
    }
}

#[tokio::test(start_paused = true)]
async fn call_tool_cancellation_interrupts_reconnect_backoff() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let (handle, options) = with_signal();
    let pending = {
        let client = client.clone();
        tokio::spawn(async move { call_with(&client, options).await })
    };
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(restartable.starts(), 2);

    cancel(&handle, "cancelled");

    assert_eq!(pending.await.unwrap().unwrap_err().to_string(), "cancelled");
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert_eq!(restartable.starts(), 2);
    assert!(server.calls().is_empty());

    restartable.refuse(0);
    assert_eq!(first_text(&call(&client).await.unwrap()), "hi");
    assert_eq!(restartable.starts(), 3);
}

#[tokio::test(start_paused = true)]
async fn call_tool_cancellation_during_successful_reconnect_preserves_session() {
    for session_dropped in [false, true] {
        let server = TestServer::new();
        let restartable = Restartable::new(server.clone());
        let client = connected(&restartable).await;
        if session_dropped {
            restartable.drop_sessions(&client).await;
        } else {
            server.script_calls([CallScript::Fail(-32600, "Session terminated")]);
        }
        restartable.slow_connects(Duration::from_secs(1));
        let (handle, options) = with_signal();
        let pending = {
            let client = client.clone();
            tokio::spawn(async move { call_with(&client, options).await })
        };
        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel(&handle, "cancelled");

        let error = pending.await.unwrap().unwrap_err();

        assert_eq!(error.to_string(), "cancelled", "session_dropped={session_dropped}");
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(session_ready(&client), "session_dropped={session_dropped}");
        let expected_calls = usize::from(!session_dropped);
        assert_eq!(
            server.calls().len(),
            expected_calls,
            "session_dropped={session_dropped}"
        );

        assert_eq!(first_text(&call(&client).await.unwrap()), "hi");
        assert_eq!(restartable.starts(), 2, "session_dropped={session_dropped}");
    }
}

#[tokio::test(start_paused = true)]
async fn call_tool_cancellation_while_waiting_preserves_other_callers_reconnect() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.slow_connects(Duration::from_secs(1));
    let other = spawn_call(&client, None);
    tokio::time::sleep(Duration::from_millis(250)).await;
    let (handle, options) = with_signal();
    let waiting = {
        let client = client.clone();
        tokio::spawn(async move { call_with(&client, options).await })
    };
    tokio::time::sleep(Duration::from_millis(250)).await;

    cancel(&handle, "cancelled");

    assert_eq!(waiting.await.unwrap().unwrap_err().to_string(), "cancelled");
    assert!(!other.is_finished());
    assert_eq!(first_text(&other.await.unwrap().unwrap()), "hi");
    assert_eq!(restartable.starts(), 2);
    assert_eq!(server.calls().len(), 1);
}
