Turn a function you write into a tool the agent can call. Strands gives you a few ways to define one.

(( tab "Python" ))
Choose among three approaches:

-   **Functions with the [`@tool`](/docs/api/python/strands.tools.decorator#tool) decorator**: Turn a regular function into a tool by adding a decorator. The decorator uses the function’s docstring and type hints to generate the tool specification.
    
-   **Class-based tools with the [`@tool`](/docs/api/python/strands.tools.decorator#tool) decorator**: Create tools within classes to maintain state and use object-oriented patterns.
    
-   **Modules following a specific format**: Define tools in modules that contain a tool specification and a matching function. This approach gives you more control over the tool’s definition and is useful for dependency-free implementations.
(( /tab "Python" ))

(( tab "TypeScript" ))
Choose between two main approaches:

-   **tool() function with [Zod](https://zod.dev/) or JSON schemas**: Create tools using the `tool()` function with either Zod schemas for type-safe validated input, or plain JSON Schema objects for schema-only definitions without runtime validation.
    
-   **Class-based tools extending [`FunctionTool`](/docs/api/typescript/FunctionTool/index.md)**: Create tools within classes to maintain shared state and resources.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Choose among three approaches:

-   **Functions marked with [`#[tool]`](/docs/api/rust/reference/strands/attr.tool.html)**: The macro derives the input schema from parameter types and creates a tool value.
-   **Methods marked with `#[tool]` inside a `#[tools]` implementation**: Group tools that share state.
-   **`FunctionTool` or the [`Tool`](/docs/api/rust/reference/strands/tools/trait.Tool.html) trait**: Define runtime schemas and callbacks, or implement the complete tool stream directly. Tool failures use [`ToolError`](/docs/api/rust/reference/strands/tools/struct.ToolError.html).

Add the dependencies used by the examples on this page:

```bash
cargo add strands serde_json futures
cargo add tokio --features macros,rt-multi-thread
```
(( /tab "Rust" ))

## Tool Creation Examples

### Basic Example

(( tab "Python" ))
Here’s a simple example of a function decorated as a tool:

```python
from strands import tool

@tool
def weather_forecast(city: str, days: int = 3) -> str:
    """Get weather forecast for a city.

    Args:
        city: The name of the city
        days: Number of days for the forecast
    """
    return f"Weather forecast for {city} for the next {days} days..."
```

The decorator extracts information from your function’s docstring to create the tool specification. The first paragraph becomes the tool’s description, and the “Args” section provides parameter descriptions. These are combined with the function’s type hints to create a complete tool specification.
(( /tab "Python" ))

(( tab "TypeScript" ))
Here’s a simple example of a function based tool with Zod:

```typescript
const weatherTool = tool({
  name: 'weather_forecast',
  description: 'Get weather forecast for a city',
  inputSchema: z.object({
    city: z.string().describe('The name of the city'),
    days: z.number().default(3).describe('Number of days for the forecast'),
  }),
  callback: (input) => {
    return `Weather forecast for ${input.city} for the next ${input.days} days...`
  },
})
```

The `tool()` function accepts either a [Zod](https://zod.dev/) schema or a plain JSON Schema object as `inputSchema`. With Zod, input is validated at runtime and the callback receives typed input. With JSON Schema, the schema is passed through as-is and the callback receives `unknown`.

Here’s the same tool using a JSON Schema object instead:

```typescript
const weatherTool = tool({
  name: 'weather_forecast',
  description: 'Get weather forecast for a city',
  inputSchema: {
    type: 'object',
    properties: {
      city: { type: 'string', description: 'The name of the city' },
      days: { type: 'number', description: 'Number of days for the forecast' },
    },
    required: ['city'],
  },
  callback: (input) => {
    const { city, days = 3 } = input as { city: string; days?: number }
    return `Weather forecast for ${city} for the next ${days} days...`
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Mark an async function with `#[tool]`. The macro derives its schema and creates the `WeatherForecast` tool value:

```rust
#[strands::tool(description = "Get weather forecast for a city.")]
async fn weather_forecast(
    /// The name of the city.
    city: String,
    /// Number of days for the forecast.
    days: Option<u32>,
) -> Result<String, strands::ToolError> {
    Ok(format!(
        "Weather forecast for {city} for the next {} days",
        days.unwrap_or(3)
    ))
}
```
(( /tab "Rust" ))

### Overriding Tool Name, Description, and Schema

(( tab "Python" ))
Override the tool name, description, and input schema by passing them to the decorator:

```python
@tool(name="get_weather", description="Retrieves weather forecast for a specified location")
def weather_forecast(city: str, days: int = 3) -> str:
    """Implementation function for weather forecasting.

    Args:
        city: The name of the city
        days: Number of days for the forecast
    """
    return f"Weather forecast for {city} for the next {days} days..."
```
(( /tab "Python" ))

(( tab "TypeScript" ))
The tool name and description are always provided explicitly in the `tool()` configuration:

```typescript
const weatherTool = tool({
  name: 'get_weather',
  description: 'Retrieves weather forecast for a specified location',
  inputSchema: z.object({
    city: z.string().describe('The name of the city'),
    days: z.number().default(3).describe('Number of days for the forecast'),
  }),
  callback: (input: { city: any; days: any }) => {
    return `Weather forecast for ${input.city} for the next ${input.days} days...`
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Set the model-facing name and description on the macro:

```rust
#[strands::tool(
    name = "get_weather",
    description = "Retrieves weather forecast for a specified location"
)]
async fn forecast(
    /// The location to forecast.
    city: String,
) -> String {
    format!("Sunny in {city}")
}
```
(( /tab "Rust" ))

Tool names must match `^[a-zA-Z0-9_-]+$` and be 1 to 64 characters long. Names that do not match this format are replaced with `INVALID_TOOL_NAME` on assistant messages before they are sent to the model, so the request still succeeds but the model can no longer reference the original name.

### Overriding Input Schema

(( tab "Python" ))
Provide a custom JSON schema to override the automatically generated one:

```python
AREA_SCHEMA = {
    "json": {
        "type": "object",
        "properties": {
            "shape": {
                "type": "string",
                "enum": ["circle", "rectangle"],
                "description": "The shape type"
            },
            "radius": {"type": "number", "description": "Radius for circle"},
            "width": {"type": "number", "description": "Width for rectangle"},
            "height": {"type": "number", "description": "Height for rectangle"}
        },
        "required": ["shape"]
    }
}

@tool(inputSchema=AREA_SCHEMA)
def calculate_area(shape: str, radius: float = None, width: float = None, height: float = None) -> float:
    """Calculate area of a shape."""
    if shape == "circle":
        return 3.14159 * radius ** 2
    elif shape == "rectangle":
        return width * height
    return 0.0
```
(( /tab "Python" ))

(( tab "TypeScript" ))
`inputSchema` is always provided explicitly in the `tool()` configuration, as either a Zod schema or a JSON Schema object. See the [basic example](#basic-example) above for both approaches.
(( /tab "TypeScript" ))

(( tab "Rust" ))
`#[tool]` derives its schema from parameter types. Use `FunctionTool` when you need to provide JSON Schema directly:

```rust
let area = strands::tools::FunctionTool::builder(
    "calculate_area",
    "Calculate a shape's area",
)
    .input_schema(serde_json::json!({
        "type": "object",
        "properties": {
            "shape": {"type": "string", "enum": ["circle", "rectangle"]},
            "radius": {"type": "number"},
            "width": {"type": "number"},
            "height": {"type": "number"}
        },
        "required": ["shape"]
    }))
    .callback(|input, _context| async move {
        let result = match input["shape"].as_str() {
            Some("circle") => {
                input["radius"]
                    .as_f64()
                    .unwrap_or_default()
                    .powi(2)
                    * std::f64::consts::PI
            }
            Some("rectangle") => {
                input["width"]
                    .as_f64()
                    .unwrap_or_default()
                    * input["height"]
                        .as_f64()
                        .unwrap_or_default()
            }
            _ => 0.0,
        };
        Ok(serde_json::json!(result))
    });
```
(( /tab "Rust" ))

## Using and Customizing Tools

### Loading Function-Based Tools

To use function-based tools, pass them to the agent:

(( tab "Python" ))
```python
agent = Agent(
    tools=[weather_forecast]
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const agent = new Agent({
    tools: [weatherTool]
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
#[strands::tool(description = "Get a weather forecast for a city.")]
async fn weather_forecast(
    /// The name of the city.
    city: String,
) -> Result<String, strands::ToolError> {
    Ok(format!("Sunny in {city}"))
}

strands::Agent::builder().tools([WeatherForecast]).build()
```
(( /tab "Rust" ))

### Custom Return Type

(( tab "Python" ))
By default, your function’s return value is formatted as a text response. To control the response format, return a dictionary with the tool result structure:

```python
@tool
def fetch_data(source_id: str) -> dict:
    """Fetch data from a specified source.

    Args:
        source_id: Identifier for the data source
    """
    try:
        data = some_other_function(source_id)
        return {
            "status": "success",
            "content": [ {
                "json": data,
            }]
        }
    except Exception as e:
        return {
            "status": "error",
             "content": [
                {"text": f"Error:{e}"}
            ]
        }
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Your tool’s return value is automatically converted into a `ToolResultBlock`. Return any JSON-serializable object:

```typescript
const weatherTool = tool({
  name: 'get_weather',
  description: 'Retrieves weather forecast for a specified location',
  inputSchema: z.object({
    city: z.string().describe('The name of the city'),
    days: z.number().default(3).describe('Number of days for the forecast'),
  }),
  callback: (input: { city: any; days: any }) => {
    return {
      city: input.city,
      days: input.days,
      forecast: `Weather forecast for ${input.city} for the next ${input.days} days...`,
    }
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Return any serializable value for automatic conversion, a `Vec<ToolResultContent>` for mixed blocks, or a complete `ToolResultBlock`:

```rust
#[strands::tool(description = "Fetch structured data from a source.")]
async fn fetch_data(
    /// Identifier of the source to load.
    source_id: String,
) -> Vec<strands::ToolResultContent> {
    vec![
        strands::ToolResultContent::text(format!("Loaded {source_id}")),
        strands::ToolResultContent::json(serde_json::json!({"records": 3})),
    ]
}
```
(( /tab "Rust" ))

For the full structure, see [Tool result format](/docs/user-guide/sdk/tools/tool-results/index.md).

### Typed Input

(( tab "Python" ))
By default, the decorator validates each argument against its type hint and then passes Pydantic models and dataclasses to your function as plain dicts, including ones nested in lists or optional types. Pass `typed_input=True` to receive them as instances of the annotated type instead:

```python
from pydantic import BaseModel
from strands import tool

class Payload(BaseModel):
    name: str
    count: int

# Default: payload is a dict
@tool
def greet(payload: Payload) -> str:
    """Greet by name."""
    return f"Hello, {payload['name']}"

# Opt in: payload is a Payload
@tool(typed_input=True)
def greet_typed(payload: Payload) -> str:
    """Greet by name."""
    return f"Hello, {payload.name}"
```

`typed_input` is keyword-only. With it on, the tool gets its own copy of each dict, list, model, or dataclass argument, so changes inside the tool don’t modify the original tool input.
(( /tab "Python" ))

(( tab "TypeScript" ))
```ts
// Not applicable: Zod schemas already return typed values
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
// Not applicable: #[tool] already deserializes each parameter into its declared type
```
(( /tab "Rust" ))

### Async Invocation

Function tools can also be async. The default executor runs tool calls from the same model turn concurrently.

(( tab "Python" ))
```python
import asyncio
from strands import Agent, tool


@tool
async def call_api() -> str:
    """Call API asynchronously."""

    await asyncio.sleep(5)  # simulated api call
    return "API result"


async def async_example():
    agent = Agent(tools=[call_api])
    await agent.invoke_async("Can you call my API?")


asyncio.run(async_example())
```
(( /tab "Python" ))

(( tab "TypeScript" ))
**Async callback:**

```typescript
const callApiTool = tool({
  name: 'call_api',
  description: 'Call API asynchronously',
  inputSchema: z.object({}),
  callback: async (): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 5000)) // simulated api call
    return 'API result'
  },
})

const agent = new Agent({ tools: [callApiTool] })
await agent.invoke('Can you call my API?')
```

**AsyncGenerator callback:**

```typescript
const insertDataTool = tool({
  name: 'insert_data',
  description: 'Insert data with progress updates',
  inputSchema: z.object({
    table: z.string().describe('The table name'),
    data: z.record(z.string(), z.any()).describe('The data to insert'),
  }),
  callback: async function* (input: {
    table: string
    data: Record<string, any>
  }): AsyncGenerator<string, string, unknown> {
    yield 'Starting data insertion...'
    await new Promise((resolve) => setTimeout(resolve, 1000))
    yield 'Validating data...'
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return `Inserted data into ${input.table}: ${JSON.stringify(input.data)}`
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
`#[tool]` functions are async. Invoke the agent from an async runtime:

```rust
#[strands::tool(description = "Get a weather forecast for a city.")]
async fn weather_forecast(
    /// The name of the city.
    city: String,
) -> Result<String, strands::ToolError> {
    Ok(format!("Sunny in {city}"))
}

let mut agent = strands::Agent::builder().tools([WeatherForecast]).build()?;
agent.invoke("Forecast Seattle for five days.").await?;
```
(( /tab "Rust" ))

### ToolContext

Tools can interact with their invoking agent, current tool use data, and invocation state through the SDK’s tool context:

(( tab "Python" ))
Use [`ToolContext`](/docs/api/python/strands.types.tools#ToolContext). Set `context=True` in the decorator and include a `tool_context` parameter:

```python
from strands import tool, Agent, ToolContext

@tool(context=True)
def get_self_name(tool_context: ToolContext) -> str:
    return f"The agent name is {tool_context.agent.name}"

@tool(context=True)
def get_tool_use_id(tool_context: ToolContext) -> str:
    return f"Tool use is {tool_context.tool_use["toolUseId"]}"

@tool(context=True)
def get_invocation_state(tool_context: ToolContext) -> str:
    return f"Invocation state: {tool_context.invocation_state["custom_data"]}"

agent = Agent(tools=[get_self_name, get_tool_use_id, get_invocation_state], name="Best agent")

agent("What is your name?")
agent("What is the tool use id?")
agent("What is the invocation state?", invocation_state={"custom_data": "You're the best agent ;)"})
```
(( /tab "Python" ))

(( tab "TypeScript" ))
[`ToolContext`](/docs/api/typescript/ToolContext/index.md) is passed as an optional second parameter to the callback function:

```typescript
const getAgentInfoTool = tool({
  name: 'get_agent_info',
  description: 'Get information about the agent',
  inputSchema: z.object({}),
  callback: (input, context?: ToolContext): string => {
    // Access agent state through context
    return `Agent has ${context?.agent.messages.length} messages in history`
  },
})

const getToolUseIdTool = tool({
  name: 'get_tool_use_id',
  description: 'Get the tool use ID',
  inputSchema: z.object({}),
  callback: (input, context?: ToolContext): string => {
    return `Tool use is ${context?.toolUse.toolUseId}`
  },
})

const agent = new Agent({ tools: [getAgentInfoTool, getToolUseIdTool] })

await agent.invoke('What is your information?')
await agent.invoke('What is the tool use id?')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Mark a [`ToolContext`](/docs/api/rust/reference/strands/tools/struct.ToolContext.html) parameter with `#[tool(context)]`:

```rust
#[strands::tool(description = "Return the invoking agent's name.")]
async fn get_agent_name(#[tool(context)] context: &strands::ToolContext) -> String {
    context.agent().name().to_owned()
}
```
(( /tab "Rust" ))

#### Custom ToolContext Parameter Name

(( tab "Python" ))
To use a different parameter name for `ToolContext`, pass that name as the `context` argument:

```python
from strands import tool, Agent, ToolContext

@tool(context="run_info")
def get_self_name(run_info: ToolContext) -> str:
    return f"The agent name is {run_info.agent.name}"

agent = Agent(tools=[get_self_name], name="Best agent")

agent("What is your name?")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```ts
// Renaming the context parameter is not supported
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The macro identifies the context parameter by its annotation, so you can choose any parameter name:

```rust
#[strands::tool(description = "Return this tool use's identifier.")]
async fn get_tool_use_id(#[tool(context)] call: &strands::ToolContext) -> String {
    call.tool_use().tool_use_id.clone()
}
```
(( /tab "Rust" ))

#### Accessing State in Tools

(( tab "Python" ))
The `invocation_state` attribute in `ToolContext` provides access to data passed through the agent invocation. Use it for:

1.  **Request Context**: Access session IDs, user information, or request-specific data without polluting model context
2.  **Multi-Agent Shared State**: Access state shared across all agents in [Graph](/docs/user-guide/sdk/multi-agent/graph/index.md) and [Swarm](/docs/user-guide/sdk/multi-agent/swarm/index.md) patterns
3.  **Cross-Hook Counters**: Track tool call counts, model calls, or custom metrics across hooks and tools within a single invocation

```python
from strands import tool, Agent, ToolContext
import requests

@tool(context=True)
def api_call(query: str, tool_context: ToolContext) -> dict:
    """Make an API call with user context.

    Args:
        query: The search query to send to the API
        tool_context: Context containing user information
    """
    user_id = tool_context.invocation_state.get("user_id")

    response = requests.get(
        "https://api.example.com/search",
        headers={"X-User-ID": user_id},
        params={"q": query}
    )

    return response.json()

agent = Agent(tools=[api_call])
result = agent("Get my profile data", invocation_state={"user_id": "user123"})
```

**Invocation State Compared To Other Approaches**

Invocation state differs from other approaches that affect tool execution:

-   **Tool Parameters**: Use for data that the LLM should reason about and provide based on the user’s request. Examples include search queries, file paths, calculation inputs, or any data the agent needs to determine from context.
    
-   **Invocation State**: Use for context and configuration that should not appear in prompts but affects tool behavior. Best suited for parameters that can change between agent invocations. Examples include user IDs for personalization, session IDs, or user flags.
    
-   **[Class-based tools](#class-based-tools)**: Use for configuration that doesn’t change between requests and requires initialization. Examples include API keys, database connection strings, service endpoints, or shared resources that need setup.
(( /tab "Python" ))

(( tab "TypeScript" ))
Tools access **invocation state** through `context.invocationState`. This per-invocation `Record<string, unknown>` is passed in via `InvokeOptions` and shared by reference across hooks and tools for the duration of one invocation:

```typescript
const apiCallTool = tool({
  name: 'api_call',
  description: 'Make an API call with user context',
  inputSchema: z.object({
    query: z.string().describe('The search query'),
  }),
  callback: async (input, context) => {
    if (!context) {
      throw new Error('Context is required')
    }

    // Access per-invocation state via context.invocationState
    const userId = context.invocationState.userId as string | undefined

    const response = await fetch('https://api.example.com/search', {
      method: 'GET',
      headers: { 'X-User-ID': userId || '' },
    })

    return response.json()
  },
})

const agent = new Agent({ tools: [apiCallTool] })

// Pass invocation state when invoking
const result = await agent.invoke('Get my profile data', {
  invocationState: { userId: 'user123' },
})
```

Invocation state is useful to:

1.  **Request Context**: Access session IDs, user information, or request-specific data without polluting model context
2.  **Multi-Agent Shared State**: Access state shared across all agents in [Graph](/docs/user-guide/sdk/multi-agent/graph/index.md) and [Swarm](/docs/user-guide/sdk/multi-agent/swarm/index.md) patterns
3.  **Cross-Hook Counters**: Track tool call counts, model calls, or custom metrics across hooks and tools within a single invocation

**Invocation State Compared To Other Approaches**

-   **Tool Parameters**: Data the LLM should reason about, such as search queries, file paths, and user requests.
    
-   **Invocation State** (`context.invocationState`): Request-scoped context that should not appear in prompts but affects tool behavior. Ephemeral: scoped to one invocation, and accepts arbitrary values.
    
-   **Agent State** (`context.agent.appState`): Durable key-value storage that persists across invocations. JSON-serializable and deep-copied on read/write. Use for configuration that doesn’t change between requests.
    
-   **[Class-based tools](#class-based-tools)**: Instance-level configuration that requires initialization. Use for API keys, database connections, or shared resources.
    

For durable state, read it back inside a tool with the typed `appState.get<T>()` generic, which returns the typed value for the key instead of a bare `JSONValue`:

```typescript
interface AppState {
  userId: string
  workspaceId: string
}

const profileTool = tool({
  name: 'get_profile',
  description: 'Look up the caller from durable agent state',
  inputSchema: z.object({}),
  callback: async (input, context) => {
    if (!context) {
      throw new Error('Context is required')
    }

    // `appState` is durable across invocations. The generic returns the
    // typed value for the key instead of a bare `JSONValue`.
    const userId = context.agent.appState.get<AppState>('userId') // string | undefined
    const workspaceId = context.agent.appState.get<AppState>('workspaceId')

    return `user=${userId ?? 'unknown'} workspace=${workspaceId ?? 'none'}`
  },
})

// Seed durable state once; every invocation's tools read it back typed.
const agent = new Agent({
  appState: { userId: 'user123', workspaceId: 'ws456' },
  tools: [profileTool],
})

const result = await agent.invoke('Show my profile')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use `ToolContext` for request-scoped invocation state and the agent’s `app_state()` store for values that persist across invocations. This example reads a typed application-state value:

```rust
#[strands::tool(description = "Return the current tenant.")]
async fn get_tenant(
    #[tool(context)] context: &strands::ToolContext,
) -> Result<String, strands::ToolError> {
    context
        .agent()
        .app_state()
        .get::<String>("tenant")
        .map(|tenant| tenant.unwrap_or_else(|| "default".to_owned()))
        .map_err(strands::ToolError::new)
}
```

Keep values the model should choose in tool parameters. Use invocation state for request-specific context that should not enter the prompt, and application state or a shared tool object for longer-lived configuration.
(( /tab "Rust" ))

### Tool Streaming

(( tab "Python" ))
Async tools can yield intermediate results to provide real-time progress updates. Each yielded value becomes a [streaming event](/docs/user-guide/sdk/streaming/index.md), with the final value serving as the tool’s return result:

```python
from datetime import datetime
import asyncio
from strands import tool

@tool
async def process_dataset(records: int) -> str:
    """Process records with progress updates."""
    start = datetime.now()

    for i in range(records):
        await asyncio.sleep(0.1)
        if i % 10 == 0:
            elapsed = datetime.now() - start
            yield f"Processed {i}/{records} records in {elapsed.total_seconds():.1f}s"

    yield f"Completed {records} records in {(datetime.now() - start).total_seconds():.1f}s"
```

Stream events contain a `tool_stream_event` dictionary with `tool_use` (invocation info) and `data` (yielded value) fields:

```python
async def tool_stream_example():
    agent = Agent(tools=[process_dataset])

    async for event in agent.stream_async("Process 50 records"):
        if tool_stream := event.get("tool_stream_event"):
            if update := tool_stream.get("data"):
                print(f"Progress: {update}")

asyncio.run(tool_stream_example())
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Async tools can yield intermediate results to provide real-time progress updates. Each yielded value becomes a [streaming event](/docs/user-guide/sdk/streaming/index.md).

```typescript
const processDatasetTool = tool({
  name: 'process_dataset',
  description: 'Process records with progress updates',
  inputSchema: z.object({
    records: z.number().describe('Number of records to process'),
  }),
  callback: async function* (input: {
    records: number
  }): AsyncGenerator<string, string, unknown> {
    const start = Date.now()

    for (let i = 0; i < input.records; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      if (i % 10 === 0) {
        const elapsed = (Date.now() - start) / 1000
        yield `Processed ${i}/${input.records} records in ${elapsed.toFixed(1)}s`
      }
    }

    const elapsed = (Date.now() - start) / 1000
    return `Completed ${input.records} records in ${elapsed.toFixed(1)}s`
  },
})

const agent = new Agent({ tools: [processDatasetTool] })

for await (const event of agent.stream('Process 50 records')) {
  if (event.type === 'toolStreamUpdateEvent') {
    console.log(`Progress: ${event.event.data}`)
  }
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use a `FunctionTool` stream callback to emit updates followed by one return value:

```rust
let process_dataset = strands::tools::FunctionTool::builder(
    "process_dataset",
    "Process records with progress updates.",
)
    .input_schema(serde_json::json!({
        "type": "object",
        "properties": {
            "records": {
                "type": "integer",
                "minimum": 0
            }
        },
        "required": ["records"]
    }))
    .stream_callback(|input, _context| {
        let records =
            input["records"].as_u64().unwrap_or_default();
        futures::stream::iter([
            Ok(strands::tools::FunctionToolItem::Update(
                serde_json::json!({
                    "processed": records / 2,
                    "total": records
                }),
            )),
            Ok(strands::tools::FunctionToolItem::Return(
                serde_json::json!({"processed": records}),
            )),
        ])
    });
```
(( /tab "Rust" ))

## Class-Based Tools

Class-based tools maintain state and use object-oriented patterns. Use them when your tools need to share resources, keep context between invocations, follow object-oriented design, customize a tool before passing it to an agent, or create different tool configurations for different agents.

### Example with Multiple Tools in a Class

Define multiple tools in the same class to group related functionality:

(( tab "Python" ))
```python
from strands import Agent, tool

class DatabaseTools:
    def __init__(self, connection_string):
        self.connection = self._establish_connection(connection_string)

    def _establish_connection(self, connection_string):
        # Set up database connection
        return {"connected": True, "db": "example_db"}

    @tool
    def query_database(self, sql: str) -> dict:
        """Run a SQL query against the database.

        Args:
            sql: The SQL query to execute
        """
        # Uses the shared connection
        return {"results": f"Query results for: {sql}", "connection": self.connection}

    @tool
    def insert_record(self, table: str, data: dict) -> str:
        """Insert a new record into the database.

        Args:
            table: The table name
            data: The data to insert as a dictionary
        """
        # Also uses the shared connection
        return f"Inserted data into {table}: {data}"

# Usage
db_tools = DatabaseTools("example_connection_string")
agent = Agent(
    tools=[db_tools.query_database, db_tools.insert_record]
)
```

When you use the [`@tool`](/docs/api/python/strands.tools.decorator#tool) decorator on a class method, the method becomes bound to the class instance when instantiated. This means the tool function has access to the instance’s attributes and can maintain state between invocations.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
class DatabaseTools {
  private connection: { connected: boolean; db: string }
  readonly queryTool: ReturnType<typeof tool>
  readonly insertTool: ReturnType<typeof tool>

  constructor(connectionString: string) {
    // Establish connection
    this.connection = { connected: true, db: 'example_db' }

    const connection = this.connection

    // Create query tool
    this.queryTool = tool({
      name: 'query_database',
      description: 'Run a SQL query against the database',
      inputSchema: z.object({
        sql: z.string().describe('The SQL query to execute'),
      }),
      callback: (input) => {
        return { results: `Query results for: ${input.sql}`, connection }
      },
    })

    // Create insert tool
    this.insertTool = tool({
      name: 'insert_record',
      description: 'Insert a new record into the database',
      inputSchema: z.object({
        table: z.string().describe('The table name'),
        data: z.record(z.string(), z.any()).describe('The data to insert'),
      }),
      callback: (input) => {
        return `Inserted data into ${input.table}: ${JSON.stringify(input.data)}`
      },
    })
  }
}

// Usage
async function useDatabaseTools() {
  const dbTools = new DatabaseTools('example_connection_string')
  const agent = new Agent({
    tools: [dbTools.queryTool, dbTools.insertTool],
  })
}
```

Create tools within a class and store them as properties. The tools access the class’s private state through closures.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use `#[tools]` on an implementation block to expose multiple methods from one shared object:

```rust
struct DatabaseTools;

#[strands::tools]
impl DatabaseTools {
    #[strands::tool(description = "Run a query against the database.")]
    async fn query_database(
        &self,
        /// SQL query to execute.
        sql: String,
    ) -> serde_json::Value {
        serde_json::json!({"query": sql, "rows": []})
    }

    #[strands::tool(description = "Insert a record into a table.")]
    async fn insert_record(
        &self,
        /// Table that receives the record.
        table: String,
        /// Record to insert.
        data: serde_json::Value,
    ) -> String {
        format!("Inserted {data} into {table}")
    }
}

fn database_agent() -> strands::Result<strands::Agent> {
    let database = std::sync::Arc::new(DatabaseTools);
    strands::Agent::builder().tools(database.tools()).build()
}
```
(( /tab "Rust" ))

(( tab "Python" ))
## Module Based Tools

An alternative approach is to define a tool as a module with a specific structure. This enables creating tools that don’t depend on the SDK directly.

A module tool requires two key components:

1.  A `TOOL_SPEC` variable that defines the tool’s name, description, and input schema
2.  A function with the same name as specified in the tool spec that implements the tool’s functionality

Here’s how you would implement the same weather forecast tool as a module:

weather\_forecast.py

```python
from typing import Any

# 1. Tool Specification
TOOL_SPEC = {
    "name": "weather_forecast",
    "description": "Get weather forecast for a city.",
    "inputSchema": {
        "json": {
            "type": "object",
            "properties": {
                "city": {
                    "type": "string",
                    "description": "The name of the city"
                },
                "days": {
                    "type": "integer",
                    "description": "Number of days for the forecast",
                    "default": 3
                }
            },
            "required": ["city"]
        }
    }
}

# 2. Tool Function
def weather_forecast(tool, **kwargs: Any):
    # Extract tool parameters
    tool_use_id = tool["toolUseId"]
    tool_input = tool["input"]

    # Get parameter values
    city = tool_input.get("city", "")
    days = tool_input.get("days", 3)

    # Tool implementation
    result = f"Weather forecast for {city} for the next {days} days..."

    # Return structured response
    return {
        "toolUseId": tool_use_id,
        "status": "success",
        "content": [{"text": result}]
    }
```

### Loading Module Tools

To use a module-based tool, import the module and pass it to the agent:

```python
from strands import Agent
import weather_forecast

agent = Agent(
    tools=[weather_forecast]
)
```

You can also load a tool by passing a path:

```python
from strands import Agent

agent = Agent(
    tools=["./weather_forecast.py"]
)
```

### Async Invocation

Like decorated tools, module tools can be async.

```python
TOOL_SPEC = {
    "name": "call_api",
    "description": "Call my API asynchronously.",
    "inputSchema": {
        "json": {
            "type": "object",
            "properties": {},
            "required": []
        }
    }
}

async def call_api(tool, **kwargs):
    await asyncio.sleep(5)  # simulated api call
    result = "API result"

    return {
        "toolUseId": tool["toolUseId"],
        "status": "success",
        "content": [{"text": result}],
    }
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Import or construct tools as compiled values. Tool source files and module paths are not loaded at runtime.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Construct tools as compiled values. Tool source files and module paths are not loaded at runtime.
(( /tab "Rust" ))

## Write effective tool descriptions

Language models rely heavily on tool descriptions to determine when and how to use them. Well-crafted descriptions significantly improve tool usage accuracy.

A good tool description should:

-   Clearly explain the tool’s purpose and functionality
-   Specify when the tool should be used
-   Detail the parameters it accepts and their formats
-   Describe the expected output format
-   Note any limitations or constraints

Example of a well-described tool:

(( tab "Python" ))
```python
@tool
def search_database(query: str, max_results: int = 10) -> list:
    """
    Search the product database for items matching the query string.

    Use this tool when you need to find detailed product information based on keywords,
    product names, or categories. The search is case-insensitive and supports fuzzy
    matching to handle typos and variations in search terms.

    This tool connects to the enterprise product catalog database and performs a semantic
    search across all product fields, providing comprehensive results with all available
    product metadata.

    Example response:
        [
            {
                "id": "P12345",
                "name": "Ultra Comfort Running Shoes",
                "description": "Lightweight running shoes with...",
                "price": 89.99,
                "category": ["Footwear", "Athletic", "Running"]
            },
            ...
        ]

    Notes:
        - This tool only searches the product catalog and does not provide
          inventory or availability information
        - Results are cached for 15 minutes to improve performance
        - The search index updates every 6 hours, so very recent products may not appear
        - For real-time inventory status, use a separate inventory check tool

    Args:
        query: The search string (product name, category, or keywords)
               Example: "red running shoes" or "smartphone charger"
        max_results: Maximum number of results to return (default: 10, range: 1-100)
                     Use lower values for faster response when exact matches are expected

    Returns:
        A list of matching product records, each containing:
        - id: Unique product identifier (string)
        - name: Product name (string)
        - description: Detailed product description (string)
        - price: Current price in USD (float)
        - category: Product category hierarchy (list)
    """

    # Implementation
    pass
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const searchDatabaseTool = tool({
    name: 'search_database',
    description: `Search the product database for items matching the query string.

Use this tool when you need to find detailed product information based on keywords,
product names, or categories. The search is case-insensitive and supports fuzzy
matching to handle typos and variations in search terms.

This tool connects to the enterprise product catalog database and performs a semantic
search across all product fields, providing comprehensive results with all available
product metadata.

Example response:
[
  {
    "id": "P12345",
    "name": "Ultra Comfort Running Shoes",
    "description": "Lightweight running shoes with...",
    "price": 89.99,
    "category": ["Footwear", "Athletic", "Running"]
  }
]

Notes:
- This tool only searches the product catalog and does not provide inventory or availability information
- Results are cached for 15 minutes to improve performance
- The search index updates every 6 hours, so very recent products may not appear
- For real-time inventory status, use a separate inventory check tool`,
    inputSchema: z.object({
      query: z
        .string()
        .describe(
          'The search string (product name, category, or keywords). Example: "red running shoes"'
        ),
      maxResults: z
        .number()
        .default(10)
        .describe('Maximum number of results to return (default: 10, range: 1-100)'),
    }),
    callback: () => {
      // Implementation would go here
      return []
    },
  })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Give the macro a focused description that explains the action and important parameters:

```rust
#[strands::tool(description = r#"Search the product database for items matching the query string.

Use this tool when you need to find detailed product information based on keywords,
product names, or categories. The search is case-insensitive and supports fuzzy
matching to handle typos and variations in search terms.

This tool connects to the enterprise product catalog database and performs a semantic
search across all product fields, providing comprehensive results with all available
product metadata.

Example response:
[
  {
    "id": "P12345",
    "name": "Ultra Comfort Running Shoes",
    "description": "Lightweight running shoes with...",
    "price": 89.99,
    "category": ["Footwear", "Athletic", "Running"]
  }
]

Notes:
- This tool only searches the product catalog and does not provide inventory or availability information
- Results are cached for 15 minutes to improve performance
- The search index updates every 6 hours, so very recent products may not appear
- For real-time inventory status, use a separate inventory check tool"#)]
async fn search_database(
    /// Query string used to match products.
    query: String,
    /// Maximum number of products to return.
    max_results: Option<u32>,
) -> serde_json::Value {
    serde_json::json!({
        "query": query,
        "maxResults": max_results.unwrap_or(10),
        "products": []
    })
}
```
(( /tab "Rust" ))

## Related pages

- [A2A Client](/docs/user-guide/sdk/tools/vended-tools/a2a-client/index.md) (1 shared tag)
- [Attach and invoke tools](/docs/user-guide/sdk/tools/using-tools/index.md) (1 shared tag)
- [Bash / shell](/docs/user-guide/sdk/tools/vended-tools/shell/index.md) (1 shared tag)
- [Edit](/docs/user-guide/sdk/tools/vended-tools/edit/index.md) (1 shared tag)
- [File editor](/docs/user-guide/sdk/tools/vended-tools/file-editor/index.md) (1 shared tag)
- [Graph](/docs/user-guide/sdk/tools/vended-tools/graph/index.md) (1 shared tag)
- [Handoff to User](/docs/user-guide/sdk/tools/vended-tools/handoff-to-user/index.md) (1 shared tag)
- [HTTP request](/docs/user-guide/sdk/tools/vended-tools/http-request/index.md) (1 shared tag)
- [MCP Router](/docs/user-guide/sdk/tools/vended-tools/mcp-router/index.md) (1 shared tag)
- [Migrate from the community tools package](/docs/user-guide/migrate/strands-agents-tools/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/tools/decorator.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/decorator.py)
- [harness-sdk/strands-py/src/strands/tools/tools.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/tools.py)
- [harness-sdk/strands-py/src/strands/tools/loader.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/loader.py)

### TypeScript

- [harness-sdk/strands-ts/src/tools/function-tool.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/tools/function-tool.ts)
- [harness-sdk/strands-ts/src/tools/tool-factory.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/tools/tool-factory.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/tools/function_tool.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/tools/function_tool.rs)
- [harness-sdk/strands-rs/strands-macros/src/lib.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands-macros/src/lib.rs)
