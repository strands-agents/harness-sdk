Riley’s status card exists only in terminal JSON. Put a small HTTP boundary around the agent and connect the shared browser client so the support journey becomes an application someone can actually use.

**In this lesson**

-   Chat API request and response contracts
-   Per-chat in-memory state
-   Browser rendering for typed components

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

Serve the static client and accept `POST /api/chat` requests containing a chat ID and message. Route each request to its conversation, return the validated text-and-UI payload, and let the browser render only the known component types.

**Shared lesson code**

```python
"""Lesson 8: serve the support agent and static browser client."""

from contextlib import asynccontextmanager
from hashlib import sha256
import json
import logging
from pathlib import Path
from typing import Annotated

import uvicorn
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from production_support import RuntimeConfig, ServiceHealth, api_key_allowed
from support_app import Chat

logger = logging.getLogger(__name__)
chats: dict[str, Chat] = {}
CONFIG = RuntimeConfig.from_environment()
SESSION_DIR = CONFIG.session_dir
PERSIST_SESSIONS = CONFIG.persist_sessions
HEALTH = ServiceHealth()
MAX_PROMPT_CHARS = 4_000


@asynccontextmanager
async def lifespan(_: FastAPI):
    try:
        yield
    finally:
        HEALTH.shutting_down = True


app = FastAPI(lifespan=lifespan)


class ChatRequest(BaseModel):
    chat: Annotated[str, Field(pattern=r"^[a-z0-9-]{1,64}$")]
    message: Annotated[str, Field(min_length=1, max_length=4_000)]


def get_or_create_chat(chat_id: str) -> Chat:
    session = chats.get(chat_id)
    if session is not None:
        return session

    session = (
        Chat(session_id=chat_id, storage_dir=SESSION_DIR)
        if PERSIST_SESSIONS
        else Chat()
    )
    chats[chat_id] = session
    return session


def agentcore_chat_id(runtime_session_id: str | None) -> str:
    """Map AgentCore's session header to a safe, stable local chat key."""

    if runtime_session_id is None:
        return "agentcore-local"
    digest = sha256(runtime_session_id.encode("utf-8")).hexdigest()
    return f"agentcore-{digest[:48]}"


def decode_invocation_payload(body: bytes) -> str:
    """Accept AgentCore's raw payload and a convenient local JSON form."""

    if not body:
        raise ValueError("The invocation payload must not be empty.")
    try:
        text = body.decode("utf-8").strip()
    except UnicodeDecodeError as error:
        raise ValueError("The invocation payload must be valid UTF-8.") from error
    if not text:
        raise ValueError("The invocation payload must not be empty.")

    def validate_prompt(value: str) -> str:
        prompt = value.strip()
        if not prompt:
            raise ValueError("The invocation prompt must not be empty.")
        if len(prompt) > MAX_PROMPT_CHARS:
            raise ValueError(
                f"The invocation prompt must be at most {MAX_PROMPT_CHARS} characters."
            )
        return prompt

    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return validate_prompt(text)

    if isinstance(payload, str):
        return validate_prompt(payload)
    if isinstance(payload, dict):
        for key in ("prompt", "message", "inputText"):
            if isinstance(value := payload.get(key), str):
                return validate_prompt(value)
    raise ValueError("Use a raw prompt or a JSON object with prompt, message, or inputText.")


@app.get("/health")
def health() -> JSONResponse:
    status, body = HEALTH.liveness()
    return JSONResponse(body, status_code=status)


@app.get("/ready")
def ready() -> JSONResponse:
    status, body = HEALTH.readiness()
    return JSONResponse(body, status_code=status)


@app.get("/ping")
def ping() -> dict[str, str]:
    """AgentCore Runtime health contract."""

    return {"status": "Healthy"}


@app.post("/invocations")
async def invocations(
    request: Request,
    runtime_session_id: Annotated[
        str | None,
        Header(alias="X-Amzn-Bedrock-AgentCore-Runtime-Session-Id"),
    ] = None,
) -> dict[str, object]:
    """AgentCore Runtime invocation contract over the same support agent."""

    try:
        prompt = decode_invocation_payload(await request.body())
        reply = get_or_create_chat(agentcore_chat_id(runtime_session_id)).send(prompt)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    return {"text": reply["text"], "ui": reply["ui"]}


@app.post("/api/chat", response_model=None)
def chat(
    request: ChatRequest,
    authorization: Annotated[str | None, Header()] = None,
) -> dict | JSONResponse:
    if not api_key_allowed(CONFIG.support_api_key, authorization):
        raise HTTPException(status_code=401, detail="A valid bearer credential is required.")

    session = get_or_create_chat(request.chat)
    try:
        return session.send(request.message)
    except Exception:
        chats.pop(request.chat, None)
        logger.exception("chat turn failed")
        return JSONResponse(
            {"error": "The agent hit an error. Please try that turn again."},
            status_code=500,
        )


app.mount("/", StaticFiles(directory=Path(__file__).parent / "web", html=True))


if __name__ == "__main__":
    if PERSIST_SESSIONS:
        print(f"Conversation snapshots are stored under {SESSION_DIR.resolve()}")
    uvicorn.run(app, host=CONFIG.host, port=CONFIG.port)
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python server.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python server.py
```
(( /tab "Harness SDK (direct)" ))

Start the server, open the loopback URL, and ask where ORD-123 is. Trace the request from the browser to the agent and back to the rendered status card.

**Checkpoint:** The local browser client can send a message and, in a typical model turn, render the returned support status.

**Take it further:** Open a second browser profile or private window and confirm its chat ID receives independent in-memory conversation state.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/server.py)
