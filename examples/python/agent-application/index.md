Build Riley’s support agent across 25 progressive lessons, from its first prompt and trusted tools to a typed application you can deploy, operate, and extend.

Order `ORD-123` has not arrived. Each lesson adds one capability to the support journey, gives you a command to run, and ends with a checkpoint and an optional challenge. The complete path takes about seven hours and progresses from beginner to advanced.

The runnable path is Harness-first. Every live lesson calls the shared `build_agent()` function, which uses Strands Harness by default. Set `STRANDS_IMPLEMENTATION=sdk` to run the same application through the lower-level Strands Harness SDK and compare the assembly code without changing the business logic, tools, UI, or deployment contract.

## What you will build

-   A grounded, tested support agent that uses trusted order data.
-   A typed browser application with validated actions and session management.
-   A deployable service plus focused patterns for observability, approval, and authorization.
-   Extensions using MCP tools, memory, context management, and model routing.

## Workshop map

| Track | Level | Time | Outcome |
| --- | --- | --- | --- |
| Learn | Beginner | 50 minutes | Build and test the core agent with tools, structured output, and streaming. |
| Integrate | Beginner | 70 minutes | Connect the agent to typed UI, HTTP, validated browser actions, and session management. |
| Deploy | Intermediate | 90 minutes | Package the service, configure its runtime, add health checks, smoke-test it, and define release actions. |
| Operate | Intermediate | 90 minutes | Add hooks, metrics, retries, human approval, and authorization boundaries. |
| Extend | Advanced | 120 minutes | Add MCP tools, long-term memory, context management, model routing, and evaluation gates. |

## Prerequisites

-   Python 3.10 or later
-   Credentials for the model provider you select
-   Docker for lesson 11

## Setup

```bash
cd python/01-learn/21-agent-application
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Harness first, SDK always available

Run any live lesson normally to use Harness:

```bash
python 02_add_a_tool.py
```

Run the same lesson through the raw SDK path:

```bash
STRANDS_IMPLEMENTATION=sdk python 02_add_a_tool.py
```

Both paths return a normal `Agent`. Their responsibilities differ:

| Concern | Harness path, default | SDK path |
| --- | --- | --- |
| Agent assembly | `create_harness()` applies one consistent assembly contract. | `Agent()` is configured directly. |
| Model provider | Resolves a `provider/model` reference. | Constructs the provider client explicitly. |
| Context | Uses Harness automatic context management. | Passes the same current `auto` strategy explicitly. |
| Prompt caching | Uses Harness caching where the provider supports it. | Leaves caching behavior to the explicit SDK model configuration. |
| Application tools and policy | Supplied by this workshop. | Supplied by this workshop. |
| Harness built-in tools | Disabled until a lesson deliberately introduces them. | Not added. |
| UI, HTTP, deployment, and tests | Shared application code. | Shared application code. |

The workshop intentionally disables Harness shell, file, web, delegation, session, and memory defaults in `agent_factory.py`. This keeps the first lesson small and makes every new capability visible as it is introduced.

## Choose a model provider

Amazon Bedrock is the default, but it is not required. Select a provider with `MODEL_PROVIDER` and optionally override `MODEL_ID` and `MODEL_BASE_URL`.

| Provider | `MODEL_PROVIDER` | Credential |
| --- | --- | --- |
| Amazon Bedrock | `bedrock` | AWS workload credentials or profile |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` |
| OpenAI | `openai` | `OPENAI_API_KEY` |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` |
| Local Ollama | `ollama` | None by default |

Examples:

```bash
# Amazon Bedrock
export MODEL_PROVIDER=bedrock
export MODEL_ID=global.anthropic.claude-sonnet-4-6

# OpenRouter through its OpenAI-compatible endpoint
export MODEL_PROVIDER=openrouter
export OPENROUTER_API_KEY=...
export MODEL_ID=anthropic/claude-sonnet-4.6

