Amazon SageMaker model provider.

## UsageMetadata

```python
@dataclass
class UsageMetadata()
```

Defined in: [src/strands/models/sagemaker.py:37](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L37)

Usage metadata for the model.

**Attributes**:

-   `total_tokens` - Total number of tokens used in the request
-   `completion_tokens` - Number of tokens used in the completion
-   `prompt_tokens` - Number of tokens used in the prompt
-   `prompt_tokens_details` - Additional information about the prompt tokens (optional)

#### from\_usage

```python
@classmethod
def from_usage(cls, usage: dict[str, Any]) -> "UsageMetadata"
```

Defined in: [src/strands/models/sagemaker.py:53](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L53)

Build usage metadata from an OpenAI-compatible usage object.

**Arguments**:

-   `usage` - The usage object as the endpoint sent it.

**Returns**:

Usage metadata carrying the fields this class declares.

## FunctionCall

```python
@dataclass
class FunctionCall()
```

Defined in: [src/strands/models/sagemaker.py:68](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L68)

Function call for the model.

**Attributes**:

-   `name` - Name of the function to call
-   `arguments` - Arguments to pass to the function

#### \_\_init\_\_

```python
def __init__(**kwargs: dict[str, str])
```

Defined in: [src/strands/models/sagemaker.py:79](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L79)

Initialize function call.

**Arguments**:

-   `**kwargs` - Keyword arguments for the function call.

## ToolCall

```python
@dataclass
class ToolCall()
```

Defined in: [src/strands/models/sagemaker.py:90](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L90)

Tool call for the model object.

**Attributes**:

-   `id` - Tool call ID
-   `type` - Tool call type
-   `function` - Tool call function

#### \_\_init\_\_

```python
def __init__(**kwargs: dict)
```

Defined in: [src/strands/models/sagemaker.py:103](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L103)

Initialize tool call object.

**Arguments**:

-   `**kwargs` - Keyword arguments for the tool call.

## SageMakerAIModel

```python
class SageMakerAIModel(OpenAIModel)
```

Defined in: [src/strands/models/sagemaker.py:213](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L213)

Amazon SageMaker model provider implementation.

#### client

type: ignore\[assignment\]

## SageMakerAIPayloadSchema

```python
class SageMakerAIPayloadSchema(TypedDict)
```

Defined in: [src/strands/models/sagemaker.py:218](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L218)

Payload schema for the Amazon SageMaker AI model.

**Attributes**:

-   `max_tokens` - Maximum number of tokens to generate in the completion
-   `stream` - Whether to stream the response
-   `temperature` - Sampling temperature to use for the model (optional)
-   `top_p` - Nucleus sampling parameter (optional)
-   `top_k` - Top-k sampling parameter (optional)
-   `stop` - List of stop sequences to use for the model (optional)
-   `tool_results_as_user_messages` - Send tool results as user messages, for endpoints that reject the tool role (optional). Each result becomes its own user message, so parallel tool calls produce consecutive user messages.
-   `additional_args` - Additional request parameters, as supported by [https://bit.ly/djl-lmi-request-schema](https://bit.ly/djl-lmi-request-schema)

## SageMakerAIEndpointConfig

```python
class SageMakerAIEndpointConfig(BaseModelConfig)
```

Defined in: [src/strands/models/sagemaker.py:243](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L243)

Configuration options for SageMaker models.

**Attributes**:

-   `endpoint_name` - The name of the SageMaker endpoint to invoke
    
-   `inference_component_name` - The name of the inference component to use
    
-   `cache_config` - Prompt caching settings. SageMaker honors no cache fields, so any set field is ignored.
    
-   `additional_args` - Other request parameters, as supported by [https://bit.ly/sagemaker-invoke-endpoint-params](https://bit.ly/sagemaker-invoke-endpoint-params)
    

#### \_\_init\_\_

```python
def __init__(endpoint_config: SageMakerAIEndpointConfig,
             payload_config: SageMakerAIPayloadSchema,
             boto_session: boto3.Session | None = None,
             boto_client_config: BotocoreConfig | None = None)
```

Defined in: [src/strands/models/sagemaker.py:262](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L262)

Initialize provider instance.

**Arguments**:

-   `endpoint_config` - Endpoint configuration for SageMaker.
-   `payload_config` - Payload configuration for the model.
-   `boto_session` - Boto Session to use when calling the SageMaker Runtime.
-   `boto_client_config` - Configuration to use when creating the SageMaker-Runtime Boto Client.

#### update\_config

```python
@override
def update_config(**endpoint_config: Unpack[SageMakerAIEndpointConfig]
                  ) -> None
```

Defined in: [src/strands/models/sagemaker.py:307](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L307)

Update the Amazon SageMaker model configuration with the provided arguments.

**Arguments**:

-   `**endpoint_config` - Configuration overrides.

#### get\_config

```python
@override
def get_config() -> "SageMakerAIModel.SageMakerAIEndpointConfig"
```

Defined in: [src/strands/models/sagemaker.py:317](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L317)

Get the Amazon SageMaker model configuration.

**Returns**:

The Amazon SageMaker model configuration.

#### format\_request

```python
@override
def format_request(messages: Messages,
                   tool_specs: list[ToolSpec] | None = None,
                   system_prompt: str | None = None,
                   tool_choice: ToolChoice | None = None,
                   **kwargs: Any) -> dict[str, Any]
```

Defined in: [src/strands/models/sagemaker.py:326](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L326)

Format an Amazon SageMaker chat streaming request.

**Arguments**:

-   `messages` - List of message objects to be processed by the model.
-   `tool_specs` - List of tool specifications to make available to the model.
-   `system_prompt` - System prompt to provide context to the model.
-   `tool_choice` - Selection strategy for tool invocation. **Note: This parameter is accepted for interface consistency but is currently ignored for this model provider.**
-   `**kwargs` - Additional keyword arguments for future extensibility.

**Returns**:

An Amazon SageMaker chat streaming request.

#### stream

```python
@override
async def stream(messages: Messages,
                 tool_specs: list[ToolSpec] | None = None,
                 system_prompt: str | None = None,
                 *,
                 tool_choice: ToolChoice | None = None,
                 **kwargs: Any) -> AsyncGenerator[StreamEvent, None]
```

Defined in: [src/strands/models/sagemaker.py:457](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L457)

Stream conversation with the SageMaker model.

**Arguments**:

-   `messages` - List of message objects to be processed by the model.
-   `tool_specs` - List of tool specifications to make available to the model.
-   `system_prompt` - System prompt to provide context to the model.
-   `tool_choice` - Selection strategy for tool invocation. **Note: This parameter is accepted for interface consistency but is currently ignored for this model provider.**
-   `**kwargs` - Additional keyword arguments for future extensibility.

**Yields**:

Formatted message chunks from the model.

**Raises**:

-   `ModelThrottledException` - If the model container responds with HTTP 429.

#### format\_request\_tool\_message

```python
@override
@classmethod
def format_request_tool_message(cls, tool_result: ToolResult,
                                **kwargs: Any) -> dict[str, Any]
```

Defined in: [src/strands/models/sagemaker.py:672](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L672)

Format a SageMaker compatible tool message.

**Arguments**:

-   `tool_result` - Tool result collected from a tool execution.
-   `**kwargs` - Additional keyword arguments for future extensibility.

**Returns**:

SageMaker compatible tool message with content as a string.

#### format\_request\_message\_content

```python
@override
@classmethod
def format_request_message_content(cls, content: ContentBlock,
                                   **kwargs: Any) -> dict[str, Any]
```

Defined in: [src/strands/models/sagemaker.py:703](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L703)

Format a content block.

**Arguments**:

-   `content` - Message content.
-   `**kwargs` - Additional keyword arguments for future extensibility.

**Returns**:

Formatted content block.

**Raises**:

-   `TypeError` - If the content block type cannot be converted to a SageMaker-compatible format.

#### structured\_output

```python
@override
async def structured_output(
        output_model: type[T],
        prompt: Messages,
        system_prompt: str | None = None,
        **kwargs: Any) -> AsyncGenerator[dict[str, T | Any], None]
```

Defined in: [src/strands/models/sagemaker.py:740](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/sagemaker.py#L740)

Get structured output from the model.

**Arguments**:

-   `output_model` - The output model to use for the agent.
-   `prompt` - The prompt messages to use for the agent.
-   `system_prompt` - System prompt to provide context to the model.
-   `**kwargs` - Additional keyword arguments for future extensibility.

**Yields**:

Model events with the last being the structured output.

**Raises**:

-   `ModelThrottledException` - If the model container responds with HTTP 429.