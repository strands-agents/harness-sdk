To see what the SDK is doing internally, turn on its logging. Strands ships logging infrastructure that plugs into your application’s existing setup.

(( tab "Python" ))
The SDK uses the standard [`logging`](https://docs.python.org/3/library/logging.html) module:

1.  **Module-level Loggers**: Each module creates its own logger with `logging.getLogger(__name__)`, following standard hierarchical logging practices.
    
2.  **Root Logger**: All loggers are children of the “strands” root logger, making it easy to configure logging for the entire SDK.
    
3.  **Default Behavior**: By default, the SDK doesn’t configure any handlers or log levels, allowing you to integrate it with your application’s logging configuration.
(( /tab "Python" ))

(( tab "TypeScript" ))
Strands Harness SDK provides a simple logging infrastructure with a global logger that can be configured to use your preferred logging implementation.

1.  **Logger Interface**: A simple interface (`debug`, `info`, `warn`, `error`) compatible with popular logging libraries like Pino, Winston, and the browser/Node.js console.
    
2.  **Global Logger**: A single global logger instance configured via `configureLogging()`.
    
3.  **Default Behavior**: By default, the SDK only logs warnings and errors to the console. Debug and info logs are no-ops unless you configure a custom logger.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The SDK emits structured events through the [`tracing`](https://docs.rs/tracing/) ecosystem.

1.  **Structured fields**: Events carry fields such as tool names, IDs, and error details separately from the message.
2.  **Subscriber integration**: Your application chooses a subscriber for filtering and output formatting.
3.  **Default behavior**: Without a subscriber, emitted events are not written anywhere.
(( /tab "Rust" ))

## Configuring Logging

(( tab "Python" ))
To enable logging for the Strands Agents SDK, you can configure the “strands” logger:

```python
import logging

# Configure the root strands logger
logging.getLogger("strands").setLevel(logging.DEBUG)

# Add a handler to see the logs
logging.basicConfig(
    format="%(levelname)s | %(name)s | %(message)s",
    handlers=[logging.StreamHandler()]
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
To enable logging for the Strands Agents SDK, use the `configureLogging` function. The SDK’s logger interface is compatible with standard console and popular logging libraries.

**Using console:**

```typescript
// Use the default console for logging
configureLogging(console)
```

**Using Pino:**

```typescript
import pino from 'pino'

const pinoLogger = pino({
  level: 'debug',
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
    },
  },
})

configureLogging(pinoLogger)
```

**Default Behavior:**

-   By default, the SDK only logs warnings and errors using `console.warn()` and `console.error()`
-   Debug and info logs are no-ops by default (zero performance overhead)
-   Configure a custom logger with appropriate log levels to enable debug/info logging
(( /tab "TypeScript" ))

(( tab "Rust" ))
Install and initialize a tracing subscriber before you create the agent:

```bash
cargo add tracing-subscriber
```

```rust
fn configure_logging() {
    tracing_subscriber::fmt()
        .with_max_level(
            tracing_subscriber::filter::LevelFilter::DEBUG,
        )
        .init();
}
```
(( /tab "Rust" ))

### Log Levels

(( tab "Python" ))
-   **DEBUG**: Detailed operational information for troubleshooting. Extensively used for tool registration, discovery, configuration, and execution flows.
-   **INFO**: General informational messages.
-   **WARNING**: Potential issues that don’t prevent operation, such as validation failures, specification errors, and compatibility warnings.
-   **ERROR**: Significant problems that prevent specific operations from completing successfully, such as execution failures and handler errors.
-   **CRITICAL**: Reserved for catastrophic failures.

Notices about *how the SDK is being used*—such as an unset `context_window_limit`, an unknown cache strategy, or a graph built without execution limits—use the standard library [`warnings`](https://docs.python.org/3/library/warnings.html) module. The standard library deduplicates repeats, so each warning surfaces once rather than on every call.

Control warnings with `-W` or `PYTHONWARNINGS`:

```bash
# Promote all UserWarnings, including SDK usage warnings, to errors (useful in CI)
python -W error::UserWarning my_agent.py
```
(( /tab "Python" ))

(( tab "TypeScript" ))
-   **debug**: Detailed operational information for troubleshooting.
-   **info**: General informational messages.
-   **warn**: Potential issues that do not prevent operation.
-   **error**: Problems that prevent an operation from completing.

SDK usage notices are emitted through the configured logger.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The `tracing` subscriber filters the standard `TRACE`, `DEBUG`, `INFO`, `WARN`, and `ERROR` levels. There is no separate `CRITICAL` level.
(( /tab "Rust" ))

## Key Logging Areas

(( tab "Python" ))
The Strands Agents SDK logs information in several key areas. The following example shows the logs you might see from an agent with a notebook tool:

```python
from strands import Agent
from strands.vended_tools import notebook

