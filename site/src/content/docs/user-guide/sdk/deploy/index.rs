#![allow(dead_code)]

// --8<-- [start:deploy_ready_agent]
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use strands::Agent;
use tokio::sync::Mutex;

#[derive(Deserialize)]
struct InvokeRequest {
    prompt: String,
}

#[derive(Serialize)]
struct InvokeResponse {
    output: String,
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
}

type SharedAgent = Arc<Mutex<Agent>>;

async fn invoke(
    State(agent): State<SharedAgent>,
    Json(request): Json<InvokeRequest>,
) -> Result<Json<InvokeResponse>, (StatusCode, String)> {
    let result = agent
        .lock()
        .await
        .invoke(request.prompt)
        .await
        .map_err(|error| {
            (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        })?;
    Ok(Json(InvokeResponse {
        output: result.to_string(),
    }))
}

async fn ping() -> Json<HealthResponse> {
    Json(HealthResponse { status: "healthy" })
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let agent = Arc::new(Mutex::new(
        Agent::builder().printer(false).build()?,
    ));
    let app = Router::new()
        .route("/invocations", post(invoke))
        .route("/ping", get(ping))
        .with_state(agent);
    let port = std::env::var("PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(8000);
    let listener =
        tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
// --8<-- [end:deploy_ready_agent]
