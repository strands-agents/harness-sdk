Build Riley’s support agent across 25 progressive lessons, from its first prompt and trusted tools to a typed application you can deploy, operate, and extend.

Order `ORD-123` has not arrived. Each lesson adds one capability to the support journey, gives you a command to run, and ends with a checkpoint and an optional challenge. The complete path takes about seven hours and progresses from beginner to advanced.

The workshop uses the published `strands-harness` and `strands` crates and commits its lockfile so the 25 lessons resolve the same dependency graph in local development and CI.

## Harness first, SDK always available

Every live lesson builds with the Strands Harness by default. Harness provides the assembly contract, model resolution, context management, and caching defaults, then returns a normal `strands::Agent`. The workshop disables Harness’s shell, file, web, delegation, skills, memory, and automatic session tools so this support application receives only the narrow tools each lesson introduces.

Run the same lesson with the lower-level Strands Harness SDK assembly by setting one variable:

```bash
cargo run --features bedrock --example first_agent
STRANDS_IMPLEMENTATION=sdk cargo run --features bedrock --example first_agent
```

The two paths intentionally share the model settings, typed tools, UI contract, HTTP service, persistence, and tests. The difference is agent assembly:

| Concern | Harness-first path | SDK path |
| --- | --- | --- |
| Prompt | Adds the support instructions to the Harness contract | Uses the support instructions as the complete system prompt |
| Context | Applies `ContextManagerStrategy::Auto` through Harness | Applies the same strategy directly in `AgentConfig` |
| Tools | Disables Harness built-ins, then registers lesson tools | Registers lesson tools directly |
| Escape hatch | Returns a normal `Agent` for SDK APIs | Starts with `AgentConfig` directly |

Lessons that teach hooks, interrupts, routing, or memory demonstrate the SDK APIs directly; those APIs are also available on an `Agent` returned by Harness. Lesson 23 uses the shared factory to compare both assembly paths with the same context strategy.

## What you will build

-   A grounded, tested agent with trusted order data, structured output, and streaming.
-   A typed browser application with agent-generated UI, validated actions, and session management.
-   A deployable service plus focused patterns for observability, human approval, and authorization.
-   Extensions using MCP tools, long-term memory, context management, model routing, and measured operating criteria.

## Workshop map

| Track | Level | Time | Outcome |
| --- | --- | --- | --- |
| Learn | Beginner | 50 minutes | Build and test the core agent with tools, structured output, and streaming. |
| Integrate | Beginner | 70 minutes | Connect the agent to typed UI, HTTP, validated browser actions, and session management. |
| Deploy | Intermediate | 90 minutes | Package the application, configure its runtime, expose health checks, smoke test it, and gate a release. |
| Operate | Intermediate | 90 minutes | Observe hooks and metrics, bound retries, require approval, and authorize tools. |
| Extend | Advanced | 120 minutes | Connect MCP tools, store durable memory, manage context, route across models, and evaluate tradeoffs. |

Harness supplies the recommended starting assembly. The SDK supplies the agent, hooks, interrupts, MCP tools, memory, context management, and model routing APIs used after assembly. Runtime configuration, release policy, role-to-tool mapping, and profile selection are application-level patterns. Replace those policies with the controls and measurements used by your deployment platform.

## Prerequisites

-   Rust 1.96 or newer
-   Credentials for the model provider used by live lessons
-   Docker for lesson 11

The default profile is Amazon Bedrock with `global.anthropic.claude-opus-5-5`, matching the Rust Harness default. Select another profile with `MODEL_PROVIDER`, override its model with `MODEL_ID`, and use `MODEL_BASE_URL` for a compatible custom endpoint.

| `MODEL_PROVIDER` | Cargo feature | Credential | Default model |
| --- | --- | --- | --- |
| `bedrock` | `bedrock` | AWS default credential chain | `global.anthropic.claude-opus-5-5` |
| `anthropic` | `anthropic` | `ANTHROPIC_API_KEY` | `claude-opus-5-5` |
| `openai` | `openai` | `OPENAI_API_KEY` | `gpt-5.6-sol` |
| `openrouter` | `openai` | `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` |
| `ollama` | `openai` | none for the usual local server | `llama3.2` |

