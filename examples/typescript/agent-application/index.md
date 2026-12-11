Build Riley’s support agent across 25 progressive lessons, from its first prompt and trusted tools to a typed application you can deploy, operate, and extend.

Order `ORD-123` has not arrived. Each lesson adds one capability to the support journey, gives you a command to run, and ends with a checkpoint and an optional challenge. The complete path takes about seven hours and progresses from beginner to advanced.

## What you will build

-   A grounded, tested agent that uses trusted order data.
-   A typed browser application with validated UI actions and session management.
-   A deployable service plus focused patterns for observability, approval, and authorization.
-   Extensions using MCP tools, memory, context management, and model routing.

## Harness first, SDK always available

Every model-backed lesson calls `createWorkshopAgent()` in `src/agent-factory.ts`. The default path uses Strands Harness because it assembles a preconfigured SDK `Agent` and normalizes model providers with less application code:

```bash
npm run lesson:1
```

Run the same lesson with the lower-level Strands SDK assembly path:

```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:1
```

The application tools, UI contract, tests, HTTP service, deployment artifact, and operations policy stay the same in both modes. The difference is agent assembly:

| Concern | Harness path | SDK path |
| --- | --- | --- |
| Agent construction | `createHarness()` supplies coordinated defaults. | `new Agent()` receives each dependency explicitly. |
| Model selection | Accepts a provider-qualified model reference. | Builds the provider model object directly. |
| Context | Uses Harness `auto` context management unless a lesson overrides it. | The workshop explicitly supplies the same current strategy instead of inheriting the SDK’s deprecated sliding-window compatibility default. |
| Capabilities | The workshop disables Harness built-in tools, plugins, background execution, skills, memory, and implicit sessions, then grants only lesson capabilities. | The workshop passes the same lesson tools and explicit context policy to the SDK. |
| Advanced APIs | Returns a regular SDK `Agent`, so hooks, metrics, interventions, MCP, and routing remain available. | Uses those SDK APIs directly. |

This keeps Harness as the recommended starting point without hiding the SDK concepts that each later lesson teaches.

## Workshop map

| Track | Level | Time | Outcome |
| --- | --- | --- | --- |
| Learn | Beginner | 50 minutes | Build and test the core agent with tools, structured output, and streaming. |
| Integrate | Beginner | 70 minutes | Connect the agent to typed UI, HTTP, validated browser actions, and session management. |
| Deploy | Intermediate | 90 minutes | Package the application, configure its runtime, expose health, smoke test a release, and preserve a rollback path. |
| Operate | Intermediate | 90 minutes | Observe lifecycle events, inspect metrics, retry transient failures, require approval, and enforce tool authorization. |
| Extend | Advanced | 120 minutes | Connect MCP tools, store durable memory, manage context, route between models, and evaluate operating tradeoffs. |

## Prerequisites

-   Node.js 22 or later
-   Credentials for the model provider used by model-backed lessons
-   Docker for lesson 11

## Setup

```bash
cd typescript/01-learn/08-agent-application
npm ci
```

Live model lessons use Amazon Bedrock and `global.anthropic.claude-sonnet-4-6` by default. Choose another hosted or local provider without changing lesson code:

```bash
# Amazon Bedrock
export MODEL_PROVIDER=bedrock
export MODEL_ID=global.anthropic.claude-sonnet-4-6

# Anthropic
export MODEL_PROVIDER=anthropic
export MODEL_ID=claude-sonnet-4-6
export ANTHROPIC_API_KEY=...

# OpenAI
export MODEL_PROVIDER=openai
export MODEL_ID=gpt-5.2
export OPENAI_API_KEY=...

# OpenRouter through its OpenAI-compatible API
export MODEL_PROVIDER=openrouter
export MODEL_ID=anthropic/claude-sonnet-4.6
export OPENROUTER_API_KEY=...

# Ollama on the local machine
export MODEL_PROVIDER=ollama
export MODEL_ID=llama3.2
```

