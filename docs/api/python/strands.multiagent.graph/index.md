Directed Graph Multi-Agent Pattern Implementation.

This module provides a deterministic graph-based agent orchestration system where agents or MultiAgentBase instances (like Swarm or Graph) are nodes in a graph, executed according to edge dependencies, with output from one node passed as input to connected nodes.

Key Features:

-   Agents and MultiAgentBase instances (Swarm, Graph, etc.) as graph nodes
-   Deterministic execution based on dependency resolution
-   Output propagation along edges
-   Support for cyclic graphs (feedback loops)
-   Clear dependency management
-   Supports nested graphs (Graph as a node in another Graph)

## EdgeConditionWithContext

```python
class EdgeConditionWithContext(Protocol)
```

Defined in: [src/strands/multiagent/graph.py:77](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L77)

Protocol for edge conditions that receive invocation\_state.

This allows conditions to make routing decisions based on runtime context passed during graph invocation, such as feature flags, user roles, or environment-specific configuration.

Designed with \*\*kwargs for future extensibility without breaking changes.

Not @runtime\_checkable because the expected use case is a function or lambda, and isinstance() checks cannot structurally distinguish callable signatures. Dispatch uses \_is\_context\_condition() with inspect.signature() instead.

#### \_\_call\_\_

```python
def __call__(state: "GraphState", *, invocation_state: dict[str, Any],
             **kwargs: Any) -> bool
```

Defined in: [src/strands/multiagent/graph.py:91](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L91)

Evaluate whether the edge should be traversed.

## GraphState

```python
@dataclass
class GraphState()
```

Defined in: [src/strands/multiagent/graph.py:119](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L119)

Graph execution state.

**Attributes**:

-   `status` - Current execution status of the graph.
-   `completed_nodes` - Set of nodes that have completed execution.
-   `failed_nodes` - Set of nodes that failed during execution.
-   `interrupted_nodes` - Set of nodes that user interrupted during execution.
-   `execution_order` - List of nodes in the order they were executed.
-   `task` - The original input prompt/query provided to the graph execution. This represents the actual work to be performed by the graph as a whole. Entry point nodes receive this task as their input if they have no dependencies.
-   `start_time` - Timestamp when the current invocation started. Resets on each invocation, even when resuming from interrupt.
-   `execution_time` - Execution time of current invocation in milliseconds. Excludes time spent waiting for interrupt responses.
-   `invocation_context` - The request the current run belongs to (`None` before a run starts), so edge conditions can read its usage. Read-only: the SDK rebinds it on every run. Not persisted.

#### should\_continue

```python
def should_continue(max_node_executions: int | None,
                    execution_timeout: float | None) -> tuple[bool, str]
```

Defined in: [src/strands/multiagent/graph.py:166](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L166)

Check if the graph should continue execution.

Returns: (should\_continue, reason)

## GraphResult

```python
@dataclass
class GraphResult(MultiAgentResult)
```

Defined in: [src/strands/multiagent/graph.py:189](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L189)

Result from graph execution - extends MultiAgentResult with graph-specific details.

## GraphEdge

```python
@dataclass
class GraphEdge()
```

Defined in: [src/strands/multiagent/graph.py:202](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L202)

Represents an edge in the graph with an optional condition.

#### \_\_hash\_\_

```python
def __hash__() -> int
```

Defined in: [src/strands/multiagent/graph.py:210](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L210)

Return hash for GraphEdge based on from\_node and to\_node.

#### should\_traverse

```python
def should_traverse(state: GraphState, *, invocation_state: dict[str,
                                                                 Any]) -> bool
```

Defined in: [src/strands/multiagent/graph.py:214](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L214)

Check if this edge should be traversed based on condition.

**Arguments**:

-   `state` - The current graph execution state.
-   `invocation_state` - Runtime context passed during graph invocation. New-style conditions (EdgeConditionWithContext) receive this parameter. Legacy conditions (Callable\[\[GraphState\], bool\]) are called with state only.

