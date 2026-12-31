//! `auto_reconnect`: rebuilding a dropped session around a tool call and resending it once, with
//! per-call cancellation. Ports strands-ts `src/mcp/__tests__/client-reconnect.test.ts`.

use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::time::Duration;

use rmcp::RoleClient;
use rmcp::model::{ClientJsonRpcMessage, ClientRequest};
use rmcp::service::{RxJsonRpcMessage, TxJsonRpcMessage};
use rmcp::transport::{IntoTransport, Transport};
use tokio::sync::Notify;
use tokio::time::Instant;

use super::*;
use crate::mcp::{McpCallToolOptions, McpConnectionState, McpError, McpSdkErrorCode, McpToolConfig};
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

async fn connected_within(restartable: &Restartable, startup_timeout: Duration) -> McpClient {
    let client = restartable.client_with(McpClientOptions {
        auto_reconnect: true,
        startup_timeout: Some(startup_timeout),
        ..McpClientOptions::default()
    });
    client.connect(false).await.unwrap();
    client
}

#[tokio::test(start_paused = true)]
async fn fails_a_call_on_a_dropped_session_without_auto_reconnect() {
    let restartable = Restartable::new(TestServer::new());
    let client = restartable.client_with(McpClientOptions::default());
    client.connect(false).await.unwrap();
    restartable.drop_sessions(&client).await;

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "Connection closed");
    assert_eq!(restartable.starts(), 1);
}

