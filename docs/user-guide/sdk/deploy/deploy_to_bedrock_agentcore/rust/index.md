This guide covers deploying Rust-based Strands agents to [Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/index.md) using the [`bedrock-agentcore`](https://crates.io/crates/bedrock-agentcore) crate and Docker.

Developer preview

The Rust SDK is in developer preview. Before 1.0, breaking changes land in a `0.MINOR.0` release; `0.x.PATCH` releases remain compatible within their minor line.

## Prerequisites

-   Rust 1.96+ (installed through [rustup](https://rustup.rs/))
-   Docker installed and running
-   AWS CLI configured with valid credentials
-   AWS account with appropriate [permissions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-permissions.html)
-   ECR repository access

---

## Step 1: Project Setup

### Create Project Structure

```bash
cargo new my-agent-service && cd my-agent-service
```

### Install Dependencies

The [`bedrock-agentcore`](https://crates.io/crates/bedrock-agentcore) crate is the Rust counterpart of the Python `bedrock-agentcore` package. Its `runtime` feature provides `BedrockAgentCoreApp`, an HTTP server that runs your async handler and serves the AgentCore Runtime endpoints for you.

```bash
cargo add strands
cargo add bedrock-agentcore --no-default-features --features runtime
cargo add serde --features derive
cargo add serde_json
cargo add tokio --features macros,rt-multi-thread,sync
cargo add tracing-subscriber
```

The crate’s other feature, `identity`, fetches API keys and OAuth tokens from AgentCore Identity. This guide does not need it.

---

## Step 2: Create Your Agent

Replace `src/main.rs` with your agent implementation:

```rust
use std::sync::Arc;

use bedrock_agentcore::runtime::BedrockAgentCoreApp;
use serde::Deserialize;
use serde_json::json;
use strands::{Agent, ToolError, tool};
use tokio::sync::Mutex;

#[derive(Deserialize)]
struct Request {
    prompt: String,
}

/// Performs basic arithmetic: add, subtract, multiply or divide.
#[tool]
async fn calculator(
    /// One of add, subtract, multiply or divide.
    operation: String,
    /// The first number.
    a: f64,
    /// The second number.
    b: f64,
) -> Result<f64, ToolError> {
    match operation.as_str() {
        "add" => Ok(a + b),
        "subtract" => Ok(a - b),
        "multiply" => Ok(a * b),
        "divide" => Ok(a / b),
        other => Err(ToolError::msg(format!("unknown operation: {other}"))),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // AgentCore Runtime sends stdout to CloudWatch. WARN keeps failed invocations
    // and leaves out the AWS SDK's INFO lines, which name the access key ID.
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_max_level(tracing_subscriber::filter::LevelFilter::WARN)
        .init();

    // Each AgentCore Runtime session runs in its own microVM, so this agent
    // keeps the conversation of one session across invocations.
    let agent = Arc::new(Mutex::new(
        Agent::builder()
            .tools([Calculator])
            .printer(false)
            .build()?,
    ));

    let invoke = move |request: Request| {
        let agent = Arc::clone(&agent);
        async move {
            let result = agent.lock().await.invoke(request.prompt).await?;
            Ok::<_, strands::Error>(json!({ "response": result.to_string() }))
        }
    };

    BedrockAgentCoreApp::builder()
        .invocation(invoke)
        .build()?
        .run()
        .await?;
    Ok(())
}
```

The agent uses Amazon Bedrock and its default model, Claude Sonnet 4.6. Set `AWS_REGION` to a region where the model is available; the SDK uses `us-west-2` when no region is configured.

**Understanding the Endpoints**

AgentCore Runtime requires your service to expose two HTTP endpoints, `/ping` and `/invocations`, on port 8080. See [HTTP protocol contract](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-http-protocol-contract.html) for more details. `BedrockAgentCoreApp` serves both:

-   `POST /invocations` deserializes the JSON body into `Request` and calls your handler. A malformed body returns `400` before your handler runs, and an `Err` from the handler returns `500 {"error": "<its text>"}`.
-   `GET /ping` answers on a thread of its own, so a busy handler does not fail the health check.
-   The `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header is required. Use a handler that takes a second `bedrock_agentcore::RequestContext` argument to read it with `ctx.session_id()`.

The `Mutex` guards the shared agent, so two invocations in the same session never run the agent at the same time. To stream the reply as Server-Sent Events, return `bedrock_agentcore::runtime::Response::stream` from the handler; see the crate’s [streaming example](https://github.com/aws/bedrock-agentcore-sdk-rust/blob/main/examples/streaming.rs).

---

## Step 3: Test Locally

**Start server**

```bash
cargo run
```

**Test health check**

```bash
curl http://localhost:8080/ping
```

**Test invocation**

```bash
curl -X POST http://localhost:8080/invocations \
  -H "Content-Type: application/json" \
  -H "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id: local-session" \
  -d '{"prompt": "What is 5 plus 3?"}'
```

Expected output (the wording varies):

```plaintext
{"response":"5 plus 3 equals **8**."}
```

Without the session ID header, the server answers `400` with `Missing sessionId`. AgentCore Runtime always sends the header, so only local tests need to add it.

---

## Step 4: Create Dockerfile

Create a `Dockerfile` for deployment. The build stage compiles a release binary, and the runtime stage ships only that binary and the CA certificates it needs for HTTPS calls to AWS:

```dockerfile
FROM --platform=linux/arm64 public.ecr.aws/docker/library/rust:1-slim-trixie AS build

WORKDIR /app

# Copy source code
COPY . ./

# Build the release binary
RUN cargo build --release --locked

FROM --platform=linux/arm64 public.ecr.aws/docker/library/debian:trixie-slim

# CA certificates for HTTPS calls to AWS
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/target/release/my-agent-service /usr/local/bin/my-agent-service

# Expose port
EXPOSE 8080

# Start the application
CMD ["my-agent-service"]
```

Create a `.dockerignore` so local build output stays out of the image:

```plaintext
target
```

`--locked` builds from your `Cargo.lock`, which `cargo run` created in Step 3.

### Test Docker Build Locally

**Build the image**

```bash
docker build -t my-agent-service .
```

**Run the container**

```bash
docker run -p 8081:8080 my-agent-service
```

**Test in another terminal**

```bash
curl http://localhost:8081/ping
```

---

## Step 5: Create IAM Role

The agent runtime needs an IAM role with permissions to access Bedrock and other AWS services.

### Option 1: Using a Script (Recommended)

This script creates the role and attaches its permissions policy in one step.

Create a file `create-iam-role.sh`:

```bash
#!/bin/bash

# Script to create IAM role for AWS Bedrock AgentCore Runtime
# Based on the CloudFormation AgentCoreRuntimeExecutionRole

set -e

# Get AWS Account ID and Region
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
REGION=${AWS_REGION:-us-west-2}

echo "Creating IAM role for Bedrock AgentCore Runtime..."
echo "Account ID: ${ACCOUNT_ID}"
echo "Region: ${REGION}"

# Role name
ROLE_NAME="BedrockAgentCoreRuntimeRole"

# Create trust policy document
TRUST_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AssumeRolePolicy",
      "Effect": "Allow",
      "Principal": {
        "Service": "bedrock-agentcore.amazonaws.com"
      },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": {
          "aws:SourceAccount": "${ACCOUNT_ID}"
        },
        "ArnLike": {
          "aws:SourceArn": "arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT_ID}:*"
        }
      }
    }
  ]
}
EOF
)

