A plugin bundles hooks and tools into one reusable object you attach to an agent. It works against the low-level primitives the Agent class exposes: `model`, `system_prompt``systemPrompt``system_prompt`, `messages`, `tools`, and `hooks`. When the built-in plugins do not fit, build and distribute your own. See [Get Featured](/docs/integrations/get-featured/index.md) to share your plugins with the community.

## Using Plugins

Plugins are passed to agents during initialization via the `plugins` parameter:

(( tab "Python" ))
```python
from strands import Agent
from strands.vended_plugins.steering import LLMSteeringHandler

# Create an agent with plugins
agent = Agent(
    tools=[my_tool],
    plugins=[LLMSteeringHandler(system_prompt="Guide the agent...")]
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, Plugin, Tool } from '@strands-agents/sdk'

// Create an agent with plugins
const agent = new Agent({
  tools: [myTool],
  plugins: [new GuidancePlugin('Guide the agent...')],
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The asynchronous initialization example uses Tokio’s filesystem API:

```bash
cargo add tokio --features fs
```

```rust
use strands::vended_plugins::todos::Todos;
use strands::Agent;

fn agent() -> strands::Result<Agent> {
    Agent::builder()
        .plugins([Todos::default()])
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

## Building Plugins

### Basic Plugin Structure

A plugin is a class that extends the `Plugin` base class and defines a `name` property. For example, a simple logging plugin would look like this:

(( tab "Python" ))
```python
from strands import Agent, tool
from strands.plugins import Plugin, hook
from strands.hooks import BeforeToolCallEvent, AfterToolCallEvent

class LoggingPlugin(Plugin):
    """A plugin that logs all tool calls and provides a utility tool."""

    name = "logging-plugin"

    @hook
    def log_before_tool(self, event: BeforeToolCallEvent) -> None:
        """Called before each tool execution."""
        print(f"[LOG] Calling tool: {event.tool_use['name']}")
        print(f"[LOG] Input: {event.tool_use['input']}")

    @hook
    def log_after_tool(self, event: AfterToolCallEvent) -> None:
        """Called after each tool execution."""
        print(f"[LOG] Tool completed: {event.tool_use['name']}")

    @tool
    def debug_print(self, message: str) -> str:
        """Print a debug message.

        Args:
            message: The message to print
        """
        print(f"[DEBUG] {message}")
        return f"Printed: {message}"

# Using the plugin
agent = Agent(plugins=[LoggingPlugin()])
agent("Calculate 2 + 2 and print the result")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, FunctionTool, Plugin, Tool } from '@strands-agents/sdk'
import { BeforeToolCallEvent, AfterToolCallEvent } from '@strands-agents/sdk'

class LoggingPlugin implements Plugin {
  name = 'logging-plugin'

  initAgent(agent: LocalAgent): void {
    // Register hooks manually in initAgent
    agent.addHook(BeforeToolCallEvent, (event) => {
      console.log(`[LOG] Calling tool: ${event.toolUse.name}`)
      console.log(`[LOG] Input: ${JSON.stringify(event.toolUse.input)}`)
    })

    agent.addHook(AfterToolCallEvent, (event) => {
      console.log(`[LOG] Tool completed: ${event.toolUse.name}`)
    })
  }

  getTools(): Tool[] {
    // Provide additional tools via the plugin
    return [debugPrintTool]
  }
}

// Using the plugin
const agent = new Agent({
  plugins: [new LoggingPlugin()],
})

// Custom tool to add
const debugPrintTool = new FunctionTool({
  name: 'debug_print',
  description: 'Print a debug message',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'The message to print' },
    },
    required: ['message'],
  },
  callback: async (input: unknown) => {
    const typedInput = input as { message: string }
    console.log(`[DEBUG] ${typedInput.message}`)
    return `Printed: ${typedInput.message}`
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::agent::LocalAgent;
use strands::hooks::{AfterToolCallEvent, BeforeToolCallEvent};
use strands::plugins::Plugin;
use strands::{tool, Agent, ToolError, ToolSource};

#[tool(description = "Return a debug message.")]
async fn debug_print(message: String) -> Result<String, ToolError> {
    Ok(format!("Debug: {message}"))
}

struct LoggingPlugin;

#[strands::async_trait]
impl Plugin for LoggingPlugin {
    fn name(&self) -> &str {
        "logging"
    }

    async fn init_agent(
        &self,
        agent: &mut LocalAgent,
    ) -> strands::Result<()> {
        agent.add_hook(|event: &mut BeforeToolCallEvent| {
            println!("Calling {}", event.tool_use().name);
        });
        agent.add_hook(|event: &mut AfterToolCallEvent| {
            println!("Completed {}", event.tool_use().name);
        });
        Ok(())
    }

    fn get_tools(&self) -> Vec<ToolSource> {
        vec![DebugPrint.into()]
    }
}

fn agent() -> strands::Result<Agent> {
    Agent::builder()
        .plugins([LoggingPlugin])
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

### What Happens on Attach

When you create a plugin and attach it to an agent, the following happens:

(( tab "Python" ))
1.  **Discovery**: When the plugin is constructed, the `Plugin` base class scans for methods decorated with `@hook` and `@tool`
2.  **Initialization**: The `init_agent(agent)` method is called for any custom setup
3.  **Hook Registration**: Each `@hook` method is registered with the agent’s hook registry based on its event type hint
4.  **Tool Registration**: Each `@tool` method is added to the agent’s tools list
(( /tab "Python" ))

(( tab "TypeScript" ))
1.  **Initialization**: The `initAgent(agent)` method is called for hook registration and setup
2.  **Hook Registration**: In `initAgent`, use `agent.addHook()` to register event callbacks manually
3.  **Tool Registration**: The `getTools()` method is called to get tools provided by the plugin

**Note**: This API does not use `@hook` or `@tool` decorators. Instead, `getTools()` returns tools, and `initAgent()` registers hooks.
(( /tab "TypeScript" ))

(( tab "Rust" ))
1.  **Initialization**: `init_agent` runs for hook registration and setup.
2.  **Hook Registration**: `init_agent` calls `agent.add_hook()`.
3.  **Tool Registration**: `get_tools()` returns the plugin’s tools.
(( /tab "Rust" ))

> **Diagram:** What happens when you attach a plugin to an agent. The plugin's init method runs first and can set up the agent's primitives: its model, system prompt, and messages. The plugin's hooks go into the agent's hook registry, which fires them on lifecycle events, and its tools go last into the agent's tool registry, where the model can call them. In TypeScript there is no separate hook step: the init method registers hooks itself with agent.addHook().

### Registering Hooks in Plugins

(( tab "Python" ))
#### The `@hook` Decorator

The `@hook` decorator marks methods as hook callbacks. The event type is automatically inferred from the type hint:

```python
from strands.plugins import Plugin, hook
from strands.hooks import BeforeModelCallEvent, AfterModelCallEvent

class ModelMonitorPlugin(Plugin):
    name = "model-monitor"

    @hook
    def before_model(self, event: BeforeModelCallEvent) -> None:
        """Event type inferred from type hint."""
        print("Model call starting...")

    @hook
    def on_model_event(self, event: BeforeModelCallEvent | AfterModelCallEvent) -> None:
        """Handle multiple event types with a union."""
        print(f"Model event: {type(event).__name__}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
#### Manual Hook Registration

Plugins register hooks manually in `initAgent` with `agent.addHook()`:

```typescript
import { Plugin } from '@strands-agents/sdk'
import { BeforeModelCallEvent, AfterModelCallEvent } from '@strands-agents/sdk'

class ModelMonitorPlugin implements Plugin {
  name = 'model-monitor'

  initAgent(agent: LocalAgent): void {
    // Register a hook for a single event type
    agent.addHook(BeforeModelCallEvent, () => {
      console.log('Model call starting...')
    })

    // Register the same handler for multiple event types (union equivalent)
    const onModelEvent = (event: BeforeModelCallEvent | AfterModelCallEvent) => {
      console.log(`Model event: ${event.constructor.name}`)
    }
    agent.addHook(BeforeModelCallEvent, onModelEvent)
    agent.addHook(AfterModelCallEvent, onModelEvent)
  }
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
#### Hook registration in `init_agent`

```rust
use strands::agent::LocalAgent;
use strands::hooks::{AfterModelCallEvent, BeforeModelCallEvent};
use strands::plugins::Plugin;

struct ModelMonitor;

#[strands::async_trait]
impl Plugin for ModelMonitor {
    fn name(&self) -> &str {
        "model-monitor"
    }

    async fn init_agent(
        &self,
        agent: &mut LocalAgent,
    ) -> strands::Result<()> {
        agent.add_hook(|_: &mut BeforeModelCallEvent<'_>| {
            println!("Model call starting");
        });
        agent.add_hook(|_: &mut AfterModelCallEvent<'_>| {
            println!("Model call completed");
        });
        Ok(())
    }
}
```
(( /tab "Rust" ))

### Manual Hook and Tool Registration

For more control, register hooks and tools in the `init_agent``initAgent``init_agent` method:

(( tab "Python" ))
```python
from strands.plugins import Plugin
from strands.hooks import BeforeToolCallEvent

