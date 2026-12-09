# --8<-- [start:hosted_to_local]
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
# --8<-- [end:hosted_to_local]
