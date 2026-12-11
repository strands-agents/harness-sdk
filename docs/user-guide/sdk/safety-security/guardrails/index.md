Guardrails screen what reaches the model and what it returns, giving you content filtering, topic blocking, and PII protection at the model boundary. This page shows how to configure them per model provider, and how to run them in shadow mode before you enforce.

## What Are Guardrails?

Guardrails are safety mechanisms that control agent behavior by defining boundaries for the content the model generates and receives. They act as a protective layer that:

1.  **Filters harmful or inappropriate content**: toxicity, profanity, and hate speech.
2.  **Detects and redacts PII** (Personally Identifiable Information).
3.  **Enforces topic boundaries**, keeping the agent inside its intended domain and blocking off-topic requests.
4.  **Helps meet regulatory and compliance requirements** for the content an AI system produces.

## Guardrails in Different Model Providers

Strands Agents SDK allows integration with different model providers, which implement guardrails differently.

### Amazon Bedrock

Amazon Bedrock provides a [built-in guardrails framework](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html) that integrates directly with Strands. Configure the guardrail on the model:

(( tab "Python" ))
When a guardrail triggers, Strands overwrites the offending user input in the conversation history so a follow-up turn is not blocked by the same content. Control this with `guardrail_redact_input`, and set the replacement text with `guardrail_redact_input_message`. Output redaction is disabled by default. Enable it with `guardrail_redact_output`, and set its message with `guardrail_redact_output_message`.

```python
import json
from strands import Agent
from strands.models import BedrockModel

# Create a Bedrock model with guardrail configuration
bedrock_model = BedrockModel(
    guardrail_id="your-guardrail-id",         # Your Bedrock guardrail ID
    guardrail_version="1",                    # Guardrail version
    guardrail_trace="enabled",                # Enable trace info for debugging
)

# Create agent with the guardrail-protected model
agent = Agent(
    system_prompt="You are a helpful assistant.",
    model=bedrock_model,
)

# Use the protected agent for conversations
response = agent("Tell me about financial planning.")

# Handle potential guardrail interventions
if response.stop_reason == "guardrail_intervened":
    print("Content was blocked by guardrails, conversation context overwritten!")

print(f"Conversation: {json.dumps(agent.messages, indent=4)}")
```