# Local Ollama
export MODEL_PROVIDER=ollama
export MODEL_ID=qwen3:8b
export MODEL_BASE_URL=http://127.0.0.1:11434
```

`MODEL_BASE_URL` is provider-specific. The `openai` path expects an OpenAI Responses-compatible endpoint; `openrouter` expects an OpenAI Chat-compatible endpoint; `anthropic` expects the Anthropic API; `ollama` expects its native host; and `bedrock` treats it as the runtime endpoint. Lessons 24 and 25 use provider-appropriate defaults and accept `FAST_MODEL_ID` and `QUALITY_MODEL_ID` overrides. The offline suite validates configuration and client selection, not live feature parity for every model.

## Where the wider Strands toolkit fits

Harness and the Harness SDK are the two runnable agent-assembly paths in every model-backed lesson. The other Strands projects stay optional and enter at clear boundaries:

-   [Shell](https://strandsagents.com/docs/user-guide/shell/) has a native Python API and an MCP server. Put it behind the lesson 20 authorization policy when the workflow needs approved command execution. Use [Box](https://strandsagents.com/docs/user-guide/box/) when the work needs a stronger isolated runtime.
-   [Stash](https://strandsagents.com/docs/user-guide/stash/overview/) offers a Python `StrandsStash` memory manager for larger working files and multi-step artifacts. It is optional and distinct from transient context management.
-   [Evals](https://strandsagents.com/docs/user-guide/evals-sdk/) can call the shared service through a custom Python evaluation task. This workshop does not include that runner.
-   [Decider](https://strandsagents.com/docs/labs/strands-decider/overview/) is a separate decision service that can provide a bounded classification or routing signal. Deterministic authorization remains application policy.

The Python workshop does not require any of these optional projects.

## Learn

Riley’s request moves from an ungrounded conversation to a tested support contract.

| # | Lesson | Run |
| --- | --- | --- |
| 1 | Create your first agent | `python 01_first_agent.py` |
| 2 | Add a tool | `python 02_add_a_tool.py` |
| 3 | Return structured output | `python 03_structured_output.py` |
| 4 | Stream responses | `python 04_stream_responses.py` |
| 5 | Test deterministic behavior | `python 05_test_your_agent.py` |

The order lookup and case-creation rules live in `workshop_support.py`. They are ordinary Python so the application can test business behavior without a model call.

## Integrate

The tested contract becomes an interface Riley can use from beginning to end.

| # | Lesson | Run |
| --- | --- | --- |
| 6 | Define a typed UI contract | `python 06_define_ui_contract.py` |
| 7 | Render agent-generated UI | `python 07_render_agent_ui.py` |
| 8 | Serve a chat application | `python server.py` |
| 9 | Handle forms and button actions | `python 09_handle_ui_actions.py` |
| 10 | Persist conversations across restarts | `python 10_persist_conversations.py` |

For lessons 8 and 10, open `http://127.0.0.1:8000` after starting the server. In lesson 10, stop and restart the process, then continue in the same browser tab.

## Deploy

Riley’s support flow now works, but the team still needs a repeatable artifact and a safe way to decide whether a release can receive traffic.

| # | Lesson | Run |
| --- | --- | --- |
| 11 | Package the application with Docker | `docker build -t strands-support-python .` |
| 12 | Configure the runtime | `python 12_configure_runtime.py` |
| 13 | Add health and readiness checks | `python 13_health_and_readiness.py` |
| 14 | Run a deployment smoke test | `python 14_smoke_test.py` |
| 15 | Define rollback and cleanup | `python 15_release_safety.py` |

To run the image locally with credentials from an AWS profile:

```bash
docker run --rm -p 127.0.0.1:8000:8000 \
  -v "$HOME/.aws:/home/workshop/.aws:ro" \
  -e AWS_PROFILE \
  -e AWS_REGION \
  strands-support-python
```

A deployed environment should provide a workload identity or provider API key through its secret store. For lesson 14, start `python server.py` in one terminal, then run:

```bash
APP_URL=http://127.0.0.1:8000 python 14_smoke_test.py
```

The chat check invokes the configured model, so wording can vary and the request may incur model usage charges. It validates the stable `text` and `ui` response envelope. Export the service’s `SUPPORT_API_KEY` before the smoke test when authentication is enabled.

