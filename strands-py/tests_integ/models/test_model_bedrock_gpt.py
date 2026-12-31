"""OpenAI frontier GPT models on Amazon Bedrock, through Converse and through Bedrock Mantle's Responses API.

Add a newly launched GPT model to ``_MODELS`` so CI checks it on Bedrock before users do. Both providers authenticate
with the ambient AWS credential chain.
"""

import uuid

import pytest
from pydantic import BaseModel

from strands import Agent, tool
from strands.models import BedrockModel
from strands.models.model import CacheConfig
from strands.models.openai_responses import OpenAIResponsesModel
from strands.retry import ModelRetryStrategy

_REGION = "us-east-1"
# Bedrock model ids without the inference profile prefix; Converse calls the `us.` profile, Mantle the bare id.
_MODELS = ["openai.gpt-6.3-astra", "openai.gpt-6.2-astra", "openai.gpt-6.2-sol"]


def _converse(model_id: str) -> BedrockModel:
    return BedrockModel(model_id=f"us.{model_id}", region_name=_REGION, cache_config=CacheConfig(strategy="auto"))


def _mantle(model_id: str) -> OpenAIResponsesModel:
    return OpenAIResponsesModel(
        model_id=model_id, bedrock_mantle_config={"region": _REGION}, cache_config=CacheConfig(strategy="auto")
    )


# Few, short retries: an id without quota fails with the throttling error well inside the test timeout.
_RETRIES = ModelRetryStrategy(max_attempts=3, initial_delay=2)

_PROVIDERS = [pytest.param(_converse, id="converse"), pytest.param(_mantle, id="mantle_responses")]


@tool
def lookup_inventory(item: str) -> str:
    """Look up how many units of an item are in stock.

    Args:
        item: The item to look up.
    """
    return {"widgets": "17", "gadgets": "4"}.get(item, "0")


class Stock(BaseModel):
    item: str
    units: int


@pytest.mark.parametrize("model_id", _MODELS)
@pytest.mark.parametrize("make_model", _PROVIDERS)
def test_tool_loop_and_follow_up_turn(make_model, model_id):
    agent = Agent(model=make_model(model_id), tools=[lookup_inventory], callback_handler=None, retry_strategy=_RETRIES)

    result = agent("How many widgets are in stock? Use the tool.")
    follow_up = agent("Which item did I just ask about? Answer with one word.")

    assert result.metrics.tool_metrics["lookup_inventory"].call_count >= 1
    assert "17" in str(result)
    assert "widget" in str(follow_up).lower()


@pytest.mark.parametrize("model_id", _MODELS)
@pytest.mark.parametrize("make_model", _PROVIDERS)
def test_structured_output(make_model, model_id):
    agent = Agent(model=make_model(model_id), callback_handler=None, retry_strategy=_RETRIES)

    result = agent("The warehouse has 4 gadgets.", structured_output_model=Stock)

    assert result.structured_output == Stock(item="gadgets", units=4)


@pytest.mark.asyncio
@pytest.mark.parametrize("model_id", _MODELS)
@pytest.mark.parametrize("make_model", _PROVIDERS)
async def test_streams_text(make_model, model_id):
    agent = Agent(model=make_model(model_id), callback_handler=None, retry_strategy=_RETRIES)

    deltas = [event["data"] async for event in agent.stream_async("Count from 1 to 5.") if "data" in event]

    # Converse may deliver a short answer as a single delta.
    assert deltas
    assert "5" in "".join(deltas)


@pytest.mark.parametrize("model_id", _MODELS)
@pytest.mark.parametrize("make_model", _PROVIDERS)
def test_system_prompt_is_read_from_cache(make_model, model_id):
    # A nonce per run makes the first call a cold write; the repeat clears every minimum cacheable prefix.
    system_prompt = f"Session {uuid.uuid4()}. You are an inventory assistant.\n" + "Answer in one sentence. " * 400
    reads = []
    for _ in range(2):
        result = Agent(
            model=make_model(model_id), system_prompt=system_prompt, callback_handler=None, retry_strategy=_RETRIES
        )("Say hello.")
        reads.append(result.metrics.accumulated_usage.get("cacheReadInputTokens", 0))

    assert reads[1] > 0, reads
