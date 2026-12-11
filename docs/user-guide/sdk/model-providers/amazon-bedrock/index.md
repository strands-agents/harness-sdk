Amazon Bedrock gives an agent access to foundation models from several providers through one AWS API. Strands connects to Bedrock through `BedrockModel`, which is the default model provider when you create an `Agent` without specifying one.

This page covers running an agent on Bedrock: configuring AWS credentials, selecting a model, and setting the options `BedrockModel` exposes. `BedrockModel` supports:

-   Text generation
-   Multimodal input (images, documents, and more)
-   Tool calling
-   Guardrails
-   Prompt caching for system prompts, tools, and messages

## Getting Started

### Prerequisites

1.  **AWS Account**: You need an AWS account with access to Amazon Bedrock
2.  **AWS Credentials**: Configure AWS credentials with appropriate permissions

#### Required IAM Permissions

To use Amazon Bedrock with Strands, your IAM user or role needs the following permissions:

-   `bedrock:InvokeModelWithResponseStream` (for streaming mode)
-   `bedrock:InvokeModel` (for non-streaming mode)

Here’s a sample IAM policy that grants the necessary permissions:

```json
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Action": [
                "bedrock:InvokeModelWithResponseStream",
                "bedrock:InvokeModel"
            ],
            "Resource": "*"
        }
    ]
}
```

For production, scope the `Resource` down to specific model ARNs.

#### Setting Up AWS Credentials