Ollama defaults to `http://127.0.0.1:11434`; Harness also honors `OLLAMA_HOST`. `MODEL_BASE_URL` overrides the root Anthropic endpoint. For OpenAI, OpenRouter, and Ollama it selects the SDK’s OpenAI-compatible Chat adapter; the default OpenAI path uses the SDK’s default API. It is not used for Bedrock; use `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` for a custom Bedrock endpoint. The offline suite validates configuration and client selection. Verify streaming, tool use, and structured output with the exact endpoint and model version you plan to deploy.

Model output can vary between runs. The workshop keeps business rules, input validation, authorization policy, and release decisions deterministic.

## Where the wider Strands toolkit fits

Harness and the Harness SDK are the two runnable agent-assembly paths in every model-backed lesson. The other Strands projects stay optional and enter at clear boundaries:

-   [Shell](https://strandsagents.com/docs/user-guide/shell/) has a native Node.js API and an MCP server. Put it behind the lesson 20 authorization policy when the workflow needs approved command execution. Use [Box](https://strandsagents.com/docs/user-guide/box/) when the work needs a stronger isolated runtime.
-   [Stash](https://strandsagents.com/docs/user-guide/stash/overview/) offers a TypeScript `StrandsStash` memory manager for larger working files and multi-step artifacts. It is optional and distinct from transient context management.
-   [Evals](https://strandsagents.com/docs/user-guide/evals-sdk/) can call the shared service through a custom Python evaluation task. This workshop does not include that runner.
-   [Decider](https://strandsagents.com/docs/labs/strands-decider/overview/) is a separate decision service that can provide a bounded classification or routing signal. Deterministic authorization remains application policy.

The TypeScript workshop does not require any of these optional projects.

## Learn

Riley’s request moves from an ungrounded conversation to a tested support contract.

| # | Lesson | Run |
| --- | --- | --- |
| 1 | Create your first agent | `npm run lesson:1` |
| 2 | Add a tool | `npm run lesson:2` |
| 3 | Return structured output | `npm run lesson:3` |
| 4 | Stream responses | `npm run lesson:4` |
| 5 | Test deterministic behavior | `npm run lesson:5` |

## Integrate

The tested contract becomes an interface Riley can use from beginning to end.

| # | Lesson | Run |
| --- | --- | --- |
| 6 | Define a typed UI contract | `npm run lesson:6` |
| 7 | Render agent-generated UI | `npm run lesson:7` |
| 8 | Serve a chat application | `npm run lesson:8` |
| 9 | Handle forms and button actions | `npm run lesson:9` |
| 10 | Persist conversations across restarts | `npm run lesson:10` |

For lessons 8 and 10, open `http://127.0.0.1:8000` after starting the server. In lesson 10, stop and restart the process, then continue in the same browser tab.

## Deploy

The working application becomes an artifact with explicit runtime and release contracts. These lessons are provider-neutral, so the same container can be placed behind the deployment service your team selects later.

| # | Lesson | Run |
| --- | --- | --- |
| 11 | Package the application with Docker | `npm run lesson:11` |
| 12 | Configure the runtime | `npm run lesson:12` |
| 13 | Add health and readiness checks | `npm run lesson:13` |
| 14 | Run a deployment smoke test | `APP_URL=http://127.0.0.1:8000 npm run lesson:14` |
| 15 | Define rollback and cleanup | `IMAGE_TAG=support-app:sha-123 npm run lesson:15` |

To exercise the production build without Docker:

```bash
npm run compile
HOST=127.0.0.1 PORT=8000 npm run start:prod
```

Set `PERSIST_SESSIONS=1` to retain chat snapshots, `SESSION_DIR` to choose their location, and `SUPPORT_API_TOKEN` to require a bearer token on `/api` routes. The token must contain at least 16 characters. Health endpoints remain available to platform probes.

`SUPPORT_API_TOKEN` is intended for API clients and the smoke test. The bundled browser UI deliberately does not receive or send a bearer secret. Leave this setting unset for the bundled UI and protect browser deployments with same-origin session or ingress authentication.

Lesson 14 expects a running server. It sends one model-backed chat request, so it can incur model usage. The request has a timeout and validates the response contract rather than exact model text. If the API uses a token, export the same `SUPPORT_API_TOKEN` before running the smoke test.

### Choose a deployment target

The `Dockerfile` is the portable baseline. Build the same OCI image for Kubernetes, Amazon ECS or Fargate, App Runner, EKS, or EC2. The service keeps its browser contract at `/api/chat` and also exposes a thin Amazon Bedrock AgentCore Runtime HTTP adapter:

-   `GET /ping` returns AgentCore’s `{"status":"Healthy"}` process status.
-   `POST /invocations` accepts `{ "prompt": "...", "sessionId": "..." }`.

AgentCore uses port 8080 by default. Its default runtime architecture is ARM64, so build the image to match. The local command below uses the default Bedrock provider; export short-lived AWS credentials first, or replace these variables with the selected provider’s credential:

```bash
docker buildx build --platform linux/arm64 --load \
  -t strands-support-typescript .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e PORT=8080 \
  -e MODEL_PROVIDER="${MODEL_PROVIDER:-bedrock}" \
  -e AWS_REGION \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e AWS_SESSION_TOKEN \
  strands-support-typescript
curl http://127.0.0.1:8080/ping
curl -X POST http://127.0.0.1:8080/invocations \
  -H 'content-type: application/json' \
  -d '{"prompt":"Check ORD-123","sessionId":"demo"}'
```

In AgentCore, the adapter uses the `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header for conversation isolation. The body `sessionId` remains a local-testing convenience. Set `MODEL_ID` and `MODEL_BASE_URL` when the selected provider needs them. An Ollama server running on the host needs a container-reachable URL such as `http://host.docker.internal:11434/v1`, not `127.0.0.1` inside the container.

AgentCore authenticates requests at the runtime boundary. Do not expose `/invocations` directly to the internet; when running outside AgentCore, protect it at the ingress or add application authentication. Use an AgentCore authorizer and a least-privilege runtime IAM role in production.

For Vercel, reuse `SupportChat` and the shared contracts from a serverless route instead of starting this long-running Express process. The separate Next.js and Vercel sample linked below shows that adapter shape.

`.workshop-sessions` and `.strands` are local, single-process stores. They are useful for the workshop but are not safe persistence for ephemeral containers or multiple replicas. Use a shared durable session and memory backend, or make the service stateless, before scaling beyond one process.

## Operate

The next five lessons are focused, deterministic operational patterns. They do not cumulatively modify the Express server; after each lesson, choose whether to wire that hook, retry strategy, approval flow, or authorization policy into `SupportChat` and the authenticated request boundary.

| # | Lesson | Run |
| --- | --- | --- |
| 16 | Observe the agent lifecycle | `npm run lesson:16` |
| 17 | Emit operational metrics | `npm run lesson:17` |
| 18 | Handle retries and failures | `npm run lesson:18` |
| 19 | Require human approval | `npm run lesson:19` |
| 20 | Enforce authorization boundaries | `npm run lesson:20` |

Lesson 19 reads its decision from the environment so the result is repeatable in a terminal or CI job:

```bash
APPROVE_SUPPORT_CASE=1 npm run lesson:19
```

Lesson 20 defaults to the `viewer` role. Run it with the write-capable role:

```bash
SUPPORT_ROLE=support-agent npm run lesson:20
```

Lessons 16, 19, and 20 use the TypeScript SDK’s hook and intervention APIs. The authorization rule itself remains application policy because the SDK cannot know which business roles should access your tools.

## Extend

Riley’s support flow connects to capabilities that become useful as the application and conversation grow.

| # | Lesson | Run |
| --- | --- | --- |
| 21 | Connect MCP tools | `npm run lesson:21` |
| 22 | Add long-term memory | `npm run lesson:22` |
| 23 | Manage long conversations | `npm run lesson:23` |
| 24 | Route requests across models | `npm run lesson:24` |
| 25 | Balance cost, latency, and quality | `npm run lesson:25` |

Lesson 21 uses a self-contained stdio server in `src/mcp-support-server.ts`. It first invokes the MCP tool through the agent’s tool registry for a deterministic connection check. It then performs a model turn, whose wording and tool path can vary. Run `MCP_TOOL_ONLY=1 npm run lesson:21` to verify only the local transport and agent tool registration without a model call.

Lesson 22 uses a local file store and does not call a model. Lesson 24 uses `FallbackStrategy`: it begins with the first candidate and considers the next candidate only after an unhandled model failure. It does not choose a model based on prompt complexity, price, or quality. If both environment variables point to the same model, a fallback may not be externally visible.

Lesson 25 uses fixed benchmark observations so its selection is repeatable. The fixture is teaching data, not a claim about a named model’s actual performance or price. Replace it with measurements from representative evaluation cases before making a production choice. The model invocation prints observed elapsed time and SDK metrics separately from the fixture.

Use separate configured models when you want to exercise routing or compare profiles:

```bash
PRIMARY_MODEL_ID=your-primary-model \
FALLBACK_MODEL_ID=your-fallback-model \
npm run lesson:24

SUPPORT_TASK=escalation-summary \
QUALITY_MODEL_ID=your-quality-model \
npm run lesson:25
```

## Request flow

1.  The browser sends a message or validated UI action to `POST /api/chat`.
2.  `SupportChat.send()` lets the agent use the order-status, support-case, and rendering tools, then returns the shared `{ text, ui }` contract.
3.  The browser renders only allowed component types, and every UI action passes validation before it reaches the model or support tools.
4.  Runtime probes and smoke tests provide signals for traffic and release gates. Hooks, metrics, retries, approvals, and authorization expose and constrain agent behavior.

The request schema limits chat IDs and message length. The browser never renders an arbitrary component. When persistence is enabled, the browser chat ID selects a `SessionManager` snapshot in `LocalFileStorage`. MCP tools, memory, context management, and model routing extend the same application without changing its core support contract.

## What stays deterministic

`src/support.ts` contains the fixed order and support-case logic shared by the tools and tests. Runtime parsing, readiness transitions, smoke-response validation, release decisions, role authorization, and task-profile evaluation also have offline tests.

Lessons 1 through 4, 7, 8, 10, 14, 16 through 21, and 23 through 25 can call your configured model. Their wording and exact tool path can vary. Lessons 5, 6, 9, 11 through 13, 15, and 22 run without a model call. The typed and policy boundaries validate results before the application uses them.

Run the full local verification:

```bash
npm run check
npm run compile
```

## Project structure

```text
08-agent-application/
├── src/
│   ├── 01_first_agent.ts … 25_optimize_tradeoffs.ts
│   ├── agent-factory.ts
│   ├── mcp-support-server.ts
│   ├── server.ts
│   ├── support-chat.ts
│   ├── support.ts
│   ├── tools.ts
│   ├── ui-actions.ts
│   └── ui.ts
├── tests/                  # Offline support and production contracts
├── web/                    # Browser client
├── Dockerfile
├── package.json
└── tsconfig.json
```

Lesson 11 lives in `Dockerfile` because the lesson artifact is the package definition itself.

## Cost and cleanup

Model-invoking lessons can incur charges from the selected hosted provider. Local Ollama runs use your machine instead. The workshop does not provision persistent cloud resources.

Remove these local artifacts when you finish:

-   `.strands/` contains lesson 22 memory.
-   `.workshop-sessions/` contains lesson 10 and server session snapshots.
-   `dist/` contains compiled production JavaScript.
-   The `strands-support-typescript` container image can be removed if you no longer need the deployment exercise.

## Next steps

-   [TypeScript SDK tutorials](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/)
-   [Express chatbot](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/07-express-chatbot/) for a focused streaming, MCP, and intervention backend
-   [Dynamic UI rendering](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/03-ux-demos/dynamic-ui/) for a smaller generative UI reference application
-   [Next.js and Vercel adapter](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/02-deploy/02-nextjs-vercel-adapter/) for a framework-specific deployment path
-   [Strands Agents documentation](https://strandsagents.com/)

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/tree/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application)
