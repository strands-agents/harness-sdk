//! The A2A JSON-RPC client behind [`A2AAgent`](super::A2AAgent): card discovery, `message/send`
//! and `message/stream` over server-sent events.

use std::sync::atomic::{AtomicU64, Ordering};

use eventsource_stream::Eventsource;
use futures::StreamExt;
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap};

use super::error::A2AError;
use super::types::{A2AEventData, AgentCard};
use crate::error::{Error, Result};
use crate::models::BoxStream;
use crate::types::JsonValue;

/// Where an agent card lives relative to the agent's base URL (`AGENT_CARD_PATH`).
pub const DEFAULT_AGENT_CARD_PATH: &str = ".well-known/agent-card.json";

/// The JSON-RPC transport name.
const JSONRPC: &str = "JSONRPC";

/// A connected client: the card and the URL that takes JSON-RPC requests.
#[derive(Debug)]
pub(crate) struct A2AClient {
    http: reqwest::Client,
    headers: HeaderMap,
    card: AgentCard,
    rpc_url: String,
    next_id: AtomicU64,
}

impl A2AClient {
    /// Fetches the card at `path` resolved against `base_url` and connects to its JSON-RPC URL.
    pub(crate) async fn connect(base_url: &str, path: Option<&str>, headers: HeaderMap) -> Result<Self> {
        let http = reqwest::Client::builder()
            .build()
            .map_err(|error| Error::other(format!("failed to create the HTTP client: {error}")))?;
        let card_url = reqwest::Url::parse(base_url)
            .and_then(|base| base.join(path.unwrap_or(DEFAULT_AGENT_CARD_PATH)))
            .map_err(|error| Error::other(format!("Invalid agent URL '{base_url}': {error}")))?;
        let response = http
            .get(card_url.clone())
            .headers(headers.clone())
            .send()
            .await
            .map_err(|error| Error::other(format!("Failed to fetch Agent Card from {card_url}: {error}")))?;
        if !response.status().is_success() {
            return Err(Error::other(format!(
                "Failed to fetch Agent Card from {card_url}: {}",
                response.status().as_u16()
            )));
        }
        let card: AgentCard = response
            .json()
            .await
            .map_err(|error| Error::other(format!("Failed to parse Agent Card from {card_url}: {error}")))?;
        let rpc_url = json_rpc_url(&card)?;
        Ok(Self {
            http,
            headers,
            card,
            rpc_url,
            next_id: AtomicU64::new(1),
        })
    }

    pub(crate) fn card(&self) -> &AgentCard {
        &self.card
    }

    fn request(&self, method: &str, params: &JsonValue) -> reqwest::RequestBuilder {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let body = serde_json::json!({"jsonrpc": "2.0", "method": method, "params": params, "id": id});
        self.http
            .post(&self.rpc_url)
            .headers(self.headers.clone())
            .header(CONTENT_TYPE, "application/json")
            .json(&body)
    }

    /// `message/send`: the task or message the agent answers with.
    pub(crate) async fn send_message(&self, params: JsonValue) -> Result<A2AEventData> {
        let response = self
            .request("message/send", &params)
            .send()
            .await
            .map_err(|error| Error::other(format!("A2A request to {} failed: {error}", self.rpc_url)))?;
        let status = response.status();
        let body: JsonValue = response
            .json()
            .await
            .map_err(|error| Error::other(format!("Failed to parse A2A response (HTTP {status}): {error}")))?;
        parse_result(&body)
    }

