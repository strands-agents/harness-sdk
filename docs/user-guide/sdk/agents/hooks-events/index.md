A hook callback subscribes to a specific event type and runs when that event fires during agent execution. This page is the reference for every event: when each one fires across the lifecycle, the full catalogue of event types, and which properties you can modify to change agent behavior. To write and register a callback, see [Hooks](/docs/user-guide/sdk/agents/hooks/index.md).

## Register an Event Callback

Register a callback for the event type you want to observe or modify:

(( tab "Python" ))
```python
from strands import Agent
from strands.hooks import BeforeToolCallEvent

agent = Agent()

def block_delete(event: BeforeToolCallEvent) -> None:
    if event.tool_use["name"] == "delete_file":
        event.cancel_tool = "Deleting files is disabled"

agent.add_hook(block_delete, BeforeToolCallEvent)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, BeforeToolCallEvent } from '@strands-agents/sdk'

const agent = new Agent()

agent.addHook(BeforeToolCallEvent, (event) => {
  if (event.toolUse.name === 'delete_file') {
    event.cancel = 'Deleting files is disabled'
  }
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::hooks::BeforeToolCallEvent;
use strands::Agent;

fn register_delete_guard(agent: Agent) -> Agent {
    agent.add_hook(|event: &mut BeforeToolCallEvent| {
        if event.tool_use().name == "delete_file" {
            event.set_cancel("Deleting files is disabled");
        }
    });
    agent
}
```
(( /tab "Rust" ))

## Hook Event Lifecycle

### Single-Agent Lifecycle

The following diagram shows when hook events are emitted during a typical agent invocation where tools are invoked:

(( tab "Python" ))
> **Diagram:** Hook events in a single-agent invocation, in Python. Each stage groups its events in firing order. Request start: BeforeInvocationEvent, then MessageAddedEvent for the user's prompt. Then the agent loop. Model call: BeforeModelCallEvent, AfterModelCallEvent, then MessageAddedEvent for the model's message. If the model makes tool calls, tool execution runs: BeforeToolsEvent; then, for each tool call, BeforeToolCallEvent and AfterToolCallEvent; then AfterToolsEvent and MessageAddedEvent for the tool results, which go back to the model for the next model call. When the model makes no tool calls, the loop exits to request end: AfterInvocationEvent.
(( /tab "Python" ))

(( tab "TypeScript" ))
> **Diagram:** Hook events in a single-agent invocation, in TypeScript. Each stage groups its events in firing order. Request start: BeforeInvocationEvent, then MessageAddedEvent for the user's prompt. Then the agent loop. Model call: BeforeModelCallEvent, then ModelStreamUpdateEvent and ContentBlockEvent while the response streams, ModelMessageEvent, and AfterModelCallEvent. If the model makes tool calls, tool execution runs: BeforeToolsEvent; then, for each tool call, BeforeToolCallEvent, ToolStreamUpdateEvent, AfterToolCallEvent, and ToolResultEvent; then AfterToolsEvent, MessageAddedEvent for the model's message, and MessageAddedEvent for the tool results, which go back to the model for the next model call. When the model makes no tool calls, MessageAddedEvent fires for the model's message as the loop exits, and the request ends: AfterInvocationEvent, then AgentResultEvent. If tool execution is interrupted, InterruptEvent fires once per unanswered interrupt before the request ends.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The single-agent lifecycle emits events in this order:

1.  `InitializedEvent` when the agent initializes.
2.  `BeforeInvocationEvent` and `MessageAddedEvent` when an invocation starts.
3.  `BeforeModelCallEvent`, streaming events, and `AfterModelCallEvent`.
4.  `BeforeToolsEvent`, per-tool events, and `AfterToolsEvent` for tool batches.
5.  `AfterInvocationEvent` and `AgentResultEvent` when the invocation ends.
(( /tab "Rust" ))

### Multi-Agent Lifecycle

The following diagram shows when multi-agent hook events are emitted during orchestrator execution:

(( tab "Python" ))
> **Diagram:** Multi-agent hook events, in Python. Each stage groups its events in firing order. Initialization, once when the orchestrator is initialized: MultiAgentInitializedEvent. Then, for each invocation: invocation start, BeforeMultiAgentInvocationEvent; node execution, BeforeNodeCallEvent and AfterNodeCallEvent for every node the orchestrator runs, repeating for the next node; and invocation end, AfterMultiAgentInvocationEvent.
(( /tab "Python" ))