# Create an agent with the notebook tool
agent = Agent(tools=[notebook])
result = agent('Create a notebook named "ideas" and add three project ideas.')
```

With logging enabled, you see logs from different SDK components as the agent processes the request, calls the notebook tool, and generates a response.

**Tool Registry and Execution**

Logs related to tool discovery, registration, and execution:

```plaintext
# Tool registration
DEBUG | strands.tools.registry | tool_name=<notebook> | registering tool
DEBUG | strands.tools.registry | tool_name=<notebook>, tool_type=<function>, is_dynamic=<False> | registering tool
DEBUG | strands.tools.registry | tool_name=<notebook> | loaded tool config
DEBUG | strands.tools.registry | tool_count=<1> | tools configured

# Tool discovery
DEBUG | strands.tools.registry | tools_dir=</path/to/tools> | found tools directory
DEBUG | strands.tools.registry | tools_dir=</path/to/tools> | scanning
DEBUG | strands.tools.registry | tool_modules=<['notebook', 'weather']> | discovered

# Tool validation
WARNING | strands.tools.registry | tool_name=<invalid_tool> | spec validation failed | Missing required fields in tool spec: description
DEBUG | strands.tools.registry | tool_name=<notebook> | loaded dynamic tool config

# Tool execution
DEBUG | strands.event_loop.event_loop | tool_use=<calculator_tool_use_id> | streaming

# Tool hot reloading
DEBUG | strands.tools.registry | tool_name=<notebook> | searching directories for tool
DEBUG | strands.tools.registry | tool_name=<notebook> | reloading tool
DEBUG | strands.tools.registry | tool_name=<notebook> | successfully reloaded tool
```

**Event Loop**

Logs related to the event loop processing:

```plaintext
ERROR | strands.event_loop.error_handler | an exception occurred in event_loop_cycle | ContextWindowOverflowException
DEBUG | strands.event_loop.error_handler | message_index=<5> | found message with tool results at index
```

**Model Interactions**

Logs related to interactions with foundation models:

```plaintext
DEBUG | strands.models.bedrock | config=<{'model_id': 'global.anthropic.claude-sonnet-5'}> | initializing
WARNING | strands.models.bedrock | bedrock threw context window overflow error
DEBUG | strands.models.bedrock | Found blocked output guardrail. Redacting output.
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Logging currently focuses on model interactions. Logs are generated for:

-   **Model configuration warnings**: Unsupported features (e.g., cache points in OpenAI, guard content)
-   **Model response warnings**: Invalid formats, unexpected data structures
-   **Bedrock-specific operations**: Configuration auto-detection, unsupported event types

Example logs you might see:

```plaintext
# Model configuration warnings
WARN cache points are not supported in openai system prompts, ignoring cache points
WARN guard content is not supported in openai system prompts, removing guard content block

# Model response warnings
WARN choice=<null> | invalid choice format in openai chunk
WARN tool_call=<{"type":"function","id":"xyz"}> | received tool call with invalid index

# Bedrock-specific logs
DEBUG model_id=<global.anthropic.claude-sonnet-5>, include_tool_result_status=<true> | auto-detected includeToolResultStatus
WARN block_key=<unknown_key> | skipping unsupported block key
WARN event_type=<unknown_type> | unsupported bedrock event type
```

Future versions will include more detailed logging for tool operations and event loop processing.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Structured events cover model calls, tool execution, retries, session work, and agent lifecycle operations. Fields use snake case and messages use the shared structured format:

```text
tool_name=<sandbox_shell> | sandbox-vended tool skipped, user already registered a tool with this name
retry_delay_ms=<4000> attempt_count=<1> max_attempts=<6> | retryable model error, delaying before retry
```

Set the subscriber to `DEBUG` for operational details. Use `INFO` for routine production operation.
(( /tab "Rust" ))

## Advanced Configuration

(( tab "Python" ))
**Filtering Specific Modules**

You can configure logging for specific modules within the SDK:

```python
import logging

# Enable DEBUG logs for the tool registry only
logging.getLogger("strands.tools.registry").setLevel(logging.DEBUG)

# Set WARNING level for model interactions
logging.getLogger("strands.models").setLevel(logging.WARNING)
```

**Custom Handlers**

You can add custom handlers to process logs in different ways:

```python
import logging
import json

class JsonFormatter(logging.Formatter):
    def format(self, record):
        log_data = {
            "timestamp": self.formatTime(record),
            "level": record.levelname,
            "name": record.name,
            "message": record.getMessage()
        }
        return json.dumps(log_data)

# Create a file handler with JSON formatting
file_handler = logging.FileHandler("strands_agents_sdk.log")
file_handler.setFormatter(JsonFormatter())

# Add the handler to the strands logger
logging.getLogger("strands").addHandler(file_handler)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
**Custom Logger Implementation**

You can implement your own logger to integrate with your application’s logging system:

```typescript
// Declare a mock logging service type for documentation
declare const myLoggingService: {
  log(level: string, ...args: unknown[]): void
}

const customLogger: Logger = {
  debug: (...args: unknown[]) => {
    // Send to your logging service
    myLoggingService.log('DEBUG', ...args)
  },
  info: (...args: unknown[]) => {
    myLoggingService.log('INFO', ...args)
  },
  warn: (...args: unknown[]) => {
    myLoggingService.log('WARN', ...args)
  },
  error: (...args: unknown[]) => {
    myLoggingService.log('ERROR', ...args)
  },
}

configureLogging(customLogger)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Configure targets, thread metadata, formatting, and filters through the subscriber:

```rust
fn configure_detailed_logging(
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    tracing_subscriber::fmt()
        .with_max_level(
            tracing_subscriber::filter::LevelFilter::TRACE,
        )
        .with_target(true)
        .with_thread_ids(true)
        .try_init()?;
    Ok(())
}
```

For production, compose `tracing` with a subscriber or exporter that matches your application’s logging pipeline.
(( /tab "Rust" ))

## Best Practices

(( tab "Python" ))
1.  **Configure Early**: Set up logging configuration before initializing the agent
2.  **Appropriate Levels**: Use INFO for normal operation and DEBUG for troubleshooting
3.  **Structured Log Format**: Use the structured log format shown in examples for better parsing
4.  **Performance**: Be mindful of logging overhead in production environments
5.  **Integration**: Integrate Strands Agents SDK logging with your application’s logging system
(( /tab "Python" ))

(( tab "TypeScript" ))
1.  **Configure Early**: Call `configureLogging()` before creating any Agent instances
2.  **Default Behavior**: By default, only warnings and errors are logged - configure a custom logger to see debug information
3.  **Production Performance**: Debug and info logs are no-ops by default, minimizing performance impact
4.  **Compatible Libraries**: Use established logging libraries like Pino or Winston for production deployments
5.  **Consistent Format**: Ensure your custom logger maintains consistent formatting across log levels
(( /tab "TypeScript" ))

(( tab "Rust" ))
1.  **Configure early**: Install one global subscriber before creating agents.
2.  **Use filters**: Keep production levels focused and enable `DEBUG` or `TRACE` temporarily when troubleshooting.
3.  **Preserve fields**: Choose an output layer that retains structured fields.
4.  **Redact sensitive values**: Treat prompts, tool inputs, and provider errors as potentially sensitive.
5.  **Flush exporters**: Shut down telemetry providers cleanly before process exit.
(( /tab "Rust" ))

## Related pages

- [PII Redaction](/docs/user-guide/sdk/safety-security/pii-redaction/index.md) (2 shared tags)
- [Evaluating remote traces](/docs/user-guide/evals-sdk/how-to/trace_providers/index.md) (1 shared tag)
- [Metrics](/docs/user-guide/sdk/observability-evaluation/metrics/index.md) (1 shared tag)
- [Observability](/docs/user-guide/sdk/observability-evaluation/observability/index.md) (1 shared tag)
- [Observe your agent](/docs/user-guide/sdk/observability-evaluation/index.md) (1 shared tag)
- [Task decorator](/docs/user-guide/evals-sdk/how-to/eval_task/index.md) (1 shared tag)
- [Traces](/docs/user-guide/sdk/observability-evaluation/traces/index.md) (1 shared tag)
- [Bidirectional Streaming Observability](/docs/user-guide/sdk/bidi/observability/index.md) (1 shared tag)
- [Decision model observability](/docs/user-guide/sdk/decision-models/observability/index.md) (1 shared tag)
- [Operating Agents in Production](/docs/user-guide/sdk/deploy/operating-agents-in-production/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/agent/agent.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/agent.py)
- [harness-sdk/strands-py/src/strands/tools/registry.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/registry.py)

### TypeScript

- [harness-sdk/strands-ts/src/logging/logger.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/logging/logger.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/agent/agent.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/agent/agent.rs)
- [harness-sdk/strands-rs/strands/src/tools/registry.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/tools/registry.rs)