    /// `message/stream`: every event the agent streams. A card without the streaming capability
    /// falls back to one `message/send`, as `@a2a-js/sdk` does.
    pub(crate) fn send_message_stream(&self, params: JsonValue) -> BoxStream<'_, Result<A2AEventData>> {
        if self.card.capabilities.streaming != Some(true) {
            return Box::pin(futures::stream::once(self.send_message(params)));
        }
        let request = self
            .request("message/stream", &params)
            .header(ACCEPT, "text/event-stream");
        let rpc_url = self.rpc_url.clone();
        Box::pin(async_stream::stream! {
            let response = match request.send().await {
                Ok(response) => response,
                Err(error) => {
                    yield Err(Error::other(format!("A2A request to {rpc_url} failed: {error}")));
                    return;
                }
            };
            let status = response.status();
            let is_sse = response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.starts_with("text/event-stream"));
            if !is_sse {
                // A server that refuses the request answers with a JSON-RPC error instead.
                let error = match response.json::<JsonValue>().await {
                    Ok(body) => parse_result(&body).err().unwrap_or_else(|| {
                        Error::other(format!("Invalid response Content-Type for SSE stream (HTTP {status})"))
                    }),
                    Err(_) => Error::other(format!("Invalid response Content-Type for SSE stream (HTTP {status})")),
                };
                yield Err(error);
                return;
            }
            let mut events = response.bytes_stream().eventsource();
            while let Some(event) = events.next().await {
                let event = match event {
                    Ok(event) => event,
                    Err(error) => {
                        yield Err(Error::other(format!("A2A event stream failed: {error}")));
                        return;
                    }
                };
                if event.data.trim().is_empty() {
                    continue;
                }
                let parsed = serde_json::from_str::<JsonValue>(&event.data)
                    .map_err(|error| Error::other(format!("Failed to parse A2A stream event: {error}")))
                    .and_then(|body| parse_result(&body));
                let failed = parsed.is_err();
                yield parsed;
                if failed {
                    return;
                }
            }
        })
    }
}

/// The URL for JSON-RPC: the card's `url` when JSON-RPC is its preferred transport (the default),
/// else the JSON-RPC entry of `additionalInterfaces`.
fn json_rpc_url(card: &AgentCard) -> Result<String> {
    let preferred = card.preferred_transport.as_deref().unwrap_or(JSONRPC);
    if preferred.eq_ignore_ascii_case(JSONRPC) && !card.url.is_empty() {
        return Ok(card.url.clone());
    }
    card.additional_interfaces
        .iter()
        .flatten()
        .find(|interface| interface.transport.eq_ignore_ascii_case(JSONRPC) && !interface.url.is_empty())
        .map(|interface| interface.url.clone())
        .ok_or_else(|| Error::other("No compatible transport found, available transports: JSONRPC"))
}

/// The `result` of a JSON-RPC response as an A2A event; an `error` member is an [`A2AError`].
fn parse_result(body: &JsonValue) -> Result<A2AEventData> {
    if let Some(error) = body.get("error") {
        return Err(A2AError::from_json_rpc_error(error).into());
    }
    let Some(result) = body.get("result") else {
        return Err(Error::other("Invalid JSON-RPC response: no result or error"));
    };
    serde_json::from_value(result.clone()).map_err(|error| Error::other(format!("Invalid A2A result: {error}")))
}

/// The transport choice and response parsing.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn card(value: JsonValue) -> AgentCard {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn uses_the_card_url_for_json_rpc_by_default() {
        assert_eq!(
            json_rpc_url(&card(json!({"name": "a", "url": "http://x/"}))).unwrap(),
            "http://x/"
        );
    }

    #[test]
    fn falls_back_to_the_json_rpc_interface() {
        let card = card(json!({
            "name": "a", "url": "http://grpc", "preferredTransport": "GRPC",
            "additionalInterfaces": [{"url": "http://x/rpc", "transport": "JSONRPC"}]
        }));
        assert_eq!(json_rpc_url(&card).unwrap(), "http://x/rpc");
    }

    #[test]
    fn fails_without_a_json_rpc_transport() {
        let error = json_rpc_url(&card(
            json!({"name": "a", "url": "http://x", "preferredTransport": "GRPC"}),
        ))
        .unwrap_err();
        assert_eq!(
            error.to_string(),
            "No compatible transport found, available transports: JSONRPC"
        );
    }

    #[test]
    fn reads_json_rpc_errors_as_a2a_errors() {
        let error = parse_result(
            &json!({"jsonrpc": "2.0", "id": 1, "error": {"code": -32001, "message": "Task not found: t"}}),
        )
        .unwrap_err();
        let Error::A2A(error) = error else { panic!("{error:?}") };
        assert_eq!(error, A2AError::task_not_found("t"));
    }
}