(( tab "TypeScript" ))
> **Diagram:** Multi-agent hook events, in TypeScript. Each stage groups its events in firing order. Initialization, once when the orchestrator is initialized: MultiAgentInitializedEvent. Then, for each invocation: invocation start, BeforeMultiAgentInvocationEvent; node execution, BeforeNodeCallEvent, NodeStreamUpdateEvent while the node streams, NodeResultEvent, and AfterNodeCallEvent for every node the orchestrator runs; when execution moves on to the next node, MultiAgentHandoffEvent fires and node execution repeats; and invocation end, AfterMultiAgentInvocationEvent, then MultiAgentResultEvent.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Graph and Swarm orchestration are not available, so the SDK does not emit multi-agent lifecycle events.
(( /tab "Rust" ))

### Available Events

(( tab "Python" ))
| Event | Description |
| --- | --- |
| `AgentInitializedEvent` | Triggered when an agent has been constructed and finished initialization at the end of the agent constructor. |
| `BeforeInvocationEvent` | Triggered at the beginning of a new agent invocation request |
| `AfterInvocationEvent` | Triggered at the end of an agent request, regardless of success or failure. Uses reverse callback ordering |
| `MessageAddedEvent` | Triggered when a message is added to the agent’s conversation history |
| `BeforeModelCallEvent` | Triggered before the model is invoked for inference |
| `AfterModelCallEvent` | Triggered after model invocation completes. Uses reverse callback ordering |
| `BeforeToolsEvent` | Triggered before tools are executed in a batch |
| `BeforeToolCallEvent` | Triggered before a tool is invoked |
| `AfterToolCallEvent` | Triggered after tool invocation completes. Uses reverse callback ordering |
| `AfterToolsEvent` | Triggered after tools are executed in a batch. Uses reverse callback ordering |
| `MultiAgentInitializedEvent` | Triggered when multi-agent orchestrator is initialized |
| `BeforeMultiAgentInvocationEvent` | Triggered before orchestrator execution starts |
| `AfterMultiAgentInvocationEvent` | Triggered after orchestrator execution completes. Uses reverse callback ordering |
| `BeforeNodeCallEvent` | Triggered before individual node execution starts |
| `AfterNodeCallEvent` | Triggered after individual node execution completes. Uses reverse callback ordering |
(( /tab "Python" ))

(( tab "TypeScript" ))
All events extend `HookableEvent`, making them both streamable via `agent.stream()` and subscribable via hook callbacks.

| Event | Description |
| --- | --- |
| `AgentInitializedEvent` | Triggered when an agent has been constructed and finished initialization at the end of the agent constructor. |
| `BeforeInvocationEvent` | Triggered at the beginning of a new agent invocation request |
| `AfterInvocationEvent` | Triggered at the end of an agent request, regardless of success or failure. Uses reverse callback ordering |
| `MessageAddedEvent` | Triggered when a message is added to the agent’s conversation history |
| `BeforeModelCallEvent` | Triggered before the model is invoked for inference |
| `AfterModelCallEvent` | Triggered after model invocation completes. Uses reverse callback ordering |
| `ModelStreamUpdateEvent` | Wraps each transient streaming delta from the model during inference. Access via `.event` |
| `ContentBlockEvent` | Wraps a fully assembled content block (TextBlock, ToolUseBlock, ReasoningBlock). Access via `.contentBlock` |
| `ModelMessageEvent` | Wraps the complete model message after all blocks are assembled. Access via `.message` |
| `BeforeToolCallEvent` | Triggered before a tool is invoked |
| `AfterToolCallEvent` | Triggered after tool invocation completes. Uses reverse callback ordering |
| `BeforeToolsEvent` | Triggered before tools are executed in a batch |
| `AfterToolsEvent` | Triggered after tools are executed in a batch. Uses reverse callback ordering |
| `ToolStreamUpdateEvent` | Wraps streaming progress events from tool execution. Access via `.event` |
| `ToolResultEvent` | Wraps a completed tool result. Access via `.result` |
| `AgentResultEvent` | Wraps the final agent result at the end of the invocation. Access via `.result` |
| `InterruptEvent` | Fires once per unanswered interrupt when the agent halts to wait for responses. Access via `.interrupt` |
| `MultiAgentInitializedEvent` | Triggered when a multi-agent orchestrator has finished initialization |
| `BeforeMultiAgentInvocationEvent` | Triggered before orchestrator execution starts |
| `AfterMultiAgentInvocationEvent` | Triggered after orchestrator execution completes. Uses reverse callback ordering |
| `BeforeNodeCallEvent` | Triggered before individual node execution starts |
| `NodeStreamUpdateEvent` | Wraps an inner streaming event from a node with the node’s identity. Access via `.event` |
| `NodeCancelEvent` | Triggered when a node is cancelled via `BeforeNodeCallEvent.cancel` |
| `AfterNodeCallEvent` | Triggered after individual node execution completes. Uses reverse callback ordering |
| `NodeResultEvent` | Wraps a completed node result. Access via `.result` |
| `MultiAgentHandoffEvent` | Triggered when execution transitions between nodes |
| `MultiAgentResultEvent` | Wraps the final multi-agent result at the end of orchestration. Access via `.result` |
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Event | Description |
| --- | --- |
| `InitializedEvent` | Fires when the agent initializes |
| `BeforeInvocationEvent` | Fires before an invocation starts |
| `AfterInvocationEvent` | Fires after an invocation ends |
| `MessageAddedEvent` | Fires when conversation history gains a message |
| `BeforeModelCallEvent` | Fires before a model call |
| `AfterModelCallEvent` | Fires after a model call |
| `ModelStreamUpdateEvent` | Wraps each transient model stream update |
| `ContentBlockEvent` | Wraps each assembled content block |
| `ModelMessageEvent` | Wraps the complete model message |
| `BeforeToolsEvent` | Fires before a batch of tool calls |
| `AfterToolsEvent` | Fires after a batch of tool calls |
| `BeforeToolCallEvent` | Fires before one tool call |
| `AfterToolCallEvent` | Fires after one tool call |
| `ToolStreamUpdateEvent` | Wraps a streaming tool update |
| `ToolResultEvent` | Wraps a completed tool result |
| `AgentResultEvent` | Wraps the final agent result |
| `InterruptEvent` | Fires for an unanswered interrupt |
(( /tab "Rust" ))