class ManualPlugin(Plugin):
    name = "manual-plugin"

    def __init__(self, verbose: bool = False):
        super().__init__()
        self.verbose = verbose

    def init_agent(self, agent: "Agent") -> None:
        # Conditionally register additional hooks
        if self.verbose:
            agent.add_hook(self.verbose_log, BeforeToolCallEvent)

        # Access agent properties
        print(f"Attached to agent with {len(agent.tool_names)} tools")

    def verbose_log(self, event: BeforeToolCallEvent) -> None:
        print(f"[VERBOSE] {event.tool_use}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Plugin } from '@strands-agents/sdk'
import { BeforeToolCallEvent } from '@strands-agents/sdk'

class ManualPlugin implements Plugin {
  private verbose: boolean

  name = 'manual-plugin'

  constructor(options: { verbose?: boolean } = {}) {
    this.verbose = options.verbose ?? false
  }

  initAgent(agent: LocalAgent): void {
    // Conditionally register additional hooks
    if (this.verbose) {
      agent.addHook(BeforeToolCallEvent, (event) => {
        console.log(`[VERBOSE] ${JSON.stringify(event.toolUse)}`)
      })
    }

    // Access agent tools via toolRegistry
    console.log(`Attached to agent with ${agent.toolRegistry.list().length} tools`)
  }
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::agent::LocalAgent;
use strands::hooks::BeforeToolCallEvent;
use strands::plugins::Plugin;

struct ManualPlugin {
    verbose: bool,
}

#[strands::async_trait]
impl Plugin for ManualPlugin {
    fn name(&self) -> &str {
        "manual"
    }

    async fn init_agent(
        &self,
        agent: &mut LocalAgent,
    ) -> strands::Result<()> {
        if self.verbose {
            agent.add_hook(|event: &mut BeforeToolCallEvent| {
                println!("Tool input: {}", event.tool_use().input);
            });
        }
        Ok(())
    }
}
```
(( /tab "Rust" ))

### Managing Plugin State

Plugins can maintain state that persists across agent invocations. For state that needs to be serialized or shared, use the [Agent State](/docs/user-guide/sdk/agents/state/index.md) mechanism:

(( tab "Python" ))
```python
from strands import Agent
from strands.plugins import Plugin, hook
from strands.hooks import BeforeToolCallEvent, AfterToolCallEvent

class MetricsPlugin(Plugin):
    """Track tool execution metrics using agent state."""

    name = "metrics-plugin"

    def init_agent(self, agent: "Agent") -> None:
        # Initialize state values if not present
        if "metrics_call_count" not in agent.state:
            agent.state.set("metrics_call_count", 0)

    @hook
    def count_calls(self, event: BeforeToolCallEvent) -> None:
        current = event.agent.state.get("metrics_call_count", 0)
        event.agent.state.set("metrics_call_count", current + 1)

# Usage
agent = Agent(plugins=[MetricsPlugin()])
agent("Do some work")
print(f"Tool calls: {agent.state.get('metrics_call_count')}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, Plugin } from '@strands-agents/sdk'
import { BeforeToolCallEvent } from '@strands-agents/sdk'

class MetricsPlugin implements Plugin {
  name = 'metrics-plugin'

  initAgent(agent: LocalAgent): void {
    // Initialize state values if not present
    if (!agent.appState.get('metrics_call_count')) {
      agent.appState.set('metrics_call_count', 0)
    }

    agent.addHook(BeforeToolCallEvent, () => {
      const current = (agent.appState.get('metrics_call_count') as number) ?? 0
      agent.appState.set('metrics_call_count', current + 1)
    })
  }
}

// Usage
const metricsPlugin = new MetricsPlugin()
const agent = new Agent({
  plugins: [metricsPlugin],
})
console.log(`Tool calls: ${agent.appState.get('metrics_call_count')}`)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::agent::LocalAgent;
use strands::hooks::BeforeToolCallEvent;
use strands::plugins::Plugin;

struct MetricsPlugin;

#[strands::async_trait]
impl Plugin for MetricsPlugin {
    fn name(&self) -> &str {
        "metrics"
    }

    async fn init_agent(
        &self,
        agent: &mut LocalAgent,
    ) -> strands::Result<()> {
        agent.app_state().set("metrics_call_count", 0_u64)?;
        agent.add_hook(|event: &mut BeforeToolCallEvent| {
            event
                .agent()
                .app_state()
                .update("metrics_call_count", |count: Option<u64>| {
                    count.unwrap_or(0) + 1
                })
                .expect("the counter is a number");
        });
        Ok(())
    }
}
```
(( /tab "Rust" ))

See [Agent State](/docs/user-guide/sdk/agents/state/index.md) for more information on state management.

### Async Plugin Initialization

Plugins can perform asynchronous initialization:

(( tab "Python" ))
```python
import asyncio
from strands.plugins import Plugin, hook
from strands.hooks import BeforeToolCallEvent

class AsyncConfigPlugin(Plugin):
    name = "async-config"

    async def init_agent(self, agent: "Agent") -> None:
        # Async initialization
        self.config = await self.load_config()

    async def load_config(self) -> dict:
        await asyncio.sleep(0.1)  # Simulate async operation
        return {"setting": "value"}

    @hook
    def use_config(self, event: BeforeToolCallEvent) -> None:
        print(f"Config: {self.config}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Plugin } from '@strands-agents/sdk'
import { BeforeToolCallEvent } from '@strands-agents/sdk'

class AsyncConfigPlugin implements Plugin {
  private config: Record<string, unknown> = {}

  name = 'async-config'

  async initAgent(agent: LocalAgent): Promise<void> {
    // Async initialization
    this.config = await this.loadConfig()

    agent.addHook(BeforeToolCallEvent, () => {
      console.log(`Config: ${JSON.stringify(this.config)}`)
    })
  }

  private async loadConfig(): Promise<Record<string, unknown>> {
    await new Promise((resolve) => setTimeout(resolve, 100)) // Simulate async operation
    return { setting: 'value' }
  }
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::agent::LocalAgent;
use strands::plugins::Plugin;

struct AsyncConfigPlugin;

#[strands::async_trait]
impl Plugin for AsyncConfigPlugin {
    fn name(&self) -> &str {
        "async-config"
    }

    async fn init_agent(
        &self,
        agent: &mut LocalAgent,
    ) -> strands::Result<()> {
        let config = tokio::fs::read_to_string("plugin.toml").await?;
        agent.app_state().set("plugin_config", config)?;
        Ok(())
    }
}
```
(( /tab "Rust" ))

## Next Steps

-   [Hooks](/docs/user-guide/sdk/agents/hooks/index.md) - Learn about the underlying hook system
-   [Agent State](/docs/user-guide/sdk/agents/state/index.md) - Persist and share plugin state
-   [Get Featured](/docs/integrations/get-featured/index.md) - Share your plugins with the community

## Related pages

- [Plugins](/docs/user-guide/sdk/plugins/index.md) (2 shared tags)
- [Agent Loop](/docs/user-guide/sdk/agents/agent-loop/index.md) (2 shared tags)
- [Hook events](/docs/user-guide/sdk/agents/hooks-events/index.md) (2 shared tags)
- [Hooks](/docs/user-guide/sdk/agents/hooks/index.md) (2 shared tags)
- [GoalLoop](/docs/user-guide/sdk/plugins/goal-loop/index.md) (2 shared tags)
- [Interrupts](/docs/user-guide/sdk/interrupts/index.md) (2 shared tags)
- [Steering](/docs/user-guide/sdk/agents/interventions/steering/index.md) (2 shared tags)
- [Interrupts in Multi-Agent Systems](/docs/user-guide/sdk/interrupts-multi-agent/index.md) (2 shared tags)
- [Interventions](/docs/user-guide/sdk/agents/interventions/index.md) (2 shared tags)
- [Hooks](/docs/user-guide/sdk/bidi/hooks/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/plugins/plugin.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/plugins/plugin.py)

### TypeScript

- [harness-sdk/strands-ts/src/plugins/plugin.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/plugins/plugin.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/plugins/plugin.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/plugins/plugin.rs)
