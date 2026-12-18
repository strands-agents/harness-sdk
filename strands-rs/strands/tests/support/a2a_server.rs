//! Serves an [`A2AServer`] on localhost with [`A2AServer::serve`], and stops it when dropped.

#![allow(
    dead_code,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "a test fixture shared by the A2A tests and the a2a example"
)]

use strands::a2a::A2AServer;
use tokio::net::TcpListener;

/// A running server. Dropping it stops the server.
pub(crate) struct A2AHttpServer {
    /// The base URL, with a trailing `/`; the card's interface URL.
    pub(crate) url: String,
    task: tokio::task::JoinHandle<strands::Result<()>>,
}

impl Drop for A2AHttpServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Binds an ephemeral localhost port and serves the server `build` makes for its URL.
pub(crate) async fn serve(build: impl FnOnce(&str) -> A2AServer) -> A2AHttpServer {
    let (listener, url) = bind(0).await;
    let server = build(&url);
    spawn(listener, url, server)
}

/// Binds `port` on localhost (0 for any free port) and returns the listener and its base URL.
pub(crate) async fn bind(port: u16) -> (TcpListener, String) {
    let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    (listener, url)
}

/// Serves `server` on `listener`.
pub(crate) fn spawn(listener: TcpListener, url: String, server: A2AServer) -> A2AHttpServer {
    let task = tokio::spawn(async move { server.serve(listener).await });
    A2AHttpServer { url, task }
}