## Event Properties

Most event properties are read-only to prevent unintended modifications. However, certain properties can be modified to influence agent behavior:

(( tab "Python" ))
-   [`BeforeInvocationEvent`](/docs/api/python/strands.hooks.events#BeforeInvocationEvent)
    
    -   `messages` - Mutable. Inspect, modify, replace, or remove the normalized input messages before they enter conversation history. `None` when fired from `structured_output`. See [Modify invocation messages](/docs/user-guide/sdk/agents/hooks/index.md#invocation-message-modification).
-   [`AfterModelCallEvent`](/docs/api/python/strands.hooks.events#AfterModelCallEvent)
    
    -   `retry` - Request a retry of the model invocation. See [Model Call Retry](/docs/user-guide/sdk/agents/hooks/index.md#model-call-retry).
-   [`BeforeToolsEvent`](/docs/api/python/strands.hooks.events#BeforeToolsEvent)
    
    -   `cancel` - Cancel all tool calls in the batch with a message. See [Limit Tool Counts](/docs/user-guide/sdk/agents/hooks/index.md#limit-tool-counts).
-   [`BeforeToolCallEvent`](/docs/api/python/strands.hooks.events#BeforeToolCallEvent)
    
    -   `cancel_tool` - Cancel tool execution with a message. See [Limit Tool Counts](/docs/user-guide/sdk/agents/hooks/index.md#limit-tool-counts).
    -   `selected_tool` - Replace the tool to be executed. See [Tool Interception](/docs/user-guide/sdk/agents/hooks/index.md#tool-interception).
    -   `tool_use` - Modify tool parameters before execution. See [Fixed Tool Arguments](/docs/user-guide/sdk/agents/hooks/index.md#fixed-tool-arguments).
-   [`AfterToolCallEvent`](/docs/api/python/strands.hooks.events#AfterToolCallEvent)
    
    -   `result` - Modify the tool result. See [Result Modification](/docs/user-guide/sdk/agents/hooks/index.md#result-modification).
    -   `retry` - Request a retry of the tool invocation. See [Tool Call Retry](/docs/user-guide/sdk/agents/hooks/index.md#tool-call-retry).
    -   `exception` *(read-only)* - The original exception if the tool raised one, otherwise `None`. See [Exception Handling](/docs/user-guide/sdk/agents/hooks/index.md#exception-handling).
-   [`AfterToolsEvent`](/docs/api/python/strands.hooks.events#AfterToolsEvent)
    
    -   `end_turn` - Halt the agent loop after the tool batch without calling the model again. Set `True` for a default final assistant message, a string to use as the final assistant message, or a list of content blocks to use as the final assistant message content directly. The returned result has `stop_reason="end_turn"`.
-   [`AfterInvocationEvent`](/docs/api/python/strands.hooks.events#AfterInvocationEvent)
    
    -   `resume` - Trigger a follow-up agent invocation with new input. See [Invocation resume](/docs/user-guide/sdk/agents/hooks/index.md#invocation-resume).
(( /tab "Python" ))

(( tab "TypeScript" ))
-   [`BeforeInvocationEvent`](/docs/api/typescript/BeforeInvocationEvent/index.md)
    
    -   `messages` - Mutable. Inspect, modify, replace, or remove the normalized input messages before they enter conversation history. See [Modify invocation messages](/docs/user-guide/sdk/agents/hooks/index.md#invocation-message-modification).
    -   `cancel` - Cancel the agent invocation with a message.
-   `BeforeModelCallEvent`
    
    -   `cancel` - Cancel the model call with a message.
-   `BeforeToolsEvent`
    
    -   `cancel` - Cancel all tool calls in a batch with a message. See [Limit Tool Counts](/docs/user-guide/sdk/agents/hooks/index.md#limit-tool-counts).
-   `BeforeToolCallEvent`
    
    -   `cancel` - Cancel tool execution with a message. See [Limit Tool Counts](/docs/user-guide/sdk/agents/hooks/index.md#limit-tool-counts).
    -   `selectedTool` - Replace the tool to be executed with a different `Tool` instance. See [Tool Interception](/docs/user-guide/sdk/agents/hooks/index.md#tool-interception).
    -   `toolUse` - Mutable. Rewrite `name`, `toolUseId`, or `input` before execution. Renaming `name` re-resolves the tool from the registry when `selectedTool` is not set. See [Fixed Tool Arguments](/docs/user-guide/sdk/agents/hooks/index.md#fixed-tool-arguments).
-   `AfterModelCallEvent`
    
    -   `retry` - Request a retry of the model invocation.
-   `AfterToolCallEvent`
    
    -   `retry` - Request a retry of the tool invocation.
    -   `result` - Mutable. Rewrite the `ToolResultBlock` before it propagates to the model. See [Result Modification](/docs/user-guide/sdk/agents/hooks/index.md#result-modification).
-   `AfterToolsEvent`
    
    -   `endTurn` - Halt the agent loop after the tool batch without calling the model again. Set `true` for a default final assistant message, a string to use as the final assistant message, or a list of content blocks to use as the final assistant message content directly. The returned result has `stopReason="endTurn"`.
-   `AfterInvocationEvent` - `resume` - Trigger a follow-up agent invocation with new input. Setting it re-enters the agent loop under the same invocation lock. See [Invocation resume](/docs/user-guide/sdk/agents/hooks/index.md#invocation-resume).
(( /tab "TypeScript" ))

(( tab "Rust" ))
-   `BeforeInvocationEvent`
    -   `set_cancel` cancels the invocation with a message.
    -   `messages_mut` edits the invocation’s input messages in place.
    -   `set_messages` replaces the invocation’s input messages.
    -   `agent_mut` provides mutable access to messages, tools, state, and the system prompt.
-   `BeforeModelCallEvent`
    -   `set_cancel` cancels the model call.
-   `AfterModelCallEvent`
    -   `set_retry` requests another model call.
-   `BeforeToolsEvent`
    -   `set_cancel` cancels the tool batch.
-   `BeforeToolCallEvent`
    -   `set_cancel` cancels the tool call.
    -   `set_selected_tool` replaces the selected tool.
    -   `tool_use_mut` modifies the tool name, ID, or input.
-   `AfterToolCallEvent`
    -   `set_result` replaces the tool result.
    -   `set_retry` requests another tool call.
-   `AfterToolsEvent`
    -   `set_end_turn` ends the turn after the tool batch.
-   `AfterInvocationEvent`
    -   `set_resume` starts a follow-up invocation.
(( /tab "Rust" ))

## Next Steps

-   Write and register a callback against any of these events in [Hooks](/docs/user-guide/sdk/agents/hooks/index.md).
-   Bundle several callbacks together with [Plugins](/docs/user-guide/sdk/plugins/index.md).
-   See the Agent API Reference for complete method documentation: [Python](/docs/api/python/strands.agent.agent) | [TypeScript](/docs/api/typescript/Agent/index.md) | [Rust](/docs/api/rust/index.md)

## Related pages

- [Agent Loop](/docs/user-guide/sdk/agents/agent-loop/index.md) (3 shared tags)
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

- [harness-sdk/strands-py/src/strands/hooks/events.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/hooks/events.py)

### TypeScript

- [harness-sdk/strands-ts/src/hooks/events.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/hooks/events.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/hooks/events.rs)