`SUPPORT_API_KEY` is intended for API clients and the smoke test. The bundled browser UI deliberately does not receive or send a bearer secret. Leave this setting unset for the bundled UI and protect browser deployments with same-origin session or ingress authentication.

### Choose a deployment target

The Dockerfile is the portable baseline. Publish the image to any OCI registry, then run the same service on Kubernetes, a container platform, a virtual machine, or an agent runtime.

| Target | How this sample fits |
| --- | --- |
| Docker or OCI | Baseline artifact and local smoke test. |
| Amazon Bedrock AgentCore Runtime | Use `/ping` and `/invocations`, and listen on port `8080`. |
| Amazon ECS on Fargate or App Runner | Run the container and map the platform health check to `/health` or `/ready`. |
| Amazon EKS or another Kubernetes service | Add Deployment, Service, readiness, and liveness probes around this image. |
| Amazon EC2 or another VM | Run the container behind your normal process supervisor and load balancer. |
| AWS Lambda | Best for short, stateless turns. Adapt the request handler instead of running the long-lived FastAPI server. |

The existing service includes a thin AgentCore-compatible adapter without removing the browser API:

The local command below uses the default Bedrock provider. Export short-lived AWS credentials first; for another provider, pass that provider’s credential variable instead.

```bash
docker buildx build --platform linux/arm64 --load \
  -t strands-support-python .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e PORT=8080 \
  -e MODEL_PROVIDER="${MODEL_PROVIDER:-bedrock}" \
  -e AWS_REGION \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e AWS_SESSION_TOKEN \
  strands-support-python

curl http://127.0.0.1:8080/ping
curl --data-binary 'Where is order ORD-123?' \
  http://127.0.0.1:8080/invocations
```

`POST /api/chat` remains the browser contract. `POST /invocations` accepts a raw prompt or JSON with `prompt`, `message`, or `inputText`. AgentCore’s runtime session header selects a separate in-process `Chat`; local calls without that header use one `agentcore-local` conversation.

AgentCore authenticates requests at the runtime boundary. Do not expose `/invocations` directly to the internet when running this image elsewhere; protect it at a private ingress or add application authentication. `SUPPORT_API_KEY` protects `/api/chat` only, not `/invocations`. Set `MODEL_ID` and `MODEL_BASE_URL` when the selected provider needs them. An Ollama server running on the host needs a container-reachable URL such as `http://host.docker.internal:11434`, not `127.0.0.1` inside the container.

`SnapshotSessionManager` stores local agent snapshots under `.workshop-sessions/`, while `.workshop-memory` is a separate local learning store. Neither is a durable shared store for ephemeral containers or multiple replicas. The in-process chat map is also local to one worker. In those environments, keep turns stateless or replace them with shared session and memory backends before enabling persistence.

## Operate

The service can receive traffic. The next five lessons are focused, deterministic operational patterns. They do not cumulatively modify the HTTP server; after each lesson, choose whether to wire that hook, retry strategy, approval flow, or authorization policy into the shared factory and request boundary.

| # | Lesson | Run |
| --- | --- | --- |
| 16 | Observe the agent lifecycle | `python 16_observe_lifecycle.py` |
| 17 | Emit operational metrics | `python 17_emit_metrics.py` |
| 18 | Handle retries and failures | `python 18_handle_failures.py` |
| 19 | Require human approval | `python 19_require_approval.py` |
| 20 | Enforce authorization boundaries | `python 20_authorize_tools.py` |

Run lesson 19 non-interactively, then compare the denied and allowed roles in lesson 20:

```bash
AUTO_APPROVE_SUPPORT=1 python 19_require_approval.py
SUPPORT_ROLE=viewer python 20_authorize_tools.py
SUPPORT_ROLE=support python 20_authorize_tools.py
```

## Extend

The support application now has operational controls. These lessons add capabilities that can be adopted independently as the product grows.

| # | Lesson | Run |
| --- | --- | --- |
| 21 | Connect MCP tools | `python 21_connect_mcp.py` |
| 22 | Add long-term memory | `python 22_long_term_memory.py` |
| 23 | Manage long conversations | `python 23_manage_context.py` |
| 24 | Route requests across models | `python 24_route_models.py` |
| 25 | Balance cost, latency, and quality | `python 25_optimize_tradeoffs.py` |

