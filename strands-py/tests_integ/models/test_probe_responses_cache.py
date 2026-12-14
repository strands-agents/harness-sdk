"""Throwaway probe: does OpenAI report cache reads for gpt-4o-mini on Responses, without the SDK?"""

import asyncio
import os
import uuid

import openai
import pytest

from tests_integ.models import providers

pytestmark = providers.openai.mark

PREFIX = "You answer arithmetic questions with only the number and never add commentary. " * 200


async def _responses_cached(client, model, *, stream, store):
    instructions = f"Probe {uuid.uuid4()}. {PREFIX}"
    key = f"probe-{uuid.uuid4()}"
    out = []
    for i, question in enumerate(["What is 2+2?", "What is 3+3?", "What is 5+5?"]):
        if i == 2:
            await asyncio.sleep(5)
        kwargs = dict(model=model, instructions=instructions, input=question, prompt_cache_key=key, store=store)
        if stream:
            usage = None
            async for event in await client.responses.create(**kwargs, stream=True):
                if event.type == "response.completed":
                    usage = event.response.usage
        else:
            usage = (await client.responses.create(**kwargs)).usage
        out.append((usage.input_tokens, usage.input_tokens_details.cached_tokens))
    return out


async def _chat_cached(client, model):
    system = f"Probe {uuid.uuid4()}. {PREFIX}"
    key = f"probe-{uuid.uuid4()}"
    out = []
    for i, question in enumerate(["What is 2+2?", "What is 3+3?", "What is 5+5?"]):
        if i == 2:
            await asyncio.sleep(5)
        r = await client.chat.completions.create(
            model=model,
            messages=[{"role": "system", "content": system}, {"role": "user", "content": question}],
            prompt_cache_key=key,
        )
        out.append((r.usage.prompt_tokens, r.usage.prompt_tokens_details.cached_tokens))
    return out


@pytest.mark.asyncio
async def test_probe_responses_cache():
    client = openai.AsyncOpenAI(api_key=os.getenv("OPENAI_API_KEY"))
    lines = []
    for model in ["gpt-4o-mini", "gpt-4o-mini-2024-07-18", "gpt-4o", "gpt-5.4-mini"]:
        for stream in (True, False):
            for store in (False, True):
                try:
                    res = await _responses_cached(client, model, stream=stream, store=store)
                except Exception as e:  # noqa: BLE001
                    res = f"ERROR {type(e).__name__}: {str(e)[:160]}"
                lines.append(f"responses {model} stream={stream} store={store}: {res}")
    for model in ["gpt-4o-mini", "gpt-4o"]:
        try:
            res = await _chat_cached(client, model)
        except Exception as e:  # noqa: BLE001
            res = f"ERROR {type(e).__name__}: {str(e)[:160]}"
        lines.append(f"chat {model}: {res}")
    print("\nPROBE " + "\nPROBE ".join(lines))
    pytest.fail("PROBE RESULTS (input_tokens, cached_tokens) per call:\n" + "\n".join(lines))
