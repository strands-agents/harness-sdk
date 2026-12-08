#![allow(dead_code)]

// --8<-- [start:axum_sse]
use std::convert::Infallible;

use axum::{
    Router,
    extract::Query,
    response::sse::{Event, KeepAlive, Sse},
    routing::get,
};
use futures::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use strands::{Agent, AgentStreamEvent};

#[derive(Deserialize)]
struct StreamQuery {
    prompt: String,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum BrowserEvent {
    Text {
        id: u64,
        v: u8,
        text: String,
    },
    Final {
        id: u64,
        v: u8,
        stop_reason: String,
        text: String,
    },
    Failed {
        id: u64,
        v: u8,
        message: &'static str,
    },
}

impl BrowserEvent {
    fn id(&self) -> u64 {
        match self {
            Self::Text { id, .. }
            | Self::Final { id, .. }
            | Self::Failed { id, .. } => *id,
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Text { .. } => "text",
            Self::Final { .. } => "final",
            Self::Failed { .. } => "failed",
        }
    }

    fn into_sse(self) -> Option<Event> {
        let id = self.id().to_string();
        let name = self.name();
        let data = serde_json::to_string(&self).ok()?;
        Some(Event::default().id(id).event(name).data(data))
    }
}

async fn stream_events(
    Query(query): Query<StreamQuery>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let output = async_stream::stream! {
        let mut next_id = 1_u64;
        let mut agent = match Agent::builder().printer(false).build() {
            Ok(agent) => agent,
            Err(_) => {
                let event = BrowserEvent::Failed {
                    id: next_id,
                    v: 1,
                    message: "Agent setup failed",
                };
                if let Some(event) = event.into_sse() {
                    yield Ok(event);
                }
                return;
            }
        };
        let mut events = Box::pin(agent.stream(query.prompt));

        while let Some(event) = events.next().await {
            let public_event = match event {
                Ok(AgentStreamEvent::ModelStreamUpdate(update)) => {
                    update.text_delta().map(|text| BrowserEvent::Text {
                        id: next_id,
                        v: 1,
                        text: text.to_owned(),
                    })
                }
                Ok(AgentStreamEvent::AgentResult(result)) => {
                    Some(BrowserEvent::Final {
                        id: next_id,
                        v: 1,
                        stop_reason: result.stop_reason().to_string(),
                        text: result.last_message().text(),
                    })
                }
                Err(_) => Some(BrowserEvent::Failed {
                    id: next_id,
                    v: 1,
                    message: "Agent stream failed",
                }),
                _ => None,
            };

            if let Some(public_event) = public_event {
                next_id += 1;
                if let Some(event) = public_event.into_sse() {
                    yield Ok(event);
                }
            }
        }
    };

    Sse::new(output).keep_alive(KeepAlive::default())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let app = Router::new().route("/events", get(stream_events));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
// --8<-- [end:axum_sse]
