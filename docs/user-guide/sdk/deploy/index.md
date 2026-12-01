Getting an agent into production means choosing where it runs and wrapping it in the entry point that host expects. The agent you built in development is the one you ship: the same loop, tools, and model provider run unchanged behind whatever target you pick here. What changes between targets is the packaging around it, not the agent itself.

## Deployment targets

[Amazon Bedrock AgentCore](deploy_to_bedrock_agentcore/index.md)Run on the managed AgentCore runtime for agents.

[AWS Lambda](deploy_to_aws_lambda/index.md)Serverless, event-driven invocations with no servers to manage.

[AWS Fargate](deploy_to_aws_fargate/index.md)Run containers on ECS without provisioning hosts.

[AWS App Runner](deploy_to_aws_apprunner/index.md)Ship a container as a scaling web service from source or image.

[Amazon EKS](deploy_to_amazon_eks/index.md)Run on managed Kubernetes when you need cluster control.

[Amazon EC2](deploy_to_amazon_ec2/index.md)Run on instances you manage for full control of the host.

[Docker](deploy_to_docker/index.md)Containerize the agent as the foundation for any host.

[Kubernetes](deploy_to_kubernetes/index.md)Deploy the container to any Kubernetes cluster.

[Terraform](deploy_to_terraform/index.md)Provision the agent's infrastructure as code.

[Nx Plugin for AWS](deploy_with_nx_plugin_for_aws/index.md)Scaffold and deploy an agent project with the Nx tooling.

## A deploy-ready agent

Most targets call the agent over HTTP: they send a request to an invocation route and check a health route to know the container is live. The agent behind those routes is the same one you build anywhere else.

(( tab "Python" ))
```python
from fastapi import FastAPI
from strands import Agent

app = FastAPI()
agent = Agent()


@app.post("/invocations")
async def invoke(request: dict):
    result = agent(request["prompt"])
    return {"output": result.message}


@app.get("/ping")
def ping():
    return {"status": "healthy"}
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import express, { type Request, type Response } from 'express'

const agent = new Agent()
const app = express()
app.use(express.json())

app.post('/invocations', async (req: Request, res: Response) => {
  const result = await agent.invoke(req.body.prompt)
  res.json({ output: result.lastMessage })
})

app.get('/ping', (_: Request, res: Response) => res.json({ status: 'healthy' }))

app.listen(Number(process.env.PORT) || 8080)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The server uses Axum, Serde derives, and Tokio’s runtime, TCP, and synchronization APIs:

```bash
cargo add axum
cargo add serde --features derive
cargo add tokio --features macros,net,rt-multi-thread,sync
```

Wire these handlers to `/invocations` and `/ping` with your HTTP framework. Keep one agent per concurrent request, or guard a shared agent so invocations do not overlap.

```rust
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
```
(( /tab "Rust" ))

Each target guide takes this shape and adds the packaging it needs: a container image, a Lambda handler, a Kubernetes manifest, or a Terraform module.

## Where to go next

New to deployment? Start with [Docker](/docs/user-guide/sdk/deploy/deploy_to_docker/index.md) to containerize the agent locally, then move the image to a cloud target. Already know where you are shipping? Pick that target from the grid above and follow its guide end to end.

Before you ship, read [Operating agents in production](/docs/user-guide/sdk/deploy/operating-agents-in-production/index.md) for the practices that apply across every target: configuration, secrets, scaling, and observability.

## Related pages

- [Deploy to Kubernetes](/docs/user-guide/sdk/deploy/deploy_to_kubernetes/index.md) (1 shared tag)
- [Deploy to Terraform](/docs/user-guide/sdk/deploy/deploy_to_terraform/index.md) (1 shared tag)
- [Deploy with Nx Plugin for AWS](/docs/user-guide/sdk/deploy/deploy_with_nx_plugin_for_aws/index.md) (1 shared tag)
- [Deploying Strands Agents to Docker](/docs/user-guide/sdk/deploy/deploy_to_docker/index.md) (1 shared tag)
- [Python Deployment to Docker](/docs/user-guide/sdk/deploy/deploy_to_docker/python/index.md) (1 shared tag)
- [TypeScript Deployment to Docker](/docs/user-guide/sdk/deploy/deploy_to_docker/typescript/index.md) (1 shared tag)
- [Deploying Strands Agents SDK Agents to Amazon EC2](/docs/user-guide/sdk/deploy/deploy_to_amazon_ec2/index.md) (1 shared tag)
- [Deploying Strands Agents SDK Agents to Amazon EKS](/docs/user-guide/sdk/deploy/deploy_to_amazon_eks/index.md) (1 shared tag)
- [Deploying Strands Agents SDK Agents to AWS App Runner](/docs/user-guide/sdk/deploy/deploy_to_aws_apprunner/index.md) (1 shared tag)
- [Deploying Strands Agents SDK Agents to AWS Fargate](/docs/user-guide/sdk/deploy/deploy_to_aws_fargate/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/agent/agent.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/agent.py)

### TypeScript

- [harness-sdk/strands-ts/src/agent/agent.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/agent/agent.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/agent/agent.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/agent/agent.rs)