# Create permissions policy document
PERMISSIONS_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ECRImageAccess",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchGetImage",
        "ecr:GetDownloadUrlForLayer"
      ],
      "Resource": "arn:aws:ecr:${REGION}:${ACCOUNT_ID}:repository/*"
    },
    {
      "Sid": "ECRTokenAccess",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "logs:DescribeLogStreams",
        "logs:CreateLogGroup"
      ],
      "Resource": "arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:/aws/bedrock-agentcore/runtimes/*"
    },
    {
      "Effect": "Allow",
      "Action": "logs:DescribeLogGroups",
      "Resource": "arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": "arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "xray:PutTraceSegments",
        "xray:PutTelemetryRecords",
        "xray:GetSamplingRules",
        "xray:GetSamplingTargets"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "cloudwatch:PutMetricData",
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "cloudwatch:namespace": "bedrock-agentcore"
        }
      }
    },
    {
      "Sid": "BedrockModelAccess",
      "Effect": "Allow",
      "Action": [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream"
      ],
      "Resource": [
        "arn:aws:bedrock:*::foundation-model/*",
        "arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:*"
      ]
    }
  ]
}
EOF
)

# Check if role already exists
if aws iam get-role --role-name ${ROLE_NAME} 2>/dev/null; then
  echo "Role ${ROLE_NAME} already exists."
  echo "Role ARN: $(aws iam get-role --role-name ${ROLE_NAME} --query 'Role.Arn' --output text)"
  exit 0
fi

# Create the IAM role
echo "Creating IAM role: ${ROLE_NAME}"
aws iam create-role \
  --role-name ${ROLE_NAME} \
  --assume-role-policy-document "${TRUST_POLICY}" \
  --description "Service role for AWS Bedrock AgentCore Runtime" \
  --tags Key=ManagedBy,Value=Script Key=Purpose,Value=BedrockAgentCore

echo "Attaching permissions policy to role..."
aws iam put-role-policy \
  --role-name ${ROLE_NAME} \
  --policy-name AgentCoreRuntimeExecutionPolicy \
  --policy-document "${PERMISSIONS_POLICY}"