Lesson 21 starts a local MCP server, but its agent invocation uses the configured model. Lesson 22 writes durable memory under `.workshop-memory` without a model call. Lesson 23 seeds a valid large tool result before the live turn, so automatic context management crosses its threshold on every run. Lesson 24 uses ordered failover rather than semantic routing.

Lesson 25 makes no model call by default. It compares fixed candidate measurements against three gates:

-   Quality: case-insensitive agreement, after trimming whitespace, on order ID, status, and next action.
-   Latency: end-to-end invocation time within the configured threshold.
-   Cost: measured input and output tokens multiplied by configured planning rates.

The selector rejects candidates that miss any gate, then chooses the least expensive qualifying candidate, the fastest candidate, and finally the highest-quality candidate.

Run an optional live measurement for the selected profile:

```bash
RUN_LIVE_EVALUATION=1 python 25_optimize_tradeoffs.py
```

The default rates are workshop inputs, not a provider price list or billing record. Set `FAST_INPUT_COST`, `FAST_OUTPUT_COST`, `QUALITY_INPUT_COST`, and `QUALITY_OUTPUT_COST` to values appropriate for your environment. A single live request is useful for learning the measurement path, but production model selection should use a representative evaluation set and repeated latency measurements.

## Request flow

1.  The browser sends a message or validated UI action to `POST /api/chat`.
2.  AgentCore Runtime can send a raw prompt to `POST /invocations`.
3.  `Chat.send()` lets the agent use the order-status, support-case, and rendering tools.
4.  The server returns the shared `{ "text": ..., "ui": [...] }` contract.
5.  The browser renders only the component types defined by the UI contract.
6.  Deployment and operational controls decide when the service can receive traffic and which tools may run.

The browser never renders an arbitrary component, and a UI action must pass the allowlist and payload validation before it reaches the model or support tools. When persistence is enabled, including in lesson 10, the browser chat ID selects a `SnapshotSessionManager` snapshot under `.workshop-sessions/`.

## What stays deterministic

`workshop_support.py` contains fixed order and support-case logic. `production_support.py` contains runtime, release, authorization, and evaluation logic. Lessons 5, 6, 9, 11 through 13, 15, 22, and the default lesson 25 path run without a model call.

Live lessons call the configured model, so response wording, tool selection, latency, and token usage can vary. Structured output, UI validation, authorization, health responses, release decisions, and evaluation gates remain application boundaries that can be tested independently.

## Test the deterministic boundaries

Run the full offline suite:

```bash
python -m unittest discover -s tests -v
```

Run only the deployment and evaluation helper tests:

```bash
python -m unittest discover -s tests -p 'test_production_support.py' -v
```

## Project structure

```text
21-agent-application/
├── Dockerfile
├── agent_factory.py
├── production_support.py
├── server.py
├── support_app.py
├── ui_contract.py
├── workshop_support.py
├── tests/
└── web/
```

Lesson 11 is the `Dockerfile`, so there is no separate `11_package_for_deployment.py`.

## Cost and cleanup

Live model lessons may incur provider usage charges. Lesson 14 invokes the chat endpoint, and lesson 25 invokes a model only when `RUN_LIVE_EVALUATION=1`.

The workshop creates no cloud resources by itself. Local state can include:

-   `.workshop-sessions/` for conversation snapshots
-   `.workshop-memory/` for durable preference memory
-   the `strands-support-python` Docker image
-   the `.venv/` virtual environment

Remove those local artifacts when you no longer need them.

## Next steps

-   [Python SDK tutorials](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/)
-   [Dynamic UI rendering](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/07-ux-demos/dynamic-ui/) for a smaller, UI-focused reference application
-   [FastAPI production starter](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/05-technical-use-cases/fastapi-strands-production-starter/) for a deeper Python production architecture
-   [Python deployment samples](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/02-deploy/) for provider-specific targets
-   [Strands Agents documentation](https://strandsagents.com/)

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application)