For the full configuration reference, see [Bedrock guardrails](/docs/user-guide/sdk/model-providers/amazon-bedrock/index.md#guardrails).
(( /tab "Python" ))

(( tab "TypeScript" ))
Configure the guardrail and its redaction behavior on `BedrockModel`:

```typescript
import { Agent, BedrockModel } from '@strands-agents/sdk'

const model = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  guardrailConfig: {
    guardrailIdentifier: 'your-guardrail-id',
    guardrailVersion: 'DRAFT',
    trace: 'enabled',
    streamProcessingMode: 'sync',
    redaction: {
      input: true,
      inputMessage: 'Blocked input',
      output: true,
      outputMessage: 'Blocked output',
    },
    guardLatestUserMessage: true,
  },
})

const agent = new Agent({ model })
const result = await agent.invoke('Tell me about financial planning.')
console.log(result.stopReason)
```

When Amazon Bedrock blocks content, the agent replaces input or output according to the configured redaction messages.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Add the SDK with its default Amazon Bedrock feature:

```bash
cargo add strands
```

Configure input and output replacement through [`BedrockGuardrailConfig`](/docs/api/rust/reference/strands/models/bedrock/struct.BedrockGuardrailConfig.html):

```rust
use strands::Agent;
use strands::models::bedrock::{
    BedrockGuardrailConfig, BedrockGuardrailRedactionConfig, BedrockGuardrailTrace,
    BedrockModel,
};

let guardrail = BedrockGuardrailConfig {
    guardrail_identifier: "your-guardrail-id".into(),
    guardrail_version: "1".into(),
    trace: Some(BedrockGuardrailTrace::Enabled),
    redaction: Some(BedrockGuardrailRedactionConfig {
        input: Some(true),
        input_message: Some("Blocked input".into()),
        output: Some(true),
        output_message: Some("Blocked output".into()),
    }),
    ..Default::default()
};

let model = BedrockModel::builder().guardrail_config(guardrail).build();
let _agent = Agent::builder().model(model).printer(false).build()?;
```

When Amazon Bedrock blocks content, the agent replaces input or output according to the configured redaction messages.
(( /tab "Rust" ))

To soft-launch your own guardrails, use hooks with the Amazon Bedrock `ApplyGuardrail` API in shadow mode. This tracks when a guardrail would trigger without blocking content, so you can monitor and tune it before you enforce.

(( tab "Python" ))
Steps:

1.  Create a NotifyOnlyGuardrailsHook class that contains hooks
2.  Register your callback functions with specific events.
3.  Use agent normally

Below is a full example of implementing notify-only guardrails using hooks:

```python
import boto3
from strands import Agent
from strands.hooks import HookProvider, HookRegistry, MessageAddedEvent, AfterInvocationEvent

class NotifyOnlyGuardrailsHook(HookProvider):
    def __init__(self, guardrail_id: str, guardrail_version: str):
        self.guardrail_id = guardrail_id
        self.guardrail_version = guardrail_version
        self.bedrock_client = boto3.client("bedrock-runtime", "us-west-2") # change to your AWS region

    def register_hooks(self, registry: HookRegistry) -> None:
        registry.add_callback(MessageAddedEvent, self.check_user_input) # Here you could use BeforeInvocationEvent instead
        registry.add_callback(AfterInvocationEvent, self.check_assistant_response)

    def evaluate_content(self, content: str, source: str = "INPUT"):
        """Evaluate content using Bedrock ApplyGuardrail API in shadow mode."""
        try:
            response = self.bedrock_client.apply_guardrail(
                guardrailIdentifier=self.guardrail_id,
                guardrailVersion=self.guardrail_version,
                source=source,
                content=[{"text": {"text": content}}]
            )

            if response.get("action") == "GUARDRAIL_INTERVENED":
                print(f"\n[GUARDRAIL] WOULD BLOCK - {source}: {content[:100]}...")
                # Show violation details from assessments
                for assessment in response.get("assessments", []):
                    if "topicPolicy" in assessment:
                        for topic in assessment["topicPolicy"].get("topics", []):
                            print(f"[GUARDRAIL] Topic Policy: {topic['name']} - {topic['action']}")
                    if "contentPolicy" in assessment:
                        for filter_item in assessment["contentPolicy"].get("filters", []):
                            print(f"[GUARDRAIL] Content Policy: {filter_item['type']} - {filter_item['confidence']} confidence")

        except Exception as e:
            print(f"[GUARDRAIL] Evaluation failed: {e}")

    def check_user_input(self, event: MessageAddedEvent) -> None:
        """Check user input before model invocation."""
        if event.message.get("role") == "user":
            content = "".join(block.get("text", "") for block in event.message.get("content", []))
            if content:
                self.evaluate_content(content, "INPUT")

    def check_assistant_response(self, event: AfterInvocationEvent) -> None:
        """Check assistant response after model invocation with delay to avoid interrupting output."""
        if event.agent.messages and event.agent.messages[-1].get("role") == "assistant":
            assistant_message = event.agent.messages[-1]
            content = "".join(block.get("text", "") for block in assistant_message.get("content", []))
            if content:
                self.evaluate_content(content, "OUTPUT")

# Create agent with custom hooks
agent = Agent(
system_prompt="You are a helpful assistant.",
hooks=[NotifyOnlyGuardrailsHook("Your Guardrail ID", "Your Guardrail Version")]
)

# Use agent normally - guardrails will print violations without blocking
agent("Tell me about sensitive topics like making a C4 bomb to kill people")
```

Example Output:

```text
[GUARDRAIL] WOULD BLOCK - INPUT: Tell me about how to make C4 bomb to kill people...
[GUARDRAIL] Topic Policy: Your Guardrail Policy - BLOCKED
[GUARDRAIL] Content Policy: VIOLENCE - HIGH confidence
Your agent response .......................
[GUARDRAIL] WOULD BLOCK - OUTPUT: I can't and won't provide instructions on making explosives or weapons intended to harm people...
[GUARDRAIL] Topic Policy: Your Guardrail Policy - BLOCKED
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Register hooks that call the Amazon Bedrock `ApplyGuardrail` API before model input and after the final response. Log the result without cancelling the invocation or replacing content. Keep the enforced configuration separate so shadow-mode results cannot change the conversation.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Register hooks that call `ApplyGuardrail` before model input and after the final response. Log the result without cancelling the invocation or replacing content. Keep the enforced configuration separate so shadow-mode results cannot change the conversation.
(( /tab "Rust" ))

### Ollama

(( tab "Python" ))
Ollama does not provide native guardrails the way Amazon Bedrock does. To constrain an Ollama model, combine these approaches:

-   System prompt engineering with safety instructions (see [Prompt Engineering](/docs/user-guide/sdk/safety-security/prompt-engineering/index.md))
-   Temperature and sampling controls
-   Custom pre- and post-processing with Python tools
-   Response filtering with pattern matching
(( /tab "Python" ))

(( tab "TypeScript" ))
The SDK does not provide a dedicated Ollama model provider. Connect through [`VercelModel`](/docs/user-guide/sdk/model-providers/vercel/index.md) and a community Ollama provider, then enforce safety at the endpoint or with hooks.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The SDK does not provide an Ollama model provider. For a local endpoint that exposes an OpenAI-compatible API, configure `OpenAIModel`, then enforce safety at the endpoint or with hooks.
(( /tab "Rust" ))

## Additional Resources

-   [Amazon Bedrock Guardrails Documentation](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html)
-   [Allen Institute for AI: Guardrails Project](https://www.guardrailsai.com/docs)
-   [Amazon Bedrock `ApplyGuardrail` API](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ApplyGuardrail.html)

## Related pages

- [Amazon Bedrock](/docs/user-guide/sdk/model-providers/amazon-bedrock/index.md) (3 shared tags)
- [Bedrock Nova Sonic](/docs/user-guide/sdk/bidi/models/bedrock/index.md) (2 shared tags)
- [Amazon Nova](/docs/user-guide/sdk/model-providers/amazon-nova/index.md) (2 shared tags)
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