#[tokio::test(start_paused = true)]
async fn does_not_rebuild_a_client_that_never_connected() {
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
async fn reconnects_when_the_session_dropped_between_calls() {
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
async fn retries_once_after_the_connection_drops_mid_call() {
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
async fn replaces_a_session_the_server_no_longer_knows() {
    for (code, message) in [
        (-32001, "Session not found"),
        (-32004, "Session not found or expired"),
        (-32600, "Session terminated"),
    ] {
        let server = TestServer::new();
        server.script_calls([CallScript::Fail(code, message)]);
        let restartable = Restartable::new(server.clone());
        let client = connected(&restartable).await;

        let result = call(&client).await.unwrap();

        assert_eq!(first_text(&result), "hi", "{message}");
        assert_eq!(server.calls().len(), 2, "{message}");
        assert_eq!(restartable.starts(), 2, "{message}");
    }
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
async fn does_not_retry_a_call_that_already_rebuilt_the_session() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    let terminated = CallScript::Fail(-32600, "Session terminated");
    server.script_calls([terminated.clone(), terminated]);

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "Session terminated");
    assert_eq!(server.calls().len(), 1);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn does_not_retry_tool_errors() {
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
async fn does_not_resend_a_json_rpc_connection_closed_reply() {
    let server = TestServer::new();
    let closed = CallScript::Fail(-32000, "Connection closed");
    server.script_calls([closed.clone(), closed]);
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    let (logs, _guard) = record_logs();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "Connection closed");
    assert_eq!(server.calls().len(), 1);
    assert_eq!(restartable.starts(), 1);
    assert!(!logs.text().contains("mcp session lost"));
}

#[tokio::test]
async fn does_not_resend_a_tool_call_the_server_answered_with_an_http_error() {
    let server = TestServer::new();
    let options = server::HttpOptions {
        tool_call_status: Some(500),
        ..server::HttpOptions::default()
    };
    let http = server::serve_http_with(server.clone(), options).await;
    let client = McpClient::new(McpClientConfig {
        url: Some(http.url("/mcp")),
        options: McpClientOptions {
            auto_reconnect: true,
            ..McpClientOptions::default()
        },
        ..McpClientConfig::default()
    })
    .unwrap();
    client.connect(false).await.unwrap();

    let error = call(&client).await.unwrap_err();

    let crate::Error::Mcp(McpError::Sdk { code, message, .. }) = &error else {
        panic!("expected an SDK error, got {error:?}");
    };
    assert_eq!(*code, McpSdkErrorCode::ClientHttpNotImplemented);
    assert!(message.ends_with("HTTP 500"), "{message}");
    assert_eq!(server.calls(), ["echo"]);
    assert!(session_ready(&client));
    let sessions: HashSet<_> = http
        .recorded
        .header("/mcp", "mcp-session-id")
        .into_iter()
        .flatten()
        .collect();
    assert_eq!(sessions.len(), 1, "{sessions:?}");
}

/// Delivers a `tools/call` and then reports its send as failed, as a connection that resets after
/// the request went out does.
struct ResetAfterSend<T>(T);

impl<T: Transport<RoleClient>> Transport<RoleClient> for ResetAfterSend<T> {
    type Error = std::io::Error;

    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleClient>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
        let is_tool_call = matches!(
            &item,
            ClientJsonRpcMessage::Request(request) if matches!(request.request, ClientRequest::CallToolRequest(_))
        );
        let sent = self.0.send(item);
        async move {
            sent.await.map_err(std::io::Error::other)?;
            if is_tool_call {
                return Err(std::io::ErrorKind::ConnectionReset.into());
            }
            Ok(())
        }
    }

    fn receive(&mut self) -> impl Future<Output = Option<RxJsonRpcMessage<RoleClient>>> + Send {
        self.0.receive()
    }

    fn close(&mut self) -> impl Future<Output = Result<(), Self::Error>> + Send {
        let closing = self.0.close();
        async move { closing.await.map_err(std::io::Error::other) }
    }
}

#[tokio::test(start_paused = true)]
async fn does_not_resend_a_tool_call_whose_send_failed_in_transit() {
    let server = TestServer::new();
    let starts = Arc::new(AtomicUsize::new(0));
    let transport = McpTransport::from_fn({
        let (server, starts) = (server.clone(), starts.clone());
        move || {
            starts.fetch_add(1, Ordering::SeqCst);
            let duplex = IntoTransport::<RoleClient, _, _>::into_transport(serve_duplex(server.clone()));
            async move { Ok::<_, BoxError>(ResetAfterSend(duplex)) }
        }
    });
    let client = McpClient::new(McpClientConfig {
        transport: Some(transport),
        options: McpClientOptions {
            auto_reconnect: true,
            ..McpClientOptions::default()
        },
        ..McpClientConfig::default()
    })
    .unwrap();
    client.connect(false).await.unwrap();

    let error = call(&client).await.unwrap_err();
    tokio::time::sleep(Duration::from_secs(10)).await;

    let crate::Error::Mcp(McpError::Sdk { code, .. }) = &error else {
        panic!("expected an SDK error, got {error:?}");
    };
    assert_eq!(*code, McpSdkErrorCode::SendFailed);
    assert_eq!(server.calls(), ["echo"]);
    assert_eq!(starts.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn keeps_listed_tools_usable_after_a_failed_reconnect_and_the_next_call_tries_again() {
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
async fn backs_off_while_the_server_is_still_restarting() {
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
async fn gives_up_after_the_maximum_number_of_attempts() {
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
async fn does_not_retry_after_an_attempt_that_waited_out_the_startup_timeout() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected_within(&restartable, Duration::from_millis(100)).await;
    restartable.drop_sessions(&client).await;
    restartable.slow_connects(Duration::from_millis(500));
    restartable.refuse(usize::MAX);
    let started = Instant::now();

    let error = call(&client).await.unwrap_err();

    assert_eq!(
        error.to_string(),
        "MCP client 'strands-agents-rs-sdk' did not start in 100 ms (startup_timeout)"
    );
    assert_eq!(started.elapsed(), Duration::from_millis(100));
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn stops_retrying_once_the_next_backoff_delay_would_overrun_the_startup_timeout() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected_within(&restartable, Duration::from_millis(400)).await;
    restartable.drop_sessions(&client).await;
    restartable.slow_connects(Duration::from_millis(200));
    restartable.refuse(usize::MAX);
    let started = Instant::now();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "connection refused");
    assert_eq!(started.elapsed(), Duration::from_millis(200));
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn gives_a_later_attempt_only_what_is_left_of_the_startup_timeout() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected_within(&restartable, Duration::from_secs(2)).await;
    restartable.drop_sessions(&client).await;
    restartable.slow_connects(Duration::from_millis(300));
    restartable.refuse(1);
    let started = Instant::now();
    let pending = spawn_call(&client, None);
    // The first attempt is refused at 300 ms; the second starts after the 500 ms backoff and hangs.
    tokio::time::sleep(Duration::from_millis(500)).await;
    restartable.slow_connects(Duration::from_secs(60));

    let error = pending.await.unwrap().unwrap_err();

    assert_eq!(
        error.to_string(),
        "MCP client 'strands-agents-rs-sdk' did not start in 2000 ms (startup_timeout)"
    );
    assert_eq!(started.elapsed(), Duration::from_secs(2));
    assert_eq!(restartable.starts(), 3);
}

#[tokio::test(start_paused = true)]
async fn fails_callers_queued_behind_a_failed_reconnect_fast() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let started = Instant::now();

    let calls: Vec<_> = (0..4).map(|_| spawn_call(&client, None)).collect();
    for pending in calls {
        assert_eq!(pending.await.unwrap().unwrap_err().to_string(), "connection refused");
    }

    // The first caller backs off through 4 attempts; each queued caller then makes one.
    assert_eq!(started.elapsed(), Duration::from_millis(500 + 1000 + 2000));
    assert_eq!(restartable.starts(), 1 + 4 + 3);

    // Once the cooldown has passed the next call backs off again.
    tokio::time::sleep(Duration::from_secs(5)).await;
    let later = Instant::now();
    call(&client).await.unwrap_err();
    assert_eq!(restartable.starts(), 1 + 4 + 3 + 4);
    assert_eq!(later.elapsed(), Duration::from_millis(3500));

    // A successful connect, here a manual one, disarms the cooldown.
    restartable.refuse(0);
    client.connect(true).await.unwrap();
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let disarmed = Instant::now();
    call(&client).await.unwrap_err();
    assert_eq!(restartable.starts(), 1 + 4 + 3 + 4 + 1 + 4);
    assert_eq!(disarmed.elapsed(), Duration::from_millis(3500));
}

#[tokio::test(start_paused = true)]
async fn shares_one_reconnect_between_concurrent_calls() {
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
async fn waits_for_another_callers_reconnect_that_is_still_starting() {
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
async fn leaves_the_client_disconnected_when_disconnect_lands_during_a_reconnect() {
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
async fn leaves_the_client_disconnected_when_disconnect_lands_during_the_backoff() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let pending = spawn_call(&client, None);
    tokio::time::sleep(Duration::from_millis(250)).await;

    client.disconnect().await.unwrap();
    restartable.refuse(0);

    assert_eq!(
        pending.await.unwrap().unwrap_err().to_string(),
        "MCP client disconnected"
    );
    assert_eq!(client.connection_state(), McpConnectionState::Disconnected);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn fails_a_call_waiting_out_the_reconnect_backoff_as_soon_as_the_client_disconnects() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(usize::MAX);
    let (logs, _guard) = record_logs();
    let pending = spawn_call(&client, None);
    while !logs.text().contains("mcp reconnect failed, retrying") {
        tokio::task::yield_now().await;
    }

    client.disconnect().await.unwrap();
    let disconnected = Instant::now();

    assert_eq!(
        pending.await.unwrap().unwrap_err().to_string(),
        "MCP client disconnected"
    );
    assert_eq!(disconnected.elapsed(), Duration::ZERO);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn does_not_treat_an_explicit_disconnect_as_a_dropped_session() {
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
async fn does_not_rebuild_after_a_failed_manual_reconnect() {
    let restartable = Restartable::new(TestServer::new());
    let client = connected(&restartable).await;
    restartable.refuse(usize::MAX);
    client.connect(true).await.unwrap_err();
    let started = Instant::now();

    let error = call(&client).await.unwrap_err();

    assert_eq!(error.to_string(), "connection refused");
    assert_eq!(restartable.starts(), 3);
    assert_eq!(started.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn replaces_a_terminated_session_once_for_concurrent_calls_that_fail_on_it() {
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
async fn does_not_treat_a_tool_error_mentioning_a_session_as_a_lost_session() {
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
async fn fails_an_in_flight_call_over_to_the_session_another_caller_rebuilt() {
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
async fn lists_tools_while_a_reconnect_is_in_flight() {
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
async fn rebuilds_a_connection_that_failed_under_continue_on_error() {
    let restartable = Restartable::new(TestServer::new());
    let client = restartable.client_with(McpClientOptions {
        auto_reconnect: true,
        continue_on_error: true,
        ..McpClientOptions::default()
    });
    client.connect(false).await.unwrap();
    restartable.drop_sessions(&client).await;
    restartable.refuse(1);
    let started = Instant::now();

    assert_eq!(first_text(&call(&client).await.unwrap()), "hi");

    assert_eq!(started.elapsed(), Duration::from_millis(500));
    assert_eq!(restartable.starts(), 3);
}

#[tokio::test(start_paused = true)]
async fn rebuilds_a_client_whose_first_connect_failed_under_continue_on_error() {
    let restartable = Restartable::new(TestServer::new());
    let client = restartable.client_with(McpClientOptions {
        auto_reconnect: true,
        continue_on_error: true,
        ..McpClientOptions::default()
    });
    restartable.refuse(1);
    client.connect(false).await.unwrap();
    assert_eq!(client.connection_state(), McpConnectionState::Failed);

    assert_eq!(first_text(&call(&client).await.unwrap()), "hi");

    assert_eq!(client.connection_state(), McpConnectionState::Connected);
    assert_eq!(restartable.starts(), 2);
}

#[tokio::test(start_paused = true)]
async fn rebuilds_from_the_failed_state_on_the_next_call_under_continue_on_error() {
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

#[tokio::test]
async fn does_not_rebuild_a_legacy_sse_client() {
    let http = server::serve_http(TestServer::new(), None).await;
    let client = McpClient::new(McpClientConfig {
        transport: Some(McpTransport::sse(&http.url("/missing"), None).unwrap()),
        options: McpClientOptions {
            auto_reconnect: true,
            continue_on_error: true,
            ..McpClientOptions::default()
        },
        ..McpClientConfig::default()
    })
    .unwrap();
    client.connect(false).await.unwrap();

    let error = call(&client).await.unwrap_err();

    assert_eq!(
        error.to_string(),
        "MCP server failed to connect. Call connect(true) to retry."
    );
    assert_eq!(http.recorded.paths(), ["/missing"]);
}

#[tokio::test(start_paused = true)]
async fn says_how_to_reconnect_when_a_caller_supplied_transport_cannot_start_again() {
    let server = TestServer::new();
    let mut server_end = serve_duplex(server.clone());
    let (client_end, mut proxy_end) = tokio::io::duplex(1 << 16);
    let drops = Arc::new(Notify::new());
    tokio::spawn({
        let drops = drops.clone();
        async move {
            tokio::select! {
                _ = tokio::io::copy_bidirectional(&mut proxy_end, &mut server_end) => {}
                () = drops.notified() => {}
            }
        }
    });
    let client = McpClient::new(McpClientConfig {
        transport: Some(McpTransport::new(client_end)),
        options: McpClientOptions {
            auto_reconnect: true,
            ..McpClientOptions::default()
        },
        ..McpClientConfig::default()
    })
    .unwrap();
    client.connect(false).await.unwrap();
    let peer = client.client().unwrap();
    drops.notify_waiters();
    while !peer.is_transport_closed() {
        tokio::task::yield_now().await;
    }
    let (logs, _guard) = record_logs();
    let started = Instant::now();

    let error = call(&client).await.unwrap_err();

    assert_eq!(
        error.to_string(),
        "MCP transport already started and cannot start again; construct a new McpClient or use McpTransport::from_fn"
    );
    assert_eq!(started.elapsed(), Duration::ZERO);
    assert!(!logs.text().contains("mcp reconnect failed, retrying"));
    assert!(server.calls().is_empty());
}

// describe('cancellation')

#[tokio::test(start_paused = true)]
async fn skips_the_reconnect_for_a_call_cancelled_before_it_starts_leaving_recovery_to_a_later_call() {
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
async fn does_not_let_a_failed_attempt_mask_cancellation() {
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
async fn interrupts_the_reconnect_backoff() {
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
async fn keeps_the_shared_reconnect_and_its_backoff_going_when_one_of_its_callers_cancels() {
    let server = TestServer::new();
    let restartable = Restartable::new(server.clone());
    let client = connected(&restartable).await;
    restartable.drop_sessions(&client).await;
    restartable.refuse(2);
    let (logs, _guard) = record_logs();
    let started = Instant::now();
    let (handle, options) = with_signal();
    let cancelled = {
        let client = client.clone();
        tokio::spawn(async move { call_with(&client, options).await })
    };
    while !logs.text().contains("mcp reconnect failed, retrying") {
        tokio::task::yield_now().await;
    }
    let waiting = spawn_call(&client, None);
    tokio::time::sleep(Duration::from_millis(100)).await;

    cancel(&handle, "cancelled");

    assert_eq!(cancelled.await.unwrap().unwrap_err().to_string(), "cancelled");
    assert_eq!(first_text(&waiting.await.unwrap().unwrap()), "hi");
    assert_eq!(started.elapsed(), Duration::from_millis(500 + 1000));
    assert_eq!(restartable.starts(), 1 + 3);
    assert_eq!(server.calls().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn keeps_a_connection_completed_during_cancellation_without_replaying_the_call() {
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
async fn lets_a_cancelled_waiter_leave_while_another_callers_reconnect_continues() {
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
