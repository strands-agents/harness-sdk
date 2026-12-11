Riley now receives a grounded answer, but the rest of the support application cannot reliably route or display free-form prose. Turn the result into a contract that application code can validate and consume.

**In this lesson**

-   Schema-constrained model output
-   Typed deserialization
-   Stable application contracts

## Choose your agent assembly

Harness is the recommended default. The lesson inputs stay the same; switch tabs to compare only the assembly layer.

(( tab "Harness (recommended)" ))
[View agent\_factory.py on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/agent_factory.py#L227-L252)

```python
if implementation == "harness":
    if model is None:
        assert settings is not None
        # Custom endpoints and native Ollama need an explicit client so
        # endpoint configuration stays independent from Harness internals.
        resolved_model = (
            build_sdk_model(settings)
            if settings.base_url is not None or settings.provider == "ollama"
            else settings.harness_reference
        )
    else:
        resolved_model = model

    return _create_harness(
        model=resolved_model,
        instructions=instructions,
        tools=selected_tools,
        builtin_tools=[],
        background_tasks=False,
        context_manager=context_manager,
        session=False,
        skills=False,
        memory=False,
        builtin_plugins=[],
        **agent_kwargs,
    )
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
[View agent\_factory.py on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/agent_factory.py#L256-L263)

```python
resolved_model = model if model is not None else build_sdk_model(settings)
return Agent(
    model=resolved_model,
    system_prompt=instructions,
    tools=selected_tools,
    context_manager=context_manager,
    **agent_kwargs,
)
```
(( /tab "Harness SDK (direct)" ))

## Build it

Define the support-triage fields the application needs, pass that schema with the request, and read the validated value from the agent result. The tool still supplies the facts; structured output makes the final handoff predictable across model wording changes.

**Shared lesson code**

```python
"""Lesson 3: validate the agent's answer as typed structured output."""

from pydantic import BaseModel, Field

from agent_factory import build_agent
from agent_tools import get_order_status


class SupportTriage(BaseModel):
    customer: str = Field(description="Customer name")
    order_id: str = Field(description="Normalized order id")
    status: str = Field(description="Current order status")
    next_action: str = Field(description="Recommended customer action")


def main() -> None:
    agent = build_agent(
        instructions="Use the order tool, then return a concise support triage record.",
        tools=[get_order_status],
    )
    result = agent(
        "Create a support triage record for Riley and order ORD-123.",
        structured_output_model=SupportTriage,
    )
    triage = result.structured_output
    if triage is None:
        raise RuntimeError("The model did not return structured output")
    print(triage.model_dump_json(indent=2))


if __name__ == "__main__":
    main()
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python 03_structured_output.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python 03_structured_output.py
```
(( /tab "Harness SDK (direct)" ))

Run the lesson and inspect the customer, normalized order ID, status, and next action fields. Compare the typed object with the prose from the previous lesson and identify which values a UI could render directly.

**Checkpoint:** The response validates as a typed support-triage record.

**Take it further:** Add an expected-delivery field to the output contract and update the prompt so the validated record carries the complete order status.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/03_structured_output.py)