# Get the role ARN
ROLE_ARN=$(aws iam get-role --role-name ${ROLE_NAME} --query 'Role.Arn' --output text)

echo ""
echo "IAM Role created successfully!"
echo ""
echo "Role Name: ${ROLE_NAME}"
echo "Role ARN:  ${ROLE_ARN}"
echo ""
echo "Use this ARN in your create-agent-runtime command:"
echo "  --role-arn ${ROLE_ARN}"
echo ""
echo "You can also set it as an environment variable:"
echo "  export ROLE_ARN=${ROLE_ARN}"
```

**Make the script executable**

```bash
chmod +x create-iam-role.sh
```

**Run the script**

```bash
./create-iam-role.sh
```

**Or specify a different region**

```bash
AWS_REGION=us-east-1 ./create-iam-role.sh
```

The script will output the role ARN. Save this for the deployment steps.

### Option 2: Using AWS Console

1.  Go to IAM Console → Roles → Create Role
    
2.  Select “Custom trust policy” and paste the trust policy above
    
3.  Attach the required policies:
    
    -   AmazonBedrockFullAccess
    -   CloudWatchLogsFullAccess
    -   AWSXRayDaemonWriteAccess
4.  Name the role `BedrockAgentCoreRuntimeRole`
    

---

## Step 6: Deploy to AWS

**Set Environment Variables**

```bash
export ACCOUNTID=$(aws sts get-caller-identity --query Account --output text)

export AWS_REGION=us-west-2

# Set the IAM Role ARN
export ROLE_ARN=$(aws iam get-role \
  --role-name BedrockAgentCoreRuntimeRole \
  --query 'Role.Arn' \
  --output text)

# New or existing ECR repository name
export ECR_REPO=my-agent-service
```

**Create ECR Repository**

> Create a new ECR repo if it doesn’t yet exist

```bash
aws ecr create-repository \
  --repository-name ${ECR_REPO} \
  --region ${AWS_REGION}