## GraphNode

```python
@dataclass
class GraphNode()
```

Defined in: [src/strands/multiagent/graph.py:239](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L239)

Represents a node in the graph.

#### \_\_post\_init\_\_

```python
def __post_init__() -> None
```

Defined in: [src/strands/multiagent/graph.py:253](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L253)

Capture initial executor state after initialization.

#### reset\_executor\_state

```python
def reset_executor_state() -> None
```

Defined in: [src/strands/multiagent/graph.py:268](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L268)

Reset GraphNode executor state to initial state when graph was created.

This is useful when nodes are executed multiple times and need to start fresh on each execution, providing stateless behavior.

#### \_\_hash\_\_

```python
def __hash__() -> int
```

Defined in: [src/strands/multiagent/graph.py:290](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L290)

Return hash for GraphNode based on node\_id.

#### \_\_eq\_\_

```python
def __eq__(other: Any) -> bool
```

Defined in: [src/strands/multiagent/graph.py:294](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L294)

Return equality for GraphNode based on node\_id.

## GraphBuilder

```python
class GraphBuilder()
```

Defined in: [src/strands/multiagent/graph.py:323](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L323)

Builder pattern for constructing graphs.

#### \_\_init\_\_

```python
def __init__() -> None
```

Defined in: [src/strands/multiagent/graph.py:326](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L326)

Initialize GraphBuilder with empty collections.

#### add\_node

```python
def add_node(executor: AgentBase | MultiAgentBase,
             node_id: str | None = None) -> GraphNode
```

Defined in: [src/strands/multiagent/graph.py:342](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L342)

Add an AgentBase or MultiAgentBase instance as a node to the graph.

#### add\_edge

```python
def add_edge(from_node: str | GraphNode,
             to_node: str | GraphNode,
             condition: EdgeCondition | None = None) -> GraphEdge
```

Defined in: [src/strands/multiagent/graph.py:357](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L357)

Add an edge between two nodes with optional condition function.

The condition can be either:

-   A legacy callable: Callable\[\[GraphState\], bool\] - receives only graph state
-   A new-style callable: EdgeConditionWithContext - receives graph state and invocation\_state

#### set\_entry\_point

```python
def set_entry_point(node_id: str) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:389](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L389)

Set a node as an entry point for graph execution.

#### reset\_on\_revisit

```python
def reset_on_revisit(enabled: bool = True) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:396](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L396)

Control whether nodes reset their state when revisited.

When enabled, nodes will reset their messages and state to initial values each time they are revisited (re-executed). This is useful for stateless behavior where nodes should start fresh on each revisit.

**Arguments**:

-   `enabled` - Whether to reset node state when revisited (default: True)

#### set\_max\_node\_executions

```python
def set_max_node_executions(max_executions: int) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:409](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L409)

Set maximum number of node executions allowed.

**Arguments**:

-   `max_executions` - Maximum total node executions (None for no limit)

#### set\_execution\_timeout

```python
def set_execution_timeout(timeout: float) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:418](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L418)

Set total execution timeout.

**Arguments**:

-   `timeout` - Total execution timeout in seconds (None for no limit)

#### set\_node\_timeout

```python
def set_node_timeout(timeout: float) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:427](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L427)

Set individual node execution timeout.

**Arguments**:

-   `timeout` - Individual node timeout in seconds (None for no limit)

#### set\_graph\_id

```python
def set_graph_id(graph_id: str) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:436](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L436)

Set graph id.

**Arguments**:

-   `graph_id` - Unique graph id

#### set\_session\_manager

```python
def set_session_manager(session_manager: SessionManager) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:445](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L445)

Set session manager for the graph.

**Arguments**:

-   `session_manager` - SessionManager instance

#### set\_hook\_providers

```python
def set_hook_providers(hooks: list[HookProvider]) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:454](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L454)

Set hook providers for the graph.