(( tab "Python" ))
Strands uses [boto3](https://boto3.amazonaws.com/v1/documentation/api/latest/index.html) (the AWS SDK for Python) to make calls to Amazon Bedrock. Boto3 has its own credential resolution system that determines which credentials to use when making requests to AWS.

For development environments, configure credentials using one of these methods:

**Option 1: AWS CLI**

```bash
aws configure
```

**Option 2: Environment Variables**

```bash
export AWS_ACCESS_KEY_ID=your_access_key
export AWS_SECRET_ACCESS_KEY=your_secret_key
export AWS_SESSION_TOKEN=your_session_token  # If using temporary credentials
export AWS_REGION="us-west-2"  # Used if a custom Boto3 Session is not provided
```

Region Resolution Priority

Due to boto3’s behavior, the region resolution follows this priority order:

1.  Region explicitly passed to `BedrockModel(region_name="...")`
2.  Region from boto3 session (AWS\_DEFAULT\_REGION or profile region from ~/.aws/config)
3.  AWS\_REGION environment variable
4.  Default region (us-west-2)

This means `AWS_REGION` has lower priority than regions set in AWS profiles. If you’re experiencing unexpected region behavior, check your AWS configuration files and consider using `AWS_DEFAULT_REGION` or explicitly passing `region_name` to the BedrockModel constructor.

For more details, see the [boto3 issue discussion](https://github.com/boto/boto3/issues/2574).

**Option 3: Custom Boto3 Session**

You can configure a custom [boto3 Session](https://boto3.amazonaws.com/v1/documentation/api/latest/reference/core/session.html) and pass it to the `BedrockModel`:

```python
import boto3
from strands.models import BedrockModel

# Create a custom boto3 session
session = boto3.Session(
    aws_access_key_id='your_access_key',
    aws_secret_access_key='your_secret_key',
    aws_session_token='your_session_token',  # If using temporary credentials
    region_name='us-west-2',
    profile_name='your-profile'  # Optional: Use a specific profile
)

# Create a Bedrock model with the custom session
bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5-5",
    boto_session=session
)
```

For complete details on credential configuration and resolution, see the [boto3 credentials documentation](https://boto3.amazonaws.com/v1/documentation/api/latest/guide/credentials.html#configuring-credentials).

**Option 4: aws login**

`aws login` provides browser-based authentication for temporary credentials. Requires AWS CLI version 2.32.0 or later.

```bash
aws login
```

To use `aws login` with enhanced performance, install botocore with CRT support:

```bash
pip install botocore[crt]
```

See the [Login for AWS local development using console credentials](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html) documentation for more details.
(( /tab "Python" ))

(( tab "TypeScript" ))
Strands uses the [AWS SDK for JavaScript v3](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/welcome.html) to call Amazon Bedrock. Its credential resolution system determines which credentials to use for AWS requests.

For development environments, configure credentials using one of these methods:

**Option 1: AWS CLI**

```bash
aws configure
```

**Option 2: Environment Variables**

```bash
export AWS_ACCESS_KEY_ID=your_access_key
export AWS_SECRET_ACCESS_KEY=your_secret_key
export AWS_SESSION_TOKEN=your_session_token  # If using temporary credentials
export AWS_REGION="us-west-2"
```

**Option 3: Custom Credentials**

```typescript
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'

// AWS credentials are configured through the clientConfig parameter
// See AWS SDK for JavaScript documentation for all credential options:
// https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html

const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  region: 'us-west-2',
  clientConfig: {
    credentials: {
      accessKeyId: 'your_access_key',
      secretAccessKey: 'your_secret_key',
      sessionToken: 'your_session_token', // If using temporary credentials
    },
  },
})
```

For complete details on credential configuration, see the [AWS SDK for JavaScript documentation](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html).
(( /tab "TypeScript" ))

(( tab "Rust" ))
```bash
cargo add strands
cargo add tokio --features macros,rt-multi-thread
```

The AWS SDK default credential chain determines which credentials to use. Configure a profile with `aws configure`, use environment variables, or use IAM credentials from the runtime environment. Set `AWS_REGION`, or select a region explicitly:

```rust
use strands::models::bedrock::BedrockModel;

fn main() {
    let model = BedrockModel::builder()
        .region("us-west-2")
        .build();
    let _ = model;
}
```

For custom credentials, pass a `SharedCredentialsProvider` or a preconfigured `SdkConfig` to the `BedrockModel` builder.
(( /tab "Rust" ))

## Basic Usage

(( tab "Python" ))
A basic `Agent` uses the [`BedrockModel`](/docs/api/python/strands.models.bedrock) provider with [Claude Sonnet 4.6](https://www.anthropic.com/claude/sonnet) by default:

```python
from strands import Agent

agent = Agent()

response = agent("Tell me about Amazon Bedrock.")
```

You can specify which Bedrock model to use by passing in the model ID string directly to the Agent constructor:

```python
from strands import Agent

# Create an agent with a specific model by passing the model ID string
agent = Agent(model="global.anthropic.claude-sonnet-5-5")

response = agent("Tell me about Amazon Bedrock.")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
A basic `Agent` uses the [`BedrockModel`](/docs/api/typescript/BedrockModel/index.md) provider with [Claude Sonnet 4.6](https://www.anthropic.com/claude/sonnet) by default:

```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent()

const response = await agent.invoke('Tell me about Amazon Bedrock.')
```

You can specify which Bedrock model to use by passing in the model ID string directly to the Agent constructor:

```typescript
import { Agent } from '@strands-agents/sdk'

// Create an agent using the model
const agent = new Agent({ model: 'global.anthropic.claude-sonnet-5-5' })

const response = await agent.invoke('Tell me about Amazon Bedrock.')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Create a [`BedrockModel`](/docs/api/rust/reference/strands/models/bedrock/struct.BedrockModel.html), then pass it to the agent:

```rust
use strands::models::bedrock::BedrockModel;
use strands::Agent;

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5-5")
        .build();
    let mut agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let response = agent.invoke("Tell me about Amazon Bedrock.").await?;
    println!("{}", response.last_message().text());
    Ok(())
}
```

`BedrockModel::default()` selects Claude Sonnet 4.6.
(( /tab "Rust" ))

> **Note:** See [Bedrock troubleshooting](/docs/user-guide/sdk/model-providers/amazon-bedrock/index.md#troubleshooting) if you encounter any issues.

### Custom Configuration

(( tab "Python" ))
For more control over model configuration, you can create an instance of the [`BedrockModel`](/docs/api/python/strands.models.bedrock) class:

```python
from strands import Agent
from strands.models import BedrockModel

# Create a Bedrock model instance
bedrock_model = BedrockModel(
    model_id="us.amazon.nova-premier-v1:0",
    temperature=0.3,
    top_p=0.8,
)

# Create an agent using the BedrockModel instance
agent = Agent(model=bedrock_model)

# Use the agent
response = agent("Tell me about Amazon Bedrock.")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
For more control over model configuration, you can create an instance of the [`BedrockModel`](/docs/api/typescript/BedrockModel/index.md) class:

```typescript
// Create a Bedrock model instance
const bedrockModel = new BedrockModel({
  modelId: 'us.amazon.nova-premier-v1:0',
  temperature: 0.3,
  topP: 0.8,
})

// Create an agent using the BedrockModel instance
const agent = new Agent({ model: bedrockModel })

// Use the agent
const response = await agent.invoke('Tell me about Amazon Bedrock.')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::bedrock::BedrockModel;
use strands::Agent;

fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("us.amazon.nova-premier-v1:0")
        .temperature(0.3)
        .top_p(0.8)
        .build();
    let agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

## Configuration Options

(( tab "Python" ))
The [`BedrockModel`](/docs/api/python/strands.models.bedrock) supports various configuration parameters. For a complete list of available options, see the [BedrockModel API reference](/docs/api/python/strands.models.bedrock).

Common configuration parameters include:

-   `model_id` - The Bedrock model identifier
-   `temperature` - Controls randomness (higher = more random)
-   `max_tokens` - Maximum number of tokens to generate; defaults to the model’s known output limit (`get_config()` shows the value); pass `None` to leave it unset. Bedrock reserves `input + max_tokens` against your tokens-per-minute quota when a request starts, so set it explicitly for high-concurrency workloads
-   `streaming` - Enable/disable streaming mode
-   `guardrail_id` - ID of the guardrail to apply
-   `cache_prompt` - Cache point type for the system prompt (deprecated, use `cache_config`)
-   `cache_config` - Configuration for prompt caching (e.g., `CacheConfig(strategy="auto")`)
-   `cache_tools` - Enable tool caching (deprecated, use `cache_config` with `CacheConfig(tools_ttl=...)`)
-   `strict_tools` - Enforce structured output on tool definitions. Bedrock’s strict mode restricts which JSON Schema features tool input schemas may use (for example, `oneOf` is unsupported), so a schema that uses an unsupported feature fails at request time. See the [Bedrock structured output documentation](https://docs.aws.amazon.com/bedrock/latest/userguide/structured-output.html)
-   `boto_session` - Custom boto3 session for AWS credentials
-   `api_key` - Amazon Bedrock API key for bearer token authentication; requests use the key instead of SigV4 signing
-   `additional_request_fields` - Additional model-specific parameters
(( /tab "Python" ))

(( tab "TypeScript" ))
The [`BedrockModel`](/docs/api/typescript/BedrockModelOptions/index.md) supports various configuration parameters. For a complete list of available options, see the [BedrockModelOptions API reference](/docs/api/typescript/BedrockModelOptions/index.md).

Common configuration parameters include:

-   `modelId` - The Bedrock model identifier
-   `temperature` - Controls randomness (higher = more random)
-   `maxTokens` - Maximum number of tokens to generate; defaults to the model’s known output limit (`getConfig()` shows the value). Bedrock reserves `input + maxTokens` against your tokens-per-minute quota when a request starts, so set it explicitly for high-concurrency workloads
-   `stream` - Enable/disable streaming mode
-   `cacheConfig` - Enable prompt caching with `{ strategy: 'auto' }`, or `{ messagesTTL: false }` to cache the tool definitions and system prompt only
-   `region` - AWS region to use
-   `apiKey` - Bedrock API key for bearer token authentication (alternative to SigV4 signing)
-   `clientConfig` - AWS SDK client configuration
-   `additionalArgs` - Additional model-specific parameters
(( /tab "TypeScript" ))

(( tab "Rust" ))
`BedrockModel::builder()` supports the shared model options plus Bedrock transport settings:

-   `model_id`, `temperature`, `top_p`, `max_tokens`, and `stop_sequences`
-   `stream`, `cache_config`, `guardrail_config`, and `strict_tools`
-   `additional_request_fields` and `additional_args`
-   `region`, `endpoint_url`, `request_timeout`, and `api_key`
-   `credentials_provider` or a preconfigured `sdk_config`

`AWS_BEARER_TOKEN_BEDROCK` also enables Bedrock API key authentication.
(( /tab "Rust" ))

### Example with Configuration

(( tab "Python" ))
```python
from strands import Agent
from strands.models import BedrockModel
from botocore.config import Config as BotocoreConfig

# Create a boto client config with custom settings
boto_config = BotocoreConfig(
    retries={"max_attempts": 3, "mode": "standard"},
    connect_timeout=5,
    read_timeout=60
)

# Create a configured Bedrock model
bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5-5",
    region_name="us-east-1",  # Specify a different region than the default
    max_tokens=4096,
    stop_sequences=["###", "END"],
    boto_client_config=boto_config,
)

# Create an agent with the configured model
agent = Agent(model=bedrock_model)

# Use the agent
response = agent("Write a short story about an AI assistant.")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
// Create a configured Bedrock model
const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  region: 'us-east-1', // Specify a different region than the default
  maxTokens: 4096,
  stopSequences: ['###', 'END'],
  clientConfig: {
    retryMode: 'standard',
    maxAttempts: 3,
  },
})

// Create an agent with the configured model
const agent = new Agent({ model: bedrockModel })

// Use the agent
const response = await agent.invoke('Write a short story about an AI assistant.')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::time::Duration;

use strands::models::bedrock::BedrockModel;

fn main() {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5-5")
        .region("us-east-1")
        .max_tokens(4096)
        .stop_sequences(vec!["###".into(), "END".into()])
        .request_timeout(Duration::from_secs(300))
        .build();
    let _ = model;
}
```
(( /tab "Rust" ))

#### Request timeout

(( tab "Python" ))
The default read timeout is 120 seconds. Override `read_timeout` or `connect_timeout` in the `BotocoreConfig` passed as `boto_client_config`, as shown in the configuration example above.
(( /tab "Python" ))

(( tab "TypeScript" ))
The provider applies a default `requestTimeout` of 120000 ms (120 seconds) when constructing the Bedrock Runtime client. The underlying AWS SDK defaults to `0` (disabled), which lets a stuck connection hang. The timeout counts stream inactivity, so a long-thinking model or a large tool-call payload that keeps the stream quiet past the limit fails with `Stream timed out because of no activity`. Raise it with the `requestTimeout` option:

```typescript
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'

const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  requestTimeout: 600_000, // 10 minutes
})
```

The same value can also be set through `clientConfig.requestHandler` alongside other handler options; when both are given, the top-level `requestTimeout` wins:

```typescript
const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  clientConfig: {
    requestHandler: { requestTimeout: 600_000, connectionTimeout: 5_000 },
  },
})
```

Passing a fully constructed handler instance instead of an options bag bypasses both. The handler’s own timeouts apply unchanged, and a `requestTimeout` option is ignored with a warning.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The default per-attempt and stream-inactivity timeout is 120 seconds. Override it with `request_timeout` on `BedrockModel::builder()`, as shown in the configuration example above.
(( /tab "Rust" ))

## Advanced Features

### Streaming vs Non-Streaming Mode

Set the streaming configuration to false to get each model response in one piece instead of as a stream. Some older Bedrock models also need it for tool use, which they only support without streaming. Both modes give your agent the same event structure and behavior, since Strands converts non-streaming responses to the streaming format internally.

(( tab "Python" ))
```python
# Streaming model (default)
streaming_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5-5",
    streaming=True,  # This is the default
)

# Non-streaming model
non_streaming_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5-5",
    streaming=False,  # Disable streaming
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
// Streaming model (default)
const streamingModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  stream: true, // This is the default
})

// Non-streaming model
const nonStreamingModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  stream: false, // Disable streaming
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::bedrock::BedrockModel;

fn main() {
    let streaming = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5-5")
        .stream(true)
        .build();
    let non_streaming = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5-5")
        .stream(false)
        .build();
    let _ = (streaming, non_streaming);
}
```
(( /tab "Rust" ))

See the Amazon Bedrock documentation for [Supported models and model features](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference-supported-models-features.html) to learn about the streaming support for different models.

### Multimodal Support

Some Bedrock models accept multimodal input such as documents, images, and audio. Pass the content blocks directly to the agent:

(( tab "Python" ))
```python
from strands import Agent
from strands.models import BedrockModel

# Create a Bedrock model that supports multimodal inputs
bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5-5"
)
agent = Agent(model=bedrock_model)

# Send the multimodal message to the agent
response = agent(
    [
        {
            "document": {
                "format": "txt",
                "name": "example",
                "source": {
                    "bytes": b"Once upon a time..."
                }
            }
        },
        {
            "text": "Tell me about the document."
        }
    ]
)
```

For the full list of input types, see the [API reference](/docs/api/python/strands.types.content).
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
})

const agent = new Agent({ model: bedrockModel })

const documentBytes = Buffer.from('Once upon a time...')

// Send multimodal content directly to invoke
const response = await agent.invoke([
  new DocumentBlock({
    format: 'txt',
    name: 'example',
    source: { bytes: documentBytes },
  }),
  'Tell me about the document.',
])
```

To attach a JSON or XML file, use a `DocumentBlock` with `format: 'json'` or `format: 'xml'` and pass the file contents as text or UTF-8 bytes. `BedrockModel` sends these documents as `txt` in messages and tool results. Choose a model that accepts `txt` documents.

For the full list of input types, see the [`ContentBlock` API reference](/docs/api/typescript/ContentBlock/index.md).
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use typed content blocks for documents, images, audio, and video:

```rust
use strands::models::bedrock::BedrockModel;
use strands::{
    Agent,
    ContentBlock,
    DocumentBlock,
    DocumentFormat,
    DocumentSource,
};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5-5")
        .build();
    let mut agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let document = DocumentBlock::new(
        "example",
        DocumentFormat::Txt,
        DocumentSource::Text("Once upon a time...".into()),
    );
    let prompt = vec![
        ContentBlock::from(document),
        ContentBlock::text("Tell me about the document."),
    ];
    let response = agent.invoke(prompt).await?;
    println!("{}", response.last_message().text());
    Ok(())
}
```

For the full list of input types, see [`ContentBlock`](/docs/api/rust/reference/strands/types/enum.ContentBlock.html).
(( /tab "Rust" ))

#### S3 Location Support

As an alternative to providing media content as bytes, Amazon Bedrock supports referencing documents, images, videos, and audio stored in Amazon S3 directly. This is useful when working with large files or when your content is already stored in S3.

IAM Permissions Required

To use S3 locations, the IAM role or user making the Bedrock API call must have `s3:GetObject` permission on the S3 bucket and objects being referenced.

(( tab "Python" ))
```python
from strands import Agent
from strands.models import BedrockModel

agent = Agent(model=BedrockModel())

response = agent(
    [
        {
            "document": {
                "format": "pdf",
                "name": "report.pdf",
                "source": {
                    "location": {
                        "type": "s3",
                        "uri": "s3://my-bucket/documents/report.pdf",
                        "bucketOwner": "123456789012"  # Optional: for cross-account access
                    }
                }
            }
        },
        {
            "text": "Summarize this document."
        }
    ]
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const agent = new Agent({ model: new BedrockModel() })

const response = await agent.invoke([
  new DocumentBlock({
    format: 'pdf',
    name: 'report.pdf',
    source: {
      location: {
        type: 's3',
        uri: 's3://my-bucket/documents/report.pdf',
        bucketOwner: '123456789012', // Optional: for cross-account access
      },
    },
  }),
  'Summarize this document.',
])
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::bedrock::BedrockModel;
use strands::{
    Agent,
    ContentBlock,
    DocumentBlock,
    DocumentFormat,
    DocumentSource,
    S3Location,
};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let document = DocumentBlock::new(
        "report",
        DocumentFormat::Pdf,
        DocumentSource::Location(
            S3Location::new("s3://my-bucket/documents/report.pdf")
                .with_bucket_owner("123456789012"),
        ),
    );
    let model = BedrockModel::default();
    let mut agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let response = agent
        .invoke(vec![
            ContentBlock::from(document),
            ContentBlock::text("Summarize this document."),
        ])
        .await?;
    println!("{}", response.last_message().text());
    Ok(())
}
```
(( /tab "Rust" ))

Supported Media Types

The same `location` pattern also works for images, videos, and audio.

### Guardrails

(( tab "Python" ))
Configure a [guardrail](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html) on your [`BedrockModel`](/docs/api/python/strands.models.bedrock) to keep model output within your policies:

```python
from strands import Agent
from strands.models import BedrockModel

# Using guardrails with BedrockModel
bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5-5",
    guardrail_id="your-guardrail-id",
    guardrail_version="DRAFT",
    guardrail_trace="enabled",  # Options: "enabled", "disabled", "enabled_full"
    guardrail_stream_processing_mode="sync",  # Options: "sync", "async"
    guardrail_redact_input=True,  # Default: True
    guardrail_redact_input_message="Blocked Input!", # Default: [User input redacted.]
    guardrail_redact_output=False,  # Default: False
    guardrail_redact_output_message="Blocked Output!", # Default: [Assistant output redacted.]
    guardrail_latest_message=True,  # Only evaluate the latest user message (default: False)
)

guardrail_agent = Agent(model=bedrock_model)

response = guardrail_agent("Can you tell me about the Strands Harness SDK?")
```

When a guardrail is triggered:

-   Input redaction (enabled by default): If a guardrail policy is triggered, the input is redacted
-   Output redaction (disabled by default): If a guardrail policy is triggered, the output is redacted
-   Custom redaction messages can be specified for both input and output redactions

Latest Message Evaluation

When `guardrail_latest_message=True`, only the most recent user message is sent to guardrails for evaluation instead of the entire conversation. This can improve performance and reduce costs in multi-turn conversations where earlier messages have already been validated.
(( /tab "Python" ))

(( tab "TypeScript" ))
Configure a [guardrail](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html) on your [`BedrockModel`](/docs/api/typescript/BedrockModel/index.md) to keep model output within your policies:

```typescript
// Using guardrails with BedrockModel
const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  guardrailConfig: {
    guardrailIdentifier: 'your-guardrail-id',
    guardrailVersion: 'DRAFT',
    trace: 'enabled', // Options: 'enabled', 'disabled', 'enabled_full'
    streamProcessingMode: 'sync', // Options: 'sync', 'async'
    redaction: {
      input: true, // Default: true
      inputMessage: '[User input redacted.]', // Custom redaction message
      output: false, // Default: false
      outputMessage: '[Assistant output redacted.]', // Custom redaction message
    },
    guardLatestUserMessage: true, // Only evaluate the latest user message (default: false)
  },
})

const guardrailAgent = new Agent({ model: bedrockModel })

const response = await guardrailAgent.invoke(
  'Can you tell me about the Strands Harness SDK?'
)
```

When a guardrail is triggered:

-   Input redaction (enabled by default): If a guardrail policy is triggered, the input is redacted
-   Output redaction (disabled by default): If a guardrail policy is triggered, the output is redacted
-   Custom redaction messages can be specified for both input and output redactions

Latest Message Evaluation

When `guardLatestUserMessage: true`, only the most recent user message is sent to guardrails for evaluation instead of the entire conversation. This can improve performance and reduce costs in multi-turn conversations where earlier messages have already been validated.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Configure the guardrail and its redaction behavior as one value:

```rust
use strands::models::bedrock::{
    BedrockGuardrailConfig,
    BedrockGuardrailRedactionConfig,
    BedrockGuardrailStreamProcessingMode,
    BedrockGuardrailTrace,
    BedrockModel,
};

fn main() {
    let guardrail = BedrockGuardrailConfig {
        guardrail_identifier: "your-guardrail-id".into(),
        guardrail_version: "DRAFT".into(),
        trace: Some(BedrockGuardrailTrace::EnabledFull),
        stream_processing_mode: Some(
            BedrockGuardrailStreamProcessingMode::Sync,
        ),
        redaction: Some(BedrockGuardrailRedactionConfig {
            input: Some(true),
            input_message: Some("Blocked input".into()),
            output: Some(false),
            output_message: None,
        }),
        guard_latest_user_message: Some(true),
    };
    let model = BedrockModel::builder()
        .guardrail_config(guardrail)
        .build();
    let _ = model;
}
```

Set `guard_latest_user_message` to evaluate only the latest user message.
(( /tab "Rust" ))

### Caching

Strands caches system prompts, tools, and messages on Bedrock to reduce token usage and latency. See [Bedrock prompt caching](/docs/user-guide/sdk/model-providers/amazon-bedrock-prompt-caching/index.md) for automatic and manual cache point placement, per-model token minimums, and cache metrics.

### Updating Configuration at Runtime

You can update the model configuration during runtime:

(( tab "Python" ))
```python
# Create the model with initial configuration
bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-haiku-5-5",
    max_tokens=4096,
)

