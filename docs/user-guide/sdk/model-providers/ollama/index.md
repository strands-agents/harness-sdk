Ollama is a framework for running open-source large language models locally. Strands provides native support for Ollama, allowing you to use locally-hosted models in your agents.

The [`OllamaModel`](/docs/api/python/strands.models.ollama) class connects to Ollama’s API and supports:

-   Text generation
-   Image understanding
-   Tool calling
-   Streaming responses
-   Configuration management

## Getting Started

### Prerequisites

First install the python client into your python environment:

```bash
pip install 'strands-agents[ollama]'
```

Next, you’ll need to install and setup ollama itself.

#### Option 1: Native Installation

1.  Install Ollama by following the instructions at [ollama.ai](https://ollama.ai)
2.  Pull your desired model:
    
    ```bash
    ollama pull llama3.1
    ```
    
3.  Start the Ollama server:
    
    ```bash
    ollama serve
    ```
    

#### Option 2: Docker Installation

1.  Pull the Ollama Docker image:
    
    ```bash
    docker pull ollama/ollama
    ```
    
2.  Run the Ollama container:
    
    ```bash
    docker run -d -v ollama:/root/.ollama -p 11434:11434 --name ollama ollama/ollama
    ```
    
    > Note: Add `--gpus=all` if you have a GPU and if Docker GPU support is configured.
    
3.  Pull a model using the Docker container:
    
    ```bash
    docker exec -it ollama ollama pull llama3.1
    ```
    
4.  Verify the Ollama server is running:
    
    ```bash
    curl http://localhost:11434/api/tags
    ```
    

## Basic Usage

Here’s how to create an agent using an Ollama model:

```python
from strands import Agent
from strands.models.ollama import OllamaModel

# Create an Ollama model instance
ollama_model = OllamaModel(
    host="http://localhost:11434",  # Ollama server address
    model_id="llama3.1"               # Specify which model to use
)

# Create an agent using the Ollama model
agent = Agent(model=ollama_model)

# Use the agent
agent("Tell me about Strands agents.") # Prints model output to stdout by default
```

## Switch between hosted OpenAI and local Ollama

Run the same Python agent against hosted OpenAI and an Ollama model on your machine. Only the model configuration changes. For either provider, the prompt asks “Has order A-104 shipped?” and directs the model to call `lookup_order`. The script checks the tool execution and the `OrderStatus` Pydantic object against a fictional order. It prints a label as each text or tool-input event arrives and writes OpenTelemetry spans to standard error.

Install the SDK with both provider extras in a Python 3.10 or newer environment.

```bash
python -m pip install 'strands-agents[openai,ollama]'
```

The hosted run uses `gpt-4o-mini` by default and reads `OPENAI_API_KEY` from your environment. For the local run, start Ollama with `ollama serve` in another terminal if it isn’t already running. Then pull the example model.

```bash
ollama pull gemma4:e2b-it-bf16
```

Save the following script as `hosted_to_local.py`.

```python
import argparse
import asyncio
import os
import sys
from typing import Literal

from pydantic import BaseModel, ConfigDict
from strands import Agent, tool
from strands.models.ollama import OllamaModel
from strands.models.openai import OpenAIModel
from strands.telemetry import StrandsTelemetry

PROMPT = (
    "Has order A-104 shipped? Call lookup_order with the order ID, "
    "then use the tool result to answer with OrderStatus."
)


class OrderStatus(BaseModel):
    """The order ID and shipping status returned by the lookup."""

    model_config = ConfigDict(extra="forbid", strict=True)
    order_id: str
    status: Literal["processing", "shipped"]


@tool
def lookup_order(order_id: str) -> str:
    """Look up a fictional order's shipping status.

    Args:
        order_id: The order ID to look up.
    """
    if order_id != "A-104":
        raise ValueError("Unknown order ID")
    return "shipped"


async def main(provider: str) -> None:
    if provider == "openai":
        model = OpenAIModel(model_id=os.environ.get("OPENAI_MODEL_ID", "gpt-4o-mini"))
    else:
        model = OllamaModel(
            host=os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434"),
            model_id=os.environ.get("OLLAMA_MODEL_ID", "gemma4:e2b-it-bf16"),
        )

    StrandsTelemetry().setup_console_exporter(out=sys.stderr)
    agent = Agent(model=model, tools=[lookup_order], callback_handler=None)
    result = None
    deltas = 0
    async for event in agent.stream_async(
        PROMPT, structured_output_model=OrderStatus, limits={"turns": 6}
    ):
        if event.get("data"):
            print("Streamed text", flush=True)
            deltas += 1
        elif event.get("type") == "tool_use_stream":
            print("Streamed tool input", flush=True)
            deltas += 1
        elif "result" in event:
            result = event["result"]

    if result is None or not deltas:
        raise RuntimeError("Expected a final result and a streamed text or tool event.")
    calls = result.metrics.tool_metrics.get("lookup_order")
    if calls is None or calls.success_count == 0:
        raise RuntimeError("The model did not successfully call lookup_order.")
    order = result.structured_output
    expected = OrderStatus(order_id="A-104", status="shipped")
    if not isinstance(order, OrderStatus) or order != expected:
        raise RuntimeError("The structured output did not match the example order.")
    print(order.model_dump_json())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Check a fictional order's status.")
    parser.add_argument("provider", choices=["openai", "ollama"])
    asyncio.run(main(parser.parse_args().provider))
```

Run each provider from the directory containing the script.

```bash
python hosted_to_local.py openai 2>openai-trace.log
python hosted_to_local.py ollama 2>ollama-trace.log
```

With Python 3.13.14, `strands-agents` 1.69.0, and Ollama 0.40.6 running `gemma4:e2b-it-bf16`, the local run printed the following output.

```text
Streamed tool input
Streamed tool input
{"order_id":"A-104","status":"shipped"}
```

The script checks that `lookup_order` succeeded and that the validated object matches the order. In `ollama-trace.log`, `invoke_agent Strands Agents` was the root span. The `chat`, `execute_tool lookup_order`, and `execute_tool OrderStatus` spans shared its `trace_id`.

To check the hosted model, run the `openai` command with your API key. Check for a zero exit status, the expected order JSON, and a lookup span in `openai-trace.log`. The number and order of stream events can differ by model.

Set `OPENAI_MODEL_ID` or `OLLAMA_MODEL_ID` to try another model. Set `OLLAMA_HOST` if your Ollama server uses a different address or port. The default is `http://127.0.0.1:11434`. Pull the corresponding model tag on that server. Choose a model that supports tool calling. The Ollama provider cannot force a tool call, so a local model may skip the lookup or fail to return the requested schema. The script reports a failure in either case.

## Configuration Options

The [`OllamaModel`](/docs/api/python/strands.models.ollama) supports various [configuration parameters](/docs/api/python/strands.models.ollama#OllamaModel.OllamaConfig):

| Parameter | Description | Default |
| --- | --- | --- |
| `host` | The address of the Ollama server | Required |
| `model_id` | The Ollama model identifier | Required |
| `keep_alive` | How long the model stays loaded in memory | “5m” |
| `max_tokens` | Maximum number of tokens to generate | None |
| `temperature` | Controls randomness (higher = more random) | None |
| `top_p` | Controls diversity via nucleus sampling | None |
| `stop_sequences` | List of sequences that stop generation | None |
| `options` | Additional model parameters (e.g., top\_k) | None |
| `additional_args` | Any additional arguments for the request | None |

### Example with Configuration

```python
from strands import Agent
from strands.models.ollama import OllamaModel

# Create a configured Ollama model
ollama_model = OllamaModel(
    host="http://localhost:11434",
    model_id="llama3.1",
    temperature=0.7,
    keep_alive="10m",
    stop_sequences=["###", "END"],
    options={"top_k": 40}
)

# Create an agent with the configured model
agent = Agent(model=ollama_model)

# Use the agent
response = agent("Write a short story about an AI assistant.")
```

## Advanced Features

### Updating Configuration at Runtime

You can update the model configuration during runtime:

```python
# Create the model with initial configuration
ollama_model = OllamaModel(
    host="http://localhost:11434",
    model_id="llama3.1",
    temperature=0.7
)

# Update configuration later
ollama_model.update_config(
    temperature=0.9,
    top_p=0.8
)
```

This is especially useful if you want a tool to update the model’s config for you:

```python
@tool
def update_model_id(model_id: str, agent: Agent) -> str:
    """
    Update the model id of the agent

    Args:
      model_id: Ollama model id to use.
    """
    print(f"Updating model_id to {model_id}")
    agent.model.update_config(model_id=model_id)
    return f"Model updated to {model_id}"


@tool
def update_temperature(temperature: float, agent: Agent) -> str:
    """
    Update the temperature of the agent

    Args:
      temperature: Temperature value for the model to use.
    """
    print(f"Updating Temperature to {temperature}")
    agent.model.update_config(temperature=temperature)
    return f"Temperature updated to {temperature}"
```

### Using Different Models

Ollama supports many different models. You can switch between them (make sure they are pulled first). See the list of available models here: [https://ollama.com/search](https://ollama.com/search)

```python
# Create models for different use cases
creative_model = OllamaModel(
    host="http://localhost:11434",
    model_id="llama3.1",
    temperature=0.8
)

factual_model = OllamaModel(
    host="http://localhost:11434",
    model_id="mistral",
    temperature=0.2
)

# Create agents with different models
creative_agent = Agent(model=creative_model)
factual_agent = Agent(model=factual_model)
```

### Structured Output

Ollama supports structured output for models that have tool calling capabilities. When you pass `structured_output_model` parameter to the [agent invocation](/docs/api/python/strands.agent.agent#Agent.__call__), the Strands Harness SDK converts your Pydantic models to tool specifications that compatible Ollama models can understand.

```python
from pydantic import BaseModel, Field
from strands import Agent
from strands.models.ollama import OllamaModel

class BookAnalysis(BaseModel):
    """Analyze a book's key information."""
    title: str = Field(description="The book's title")
    author: str = Field(description="The book's author")
    genre: str = Field(description="Primary genre or category")
    summary: str = Field(description="Brief summary of the book")
    rating: int = Field(description="Rating from 1-10", ge=1, le=10)

ollama_model = OllamaModel(
    host="http://localhost:11434",
    model_id="llama3.1",
)

agent = Agent(model=ollama_model)

result = agent(
    """Analyze this book: "The Hitchhiker's Guide to the Galaxy" by Douglas Adams.
    It's a science fiction comedy about Arthur Dent's adventures through space
    after Earth is destroyed. It's widely considered a classic of humorous sci-fi.""",
    structured_output_model=BookAnalysis,
)

book_analysis: BookAnalysis = result.structured_output
print(f"Title: {book_analysis.title}")
print(f"Author: {book_analysis.author}")
print(f"Genre: {book_analysis.genre}")
print(f"Rating: {book_analysis.rating}")
```

## Tool Support

[Ollama models that support tool use](https://ollama.com/search?c=tools) can use tools through Strands’ tool system:

```python
from strands import Agent
from strands.models.ollama import OllamaModel
from strands.vended_tools import notebook

# Create an Ollama model
ollama_model = OllamaModel(
    host="http://localhost:11434",
    model_id="llama3.1"
)

# Create an agent with tools
agent = Agent(
    model=ollama_model,
    tools=[notebook]
)

# Use the agent with tools
response = agent('Create a notebook named "ideas" and add three project ideas.')
```

## Troubleshooting

### Common Issues

1.  **Connection Refused**:
    
    -   Ensure the Ollama server is running (`ollama serve` or check Docker container status)
    -   Verify the host URL is correct
    -   For Docker: Check if port 11434 is properly exposed
2.  **Model Not Found**:
    
    -   Pull the model first: `ollama pull model_name` or `docker exec -it ollama ollama pull model_name`
    -   Check for typos in the model\_id
3.  **Module Not Found**:
    
    -   If you encounter the error `ModuleNotFoundError: No module named 'ollama'`, this means you haven’t installed the `ollama` dependency in your python environment
    -   To fix, run `pip install 'strands-agents[ollama]'`

## Related Resources

-   [Ollama Documentation](https://github.com/ollama/ollama/blob/main/README.md)
-   [Ollama Docker Hub](https://hub.docker.com/r/ollama/ollama)
-   [Available Ollama Models](https://ollama.ai/library)

## Related pages

- [Llama API](/docs/user-guide/sdk/model-providers/llamaapi/index.md) (1 shared tag)
- [llama.cpp](/docs/user-guide/sdk/model-providers/llamacpp/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/models/ollama.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/ollama.py)