**Arguments**:

-   `hooks` - Customer hooks user passes in

#### set\_plugins

```python
def set_plugins(plugins: list[MultiAgentPlugin]) -> "GraphBuilder"
```

Defined in: [src/strands/multiagent/graph.py:463](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L463)

Set plugins for the graph.

**Arguments**:

-   `plugins` - List of multi-agent plugins for extending graph behavior

#### build

```python
def build() -> "Graph"
```

Defined in: [src/strands/multiagent/graph.py:472](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L472)

Build and validate the graph with configured settings.

## Graph

```python
class Graph(MultiAgentBase)
```

Defined in: [src/strands/multiagent/graph.py:518](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L518)

Directed Graph multi-agent orchestration with configurable revisit behavior.

#### \_\_init\_\_

```python
def __init__(nodes: dict[str, GraphNode],
             edges: set[GraphEdge],
             entry_points: set[GraphNode],
             max_node_executions: int | None = None,
             execution_timeout: float | None = None,
             node_timeout: float | None = None,
             reset_on_revisit: bool = False,
             session_manager: SessionManager | None = None,
             hooks: list[HookProvider] | None = None,
             id: str = _DEFAULT_GRAPH_ID,
             trace_attributes: Mapping[str, AttributeValue] | None = None,
             plugins: list[MultiAgentPlugin] | None = None) -> None
```

Defined in: [src/strands/multiagent/graph.py:521](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L521)

Initialize Graph with execution limits and reset behavior.

**Arguments**:

-   `nodes` - Dictionary of node\_id to GraphNode
-   `edges` - Set of GraphEdge objects
-   `entry_points` - Set of GraphNode objects that are entry points
-   `max_node_executions` - Maximum total node executions (default: None - no limit)
-   `execution_timeout` - Total execution timeout in seconds (default: None - no limit)
-   `node_timeout` - Individual node timeout in seconds (default: None - no limit)
-   `reset_on_revisit` - Whether to reset node state when revisited (default: False)
-   `session_manager` - Session manager for persisting graph state and execution history (default: None)
-   `hooks` - List of hook providers for monitoring and extending graph execution behavior (default: None)
-   `id` - Unique graph id (default: None)
-   `trace_attributes` - Custom trace attributes to apply to the agent’s trace span (default: None)
-   `plugins` - List of multi-agent plugins for extending graph behavior (default: None)

#### add\_hook

```python
def add_hook(callback: HookCallback,
             event_type: type | list[type] | None = None,
             *,
             order: float = HookOrder.DEFAULT) -> None
```

Defined in: [src/strands/multiagent/graph.py:594](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L594)

Register a hook callback with the graph.

**Arguments**:

-   `callback` - The callback function to invoke when events of this type occur.
-   `event_type` - The class type(s) of events this callback should handle. Can be a single type, a list of types, or None to infer from the callback’s first parameter type hint.
-   `order` - Execution priority. Lower values execute first.

#### \_\_call\_\_

```python
def __call__(task: MultiAgentInput,
             invocation_state: dict[str, Any] | None = None,
             *,
             invocation_context: InvocationContext | None = None,
             limits: Limits | None = None,
             **kwargs: Any) -> GraphResult
```

Defined in: [src/strands/multiagent/graph.py:608](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L608)

Invoke the graph synchronously.

**Arguments**:

-   `task` - The task to execute
-   `invocation_state` - Additional state/context passed to underlying agents. Defaults to None to avoid mutable default argument issues.
-   `invocation_context` - Runs the graph as a nested call in the request this handle belongs to, so every node shares its limits and usage.
-   `limits` - Limits for the request this graph starts, shared by every node; a node whose agent reaches one fails and the result is `FAILED`. See `stream_async`.
-   `**kwargs` - Keyword arguments allowing backward compatible future changes.

**Raises**:

-   `TypeError` - If `limits` contains an unrecognized key or a value that is not a positive integer, or `invocation_context` was not created by the SDK.