# Update configuration later
bedrock_model.update_config(
    max_tokens=8192,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
// Create the model with initial configuration
const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-haiku-5-5',
  maxTokens: 4096,
})

// Update configuration later
bedrockModel.updateConfig({
  maxTokens: 8192,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::bedrock::{
    BedrockModel,
    BedrockModelConfig,
};

fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-haiku-5-5")
        .max_tokens(4096)
        .build();
    model.update_config(BedrockModelConfig {
        max_tokens: Some(8192),
        ..BedrockModelConfig::default()
    })?;
    Ok(())
}
```
(( /tab "Rust" ))

This is especially useful for tools that need to update the model’s configuration:

(( tab "Python" ))
```python
@tool
def update_model_id(model_id: str, agent: Agent) -> str:
    """
    Update the model id of the agent

    Args:
      model_id: Bedrock model id to use.
    """
    print(f"Updating model_id to {model_id}")
    agent.model.update_config(model_id=model_id)
    return f"Model updated to {model_id}"


@tool
def update_max_tokens(max_tokens: int, agent: Agent) -> str:
    """
    Update the maximum number of tokens the agent's model can generate

    Args:
      max_tokens: Maximum number of tokens for the model to generate.
    """
    print(f"Updating max_tokens to {max_tokens}")
    agent.model.update_config(max_tokens=max_tokens)
    return f"max_tokens updated to {max_tokens}"
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { tool } from '@strands-agents/sdk'
import { z } from 'zod'

// Define a tool that updates model configuration
const updateMaxTokens = tool({
  name: 'update_max_tokens',
  description: "Update the maximum number of tokens the agent's model can generate",
  inputSchema: z.object({
    maxTokens: z
      .number()
      .int()
      .describe('Maximum number of tokens for the model to generate'),
  }),
  callback: async ({ maxTokens }, context) => {
    if (context.agent?.model && 'updateConfig' in context.agent.model) {
      context.agent.model.updateConfig({ maxTokens })
      return `maxTokens updated to ${maxTokens}`
    }
    return 'Failed to update maxTokens'
  },
})

const agent = new Agent({
  model: new BedrockModel({ modelId: 'global.anthropic.claude-sonnet-5-5' }),
  tools: [updateMaxTokens],
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
`BedrockModel` clones share configuration. Capture a clone in a custom tool and call `update_config` with a `BedrockModelConfig`, as in the preceding example.
(( /tab "Rust" ))

### Reasoning support

Many models on Amazon Bedrock can reason through a problem before they answer. You turn reasoning on and set its depth through `additional_request_fields``additionalRequestFields``additional_request_fields`, which `BedrockModel` passes to the Converse API as `additionalModelRequestFields`. Each model family names these fields differently:

| Model family | Reasoning fields | Reference |
| --- | --- | --- |
| Anthropic Claude | `thinking: {"type": "adaptive"}`, with depth set by `output_config.effort`. Claude Opus 4.5, Claude Sonnet 4.5, Claude Haiku 4.5, and older models take `thinking: {"type": "enabled", "budget_tokens": N}` instead | [Adaptive thinking](https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html), [extended thinking](https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-extended-thinking.html) |
| OpenAI GPT | OpenAI Chat Completions fields, such as `reasoning_effort: "high"` (or `"low"` or `"medium"`) on gpt-oss models | [OpenAI models](https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-openai.html) |
| Amazon Ergo | `reasoning: {"effort": "medium"}`, with `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`. The model always reasons, so `"none"` fails | [Amazon Ergo-1.0](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html) |

GPT models served only through the OpenAI-compatible endpoint, such as GPT-5.6, use the [OpenAI Responses provider](/docs/user-guide/sdk/model-providers/openai-responses/index.md) instead of `BedrockModel`. Set OpenAI’s `reasoning` parameter in its `params`; see [OpenAI models through the OpenAI-compatible APIs](#openai-models-through-the-openai-compatible-apis). For other models, look up the fields on the model’s page in [inference request parameters](https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters.html).

This example sets reasoning depth on Claude Opus 5.5:

(( tab "Python" ))
```python
from strands import Agent
from strands.models import BedrockModel

bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-opus-5-5",
    additional_request_fields={
        "thinking": {"type": "adaptive", "display": "summarized"},
        "output_config": {"effort": "high"},
    },
)

agent = Agent(model=bedrock_model)

response = agent(
    "Two trains start 450 km apart and head toward each other at 120 km/h and 80 km/h. "
    "A bird flies between them at 150 km/h until they meet. How far does the bird fly?"
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'

const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-opus-5-5',
  additionalRequestFields: {
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: { effort: 'high' },
  },
})

const agent = new Agent({ model: bedrockModel })

const response = await agent.invoke(
  'Two trains start 450 km apart and head toward each other at 120 km/h and 80 km/h. ' +
    'A bird flies between them at 150 km/h until they meet. How far does the bird fly?'
)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The request fields are JSON values:

```bash
cargo add serde_json
```

```rust
use serde_json::json;
use strands::models::bedrock::BedrockModel;
use strands::Agent;

fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-opus-5-5")
        .additional_request_fields(json!({
            "thinking": {
                "type": "adaptive",
                "display": "summarized"
            },
            "output_config": {"effort": "high"}
        }))
        .build();
    let agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

Claude Opus 5.5 always reasons, at `medium` effort unless you set another level, and returns reasoning blocks with empty text unless you ask for `display: "summarized"`.

#### Reading reasoning output

Whichever model reasons, its reasoning arrives in blocks separate from the response text.

(( tab "Python" ))
Callback handlers receive each reasoning delta with `reasoning=True` and `reasoningText`. The model response stores the reasoning in `reasoningContent` blocks.
(( /tab "Python" ))

(( tab "TypeScript" ))
A `ModelStreamUpdateEvent` carries each `reasoningContentDelta`, and a `ContentBlockEvent` carries the assembled `ReasoningBlock`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
`ContentBlockDelta::ReasoningContent` carries streamed reasoning, which is assembled as a `ReasoningBlock`.
(( /tab "Rust" ))

See [streaming events](/docs/user-guide/sdk/streaming/events/index.md) for the full event list.

Models can skip reasoning on simple requests, so don’t assume every response has a reasoning block. Read reasoning from these blocks rather than prompting the model to write it into its answer: newer Claude models, such as Claude Opus 5.5 and Claude Sonnet 5.5, may refuse requests that try to pull their reasoning into the response text.

### Structured Output

Amazon Bedrock models support structured output through their tool calling capabilities. Pass a schema to the agent, and Strands converts it to Bedrock’s tool specification format and validates the response.

(( tab "Python" ))
Define a Pydantic model and pass it to `agent.structured_output()`:

```python
from pydantic import BaseModel, Field
from strands import Agent
from strands.models import BedrockModel
from typing import List, Optional

class ProductAnalysis(BaseModel):
    """Analyze product information from text."""
    name: str = Field(description="Product name")
    category: str = Field(description="Product category")
    price: float = Field(description="Price in USD")
    features: List[str] = Field(description="Key product features")
    rating: Optional[float] = Field(description="Customer rating 1-5", ge=1, le=5)

bedrock_model = BedrockModel()

agent = Agent(model=bedrock_model)

result = agent.structured_output(
    ProductAnalysis,
    """
    Analyze this product: The UltraBook Pro is a premium laptop computer
    priced at $1,299. It features a 15-inch 4K display, 16GB RAM, 512GB SSD,
    and 12-hour battery life. Customer reviews average 4.5 stars.
    """
)

print(f"Product: {result.name}")
print(f"Category: {result.category}")
print(f"Price: ${result.price}")
print(f"Features: {result.features}")
print(f"Rating: {result.rating}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Define a Zod schema and pass it as `structuredOutputSchema`. Validated output is on `result.structuredOutput`:

```typescript
import { Agent } from '@strands-agents/sdk'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import { z } from 'zod'

const ProductAnalysis = z.object({
  name: z.string().describe('Product name'),
  category: z.string().describe('Product category'),
  price: z.number().describe('Price in USD'),
  features: z.array(z.string()).describe('Key product features'),
  rating: z.number().min(1).max(5).optional().describe('Customer rating 1-5'),
})

const bedrockModel = new BedrockModel()
const agent = new Agent({
  model: bedrockModel,
  structuredOutputSchema: ProductAnalysis,
})

const result = await agent.invoke(
  `Analyze this product: The UltraBook Pro is a premium laptop computer
   priced at $1,299. It features a 15-inch 4K display, 16GB RAM, 512GB SSD,
   and 12-hour battery life. Customer reviews average 4.5 stars.`
)

const product = result.structuredOutput as z.infer<typeof ProductAnalysis>
console.log(`Product: ${product.name}`)
console.log(`Category: ${product.category}`)
console.log(`Price: $${product.price}`)
console.log(`Features: ${product.features.join(', ')}`)
console.log(`Rating: ${product.rating}`)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Add the schema derives, then set the schema on `InvokeOptions`:

```bash
cargo add schemars
cargo add serde --features derive
```

```rust
use schemars::JsonSchema;
use serde::Deserialize;
use strands::models::bedrock::BedrockModel;
use strands::{Agent, InvokeOptions};

#[derive(Deserialize, JsonSchema)]
/// Product information extracted from text.
struct ProductAnalysis {
    /// Product name.
    name: String,
    /// Product category.
    category: String,
    /// Price in USD.
    price: f64,
    /// Key product features.
    features: Vec<String>,
    /// Customer rating from 1 through 5.
    #[schemars(range(min = 1.0, max = 5.0))]
    rating: Option<f64>,
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = BedrockModel::default();
    let mut agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let options = InvokeOptions::default()
        .structured_output_schema::<ProductAnalysis>();
    let result = agent
        .invoke_with(
            "Analyze the UltraBook Pro, a $1,299 premium laptop.",
            options,
        )
        .await?;
    let product = result.structured_output::<ProductAnalysis>()?;
    println!("{}: ${}", product.name, product.price);
    Ok(())
}
```
(( /tab "Rust" ))

For schema patterns, error handling, and per-invocation overrides, see [Structured Output](/docs/user-guide/sdk/agents/structured-output/index.md).

### Token Counting

Context management uses token counting to estimate input tokens before each model call.

(( tab "Python" ))
The Bedrock provider can use the native `count_tokens` API via the `CountTokens` action in the Converse API. This includes system prompts, messages, and tool specifications in the count.

Not all Bedrock models support the `CountTokens` API. When a model doesn’t support it or the caller doesn’t have the required IAM permissions, the provider caches this result and falls back to estimation with a character-based heuristic (characters ÷ 4 for text, characters ÷ 2 for JSON) for subsequent calls.

You can enable native token counting with:

```python
model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5-5",
    use_native_token_count=True,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
The Bedrock provider can use the native `CountTokensCommand` API. This includes system prompts, messages, and tool specifications in the count.

Not all Bedrock models support the `CountTokens` API. When a model doesn’t support it or the caller doesn’t have the required IAM permissions, the provider caches this result and falls back to estimation with a character-based heuristic (characters ÷ 4 for text, characters ÷ 2 for JSON) for subsequent calls.

You can enable native token counting with:

```typescript
const model = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  useNativeTokenCount: true,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Enable the native `CountTokens` action explicitly. When enabled, it falls back to the same heuristic if the API is unavailable:

```rust
use strands::models::bedrock::BedrockModel;

fn main() {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5-5")
        .use_native_token_count(true)
        .build();
    let _ = model;
}
```
(( /tab "Rust" ))

### Other Bedrock APIs

To use a model that Amazon Bedrock only serves on `bedrock-mantle`, or a vendor feature that the Converse API doesn’t expose (such as an Anthropic beta), call the model through its vendor’s API instead of `BedrockModel`. For everything else, stay on `BedrockModel`: its Converse API gives every model on `bedrock-runtime` the same request shape.

[`bedrock-mantle`](https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-mantle.html) isn’t a separate service or model catalog. It is Bedrock’s second endpoint family, and it serves Bedrock-hosted models through vendor APIs. The two families serve different, overlapping model sets: AWS lists which endpoint serves each model in [endpoint availability by model](https://docs.aws.amazon.com/bedrock/latest/userguide/models-endpoint-availability.html).

Configure the matching provider for the vendor API and Bedrock endpoint:

(( tab "Python" ))
Pass the vendor SDK’s Bedrock client to the matching Strands model provider. The vendor SDK signs requests with your AWS credentials, and the model provider runs the agent loop on top of it. This uses the vendor-maintained Bedrock clients instead of adding another Bedrock-specific wrapper.

| API | Endpoint | Model provider | Client |
| --- | --- | --- | --- |
| Anthropic Messages (InvokeModel) | `bedrock-runtime` | `AnthropicModel` | `anthropic.AsyncAnthropicBedrock` |
| Anthropic Messages | `bedrock-mantle` | `AnthropicModel` | `anthropic.AsyncAnthropicBedrockMantle` |
| OpenAI Responses | Both | `OpenAIResponsesModel` | `openai.AsyncOpenAI` |
| OpenAI Chat Completions | Both | `OpenAIModel` | `openai.AsyncOpenAI` |

The model provider does not close a client you pass in. Do not share one client across asyncio event loops.
(( /tab "Python" ))

(( tab "TypeScript" ))
Pass the vendor SDK’s Bedrock client to the matching Strands model provider. The vendor SDK signs requests with your AWS credentials, and the model provider runs the agent loop on top of it. This uses the vendor-maintained Bedrock clients instead of adding another Bedrock-specific wrapper.

| API | Endpoint | Model provider | Client |
| --- | --- | --- | --- |
| Anthropic Messages (InvokeModel) | `bedrock-runtime` | `AnthropicModel` | `AnthropicBedrock` |
| Anthropic Messages | `bedrock-mantle` | `AnthropicModel` | `AnthropicBedrockMantle` |
| OpenAI Responses | Both | `OpenAIModel` | `OpenAI` |
| OpenAI Chat Completions | Both | `OpenAIModel` with `api: 'chat'` | `OpenAI` |

The model provider does not close a client you pass in.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Pass a Bedrock route configuration to the matching Strands model provider. The provider signs requests with your AWS credentials and owns the client it builds.

| API | Endpoint | Model provider | Route configuration |
| --- | --- | --- | --- |
| Anthropic Messages (InvokeModel) | `bedrock-runtime` | `AnthropicModel` | `AnthropicBedrockConfig` |
| Anthropic Messages | `bedrock-mantle` | Not available | Not available |
| OpenAI Responses | `bedrock-mantle` | `OpenAIModel` | `BedrockMantleConfig` |
| OpenAI Chat Completions | `bedrock-mantle` | `OpenAIModel` with `OpenAIApi::Chat` | `BedrockMantleConfig` |
(( /tab "Rust" ))

#### Claude through the Anthropic Messages API

Route `AnthropicModel` through Bedrock using credentials from the standard AWS credential chain.

(( tab "Python" ))
```python
import anthropic
from strands import Agent
from strands.models.anthropic import AnthropicModel

model = AnthropicModel(
    model_id="global.anthropic.claude-sonnet-4-6",
    max_tokens=4096,
    client=anthropic.AsyncAnthropicBedrock(aws_region="us-west-2"),
)

agent = Agent(model=model)
response = agent("What is 2+2?")
print(response)
```

Requires `pip install 'strands-agents[anthropic]'`.

On `bedrock-runtime`, `anthropic` 2.x rejects `temperature` with `Extra inputs are not permitted` unless `params` includes `"extra_body": {"anthropic_version": "bedrock-2023-05-31"}`. A throttling error that arrives in the middle of an InvokeModel stream is not raised as `ModelThrottledException`, so use `BedrockModel` when the agent must retry those requests.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk'
import { Agent } from '@strands-agents/sdk'
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic'

const model = new AnthropicModel({
  modelId: 'global.anthropic.claude-sonnet-4-6',
  maxTokens: 4096,
  client: new AnthropicBedrock({ awsRegion: 'us-west-2' }),
})

const agent = new Agent({ model })
const response = await agent.invoke('What is 2+2?')
console.log(response)
```

Requires `npm install @anthropic-ai/sdk @anthropic-ai/bedrock-sdk`.

On `bedrock-runtime`, `@anthropic-ai/sdk` 1.x rejects `temperature` with `Extra inputs are not permitted` unless `params` includes `anthropic_version: 'bedrock-2023-05-31'`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use the built-in Bedrock transport for `AnthropicModel`:

```rust
use strands::models::anthropic::{
    AnthropicBedrockConfig,
    AnthropicModel,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let options = AnthropicModel::builder()
        .model_id("global.anthropic.claude-sonnet-4-6")
        .max_tokens(4096)
        .build_options();
    let route = AnthropicBedrockConfig::builder()
        .region("us-west-2")
        .build();
    let model = AnthropicModel::bedrock(options, route)?;
    let agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```

Enable the `anthropic` and `bedrock` Cargo features.
(( /tab "Rust" ))

To reach Claude on `bedrock-mantle` instead of InvokeModel on `bedrock-runtime`, swap in the `bedrock-mantle` client:

(( tab "Python" ))
```python
import anthropic
from strands import Agent
from strands.models.anthropic import AnthropicModel

model = AnthropicModel(
    model_id="anthropic.claude-haiku-4-5",
    max_tokens=4096,
    client=anthropic.AsyncAnthropicBedrockMantle(aws_region="us-west-2"),
)

agent = Agent(model=model)
response = agent("What is 2+2?")
print(response)
```

`AsyncAnthropicBedrockMantle` requires `anthropic` 0.91 or later.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk/mantle-client'
import { Agent } from '@strands-agents/sdk'
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic'

const model = new AnthropicModel({
  modelId: 'anthropic.claude-haiku-4-5',
  maxTokens: 4096,
  client: new AnthropicBedrockMantle({ awsRegion: 'us-west-2' }),
})

const agent = new Agent({ model })
const response = await agent.invoke('What is 2+2?')
console.log(response)
```

Requires `npm install @anthropic-ai/sdk @anthropic-ai/bedrock-sdk`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The Anthropic provider supports `bedrock-runtime` through `AnthropicModel::bedrock`, but does not support Anthropic Messages on `bedrock-mantle`.
(( /tab "Rust" ))

#### OpenAI models through the OpenAI-compatible APIs

Route the OpenAI provider through your region’s Bedrock endpoint and authenticate the client with your AWS credentials.

(( tab "Python" ))
Configure an OpenAI client with a function that mints bearer tokens:

```python
import asyncio

from aws_bedrock_token_generator import provide_token
from openai import AsyncOpenAI
from strands import Agent
from strands.models.openai_responses import OpenAIResponsesModel

region = "us-east-1"


async def bedrock_token() -> str:
    return await asyncio.to_thread(provide_token, region=region)


client = AsyncOpenAI(
    base_url=f"https://bedrock-mantle.{region}.api.aws/v1",
    api_key=bedrock_token,
)

model = OpenAIResponsesModel(model_id="openai.gpt-oss-120b", client=client)

agent = Agent(model=model)
response = agent("What is 2+2?")
print(response)
```

Requires `pip install 'strands-agents[openai]'` with `openai` 1.106 or later, the first release that accepts a function as `api_key`. For Chat Completions, pass the same client to `OpenAIModel` from `strands.models.openai`.
(( /tab "Python" ))

(( tab "TypeScript" ))
Configure an OpenAI client with a token-provider function:

```typescript
import { getTokenProvider } from '@aws/bedrock-token-generator'
import OpenAI from 'openai'
import { Agent } from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'

const region = 'us-east-1'
const client = new OpenAI({
  baseURL: `https://bedrock-mantle.${region}.api.aws/v1`,
  // Mints a fresh bearer token from your AWS credentials on every request.
  apiKey: getTokenProvider({ region }),
})

// Responses API; pass `api: 'chat'` for Chat Completions.
const model = new OpenAIModel({ modelId: 'openai.gpt-oss-120b', client })

const agent = new Agent({ model })
const response = await agent.invoke('What is 2+2?')
console.log(response)
```

Requires `npm install openai @aws/bedrock-token-generator`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The provider builds and owns its HTTP client. Use `OpenAIModel::bedrock_mantle` instead of injecting a manually constructed client. It derives the endpoint and refreshes SigV4 bearer tokens.

```rust
use strands::models::openai::{
    BedrockMantleConfig,
    OpenAIModel,
    OpenAIModelOptions,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let options = OpenAIModelOptions::builder()
        .model_id("openai.gpt-oss-120b")
        .build_options();
    let route = BedrockMantleConfig::builder()
        .region("us-east-1")
        .build();
    let model = OpenAIModel::bedrock_mantle(options, route)?;
    let agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

To authenticate with a [Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-key-management.html) instead, pass the key string as the API key.

The base URL depends on the endpoint and, on `bedrock-mantle`, on the model:

| Endpoint | Base URL |
| --- | --- |
| `bedrock-runtime` | `https://bedrock-runtime.{region}.amazonaws.com/openai/v1` |
| `bedrock-mantle`, most models | `https://bedrock-mantle.{region}.api.aws/v1` |
| `bedrock-mantle`, newer lines such as `openai.gpt-5.*` and `xai.grok-4.*` | `https://bedrock-mantle.{region}.api.aws/openai/v1` |

A wrong base path fails with HTTP 400. Only `bedrock-runtime` accepts [cross-Region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html) profile IDs such as `global.openai.gpt-5.6-luna`. AWS compares the two endpoints in [endpoints supported by Amazon Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/endpoints.html).

#### Letting Strands build the OpenAI client

To skip building the client yourself, pass `bedrock_mantle_config``bedrockMantleConfig``BedrockMantleConfig`. The provider derives the endpoint from your region, picks the `bedrock-mantle` base path for the model, and mints bearer tokens from your AWS credentials:

(( tab "Python" ))
```python
from strands import Agent
from strands.models.openai_responses import OpenAIResponsesModel

model = OpenAIResponsesModel(
    model_id="openai.gpt-oss-120b",
    bedrock_mantle_config={"region": "us-east-1"},
)

agent = Agent(model=model)
response = agent("What is 2+2?")
print(response)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'

const model = new OpenAIModel({
  modelId: 'openai.gpt-oss-120b',
  bedrockMantleConfig: { region: 'us-east-1' },
})

const agent = new Agent({ model })
const response = await agent.invoke('What is 2+2?')
console.log(response)
```

Requires the optional dependency: `npm install @aws/bedrock-token-generator`
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::openai::{
    BedrockMantleConfig,
    OpenAIModel,
    OpenAIModelOptions,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let options = OpenAIModelOptions::builder()
        .model_id("openai.gpt-oss-120b")
        .build_options();
    let route = BedrockMantleConfig::builder()
        .region("us-east-1")
        .build();
    let model = OpenAIModel::bedrock_mantle(options, route)?;
    let agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```

Enable the `openai` and `mantle` Cargo features.
(( /tab "Rust" ))

(( tab "Python" ))
Omit the region to resolve it from the AWS environment or a configured `boto_session`. The config accepts a `credentials_provider` and an `expiry` override. Set `"endpoint": "bedrock-runtime"` to target `bedrock-runtime` instead of `bedrock-mantle`.
(( /tab "Python" ))

(( tab "TypeScript" ))
Omit the region to resolve it from the AWS environment. The config accepts static or provider-based `credentials` and an `expiresInSeconds` token-lifetime override.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Set `region`, or define `AWS_REGION` or `AWS_DEFAULT_REGION`. Building the model fails when none is available. The config also accepts a `SharedCredentialsProvider` through `credentials_provider` and a token lifetime through `expires_in`. The provider always uses the `bedrock-mantle` host and selects `/v1` or `/openai/v1` from the model ID.
(( /tab "Rust" ))

## Troubleshooting

### On-demand throughput isn’t supported

If you encounter the error:

> Invocation of model ID XXXX with on-demand throughput isn’t supported. Retry your request with the ID or ARN of an inference profile that contains this model.

This typically indicates that the model requires Cross-Region Inference, as documented in the [Amazon Bedrock documentation on inference profiles](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html#inference-profiles-support-system). To resolve this issue, prefix your model ID with the appropriate regional identifier (`us.`or `eu.`) based on where your agent is running. For example:

Instead of:

```plaintext
anthropic.claude-sonnet-5
```

Use:

```plaintext
us.anthropic.claude-sonnet-5
```

### Model identifier is invalid

If you encounter the error:

> ValidationException: An error occurred (ValidationException) when calling the ConverseStream operation: The provided model identifier is invalid

This is very likely due to calling Bedrock with an inference model id, such as: `us.anthropic.claude-sonnet-5` from a region that does not [support inference profiles](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html). If so, pass in a valid model id, as follows:

(( tab "Python" ))
```python
agent = Agent(model="anthropic.claude-sonnet-5")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const agent = new Agent({
  model: 'anthropic.claude-sonnet-5'
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::bedrock::BedrockModel;
use strands::Agent;

fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("anthropic.claude-sonnet-5")
        .build();
    let agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

Default Inference Model

Strands uses a default Claude Sonnet 4.6 inference model from the region of your credentials when no model is provided. So if you did not pass in any model id and are getting the above error, it’s very likely due to the `region` from the credentials not supporting inference profiles.

### CacheConfig with ARN-based inference profiles

Application inference profile ARNs contain an opaque resource ID rather than a model name. Automatic cache detection therefore cannot recognize that the profile targets Claude. Select the Anthropic strategy explicitly:

(( tab "Python" ))
`CacheConfig(strategy="auto")` checks `model_id` for `"claude"` or `"anthropic"`. It recognizes cross-region IDs such as `us.anthropic.claude-sonnet-5-5`, but skips an application inference profile and logs:

```text
model_id=<your-arn> | cache_config is enabled but this model does not support
automatic caching
```

```python
from strands import Agent
from strands.models import BedrockModel, CacheConfig

bedrock_model = BedrockModel(
    model_id="arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123",
    cache_config=CacheConfig(strategy="anthropic")
)

agent = Agent(model=bedrock_model)
```

`CacheConfig(strategy="anthropic")` has the same performance as the automatic strategy and requires no additional API calls or IAM permissions.
(( /tab "Python" ))

(( tab "TypeScript" ))
The automatic `cacheConfig` strategy recognizes model IDs that contain `"claude"` or `"anthropic"`, but skips an opaque application inference profile and logs that the model does not support automatic caching.

```typescript
import { Agent } from '@strands-agents/sdk'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'

const bedrockModel = new BedrockModel({
  modelId: 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123',
  cacheConfig: { strategy: 'anthropic' },
})

const agent = new Agent({ model: bedrockModel })
```

The explicit `anthropic` strategy has the same performance as automatic detection and requires no additional API calls or IAM permissions.
(( /tab "TypeScript" ))

(( tab "Rust" ))
`CacheStrategy::Auto` recognizes model IDs that contain `"claude"` or `"anthropic"`, but skips an opaque application inference profile and logs that the model does not support automatic caching.

```rust
use strands::models::bedrock::BedrockModel;
use strands::models::{CacheConfig, CacheStrategy};

fn main() {
    let cache = CacheConfig::builder()
        .strategy(CacheStrategy::Anthropic)
        .build();
    let model = BedrockModel::builder()
        .model_id(
            concat!(
                "arn:aws:bedrock:us-east-1:123456789012:",
                "application-inference-profile/abc123",
            ),
        )
        .cache_config(cache)
        .build();
    let _ = model;
}
```

`CacheStrategy::Anthropic` has the same performance as automatic detection and requires no additional API calls or IAM permissions.
(( /tab "Rust" ))

### Thinking block is bound to a different conversation

When Amazon Bedrock rejects a request with this error:

> ValidationException: The block is bound to a different conversation.

The provider retries the request once and logs this warning:

```plaintext
model_id=<...> | history edit invalidated replayed thinking blocks, retrying with drop_block
```

Claude models that preserve thinking bind each thinking block to the conversation that came before it. Summarizing or removing messages with [context management](/docs/user-guide/sdk/context-management/index.md) or a conversation manager, restoring a session, or editing messages from a hook changes that earlier conversation, so the thinking blocks that remain in the history no longer match it. Accounts that enforce this binding, the default for accounts created on or after August 31, 2026, reject the next request.

The retry sets `prefix_mismatch_behavior` to `drop_block` in the `thinking.block_binding` request field, with `"type": "adaptive"` when no thinking is configured, and adds the `thinking-binding-controls-2026-08-01` beta to any betas already in `anthropic_beta`. Claude then skips the stale thinking blocks instead of rejecting the request. The stale blocks stay in the history, so the provider keeps sending `drop_block` for that model ID until the model instance is discarded. Requests before the first rejection are sent unchanged.

-   **Your `block_binding` wins.** If the thinking configuration already contains `block_binding`, the provider sends it as written and does not retry. Set it yourself to choose the behavior up front or to keep the error.
-   **Dropping has a cost.** Claude loses the reasoning in the dropped blocks, the prompt cache restarts at the edited message, and responses can use more output tokens.
-   **Some models require adaptive thinking.** Claude Sonnet 5.5 and Claude Haiku 5.5 accept `drop_block` only with `"type": "adaptive"`. With any other thinking type, the retry fails and its error is raised.

`BedrockModel` does not support server-side summary, so a message-level summary from [context management](/docs/user-guide/sdk/context-management/index.md) is always client-side and rewrites that earlier conversation. To keep thinking, see [Models that preserve thinking](/docs/user-guide/sdk/context-management/custom-strategies/index.md#models-that-preserve-thinking).

## Related Resources

-   [Amazon Bedrock Documentation](https://docs.aws.amazon.com/bedrock/)
-   [Bedrock Model IDs Reference](https://docs.aws.amazon.com/bedrock/latest/userguide/model-ids.html)
-   [Bedrock Pricing](https://aws.amazon.com/bedrock/pricing/)

## Related pages

- [Amazon Nova](/docs/user-guide/sdk/model-providers/amazon-nova/index.md) (3 shared tags)
- [Guardrails](/docs/user-guide/sdk/safety-security/guardrails/index.md) (3 shared tags)
- [Bedrock Nova Sonic](/docs/user-guide/sdk/bidi/models/bedrock/index.md) (2 shared tags)
- [Bedrock Knowledge Base Store](/docs/user-guide/sdk/memory/bedrock-knowledge-base/index.md) (2 shared tags)
- [Deploying Strands Agents to Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/index.md) (2 shared tags)
- [Python Deployment to Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/python/index.md) (2 shared tags)
- [Rust Deployment to Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/rust/index.md) (2 shared tags)
- [TypeScript Deployment to Amazon Bedrock AgentCore Runtime](/docs/user-guide/sdk/deploy/deploy_to_bedrock_agentcore/typescript/index.md) (2 shared tags)
- [AgentCore evaluations](/docs/user-guide/evals-sdk/how-to/agentcore_evaluation_dashboard/index.md) (2 shared tags)
- [PII Redaction](/docs/user-guide/sdk/safety-security/pii-redaction/index.md) (2 shared tags)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/models/bedrock.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/bedrock.py)

### TypeScript

- [harness-sdk/strands-ts/src/models/bedrock.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/models/bedrock/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/models/bedrock/mod.rs)
