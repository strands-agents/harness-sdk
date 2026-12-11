A language model can answer questions. An agent can *do things*. The agent loop is what makes that difference possible.

When a model receives a request it cannot fully address with its training alone, it needs to reach out into the world: read files, query databases, call APIs, execute code. The agent loop is the orchestration layer that enables this. It manages the cycle of reasoning and action that allows a model to tackle problems requiring multiple steps, external information, or real-world side effects.

This is the foundational concept in the Strands Agents SDK, installed as `strands-agents` on PyPI, `@strands-agents/sdk` on npm, and `strands` on crates.io. Everything else builds on top of it. The loop ships with the controls a production agent needs:

-   [Invocation limits](#invocation-limits) cap the turns and tokens one call may use
-   [Cancellation](#cancellation) stops a running agent mid-loop
-   [Stop reasons](#stop-reasons) report why the loop ended
-   [Concurrent invocations](#concurrent-invocations) run one agent across many conversations at once
-   [Hooks](/docs/user-guide/sdk/agents/hooks/index.md) intercept any step, and [retry strategies](/docs/user-guide/sdk/agents/retry-strategies/index.md) recover from model and tool errors

## How the Loop Works

The agent loop operates on a simple principle: invoke the model, check if it wants to use a tool, execute the tool if so, then invoke the model again with the result. Repeat until the model produces a final response.

> **Diagram:** The agent loop. A request goes to the model. While the model asks for tools, the agent runs them and sends the results back to the model; every pass adds to the conversation history. When the model makes no tool calls, its message becomes the response.

The diagram shows the recursive structure at the heart of the loop. The model reasons, selects a tool, the tool executes, and the result feeds back into the model for another round of reasoning. This cycle continues until the model decides it has enough information to respond.

Context accumulates as the loop runs. Each iteration adds to the conversation history, so the model sees not just the original request but every tool it has called and every result it has received. That growing context is what lets the model reason across many steps.

## A Concrete Example

Consider a request to analyze a codebase for security vulnerabilities. This is not something a model can do from memory. It requires an agent that can read files, search code, and synthesize findings. The agent loop handles this through successive iterations:

1.  The model receives the request to analyze a codebase. It first needs to understand the structure. It requests a file listing tool with the repository root as input.
    
2.  The model now sees the directory structure in its context. It identifies the main application entry point and requests the file reader tool to examine it.
    
3.  The model sees the application code. It notices database queries and decides to examine the database module for potential SQL injection. It requests the file reader again.
    
4.  The model sees the database module and identifies a vulnerability: user input concatenated directly into SQL queries. To assess the scope, it requests a code search tool to find all call sites of the vulnerable function.
    
5.  The model sees 12 call sites in the search results. It now has everything it needs. Rather than requesting another tool, it produces a terminal response: a report detailing the vulnerability, affected locations, and remediation steps.
    

Each iteration followed the same pattern. The model received context, decided whether to act or respond, and either continued the loop or exited it. The key insight is that the model made these decisions autonomously based on its evolving understanding of the task.

## Messages and Conversation History

Messages flow through the agent loop with two roles: user and assistant. Each message contains content that can take different forms.

**User messages** contain the initial request and any follow-up instructions. User message content can include:

-   Text input from the user
-   Tool results from previous tool executions
-   Media such as files, images, audio, or video

**Assistant messages** are the model’s outputs. Assistant message content can include:

-   Text responses for the user
-   Tool use requests for the execution system
-   Reasoning traces (when supported by the model)

The conversation history accumulates all three message types across loop iterations. This history is the model’s working memory for the task. The conversation manager applies strategies to keep this history within the model’s context window while preserving the most relevant information. See [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) for details on available strategies.

## Tool Execution

When the model requests a tool, the execution system validates the request against the tool’s schema, locates the tool in the registry, executes it with error handling, and formats the result as a tool result message.

The execution system captures both successful results and failures. When a tool fails, the error information goes back to the model as an error result rather than throwing an exception that terminates the loop. This gives the model an opportunity to recover or try alternatives.

## Loop Lifecycle

The agent loop has well-defined entry and exit points. Understanding these helps predict agent behavior and handle edge cases.

See [Production lifecycle controls](/docs/user-guide/sdk/agents/lifecycle-controls/index.md) for the stop reasons, invocation limits, and cancellation below collected in one place, with a worked example.

### Starting the Loop

When an agent receives a request, it initializes by registering tools, setting up the conversation manager, and preparing metrics collection. The user’s input becomes the first message in the conversation history, and the loop begins its first iteration.

### Stop Reasons

Each model invocation ends with a stop reason that determines what happens next:

-   **End turn** (`end_turn``endTurn``StopReason::EndTurn`): The model has finished its response and has no further actions to take. This is the normal successful termination. The loop exits and returns the model’s final message.
-   **Tool use** (`tool_use``toolUse``StopReason::ToolUse`): The model wants to execute one or more tools before continuing. The loop executes the requested tools, appends the results to the conversation history, and invokes the model again.
-   **Cancelled** (`cancelled``cancelled``StopReason::Cancelled`): The agent was stopped externally. See [Cancellation](#cancellation) below.
-   **Limit turns** (`limit_turns``limitTurns``StopReason::LimitTurns`): The per-invocation turn budget was exhausted. See [Invocation Limits](#invocation-limits).
-   **Limit total tokens** (`limit_total_tokens``limitTotalTokens``StopReason::LimitTotalTokens`): The cumulative token budget was exhausted. See [Invocation Limits](#invocation-limits).
-   **Limit output tokens** (`limit_output_tokens``limitOutputTokens``StopReason::LimitOutputTokens`): The output token budget was exhausted. See [Invocation Limits](#invocation-limits).
-   **Limit structured output attempts** (`limit_structured_output_attempts``limitStructuredOutputAttempts``StopReason::LimitStructuredOutputAttempts`): The model failed to produce structured output as many times as the limit allows. See [Limit attempts](/docs/user-guide/sdk/agents/structured-output-behavior/index.md#limit-attempts).
-   **Max tokens** (`max_tokens``maxTokens``StopReason::MaxTokens`): The model’s response was truncated because it hit the token limit. The loop terminates with an error. In Python and TypeScript, the truncated response is kept in history so you can invoke the agent again. See [MaxTokensReachedException](#maxtokensreachedexception).
-   **Stop sequence** (`stop_sequence``stopSequence``StopReason::StopSequence`): The model encountered a configured stop sequence. Like end turn, this terminates the loop normally.
-   **Content filtered** (`content_filtered``contentFiltered``StopReason::ContentFiltered`): The response was blocked by safety mechanisms.
-   **Guardrail intervention** (`guardrail_intervened``guardrailIntervened``StopReason::GuardrailIntervened`): A guardrail policy stopped generation.

The limit stop reasons indicate graceful budget exhaustion. The agent’s message history remains in a valid state, and you can reinvoke with a higher budget or different prompt.

Both content filtered and guardrail intervention terminate the loop and should be handled according to application requirements.

### Extending the Loop

The agent emits lifecycle events at key points: before and after each invocation, before and after each model call, and before and after each tool execution. These events enable observation, metrics collection, and behavior modification without changing the core loop logic. See [Hooks](/docs/user-guide/sdk/agents/hooks/index.md) for details on subscribing to these events.

### Cancellation

Use `agent.cancel()``agent.cancel()``agent.cancel_handle().cancel(CancelOptions::default())` to stop the loop from outside, such as on a client disconnect, a timeout, or a UI “Stop” button. Cancellation sets a signal that the agent checks at key checkpoints. The signal clears when all active invocations complete, so the agent is immediately reusable. Cancelling while the agent is idle is a no-op, so it never affects the next invocation.

(( tab "Python" ))
The agent checks for cancellation at four checkpoints:

| Checkpoint | Behavior | Note |
| --- | --- | --- |
| Model response streaming | Partial output is discarded | Usage metrics may be inaccurate since the stream is closed before the model sends its final metadata event |
| Before tool execution | Tool calls are skipped with error results added to maintain valid conversation state |  |
| During MCP tool execution | The in-flight MCP request is cancelled without closing the shared MCP session | Remote cancellation is best-effort; the agent stops locally even if the server does not acknowledge cancellation |
| After tool execution | The agent stops before the next model call | Non-MCP tools finish before cancellation is observed |

The agent returns a result with `stop_reason="cancelled"`. `cancel()` is thread-safe and idempotent. Calling it multiple times or from different threads is safe.

[Background tasks](/docs/user-guide/sdk/tools/background-tasks/index.md) keep running after `cancel()`. Pass `cancel_background_tasks=True` to cancel this agent’s queued, working, and input-required background tasks immediately as well. On an idle agent, `cancel(cancel_background_tasks=True)` cancels only the background tasks. If the invocation had already finished its turn and was only waiting for background tasks, it returns with its natural stop reason, and the cancelled results are delivered on the next invocation.

```python
import threading
import time

from strands import Agent


def timeout_watchdog(agent: Agent, timeout: float) -> None:
    """Cancel the agent after a timeout period."""
    time.sleep(timeout)
    agent.cancel()


agent = Agent()

# Cancel from a background thread after 30 seconds
watchdog = threading.Thread(target=timeout_watchdog, args=(agent, 30.0))
watchdog.start()

result = agent("Analyze this large dataset")
watchdog.join()

if result.stop_reason == "cancelled":
    print("Agent was cancelled due to timeout")
```

#### External cancellation signals

You can also pass your own `threading.Event` into `__call__()`, `invoke_async()`, or `stream_async()` via the `cancel_signal` parameter. The agent observes both its internal signal and the external event, so `agent.cancel()` and the external signal can each trigger cancellation independently. The agent never sets or clears the caller’s event, and an event that is already set cancels the invocation at its first checkpoint. This is useful for declarative timeouts, sharing one signal across agents, or framework-driven cancellation on client disconnect. Two costs to know about: the first checkpoint sits inside model streaming, so an event set before the call still records the user turn and may issue (then abort) one model request; and the agent observes the event by polling (up to ~50 ms latency, compounding per `as_tool()` nesting level), so a set-then-cleared event inside one poll window is missed. Clear the event only between invocations.

```python
import threading

from strands import Agent

agent = Agent()

cancel_signal = threading.Event()
threading.Timer(30.0, cancel_signal.set).start()  # declarative timeout

result = agent("Analyze this large dataset", cancel_signal=cancel_signal)

if result.stop_reason == "cancelled":
    print("Agent was cancelled due to timeout")
```

The signal is also forwarded to the model provider so it can abort the in-flight request instead of letting the response run on. Support is provider-dependent: Bedrock closes the streaming response at the next chunk boundary, but cannot abort a request that has not returned headers yet or a non-streaming (`streaming=False`) call. Providers that ignore the signal still cancel at the SDK’s between-chunk checkpoint.

#### Cancellation within tool execution

The SDK automatically checks for cancellation before and between tool calls (see checkpoints above). Once a tool is running, cancellation is **cooperative**: only the tool itself can respond mid-execution. Tools can participate by polling `tool_context.cancel_signal.is_set()` between steps, or by forwarding `tool_context.cancel_signal` to APIs that accept one (e.g. `MCPClient.call_tool_async`, `Sandbox.execute`). If a tool does neither, it runs to completion, and the agent resumes cancellation handling after the tool returns. An agent used as a tool via `as_tool()` receives the parent’s signal automatically, so cancelling the parent also cancels the delegated agent.

```python
from strands import tool
from strands.types.tools import ToolContext


@tool(context=True)
def long_job(tool_context: ToolContext) -> str:
    """Do chunked work."""
    for chunk in chunks:
        if tool_context.cancel_signal.is_set():
            return "cancelled"
        process(chunk)
    return "done"
```

Cancellation differs from [interrupts](/docs/user-guide/sdk/interrupts/index.md) in that it stops the agent entirely rather than pausing for human input. Interrupts allow the agent to resume from where it left off; cancellation does not.
(( /tab "Python" ))

(( tab "TypeScript" ))
The agent checks for cancellation at five checkpoints:

| Checkpoint | Behavior | Note |
| --- | --- | --- |
| Top of each loop cycle | Agent stops before the next model invocation |  |
| During model response streaming | Partial output is discarded | Usage metrics may be inaccurate since the stream is closed before the model sends its final metadata event |
| Before tool execution | All pending tool calls are skipped with error results |  |
| Between sequential tool executions | Remaining tool calls are skipped with error results |  |
| After tool execution | The agent stops before the next model call | Sibling tools in the current batch finish before cancellation is observed; this is the checkpoint the `stop` vended tool uses via `cancel({ afterCurrentTools: true })` |

The agent returns a result with `stopReason: 'cancelled'`. `cancel()` is idempotent: calling it multiple times is safe.

[Background tasks](/docs/user-guide/sdk/tools/background-tasks/index.md) keep running after `cancel()`. Pass `cancel({ cancelBackgroundTasks: true })` to cancel this agent’s queued, working, and input-required background tasks too, whether or not an invocation is running. If the invocation had already finished its turn and was only waiting for background tasks, it returns with its natural stop reason, and the cancelled results are delivered on the next invocation.

```typescript
const agent = new Agent()

// Cancel after 30 seconds
setTimeout(() => agent.cancel(), 30_000)

const result = await agent.invoke('Analyze this large dataset')

if (result.stopReason === 'cancelled') {
  console.log('Agent was cancelled due to timeout')
}
```

#### External cancellation signals

You can also pass your own `AbortSignal` into `invoke()` or `stream()` via the `cancelSignal` option. The agent composes it with its internal controller using `AbortSignal.any()`, so both `agent.cancel()` and the external signal can trigger cancellation independently. This is useful for declarative timeouts, custom `AbortController` workflows, or framework-driven cancellation on client disconnect.

```typescript
// Timeout-based cancellation
const timedResult = await agent.invoke('Analyze this large dataset', {
  cancelSignal: AbortSignal.timeout(5000),
})

// Custom AbortController: call controller.abort() from anywhere to cancel
const controller = new AbortController()
const controllerResult = await agent.invoke('Hello', {
  cancelSignal: controller.signal,
})
```

#### Cancellation within tool execution

The SDK automatically checks for cancellation before and between tool calls (see checkpoints above). Once a tool callback is running, cancellation is **cooperative**: only the tool itself can respond mid-execution. Tools can participate by forwarding `context.cancelSignal` to APIs that accept `AbortSignal`, or by polling `context.cancelSignal.aborted` between steps. If a tool does neither, it runs to completion, and the agent resumes cancellation handling after the tool returns.

```typescript
const myTool = tool({
  name: 'long_running_task',
  description: 'A task that respects cancellation',
  inputSchema: z.object({ url: z.string() }),
  callback: async (input, context) => {
    // Forward the cancel signal to APIs that accept AbortSignal
    const response = await fetch(input.url, {
      signal: context?.cancelSignal,
    })
    return response.text()
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The cancellation examples use Tokio’s task and timer APIs:

```bash
cargo add tokio --features rt,time
```

The agent observes cancellation during model streaming, before it starts a tool batch, while tools cooperate through their signal, and before the next model call. It returns `StopReason::Cancelled`. `CancelHandle::cancel()` is idempotent, and an agent-owned handle ignores cancellation while idle.

Pass `cancel_background_tasks: true` in `CancelOptions` to cancel this agent’s queued, working, and input-required background tasks too.

```rust
use std::time::Duration;

use strands::{Agent, CancelOptions, StopReason};

async fn run() -> strands::Result<()> {
    let mut agent = Agent::builder().build()?;
    let cancel = agent.cancel_handle();
    let watchdog = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        cancel.cancel(CancelOptions::default());
    });
    let result = agent.invoke("Analyze this large dataset").await?;
    watchdog.abort();

    if result.stop_reason() == StopReason::Cancelled {
        println!("Agent was cancelled due to timeout");
    }
    Ok(())
}
```

#### External cancellation signals

Pass a caller-owned `CancelSignal` through `InvokeOptions`. The agent merges it with its own signal, so either handle can stop the invocation:

```rust
use std::time::Duration;

use strands::{Agent, CancelHandle, CancelOptions, InvokeOptions, StopReason};

async fn external(agent: &mut Agent) -> strands::Result<()> {
    let cancel = CancelHandle::new();
    let signal = cancel.signal();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        cancel.cancel(CancelOptions::default());
    });

    let result = agent
        .invoke_with(
            "Analyze this large dataset",
            InvokeOptions {
                cancel_signal: Some(signal),
                ..InvokeOptions::default()
            },
        )
        .await?;
    if result.stop_reason() == StopReason::Cancelled {
        println!("Agent was cancelled due to timeout");
    }
    Ok(())
}
```

#### Cancellation within tool execution

Once a tool starts, cancellation is cooperative. Poll the tool context’s signal between steps or pass it to an API that accepts a `CancelSignal`:

```rust
use strands::{ToolContext, tool};

#[tool(description = "Process a batch of work.")]
async fn long_job(#[tool(context)] context: &ToolContext, chunks: Vec<String>) -> String {
    for (processed, _chunk) in chunks.into_iter().enumerate() {
        if context.cancel_signal().is_cancelled() {
            return format!("cancelled after {processed} chunks");
        }
    }
    "done".into()
}
```
(( /tab "Rust" ))

### Invocation Limits

To cap how much work an agent does in a single invocation, pass a `limits` object. You can bound turns (loop iterations), output tokens, total tokens, or [failed structured output attempts](/docs/user-guide/sdk/agents/structured-output-behavior/index.md#limit-attempts). Each is optional.

Set a turn limit, a total-token limit, or both on any long-running or autonomous agent. No limit applies unless you pass one, so the agent keeps going until the model stops requesting tools, and every turn resends the conversation so far. Prompt caching makes that resend cheaper, but cached tokens still count toward the total-token limit.

(( tab "Python" ))
```python
from strands import Agent

agent = Agent()

result = agent(
    "Summarize this document",
    limits={
        "turns": 5,
        "output_tokens": 2000,
        "total_tokens": 10000,
    },
)

if result.stop_reason == "limit_turns":
    print("Hit turn budget")
elif result.stop_reason == "limit_total_tokens":
    print("Hit token budget")
```

The same parameter works with `invoke_async` and `stream_async`. Each cap must be a positive `int`.

Token limits count only this agent’s own model calls. An agent it calls as a tool, and a conversation manager’s summarization calls, run outside these limits and do not add to them. To bound an agent used as a tool, call it from a tool you write and pass `limits` to that call.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const agent = new Agent()

const result = await agent.invoke('Summarize this document', {
  limits: {
    turns: 5,
    outputTokens: 2000,
    totalTokens: 10000,
  },
})

if (result.stopReason === 'limitTurns') {
  console.log('Hit turn budget')
} else if (result.stopReason === 'limitTotalTokens') {
  console.log('Hit token budget')
}
```

The same option works with `stream`. Each cap must be a positive finite number.

Limits cover the whole request. Agents passed as tools share the request’s limits and usage. An agent that your own tool invokes joins the request only when the tool passes along `context.invocationContext`; otherwise it runs under its own limits. Auxiliary model calls, such as a conversation manager’s summarization, add their tokens to the usage but are not bound by the limits.
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{Agent, InvokeLimits, InvokeOptions, StopReason};

async fn run() -> strands::Result<()> {
    let mut agent = Agent::builder().build()?;
    let result = agent
        .invoke_with(
            "Summarize this document",
            InvokeOptions {
                limits: Some(InvokeLimits {
                    turns: Some(5),
                    output_tokens: Some(2_000),
                    total_tokens: Some(10_000),
                    ..InvokeLimits::default()
                }),
                ..InvokeOptions::default()
            },
        )
        .await?;

    match result.stop_reason() {
        StopReason::LimitTurns => println!("Hit turn budget"),
        StopReason::LimitTotalTokens => {
            println!("Hit token budget");
        }
        _ => {}
    }
    Ok(())
}
```

The same options work with `stream_with`. Each cap must be a positive integer.

Limits cover the whole request. Agents used as tools share its limits and usage. A tool that invokes another agent joins the request only when it forwards `context.invocation_context()`.
(( /tab "Rust" ))

Limits are checked at the top of each loop iteration, not mid-call. A single turn can overshoot the token budget, but the check fires before the next turn starts. Tools requested by the previous turn always run to completion before the limit check fires. The agent’s message history stays in a valid, reinvokable state.

Limits apply to the current invocation only. A reused agent starts each call with fresh counters.

The total-token limit adds up the total tokens each model call reports. On Amazon Bedrock, Anthropic, OpenAI, and Google Gemini, that total counts prompt-cache reads and writes in full, so a cached turn uses as much of the limit as an uncached one. The limit caps tokens, not cost. To send less on each turn instead, see [context management](/docs/user-guide/sdk/context-management/index.md).

In Python and TypeScript, a model call that fails or is cancelled after reporting its usage still counts toward the token limits, even when the call is then retried.

When multiple caps trip simultaneously, the reported stop reason follows priority order: turns, then total tokens, then output tokens.

## Concurrent Invocations

Sometimes more than one request targets the same agent instance at once: a retried API call, a double-submitted form, two web requests that happen to share an agent.

(( tab "Python" ))
An agent mutates its conversation history as each invocation runs, so by default it processes one invocation at a time and rejects overlap. The `concurrent_invocation_mode` constructor parameter controls this behavior. It accepts a `ConcurrentInvocationMode` enum: either `THROW` (the default) or `UNSAFE_REENTRANT`.

In the default `THROW` mode, invoking an agent that is already running raises `ConcurrencyException`:

```python
from strands import Agent
from strands.types.exceptions import ConcurrencyException

agent = Agent()

try:
    result = agent("Summarize this report")
except ConcurrencyException:
    # Another invocation is already running on this agent instance
    ...
```

For most applications this is the behavior you want. One agent instance maps to one conversation, and letting invocations overlap would interleave their messages and corrupt the history.

#### Deduplicating retried requests

When a retry arrives for a request that is still running, returning the original’s result beats both erroring and starting the work twice. Pass `idempotency_token` to any invocation method (`__call__`, `invoke_async`, `stream_async`) to identify the logical request, for example `agent("Process order 1234", idempotency_token="order-1234")`.

If a call with the same token is already in flight, the new call waits for the original and returns the same `AgentResult`. Tokens are compared by equality, so any stable identifier works: an order ID, a request UUID, or the prompt string itself.

If the tokens differ while an invocation is in flight, the new call raises `ConcurrencyException`; deduplication only applies to matching tokens.

A deduplicated call gets the final result only, not the original’s streamed events. Its `callback_handler` still fires once with that result, so output consumers are not left empty-handed.

If the original ends without producing a result, for instance when it is cancelled mid-flight, the waiting calls raise `IdempotencyAbortedError` so they can decide whether to retry:

```python
from strands import Agent
from strands.types.exceptions import IdempotencyAbortedError

agent = Agent()

try:
    result = agent("Process order 1234", idempotency_token="order-1234")
except IdempotencyAbortedError:
    # The original was aborted before producing a result
    ...
```

#### Allowing concurrent invocations

To run multiple invocations on one agent at the same time, set the concurrency mode when you construct it:

```python
from strands import Agent
from strands.types.agent import ConcurrentInvocationMode

agent = Agent(concurrent_invocation_mode=ConcurrentInvocationMode.UNSAFE_REENTRANT)
```

This removes the single-invocation guard entirely: overlapping calls neither raise nor deduplicate, and an idempotency token is ignored. Nothing protects the conversation history from concurrent mutation, so interleaved invocations can corrupt it. Reach for this only when each invocation works on isolated state, or when you handle synchronization yourself. To run independent work in parallel, a separate agent per task is safer than sharing one.
(( /tab "Python" ))

(( tab "TypeScript" ))
Invoking an agent that is already running throws `ConcurrentInvocationError`. Use a separate agent per task for independent parallel work, and handle retry deduplication in the application.
(( /tab "TypeScript" ))

(( tab "Rust" ))
A mutable borrow is required for `invoke()` and `stream()`, so the compiler prevents overlapping calls on one agent value. Use a separate agent per independent conversation. If tasks share an agent behind synchronization, serialize access so their histories cannot interleave.
(( /tab "Rust" ))

## Common Problems

### Context Window Exhaustion

Each loop iteration adds messages to the conversation history. For complex tasks requiring many tool calls, this history can exceed the model’s context window. When this happens, the agent cannot continue.

Symptoms include errors from the model provider about input length, or degraded model performance as the context fills with less relevant earlier messages.

Solutions:

-   Reduce tool output verbosity. Return summaries or relevant excerpts rather than complete data.
-   Simplify tool schemas. Deeply nested schemas consume tokens in both the tool configuration and the model’s reasoning.
-   Configure a conversation manager with appropriate strategies. The default sliding window strategy works for many applications, but summarization or custom approaches may be needed for long-running tasks. See [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) for available options.
-   Decompose large tasks into subtasks, each handled with a fresh context.

### Inappropriate Tool Selection

When the model consistently picks the wrong tool, the problem is usually ambiguous tool descriptions. Review the descriptions from the model’s perspective. If two tools have overlapping descriptions, the model has no basis for choosing between them. See [Create custom tools](/docs/user-guide/sdk/tools/custom-tools/index.md#write-effective-tool-descriptions) for guidance on writing effective descriptions.

### MaxTokensReachedException

When the model’s response exceeds the configured token limit, the loop raises `MaxTokensReachedException``MaxTokensError``MaxTokensError`. This typically occurs when:

-   The model attempts to generate an unusually long response
-   The context window is nearly full, leaving insufficient space for the response
-   Tool results push the conversation close to the token limit

Handle this exception by reducing context size, increasing the token limit, or breaking the task into smaller steps.

In Python and TypeScript, the agent adds the truncated response to the conversation history before raising, with every tool use in it replaced by a text block noting that the tool use was incomplete. The conversation stays valid, so you can call the agent again to continue. In TypeScript, `error.partialMessage` holds the truncated response as the model produced it (a tool use whose input could not be parsed has an empty `input`), and an empty truncated response is not added to history. In Rust, the partial message is in `partial_message` and is not added to history.

## What Comes Next

The agent loop is the execution primitive. Higher-level patterns build on top of it:

-   [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) strategies that maintain coherent long-running interactions
-   [Hooks](/docs/user-guide/sdk/agents/hooks/index.md) for observing, modifying, and extending agent behavior
-   Multi-agent architectures where agents coordinate through shared tools or message passing
-   Evaluation frameworks that assess agent performance on complex tasks

Understanding the loop deeply makes these advanced patterns more approachable. The same principles apply at every level: clear tool contracts, accumulated context, and autonomous decision-making within defined boundaries.

## Related pages

- [Hook events](/docs/user-guide/sdk/agents/hooks-events/index.md) (3 shared tags)
- [Hooks](/docs/user-guide/sdk/agents/hooks/index.md) (3 shared tags)
- [Interrupts](/docs/user-guide/sdk/interrupts/index.md) (3 shared tags)
- [Steering](/docs/user-guide/sdk/agents/interventions/steering/index.md) (3 shared tags)
- [Interventions](/docs/user-guide/sdk/agents/interventions/index.md) (3 shared tags)
- [Build a custom plugin](/docs/user-guide/sdk/plugins/custom-plugins/index.md) (2 shared tags)
- [Plugins](/docs/user-guide/sdk/plugins/index.md) (2 shared tags)
- [Middleware](/docs/user-guide/sdk/agents/middleware/index.md) (2 shared tags)
- [Tool Executors](/docs/user-guide/sdk/tools/executors/index.md) (2 shared tags)
- [GoalLoop](/docs/user-guide/sdk/plugins/goal-loop/index.md) (2 shared tags)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/agent/agent.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/agent.py)
- [harness-sdk/strands-py/src/strands/event_loop/event_loop.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/event_loop/event_loop.py)

### TypeScript

- [harness-sdk/strands-ts/src/agent/agent.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/agent/agent.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/agent/event_loop.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/agent/event_loop.rs)
- [harness-sdk/strands-rs/strands/src/agent/agent.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/agent/agent.rs)