#### invoke\_async

```python
async def invoke_async(task: MultiAgentInput,
                       invocation_state: dict[str, Any] | None = None,
                       *,
                       invocation_context: InvocationContext | None = None,
                       limits: Limits | None = None,
                       **kwargs: Any) -> GraphResult
```

Defined in: [src/strands/multiagent/graph.py:640](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L640)

Invoke the graph asynchronously.

This method uses stream\_async internally and consumes all events until completion, following the same pattern as the Agent class.

**Arguments**:

-   `task` - The task to execute
-   `invocation_state` - Additional state/context passed to underlying agents. Defaults to None to avoid mutable default argument issues.
-   `invocation_context` - Runs the graph as a nested call in the request this handle belongs to, so every node shares its limits and usage.
-   `limits` - Limits for the request this graph starts, shared by every node; a node whose agent reaches one fails and the result is `FAILED`. See `stream_async`.
-   `**kwargs` - Keyword arguments allowing backward compatible future changes.

**Raises**:

-   `TypeError` - If `limits` contains an unrecognized key or a value that is not a positive integer, or `invocation_context` was not created by the SDK.

#### stream\_async

```python
async def stream_async(task: MultiAgentInput,
                       invocation_state: dict[str, Any] | None = None,
                       *,
                       invocation_context: InvocationContext | None = None,
                       limits: Limits | None = None,
                       **kwargs: Any) -> AsyncIterator[dict[str, Any]]
```

Defined in: [src/strands/multiagent/graph.py:680](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L680)

Stream events during graph execution.

**Arguments**:

-   `task` - The task to execute
-   `invocation_state` - Additional state/context passed to underlying agents. Defaults to None to avoid mutable default argument issues.
-   `invocation_context` - Runs the graph as a nested call in the request this handle belongs to, so every node shares its limits and usage. A fresh request starts when omitted.
-   `limits` - Limits for the request this graph starts, shared by every node. Each agent node checks them before each turn, so `turns` counts turns across all nodes (node executions are bounded by `max_node_executions`). A node whose agent reaches a limit fails, so the result is `FAILED`, and no node that depends on it runs. Set alongside `invocation_context`, they only add stricter limits to the request’s. Resuming an interrupted run starts a new request even though the graph keeps its state; pass the interrupted result’s `invocation_context` to continue its limits and usage. See :class:`~strands.types.agent.Limits` for what they cover.
-   `**kwargs` - Keyword arguments allowing backward compatible future changes.

**Yields**:

Dictionary events during graph execution, such as:

-   multi\_agent\_node\_start: When a node begins execution
-   multi\_agent\_node\_stream: Forwarded agent/multi-agent events with node context
-   multi\_agent\_node\_stop: When a node stops execution
-   result: Final graph result

**Raises**:

-   `TypeError` - If `limits` contains an unrecognized key or a value that is not a positive integer, or `invocation_context` was not created by the SDK.

#### serialize\_state

```python
def serialize_state() -> dict[str, Any]
```

Defined in: [src/strands/multiagent/graph.py:1417](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L1417)

Serialize the current graph state to a dictionary.

#### deserialize\_state

```python
def deserialize_state(payload: dict[str, Any]) -> None
```

Defined in: [src/strands/multiagent/graph.py:1441](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/multiagent/graph.py#L1441)

Restore graph state from a session dict and prepare for execution.

This method handles two scenarios:

1.  If the graph execution ended (no next\_nodes\_to\_execute and no interrupted nodes, eg: Completed, or Failed with dead end nodes), resets all nodes and graph state to allow re-execution from the beginning.
2.  If the graph execution was interrupted mid-execution (has next\_nodes\_to\_execute or interrupted nodes), restores the persisted state and prepares to resume execution from the next ready nodes.

**Arguments**:

-   `payload` - Dictionary containing persisted state data including status, completed nodes, results, and next nodes to execute.