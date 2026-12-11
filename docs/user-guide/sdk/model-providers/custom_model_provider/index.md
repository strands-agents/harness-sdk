When Strands Agents doesn’t ship a provider for the model you want to run, implement the `Model` interface yourself. A custom model provider connects any LLM service to the agent loop while keeping the integration private to your codebase.

## Model Provider Architecture

To connect your model service to the agent loop, extend the abstract `Model` class. Your provider converts conversation messages, the system prompt, and tool specifications into requests for your model API. It converts the API’s responses into Strands Agents streaming events.

The agent loop consumes those events to assemble the response and run requested tools.

## Implementation Overview

The interface follows the same contract across SDKs:

(( tab "Python" ))
Extend the `Model` class from `strands.models` and implement its abstract methods:

-   `stream()`: Handle model invocation and yield streaming events. Implement it as an async generator that yields `StreamEvent` objects.
-   `update_config()`: Update the model configuration.
-   `get_config()`: Return the current model configuration.
-   `structured_output()`: Produce a schema-validated response, yielding model events with the last event holding the structured output.

The base class also provides optional methods you can override:

-   `count_tokens()`: Estimate input token count (defaults to a character-based heuristic).
-   `estimate_utilization()`: Compute the ratio of input tokens to `context_window_limit` (defaults to 200,000 when not configured). See [Utilization Estimation](/docs/user-guide/sdk/agents/conversation-management/index.md#utilization-estimation).
-   `model_info`: Report what your service supports, such as turning off server-side summary. See [Model info](#model-info).
(( /tab "Python" ))

(( tab "TypeScript" ))
Extend the `Model` class from `@strands-agents/sdk` and implement its abstract methods:

-   `stream()`: Handle model invocation and yield streaming events. Implement it as an async generator that yields `ModelStreamEvent` objects.
-   `updateConfig()`: Update the model configuration.
-   `getConfig()`: Return the current model configuration.

The base class also provides optional methods you can override:

-   `countTokens()`: Estimate input token count (defaults to a character-based heuristic).
-   `estimateUtilization()`: Compute the ratio of input tokens to `contextWindowLimit` (defaults to 200,000 when not configured). See [Utilization Estimation](/docs/user-guide/sdk/agents/conversation-management/index.md#utilization-estimation).
-   `modelInfo`: Report what your service supports, such as turning off server-side summary. See [Model info](#model-info).
(( /tab "TypeScript" ))

(( tab "Rust" ))
Implement the `Model` trait:

-   `stream()`: Return a `Send` stream of `ModelStreamEvent` values.
-   `update_config()`: Merge configuration changes.
-   `get_config()`: Return the current `BaseModelConfig`.

The trait also provides `count_tokens()`, `estimate_utilization()`, `summarize()`, and `model_info()` defaults that you can override.
(( /tab "Rust" ))

## Implementing a Custom Model Provider

### 1\. Create Your Model Class

Create a new module in your codebase that extends the Strands Agents `Model` class.

(( tab "Python" ))
Define a `ModelConfig` `TypedDict` to hold the settings for invoking your model.

your\_org/models/custom\_model.py

```python
import logging
import os
from typing import Any, AsyncIterable, Optional
from typing_extensions import Unpack, override

from custom.model import CustomModelClient

from strands.models import BaseModelConfig, Model
from strands.types.content import Messages
from strands.types.streaming import StreamEvent
from strands.types.tools import ToolSpec

logger = logging.getLogger(__name__)


class CustomModel(Model):
    """Your custom model provider implementation."""

    class ModelConfig(BaseModelConfig):
        """
        Configuration your model.

        Attributes:
            model_id: ID of Custom model.
            params: Model parameters (e.g., max_tokens).
        """
        model_id: str
        params: Optional[dict[str, Any]]
        # Add any additional configuration parameters specific to your model

    def __init__(
        self,
        api_key: str,
        *,
        **model_config: Unpack[ModelConfig]
    ) -> None:
        """Initialize provider instance.

        Args:
            api_key: The API key for connecting to your Custom model.
            **model_config: Configuration options for Custom model.
        """
        self.config = CustomModel.ModelConfig(**model_config)
        logger.debug("config=<%s> | initializing", self.config)

        self.client = CustomModelClient(api_key)

    @override
    def update_config(self, **model_config: Unpack[ModelConfig]) -> None:
        """Update the Custom model configuration with the provided arguments.

        Can be invoked by tools to dynamically alter the model state for subsequent invocations by the agent.

        Args:
            **model_config: Configuration overrides.
        """
        self.config.update(model_config)


    @override
    def get_config(self) -> ModelConfig:
        """Get the Custom model configuration.

        Returns:
            The Custom model configuration.
        """
        return self.config
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Create a module that extends the `Model` class. Define an interface for your model configuration to ensure type safety.

src/models/custom-model.ts

```typescript
// Mock client for documentation purposes
interface CustomModelClient {
  streamCompletion: (request: any) => AsyncIterable<any>
}

/**
 * Configuration interface for the custom model.
 */
export interface CustomModelConfig extends BaseModelConfig {
  apiKey?: string
  modelId?: string
  maxTokens?: number
  temperature?: number
  topP?: number
  // Add any additional configuration parameters specific to your model
}

/**
 * Custom model provider implementation.
 *
 * Note: In practice, you would extend the Model abstract class from the SDK.
 * This example shows the interface implementation for documentation purposes.
 */
export class CustomModel {
  private client: CustomModelClient
  private config: CustomModelConfig

  constructor(config: CustomModelConfig) {
    this.config = { ...config }
    // Initialize your custom model client
    this.client = {
      streamCompletion: async function* () {
        yield { type: 'message_start', role: 'assistant' }
      },
    }
  }

  updateConfig(config: Partial<CustomModelConfig>): void {
    this.config = { ...this.config, ...config }
  }

  getConfig(): CustomModelConfig {
    return { ...this.config }
  }

  async *stream(
    messages: Message[],
    options?: {
      systemPrompt?: string | string[]
      toolSpecs?: ToolSpec[]
      toolChoice?: any
    }
  ): AsyncIterable<ModelStreamEvent> {
    // Implementation in next section
    // This is a placeholder that yields nothing
    if (false) yield {} as ModelStreamEvent
  }
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The Rust examples on this page use the `futures` crate:

```bash
cargo add futures
```

Store mutable configuration behind synchronization because agents share models through `Arc<dyn Model>`:

```rust
use std::sync::RwLock;

use strands::models::{
    BaseModelConfig,
    BoxStream,
    Model,
    ModelRequest,
};
use strands::models::streaming::ModelStreamEvent;

#[derive(Default)]
struct CustomModel {
    config: RwLock<BaseModelConfig>,
}

#[strands::async_trait]
impl Model for CustomModel {
    fn stream(
        &self,
        _request: ModelRequest,
    ) -> BoxStream<'static, strands::Result<ModelStreamEvent>> {
        Box::pin(futures::stream::empty())
    }

    fn get_config(&self) -> BaseModelConfig {
        self.config.read().unwrap().clone()
    }

    fn update_config(
        &self,
        config: BaseModelConfig,
    ) -> strands::Result<()> {
        self.config.write().unwrap().merge(config);
        Ok(())
    }
}
```
(( /tab "Rust" ))

### 2\. Implement the `stream` Method

`stream()` is the single entry point for every model interaction: it formats the request, invokes the model, and yields the response as it streams back.

(( tab "Python" ))
The `stream` method accepts three parameters:

-   [`Messages`](/docs/api/python/strands.types.content#Messages): A list of Strands Agents messages, containing a [Role](/docs/api/python/strands.types.content#Role) and a list of [ContentBlocks](/docs/api/python/strands.types.content#ContentBlock).
-   [`list[ToolSpec]`](/docs/api/python/strands.types.tools#ToolSpec): List of tool specifications that the model can decide to use.
-   `SystemPrompt`: A system prompt string given to the Model to prompt it how to answer the user.

Beyond those, the SDK passes keyword arguments that a provider can either declare by name or leave to `**kwargs`:

-   `tool_choice`: Selection strategy for tool invocation.
-   `system_prompt_content`: System prompt content blocks for advanced features like caching.
-   `invocation_state`: Caller-provided state/context that was passed to the agent when it was invoked.
-   `model_state`: Runtime state for model providers (e.g., server-side response ids).
-   `dynamic_trailing_blocks`: How many content blocks at the end of the final user message may change between calls. A provider that inserts prompt cache points should place them before that boundary so the cached prefix stays stable; `0` means no such tail.
-   `cancel_signal`: Event a provider can observe to abort an in-flight request.
-   `agent_metadata`: Stable identity of the invoking agent, such as its session ID.
-   `structured_output_model`: Output model the call must produce when the provider enforces structured output itself.

Keep `**kwargs` in your signature so a later addition to this list does not break your provider.

```python
    @override
    async def stream(
        self,
        messages: Messages,
        tool_specs: Optional[list[ToolSpec]] = None,
        system_prompt: Optional[str] = None,
        **kwargs: Any
    ) -> AsyncIterable[StreamEvent]:
        """Stream responses from the Custom model.

        Args:
            messages: List of conversation messages
            tool_specs: Optional list of available tools
            system_prompt: Optional system prompt
            **kwargs: Additional keyword arguments for future extensibility

        Returns:
            Iterator of StreamEvent objects
        """
        logger.debug("messages=<%s> tool_specs=<%s> system_prompt=<%s> | formatting request",
                    messages, tool_specs, system_prompt)

        # Format the request for your model API
        request = {
            "messages": messages,
            "tools": tool_specs,
            "system_prompt": system_prompt,
            **self.config,  # Include model configuration
        }

        logger.debug("request=<%s> | invoking model", request)

        # Invoke your model
        try:
            response = await self.client(**request)
        except OverflowException as e:
            raise ContextWindowOverflowException() from e

        logger.debug("response received | processing stream")

        # Process and yield streaming events
        # If your model doesn't return a MessageStart event, create one
        yield {
            "messageStart": {
                "role": "assistant"
            }
        }

        # Process each chunk from your model's response
        async for chunk in response["stream"]:
            # Convert your model's event format to Strands Agents StreamEvent
            if chunk.get("type") == "text_delta":
                yield {
                    "contentBlockDelta": {
                        "delta": {
                            "text": chunk.get("text", "")
                        }
                    }
                }
            elif chunk.get("type") == "message_stop":
                yield {
                    "messageStop": {
                        "stopReason": "end_turn"
                    }
                }

        logger.debug("stream processing complete")
```

For more complex implementations, you may want to create helper methods to organize your code:

```python
    def _format_request(
        self,
        messages: Messages,
        tool_specs: Optional[list[ToolSpec]] = None,
        system_prompt: Optional[str] = None
    ) -> dict[str, Any]:
        """Optional helper method to format requests for your model API."""
        return {
            "messages": messages,
            "tools": tool_specs,
            "system_prompt": system_prompt,
            **self.config,
        }

    def _format_chunk(self, event: Any) -> Optional[StreamEvent]:
        """Optional helper method to format your model's response events."""
        if event.get("type") == "text_delta":
            return {
                "contentBlockDelta": {
                    "delta": {
                        "text": event.get("text", "")
                    }
                }
            }
        elif event.get("type") == "message_stop":
            return {
                "messageStop": {
                    "stopReason": "end_turn"
                }
            }
        return None
```

> Note: `stream` must be implemented async. If your client does not support async invocation, you may consider wrapping the relevant calls in a thread so as not to block the async event loop. For an example on how to achieve this, you can check out the [BedrockModel](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/bedrock.py) provider implementation.
(( /tab "Python" ))

(( tab "TypeScript" ))
The `stream` method is the core interface that handles model invocation and returns streaming events. This method must be implemented as an async generator.

```typescript
// Implementation of the stream method and helper methods

export class CustomModelStreamExample {
  private config: CustomModelConfig
  private client: CustomModelClient

  constructor(config: CustomModelConfig) {
    this.config = config
    this.client = {
      streamCompletion: async function* () {
        yield { type: 'message_start', role: 'assistant' }
      },
    }
  }

  updateConfig(config: Partial<CustomModelConfig>): void {
    this.config = { ...this.config, ...config }
  }

  getConfig(): CustomModelConfig {
    return { ...this.config }
  }

  async *stream(
    messages: Message[],
    options?: {
      systemPrompt?: string | string[]
      toolSpecs?: ToolSpec[]
      toolChoice?: any
    }
  ): AsyncIterable<ModelStreamEvent> {
    // 1. Format messages for your model's API
    const formattedMessages = this.formatMessages(messages)
    const formattedTools = options?.toolSpecs
      ? this.formatTools(options.toolSpecs)
      : undefined

    // 2. Prepare the API request
    const request = {
      model: this.config.modelId,
      messages: formattedMessages,
      systemPrompt: options?.systemPrompt,
      tools: formattedTools,
      maxTokens: this.config.maxTokens,
      temperature: this.config.temperature,
      topP: this.config.topP,
      stream: true,
    }

    // 3. Call your model's API and stream responses
    const response = await this.client.streamCompletion(request)

    // 4. Convert API events to Strands ModelStreamEvent format
    for await (const chunk of response) {
      yield this.convertToModelStreamEvent(chunk)
    }
  }

  private formatMessages(messages: Message[]): any[] {
    return messages.map((message) => ({
      role: message.role,
      content: this.formatContent(message.content),
    }))
  }

  private formatContent(content: ContentBlock[]): any {
    // Convert Strands content blocks to your model's format
    return content.map((block) => {
      if (block.type === 'textBlock') {
        return { type: 'text', text: block.text }
      }
      // Handle other content types...
      return block
    })
  }

  private formatTools(toolSpecs: ToolSpec[]): any[] {
    return toolSpecs.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }))
  }

  private convertToModelStreamEvent(chunk: any): ModelStreamEvent {
    // Convert your model's streaming response to ModelStreamEvent

    if (chunk.type === 'message_start') {
      const event: ModelMessageStartEventData = {
        type: 'modelMessageStartEvent',
        role: chunk.role,
      }
      return event
    }

    if (chunk.type === 'content_block_delta') {
      if (chunk.delta.type === 'text_delta') {
        const event: ModelContentBlockDeltaEventData = {
          type: 'modelContentBlockDeltaEvent',
          delta: {
            type: 'textDelta',
            text: chunk.delta.text,
          },
        }
        return event
      }
    }

    if (chunk.type === 'message_stop') {
      const event: ModelMessageStopEventData = {
        type: 'modelMessageStopEvent',
        stopReason: this.mapStopReason(chunk.stopReason),
      }
      return event
    }

    throw new Error(`Unsupported chunk type: ${chunk.type}`)
  }

  private mapStopReason(
    reason: string
  ): 'endTurn' | 'maxTokens' | 'toolUse' | 'stopSequence' {
    const stopReasonMap: Record<
      string,
      'endTurn' | 'maxTokens' | 'toolUse' | 'stopSequence'
    > = {
      end_turn: 'endTurn',
      max_tokens: 'maxTokens',
      tool_use: 'toolUse',
      stop_sequence: 'stopSequence',
    }
    return stopReasonMap[reason] || 'endTurn'
  }
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
`stream()` receives a `ModelRequest` and returns a boxed event stream:

```rust
use std::sync::RwLock;

use strands::models::streaming::{
    ModelContentBlockDeltaEvent,
    ModelContentBlockStartEvent,
    ModelContentBlockStopEvent,
    ModelMessageStartEvent,
    ModelMessageStopEvent,
    ModelStreamEvent,
    TextDelta,
};
use strands::models::{
    BaseModelConfig,
    BoxStream,
    Model,
    ModelRequest,
};
use strands::{Message, Role, StopReason};

struct CustomModel {
    config: RwLock<BaseModelConfig>,
}

#[strands::async_trait]
impl Model for CustomModel {
    fn stream(
        &self,
        request: ModelRequest,
    ) -> BoxStream<'static, strands::Result<ModelStreamEvent>> {
        let text = request
            .messages
            .last()
            .map(Message::text)
            .unwrap_or_default();
        let events: Vec<ModelStreamEvent> = vec![
            ModelMessageStartEvent::new(Role::Assistant).into(),
            ModelContentBlockStartEvent::new().into(),
            ModelContentBlockDeltaEvent::new(
                TextDelta::new(text),
            )
            .into(),
            ModelContentBlockStopEvent::new().into(),
            ModelMessageStopEvent::new(
                StopReason::EndTurn,
            )
            .into(),
        ];
        Box::pin(futures::stream::iter(
            events.into_iter().map(Ok),
        ))
    }

    fn get_config(&self) -> BaseModelConfig {
        self.config.read().unwrap().clone()
    }

    fn update_config(
        &self,
        config: BaseModelConfig,
    ) -> strands::Result<()> {
        self.config.write().unwrap().merge(config);
        Ok(())
    }
}
```
(( /tab "Rust" ))

### 3\. Understanding StreamEvent Types

Your custom model provider needs to convert your model’s response events to Strands Agents streaming event format.

(( tab "Python" ))
Events use the dictionary-based [StreamEvent](/docs/api/python/strands.types.streaming#StreamEvent) format:

-   [`messageStart`](/docs/api/python/strands.types.streaming#MessageStartEvent): Event signaling the start of a message in a streaming response. This should have the `role`: `assistant`

```python
{
    "messageStart": {
        "role": "assistant"
    }
}
```

-   [`contentBlockStart`](/docs/api/python/strands.types.streaming#ContentBlockStartEvent): Event signaling the start of a content block. If this is the first event of a tool use request, then set the `toolUse` key to have the value [ContentBlockStartToolUse](/docs/api/python/strands.types.content#ContentBlockStartToolUse)

```python
{
    "contentBlockStart": {
        "start": {
            "name": "someToolName", # Only include name and toolUseId if this is the start of a ToolUseContentBlock
            "toolUseId": "uniqueToolUseId"
        }
    }
}
```

-   [`contentBlockDelta`](/docs/api/python/strands.types.streaming#ContentBlockDeltaEvent): Event continuing a content block. This event can be sent several times, and each piece of content will be appended to the previously sent content.

```python
{
    "contentBlockDelta": {
        "delta": { # Only include one of the following keys in each event
            "text": "Some text", # String response from a model
            "reasoningContent": { # Dictionary representing the reasoning of a model.
                "redactedContent": b"Some encrypted bytes",
                "signature": "verification token",
                "text": "Some reasoning text"
            },
            "toolUse": { # Dictionary representing a toolUse request. This is a partial json string.
                "input": "Partial json serialized response"
            }
        }
    }
}
```

-   [`contentBlockStop`](/docs/api/python/strands.types.streaming#ContentBlockStopEvent): Event marking the end of a content block. Once this event is sent, all previous events between the previous [ContentBlockStartEvent](/docs/api/python/strands.types.streaming#ContentBlockStartEvent) and this one can be combined to create a [ContentBlock](/docs/api/python/strands.types.content#ContentBlock)

```python
{
    "contentBlockStop": {}
}
```

-   [`messageStop`](/docs/api/python/strands.types.streaming#MessageStopEvent): Event marking the end of a streamed response, and the [StopReason](/docs/api/python/strands.types.event_loop#StopReason). No more content block events are expected after this event is returned.

```python
{
    "messageStop": {
        "stopReason": "end_turn"
    }
}
```

-   [`metadata`](/docs/api/python/strands.types.streaming#MetadataEvent): Event representing the metadata of the response. This contains the input, output, and total token count, along with the latency of the request.
    
    Report usage in this form, whatever your provider’s API returns:
    
    -   `inputTokens` counts every input token, cached or not. If your provider reports cached tokens separately, add them in.
    -   `cacheReadInputTokens` and `cacheWriteInputTokens` (optional) are the parts of `inputTokens` that were read from or written to the cache, not extra tokens.
    -   `totalTokens` is `inputTokens + outputTokens`.
    
    This matches the OpenTelemetry GenAI semantic conventions, and the SDK’s token accounting handles it correctly; see [Metrics](/docs/user-guide/sdk/observability-evaluation/metrics/index.md#overview).
    

```python
{
    "metrics": {
        "latencyMs": 123 # Latency of the model request in milliseconds.
    },
    "usage": {
        "inputTokens": 234, # All input tokens, including cached tokens.
        "cacheReadInputTokens": 200, # Part of inputTokens read from the cache (optional).
        "outputTokens": 234, # Number of tokens that the model generated for the request.
        "totalTokens": 468 # inputTokens + outputTokens.
    }
}
```

-   [`redactContent`](/docs/api/python/strands.types.streaming#RedactContentEvent): Event that is used to redact the users input message, or the generated response of a model. This is useful for redacting content if a guardrail gets triggered.

```python
{
    "redactContent": {
        "redactUserContentMessage": "User input Redacted",
        "redactAssistantContentMessage": "Assistant output Redacted"
    }
}
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Events use the `ModelStreamEvent` data interface types. Create events as plain objects matching these interfaces:

-   `ModelMessageStartEvent`: Signals the start of a message response

```typescript
const messageStart: ModelMessageStartEventData = {
  type: 'modelMessageStartEvent',
  role: 'assistant',
}
```

-   `ModelContentBlockStartEvent`: Signals the start of a content block

```typescript
// For text blocks
const textBlockStart: ModelContentBlockStartEventData = {
  type: 'modelContentBlockStartEvent',
}

// For tool use blocks
const toolUseStart: ModelContentBlockStartEventData = {
  type: 'modelContentBlockStartEvent',
  start: {
    type: 'toolUseStart',
    toolUseId: 'tool_123',
    name: 'calculator',
  },
}
```

-   `ModelContentBlockDeltaEvent`: Provides incremental content

```typescript
// For text
const textDelta: ModelContentBlockDeltaEventData = {
  type: 'modelContentBlockDeltaEvent',
  delta: { type: 'textDelta', text: 'Hello' },
}

// For tool input
const toolInputDelta: ModelContentBlockDeltaEventData = {
  type: 'modelContentBlockDeltaEvent',
  delta: { type: 'toolUseInputDelta', input: '{"x": 1' },
}

// For reasoning content
const reasoningDelta: ModelContentBlockDeltaEventData = {
  type: 'modelContentBlockDeltaEvent',
  delta: {
    type: 'reasoningContentDelta',
    text: 'thinking...',
    signature: 'sig',
    redactedContent: new Uint8Array([]),
  },
}
```

-   `ModelContentBlockStopEvent`: Signals the end of a content block

```typescript
const blockStop: ModelStreamEvent = {
  type: 'modelContentBlockStopEvent',
}
```

-   `ModelMessageStopEvent`: Signals the end of the message with stop reason

```typescript
const messageStop: ModelMessageStopEventData = {
  type: 'modelMessageStopEvent',
  stopReason: 'endTurn', // Or 'maxTokens', 'toolUse', 'stopSequence'
}
```

-   `ModelMetadataEvent`: Provides usage and metrics information
    
    Report usage in this form, whatever your provider’s API returns:
    
    -   `inputTokens` counts every input token, cached or not. If your provider reports cached tokens separately, add them in.
    -   `cacheReadInputTokens` and `cacheWriteInputTokens` (optional) are the parts of `inputTokens` that were read from or written to the cache, not extra tokens.
    -   `totalTokens` is `inputTokens + outputTokens`.
    
    This matches the OpenTelemetry GenAI semantic conventions, and the SDK’s token accounting handles it correctly; see [Metrics](/docs/user-guide/sdk/observability-evaluation/metrics/index.md#overview).
    

```typescript
const metadata: ModelMetadataEventData = {
  type: 'modelMetadataEvent',
  usage: {
    inputTokens: 234, // All input tokens, including cached tokens.
    cacheReadInputTokens: 200, // Part of inputTokens read from the cache (optional).
    outputTokens: 234,
    totalTokens: 468, // inputTokens + outputTokens.
  },
  metrics: {
    latencyMs: 123,
  },
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Construct typed events from the `strands::models::streaming` module:

```rust
use strands::models::streaming::{
    ModelContentBlockDeltaEvent,
    ModelContentBlockStartEvent,
    ModelContentBlockStopEvent,
    ModelMessageStartEvent,
    ModelMessageStopEvent,
    ModelMetadataEvent,
    ModelStreamEvent,
    TextDelta,
    Usage,
};
use strands::{Role, StopReason};

fn events() -> Vec<ModelStreamEvent> {
    vec![
        ModelMessageStartEvent::new(Role::Assistant).into(),
        ModelContentBlockStartEvent::new().into(),
        ModelContentBlockDeltaEvent::new(
            TextDelta::new("Hello"),
        )
        .into(),
        ModelContentBlockStopEvent::new().into(),
        ModelMessageStopEvent::new(
            StopReason::EndTurn,
        )
        .into(),
        ModelMetadataEvent::new()
            .with_usage(
                Usage::new(234, 234, 468)
                    .with_cache_read_input_tokens(200),
            )
            .into(),
    ]
}
```
(( /tab "Rust" ))

### 4\. Use Your Custom Model Provider

Once implemented, you can use your custom model provider in your applications for regular agent invocation:

(( tab "Python" ))
```python
from strands import Agent
from your_org.models.custom_model import CustomModel

# Initialize your custom model provider
custom_model = CustomModel(
    api_key="your-api-key",
    model_id="your-model-id",
    params={
        "max_tokens": 2000,
        "temperature": 0.7,
    },
)

# Create a Strands agent using your model
agent = Agent(model=custom_model)

# Use the agent as usual
response = agent("Hello, how are you today?")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
async function usageExample() {
  // Initialize your custom model provider
  const customModel = new YourCustomModel({
    maxTokens: 2000,
    temperature: 0.7,
  })

  // Create a Strands agent using your model
  const agent = new Agent({ model: customModel })

  // Use the agent as usual
  const response = await agent.invoke('Hello, how are you today?')
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::sync::RwLock;

use strands::models::streaming::{
    ModelMessageStartEvent,
    ModelMessageStopEvent,
    ModelStreamEvent,
};
use strands::models::{
    BaseModelConfig,
    BoxStream,
    Model,
    ModelRequest,
};
use strands::{Role, StopReason};

struct CustomModel {
    config: RwLock<BaseModelConfig>,
}

#[strands::async_trait]
impl Model for CustomModel {
    fn stream(
        &self,
        _request: ModelRequest,
    ) -> BoxStream<'static, strands::Result<ModelStreamEvent>> {
        let events: Vec<ModelStreamEvent> = vec![
            ModelMessageStartEvent::new(Role::Assistant).into(),
            ModelMessageStopEvent::new(
                StopReason::EndTurn,
            )
            .into(),
        ];
        Box::pin(futures::stream::iter(
            events.into_iter().map(Ok),
        ))
    }

    fn get_config(&self) -> BaseModelConfig {
        self.config.read().unwrap().clone()
    }

    fn update_config(
        &self,
        config: BaseModelConfig,
    ) -> strands::Result<()> {
        self.config.write().unwrap().merge(config);
        Ok(())
    }
}

use strands::Agent;

fn agent() -> strands::Result<Agent> {
    let model = CustomModel {
        config: RwLock::new(
            BaseModelConfig::builder()
                .model_id("your-model-id")
                .max_tokens(2000)
                .temperature(0.7)
                .build(),
        ),
    };
    Agent::builder()
        .model(model)
        .build()
}
```
(( /tab "Rust" ))

## Key Implementation Considerations

### Message Formatting

Strands Agents uses a structured message format with `role` and `content` fields; your model API likely expects a different shape. Convert Strands Agents’ `Messages`, `ToolSpec`, and `SystemPrompt` types to your API’s format on the way in, and convert the API’s streaming response back into `StreamEvent`s on the way out. Both conversions belong in `stream()`.

### Tool Support

If your model API supports tool calling, format the tool specifications in `stream()`, emit the tool-use stream events during response processing, and format tool calls and results in your message conversion.

### Error Handling

Map your API’s failures onto the SDK’s exceptions so the agent loop can react. Handle context window overflows (raise `ContextWindowOverflowException`), connection errors, authentication failures, rate limits, and malformed responses.

### Model Info

To tell the agent what your service supports, report it through `model_info``modelInfo``model_info`. The base `Model` class fills in what the SDK already knows about your configured model, such as its context window, by looking up the model ID in [`shared/model-info.json`](https://github.com/strands-agents/harness-sdk/blob/main/shared/model-info.json). Python reads the ID from `get_config()["model_id"]`; TypeScript reads the `modelId` getter. Store your default model ID in the config so an unconfigured provider still gets those facts.

Override `model_info``modelInfo``model_info` for what your service does differently. Put your facts over the base result and the user’s `model_info``modelInfo``model_info` config over yours, so their override still wins. Most providers need at least this one: turn off `server_side_summary``serverSideSummary``server_side_summary` unless your service summarizes server-side and you override `summarize``summarize``summarize` to use it. Every built-in provider except Anthropic turns it off.

(( tab "Python" ))
```python
from strands.models import ModelCapabilities, ModelInfo


class CustomModel(Model):
    @property
    @override
    def model_info(self) -> ModelInfo:
        return ModelInfo.merge(
            super().model_info,
            ModelInfo(capabilities=ModelCapabilities(server_side_summary=False)),
            self.get_config().get("model_info"),
        )
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { ModelInfo } from '@strands-agents/sdk'

override get modelInfo(): ModelInfo {
  return ModelInfo.merge(
    super.modelInfo,
    { capabilities: { serverSideSummary: false } },
    this.getConfig().modelInfo
  )
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::sync::RwLock;

use strands::models::streaming::ModelStreamEvent;
use strands::models::{
    BaseModelConfig,
    BoxStream,
    Model,
    ModelRequest,
};

struct CustomModel {
    config: RwLock<BaseModelConfig>,
}

#[strands::async_trait]
impl Model for CustomModel {
    fn stream(
        &self,
        _request: ModelRequest,
    ) -> BoxStream<'static, strands::Result<ModelStreamEvent>> {
        Box::pin(futures::stream::empty())
    }

    fn get_config(&self) -> BaseModelConfig {
        self.config.read().unwrap().clone()
    }

    fn update_config(
        &self,
        config: BaseModelConfig,
    ) -> strands::Result<()> {
        self.config.write().unwrap().merge(config);
        Ok(())
    }

    fn model_info(&self) -> strands::models::ModelInfo {
        use strands::models::{
            ModelCapabilities,
            ModelInfo,
            base_model_info,
        };

        let config = self.get_config();
        let base = base_model_info(&config);
        let facts = ModelInfo {
            capabilities: ModelCapabilities {
                server_side_summary: Some(false),
                ..ModelCapabilities::default()
            },
            ..ModelInfo::default()
        };
        ModelInfo::merge([
            Some(&base),
            Some(&facts),
            config.model_info.as_ref(),
        ])
    }
}
```
(( /tab "Rust" ))

Report `stateful``stateful``stateful` as `true` only if your service keeps conversation state: the agent then sends only the latest message and rejects a conversation or context manager. Don’t read `self.stateful``this.stateful``self.stateful()` inside the override, because it reads `model_info``modelInfo``model_info`. Limits you report win over the user’s `context_window_limit``contextWindowLimit``context_window_limit`. If they don’t depend on your service, contribute the model to [`shared/model-info.json`](https://github.com/strands-agents/harness-sdk/blob/main/shared/model-info.json) so every provider and the user’s setting can use them; until that ships, reporting them in the override works.

## Related pages

- [Run tools in the background](/docs/user-guide/sdk/tools/background-tasks/index.md) (1 shared tag)
- [Tools](/docs/user-guide/sdk/bidi/tools/index.md) (1 shared tag)
- [Middleware](/docs/user-guide/sdk/agents/middleware/index.md) (1 shared tag)
- [Tool Executors](/docs/user-guide/sdk/tools/executors/index.md) (1 shared tag)
- [Approve before your agent acts](/docs/user-guide/sdk/agents/approve-before-acting/index.md) (1 shared tag)
- [Human in the loop](/docs/user-guide/sdk/agents/interventions/human-in-the-loop/index.md) (1 shared tag)
- [Available Sandboxes](/docs/user-guide/sdk/sandbox/available-sandboxes/index.md) (1 shared tag)
- [Building a Custom Sandbox](/docs/user-guide/sdk/sandbox/custom-sandbox/index.md) (1 shared tag)
- [Sandbox](/docs/user-guide/sdk/sandbox/index.md) (1 shared tag)
- [Agents as tools](/docs/user-guide/sdk/multi-agent/agents-as-tools/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/models/model.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/model.py)
- [harness-sdk/strands-py/src/strands/models/_model_info.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/_model_info.py)

### TypeScript

- [harness-sdk/strands-ts/src/models/model.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts)
- [harness-sdk/strands-ts/src/models/model-info.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model-info.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/models/model.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/models/model.rs)
- [harness-sdk/strands-rs/strands/src/models/model_info.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/models/model_info.rs)