```

**Build and Push Docker Image:**

**Login to ECR**

```bash
aws ecr get-login-password --region ${AWS_REGION} | \
  docker login --username AWS --password-stdin \
  ${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com
```

**Build, Tag, and Push**

```bash
docker build -t ${ECR_REPO} .

docker tag ${ECR_REPO}:latest \
  ${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_REPO}:latest

docker push ${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_REPO}:latest
```

**Create AgentCore Runtime**

```bash
aws bedrock-agentcore-control create-agent-runtime \
  --agent-runtime-name my_agent_service \
  --agent-runtime-artifact containerConfiguration={containerUri=${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_REPO}:latest} \
  --role-arn ${ROLE_ARN} \
  --network-configuration networkMode=PUBLIC \
  --protocol-configuration serverProtocol=HTTP \
  --region ${AWS_REGION}
```

### Verify Deployment Status

Wait a minute for the runtime to reach “READY” status.

**Get runtime ID from the create command output, then check status**

```bash
aws bedrock-agentcore-control get-agent-runtime \
  --agent-runtime-id my_agent_service-XXXXXXXXXX \
  --region ${AWS_REGION} \
  --query 'status' \
  --output text
```

**You can list all runtimes if needed:**

```bash
aws bedrock-agentcore-control list-agent-runtimes --region ${AWS_REGION}
```

---

## Step 7: Test Your Deployment

Invoke the runtime with the AWS CLI. Replace the runtime ARN with the `agentRuntimeArn` from the create command output. The session ID must be at least 33 characters long; reuse it to continue the same conversation.

```bash
export AGENT_RUNTIME_ARN=arn:aws:bedrock-agentcore:${AWS_REGION}:${ACCOUNTID}:runtime/my_agent_service-XXXXXXXXXX
export SESSION_ID=test-session-$(date +%s)-$(uuidgen)

aws bedrock-agentcore invoke-agent-runtime \
  --agent-runtime-arn ${AGENT_RUNTIME_ARN} \
  --runtime-session-id ${SESSION_ID} \
  --qualifier DEFAULT \
  --content-type application/json \
  --payload '{"prompt": "Calculate 5 plus 3 using the calculator tool"}' \
  --cli-binary-format raw-in-base64-out \
  --region ${AWS_REGION} \
  response.json

cat response.json
```

Expected output (the wording varies):

```plaintext
{"response":"5 plus 3 equals **8**."}
```

---

## Step 8: Update Your Deployment

After making code changes, use this workflow to update your deployed agent.

**Check the build**

```bash
cargo build --release --locked
```

**Set Environment Variables**

```bash
export ACCOUNTID=$(aws sts get-caller-identity --query Account --output text)

export AWS_REGION=us-west-2

export ECR_REPO=my-agent-service
```

**Get the IAM Role ARN**

```bash
export ROLE_ARN=$(aws iam get-role --role-name BedrockAgentCoreRuntimeRole --query 'Role.Arn' --output text)
```

**Build new image**

```bash
docker build -t ${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_REPO}:latest . --no-cache
```

**Push to ECR**

```bash
docker push ${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_REPO}:latest
```

**Update runtime**

> (replace XXXXXXXXXX with your runtime ID)

```bash
aws bedrock-agentcore-control update-agent-runtime \
  --agent-runtime-id "my_agent_service-XXXXXXXXXX" \
  --agent-runtime-artifact "{\"containerConfiguration\": {\"containerUri\": \"${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_REPO}:latest\"}}" \
  --role-arn "${ROLE_ARN}" \
  --network-configuration "{\"networkMode\": \"PUBLIC\"}" \
  --protocol-configuration serverProtocol=HTTP \
  --region ${AWS_REGION}
```

Wait a minute for the update to complete, then run the Step 7 command again.

---

## Best Practices

**Development**

-   Test locally with Docker before deploying
-   Run `cargo clippy` and `cargo fmt --check` before each build
-   Return errors from the handler with `?` instead of panicking, so a failed invocation becomes a `500` response
-   Run blocking work with `tokio::task::spawn_blocking`, so it does not stall other invocations

**Deployment**

-   Keep IAM permissions minimal (least privilege)
-   Monitor CloudWatch logs after deployment
-   Test thoroughly after each update

---

## Troubleshooting

### Build Errors

**Cargo build fails:**

Update the toolchain, then clean and build

```bash
rustup update stable

cargo clean

cargo build --release --locked
```

**Docker build fails:**

Ensure Docker is running

```bash
docker info
```

Try building without cache

```bash
docker build --no-cache -t my-agent-service .
```

### Deployment Errors

**“Access Denied” errors:**

-   Verify IAM role trust policy includes your account ID
-   Check role has required permissions
-   Ensure you have permissions to create AgentCore runtimes

**ECR authentication expired:**

```bash
# Re-authenticate
aws ecr get-login-password --region ${AWS_REGION} | \
  docker login --username AWS --password-stdin \
  ${ACCOUNTID}.dkr.ecr.${AWS_REGION}.amazonaws.com
```

### Runtime Errors

**Check CloudWatch logs**

```bash
aws logs tail /aws/bedrock-agentcore/runtimes/my_agent_service-XXXXXXXXXX-DEFAULT \
  --region ${AWS_REGION} \
  --since 5m \
  --follow
```

---

## Observability

Amazon Bedrock AgentCore provides built-in observability through CloudWatch.

### View Recent Logs

```bash
aws logs tail /aws/bedrock-agentcore/runtimes/my_agent_service-XXXXXXXXXX-DEFAULT \
  --region ${AWS_REGION} \
  --since 1h
```

---

## Additional Resources

-   [Amazon Bedrock AgentCore Runtime Documentation](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/what-is-bedrock-agentcore.html)
-   [Amazon Bedrock AgentCore SDK for Rust](https://github.com/aws/bedrock-agentcore-sdk-rust)
-   [Strands Rust SDK Repository](https://github.com/strands-agents/harness-sdk/tree/main/strands-rs)
-   [Docker Documentation](https://docs.docker.com/)
-   [AWS IAM Documentation](https://docs.aws.amazon.com/IAM/latest/UserGuide/introduction.html)

## Related pages

- [Deploying Strands Agents to Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/index.md) (4 shared tags)
- [Python Deployment to Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/python/index.md) (4 shared tags)
- [TypeScript Deployment to Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/typescript/index.md) (4 shared tags)
- [AgentCore evaluations](/docs/user-guide/evals-sdk/how-to/agentcore_evaluation_dashboard/index.md) (3 shared tags)
- [Deploying Strands Agents SDK Agents to Amazon EC2](/docs/user-guide/sdk/deploy/deploy_to_amazon_ec2/index.md) (2 shared tags)
- [Deploying Strands Agents SDK Agents to Amazon EKS](/docs/user-guide/sdk/deploy/deploy_to_amazon_eks/index.md) (2 shared tags)
- [Deploying Strands Agents SDK Agents to AWS App Runner](/docs/user-guide/sdk/deploy/deploy_to_aws_apprunner/index.md) (2 shared tags)
- [Deploying Strands Agents SDK Agents to AWS Fargate](/docs/user-guide/sdk/deploy/deploy_to_aws_fargate/index.md) (2 shared tags)
- [Deploying Strands Agents SDK Agents to AWS Lambda](/docs/user-guide/sdk/deploy/deploy_to_aws_lambda/index.md) (2 shared tags)
- [Guardrails](/docs/user-guide/sdk/safety-security/guardrails/index.md) (2 shared tags)