OpenRouter and Ollama use the SDK’s OpenAI-compatible chat client. OpenRouter defaults to `https://openrouter.ai/api/v1`. Ollama defaults to `http://127.0.0.1:11434/v1`. This is a compatibility path, not a native Rust Harness provider, so verify the selected model’s tool and structured-output support before deploying it. The workshop compile-checks this adapter but does not certify live Ollama parity across models or versions. A custom `MODEL_BASE_URL` for `openai` must support the OpenAI Responses API; the `anthropic` path expects the Anthropic API.

Examples:

```bash
MODEL_PROVIDER=anthropic cargo run --features anthropic --example first_agent
MODEL_PROVIDER=openai cargo run --features openai --example first_agent
MODEL_PROVIDER=openrouter cargo run --features openai --example first_agent
MODEL_PROVIDER=ollama cargo run --features openai --example first_agent
```

From the samples repository root, enter the workshop and compile every target:

```bash
cd rust/01-learn/01-agent-application
cargo check --locked --all-targets --features bedrock,anthropic,openai,mcp
```

Provider clients are behind local Cargo features so deterministic lessons and tests stay offline.

## Where the wider Strands toolkit fits

Harness and the Harness SDK are the two runnable agent-assembly paths in every model-backed lesson. The other Strands projects stay optional and enter at clear boundaries:

-   [Shell](https://strandsagents.com/docs/user-guide/shell/) can enter through its MCP server behind the lesson 20 authorization policy. Use [Box](https://strandsagents.com/docs/user-guide/box/) when the work needs a stronger isolated runtime.
-   [Stash](https://strandsagents.com/docs/user-guide/stash/overview/) can hold larger working files and multi-step artifacts through its daemon or MCP boundary. It is optional and distinct from transient context management.
-   [Evals](https://strandsagents.com/docs/user-guide/evals-sdk/) can call the shared service through a custom Python evaluation task. This workshop does not include that runner.
-   [Decider](https://strandsagents.com/docs/labs/strands-decider/overview/) is a separate decision service that can provide a bounded classification or routing signal. Deterministic authorization remains application policy.

The Rust workshop does not require any of these optional projects.

## Learn

Riley’s request moves from an ungrounded conversation to a tested support contract.

| # | Lesson | Run |
| --- | --- | --- |
| 1 | Create your first agent | `cargo run --features bedrock --example first_agent` |
| 2 | Add a tool | `cargo run --features bedrock --example add_a_tool` |
| 3 | Return structured output | `cargo run --features bedrock --example structured_output` |
| 4 | Stream responses | `cargo run --features bedrock --example stream_responses` |
| 5 | Test deterministic behavior | `cargo run --example test_your_agent` |

Run the complete Rust test suite with:

```bash
cargo test --all-targets --features bedrock,anthropic,openai,mcp
```

## Integrate

The tested contract becomes an interface Riley can use from beginning to end.

| # | Lesson | Run |
| --- | --- | --- |
| 6 | Define a typed UI contract | `cargo run --example define_ui_contract` |
| 7 | Render agent-generated UI | `cargo run --features bedrock --example render_agent_ui` |
| 8 | Serve a chat application | `cargo run --features bedrock --example serve_chat_api` |
| 9 | Handle forms and button actions | `cargo run --example handle_ui_actions` |
| 10 | Persist conversations across restarts | `cargo run --features bedrock --example persist_conversations` |

For lessons 8 and 10, open `http://127.0.0.1:8000`. Set `PORT` to use another port. Set `HOST=0.0.0.0` only when the surrounding deployment provides the network and authentication controls appropriate for your environment.

## Deploy

Riley’s working local application becomes a release candidate. These lessons make its runtime contract explicit before traffic reaches it.

| # | Lesson | Run |
| --- | --- | --- |
| 11 | Package the application with Docker | `docker build -t strands-support-rust .` |
| 12 | Configure the runtime | `cargo run --example configure_runtime` |
| 13 | Add health and readiness checks | `cargo run --example health_and_readiness` |
| 14 | Run a deployment smoke test | `cargo run --example smoke_test` |
| 15 | Define rollback and cleanup | `cargo run --example release_safety` |

Start lesson 8 or 10 in another terminal before lesson 14. The smoke test sends one model-backed chat request, so the server needs working provider credentials and model access. Set `BASE_URL` to an HTTP or HTTPS deployment URL when the server is not at `http://127.0.0.1:8000`, and set `SMOKE_TIMEOUT_SECONDS` from 1 to 120 when the default 30-second bound does not fit the deployment. For a local container:

```bash
docker run --rm -p 127.0.0.1:8000:8000 \
  -v strands-support-sessions:/app/data \
  -e AWS_REGION \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e AWS_SESSION_TOKEN \
  strands-support-rust
```

Prefer workload identities or another short-lived credential mechanism in a real deployment. The environment variables above are a compact local example, not a recommendation to store long-lived keys.

### Choose a deployment target

The Dockerfile is the portable OCI baseline. Use the same image and runtime contract on Docker, Kubernetes, Amazon ECS with Fargate, AWS App Runner, Amazon EKS, or Amazon EC2. Set `HOST=0.0.0.0`, inject provider credentials through the platform’s secret or workload-identity mechanism, and route health checks to `/health` or `/ready`.

For Amazon Bedrock AgentCore Runtime, set `PORT=8080`. The server includes the thin adapter AgentCore expects:

-   `GET /ping` returns `{"status":"Healthy"}` when dependencies are ready.
-   `POST /invocations` accepts `{"prompt":"...","session_id":"..."}` or `{"message":"...","chat":"..."}` and returns the same validated `{"text":...,"ui":[...]}` response as `/api/chat`. In AgentCore, the standard `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header takes precedence; the adapter also accepts top-level `sessionId` for local and direct invocation clients.

The browser routes remain available, so one image can serve the workshop UI or the AgentCore invocation contract.

AgentCore’s default runtime architecture is ARM64. Build and test that image locally with the default Bedrock provider after exporting short-lived AWS credentials. For another provider, pass that provider’s credential instead.

```bash
docker buildx build --platform linux/arm64 --load \
  -t strands-support-rust .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e PORT=8080 \
  -e MODEL_PROVIDER="${MODEL_PROVIDER:-bedrock}" \
  -e AWS_REGION \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e AWS_SESSION_TOKEN \
  strands-support-rust
```

AgentCore authenticates requests at the runtime boundary. Do not expose `/api/chat` or `/invocations` directly to the internet when running this image elsewhere; protect both at a private ingress or add application authentication. Set `MODEL_ID` and `MODEL_BASE_URL` when the selected provider needs them. An Ollama server running on the host needs a container-reachable URL such as `http://host.docker.internal:11434/v1`, not `127.0.0.1` inside the container.

Lesson 10 stores sessions on the local filesystem. That is appropriate for one long-lived process or a container with one attached volume. It is not a shared session backend for ephemeral tasks, rolling replacements, or multiple replicas. For those deployments, make requests stateless or replace `LocalFileStorage` with durable storage that every replica can reach.

Lesson 15 defaults to a 24-hour artifact cleanup delay and 30-day log retention. Set `CLEANUP_AFTER_HOURS` and `LOG_RETENTION_DAYS` to match your incident-response and compliance requirements. Cleanup should never remove the rollback artifact or diagnostic logs before the observation window closes.

## Operate

The next five lessons are focused, deterministic operational patterns. They do not cumulatively modify the HTTP server; after each lesson, choose whether to wire that hook, retry strategy, approval flow, or authorization policy into the shared factory and authenticated request boundary. Every lesson uses a scripted model so you can inspect the behavior without a provider request.

| # | Lesson | Run |
| --- | --- | --- |
| 16 | Observe the agent lifecycle | `cargo run --example observe_lifecycle` |
| 17 | Emit operational metrics | `cargo run --example emit_metrics` |
| 18 | Handle retries and failures | `cargo run --example handle_failures` |
| 19 | Require human approval | `cargo run --example require_approval` |
| 20 | Enforce authorization boundaries | `cargo run --example authorize_tools` |

The examples print local measurements for teaching. Production systems should export structured logs, metrics, and traces through their standard telemetry pipeline. Keep authorization outside the prompt and fail closed when a policy check cannot complete.

Lesson 19 denies the request by default. Run `APPROVE_SUPPORT_CASE=1 cargo run --example require_approval` to exercise the approved resume path. Both paths resume the same SDK interrupt; only the human decision changes.

## Extend

The final track adds capabilities without weakening the boundaries established earlier. Each feature is optional, so you can adopt it when the application has a concrete need.

| # | Lesson | Run |
| --- | --- | --- |
| 21 | Connect MCP tools | `cargo run --features mcp --example connect_mcp` |
| 22 | Add long-term memory | `cargo run --example long_term_memory` |
| 23 | Manage long conversations | `cargo run --features live-model --example manage_context` |
| 24 | Route requests across models | `cargo run --example route_models` |
| 25 | Balance cost, latency, and quality | `cargo run --example optimize_tradeoffs` |

Lesson 21 starts a small in-process MCP server over a duplex transport, applies an allowlist, and uses a scripted model so the full tool call stays offline. Replace that transport with a trusted stdio or streamable HTTP server when you connect a real integration. Lesson 22 writes under `.workshop-memory` by default. Model output in a live integration can vary even when the tool, memory, and policy boundaries are deterministic.

## Request flow

1.  The browser sends a message or validated UI action to `POST /api/chat`. AgentCore sends the equivalent request to `POST /invocations`.
2.  `SupportChat::send()` lets the agent use the order-status, support-case, and rendering tools.
3.  The server returns the shared `{ "text": ..., "ui": [...] }` contract.
4.  The browser renders only the component types defined by the UI contract.

The request parser limits chat IDs and message length. The browser never renders an arbitrary component, and a UI action must pass the allowlist and payload validation before it reaches the model or support tools. When persistence is enabled in lesson 10, the browser chat ID selects a `SessionManager` snapshot in `LocalFileStorage`.

## What stays deterministic

`src/lib.rs` contains the fixed order and support-case logic shared by the tools and tests. `src/assembly.rs` contains the Harness-first and SDK assembly paths plus provider selection. `src/production.rs` contains deterministic runtime, release, authorization, and optimization helpers. Lessons 5, 6, 9, 11-13, and 15-25 run without a provider call after Cargo has fetched dependencies. Lesson 14 needs a running workshop server and sends model-backed chat and AgentCore-compatible requests. Lessons 1-4, 7, 8, 10, and 14 call your configured model, so their wording and tool choices can vary. Where a lesson adds a structured or UI contract, the application validates that boundary before using the result.

## What to try next

-   Add another order fixture or typed tool and extend the deterministic tests.
-   Add a component to `UiComponent` and its renderer in `web/app.js`.
-   Export lesson 17 through your telemetry pipeline and replace lesson 20’s example policy with your identity and authorization system.
-   Connect a second MCP server with a narrow tool filter and separate credentials.

## Project structure

```text
01-agent-application/
├── examples/              # One runnable program per lesson
├── src/
│   ├── lib.rs             # Support data, tools, and UI contracts
│   ├── assembly.rs        # Harness-first assembly and provider selection
│   ├── application.rs     # Chat application and session boundary
│   └── production.rs      # Runtime, release, and operating helpers
├── tests/workshop.rs      # Offline contract tests
├── web/                   # Browser client
├── Dockerfile
└── Cargo.toml
```

## Cost and cleanup

Lessons 1-4, 7, 8, 10, and 14 call the configured provider and may incur usage charges. A real MCP server substituted in lesson 21 may have its own costs and data-handling policy. The workshop creates no cloud infrastructure. Delete the local container image and named volume, `target/`, `.workshop-sessions/`, and `.workshop-memory/` when you finish.

## Troubleshooting

-   **Access denied or model unavailable:** confirm `MODEL_PROVIDER`, the matching Cargo feature, `MODEL_ID`, and that provider’s credentials.
-   **Bedrock credentials:** configure an AWS profile or workload identity and confirm `AWS_REGION` supports the selected model.
-   **OpenRouter or Ollama tool errors:** confirm the selected model and endpoint implement the OpenAI-compatible chat, tool-call, and structured-output behavior used by the lesson.
-   **Rust version error:** install Rust 1.96 or newer; that is the SDK’s current minimum supported version.
-   **Crate dependencies cannot be fetched:** confirm crates.io access, then retry `cargo fetch`.

## Dependency strategy

The workshop pins the published `strands-harness` and `strands` 0.1 release lines in `Cargo.toml`, disables default features, and enables only the provider or integration features requested by each command. The committed `Cargo.lock` makes updates explicit in review.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application)
