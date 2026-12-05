//! Serves an [`A2AServer`] over HTTP on localhost: the agent card at
//! `/.well-known/agent-card.json` and every JSON-RPC method at `/`, streamed responses as
//! server-sent events.

#![allow(
    dead_code,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "a test fixture shared by the A2A tests and the a2a example"
)]

use std::convert::Infallible;

use bytes::Bytes;
use futures::StreamExt;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper_util::rt::TokioIo;
use strands::a2a::{A2AServer, AGENT_CARD_PATH, JsonRpcResponse, SSE_CONTENT_TYPE, format_sse_event};
use tokio::net::TcpListener;

type Body = http_body_util::combinators::UnsyncBoxBody<Bytes, Infallible>;

/// A running server. Dropping it stops accepting connections.
pub(crate) struct A2AHttpServer {
    /// The base URL, with a trailing `/`; the card's `url`.
    pub(crate) url: String,
    task: tokio::task::JoinHandle<()>,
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
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let server = server.clone();
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |request| {
                    let server = server.clone();
                    async move { Ok::<_, Infallible>(handle(&server, request).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    A2AHttpServer { url, task }
}

fn full(status: u16, content_type: &str, body: impl Into<Bytes>) -> hyper::Response<Body> {
    hyper::Response::builder()
        .status(status)
        .header("content-type", content_type)
        .body(Full::new(body.into()).boxed_unsync())
        .unwrap()
}

async fn handle(server: &A2AServer, request: hyper::Request<hyper::body::Incoming>) -> hyper::Response<Body> {
    match (request.method().as_str(), request.uri().path()) {
        ("GET", AGENT_CARD_PATH) => full(
            200,
            "application/json",
            serde_json::to_vec(server.agent_card()).unwrap(),
        ),
        ("POST", "/") => {
            let body = request.into_body().collect().await.unwrap().to_bytes();
            match server.handle_json_rpc(&body).await {
                JsonRpcResponse::Json(response) => full(200, "application/json", response.to_string()),
                JsonRpcResponse::Stream(responses) => {
                    let frames = responses.map(|response| Ok(Frame::data(Bytes::from(format_sse_event(&response)))));
                    hyper::Response::builder()
                        .status(200)
                        .header("content-type", SSE_CONTENT_TYPE)
                        .header("cache-control", "no-cache")
                        .body(BodyExt::boxed_unsync(StreamBody::new(frames)))
                        .unwrap()
                }
                _ => full(500, "text/plain", "unknown response"),
            }
        }
        _ => full(404, "text/plain", "not found"),
    }
}
