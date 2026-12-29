//! Mounts an [`A2AServer`] router on a free localhost port, and stops it when dropped.

#![allow(
    dead_code,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "a test fixture shared by the A2A tests"
)]

use strands::a2a::{A2AServer, axum};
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

/// Binds an ephemeral localhost port and mounts the router of the server `build` makes for its
/// URL.
pub(crate) async fn serve(build: impl FnOnce(&str) -> A2AServer) -> A2AHttpServer {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let router = build(&url).router();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.map_err(strands::Error::from) });
    A2AHttpServer { url, task }
}
