"""OpenAI Realtime model provider using the OpenAI Python client."""

import asyncio
import base64
import json
import logging
import os
import time
from collections.abc import AsyncGenerator, Iterator
from dataclasses import dataclass, field
from typing import Any, cast
from uuid import uuid4

from openai import AsyncOpenAI, Omit
from openai.resources.realtime.realtime import AsyncRealtimeConnection
from openai.types.realtime import (
    ConversationItem,
    ConversationItemParam,
    RealtimeError,
    RealtimeResponse,
    RealtimeResponseUsage,
    RealtimeResponseUsageInputTokenDetails,
    RealtimeResponseUsageOutputTokenDetails,
    RealtimeServerEvent,
    RealtimeSessionCreateRequestParam,
    ResponseAudioTranscriptDeltaEvent,
    ResponseTextDeltaEvent,
)
from typing_extensions import Unpack, override

from ....types.content import Messages, TextBlock
from ....types.media import ImageBlock
from ....types.tools import ToolResultBlock, ToolResultContent, ToolSpec, ToolUse
from ..._async import stop_all
from ...types.content import BidiContentDelta, BidiMessage
from ...types.events import (
    BidiAudioDeltaEvent,
    BidiAudioStartEvent,
    BidiAudioStopEvent,
    BidiBargeInEvent,
    BidiConnectionStartEvent,
    BidiOutputEvent,
    BidiResponseStartEvent,
    BidiResponseStopEvent,
    BidiTextDeltaEvent,
    BidiTextStartEvent,
    BidiTextStopEvent,
    BidiToolUseBlocksEvent,
    BidiTranscriptDeltaEvent,
    BidiTranscriptStartEvent,
    BidiTranscriptStopEvent,
    BidiUsageEvent,
    Role,
    TokenDetails,
)
from ...types.media import AudioDelta
from ..configs import AudioConfig, ModelConfig, ModelUpdateConfig, _merge_config, _validate_model_config
from ..model import AudioCapable, BidiModel, ConnectionTimeoutError, Restartable

logger = logging.getLogger(__name__)

OPENAI_MAX_TIMEOUT_S = 3000  # 50 minutes
"""Max timeout before closing connection.

OpenAI documents a 60 minute limit on realtime sessions
([docs](https://platform.openai.com/docs/guides/realtime-conversations#session-lifecycle-events)). However, OpenAI does
not emit any warnings when approaching the limit. As a workaround, we configure a max timeout client side to gracefully
handle the connection closure. We set the max to 50 minutes to provide enough buffer before hitting the real limit.
"""

OPENAI_PROACTIVE_RESTART_MARGIN_S = 300
"""Seconds before ``timeout_s`` at which the agent restarts the connection by default.

The margin leaves time for the restart to wait for a turn boundary before the timeout fires.
"""

OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime"
DEFAULT_SAMPLE_RATE = 24000

DEFAULT_SESSION_CONFIG: dict[str, Any] = {
    "type": "realtime",
    "instructions": "You are a helpful assistant. Please speak in English and keep your responses clear and concise.",
    "output_modalities": ["audio"],
    "audio": {
        "input": {
            "format": {"type": "audio/pcm", "rate": DEFAULT_SAMPLE_RATE},
            # Server defaults fill in the rest, so params can switch the type without leftover fields.
            "turn_detection": {"type": "server_vad"},
        },
        "output": {"format": {"type": "audio/pcm", "rate": DEFAULT_SAMPLE_RATE}},
    },
}

# Replay restores the conversation text but not the live audio state, so a restarted session can
# drift language or greet again.
_RESTART_INSTRUCTION = (
    "The connection was re-established mid-conversation. Continue seamlessly from the prior "
    "context: do not greet or re-introduce yourself, and keep replying in the language already in use."
)

_TOKEN_DETAILS = {
    "text_tokens": "text",
    "audio_tokens": "audio",
    "image_tokens": "image",
    "video_tokens": "video",
    "cached_tokens": "cache_read",
    "reasoning_tokens": "reasoning",
}


@dataclass
class _RealtimeSessionState:
    """Event and response state for one Realtime connection.

    Attributes:
        started_at: Monotonic time at which the connection opened.
        transcription_enabled: Whether OpenAI transcribes user speech.
        transcripts: Open transcript content IDs mapped to whether they have streamed a delta.
        assistant_parts: Last streamed item ID and content index per open assistant text or transcript.
        audio_ids: Open audio content IDs keyed by OpenAI response ID.
        responses: OpenAI responses created and not yet done.
        pending_tools: Tool call IDs awaiting results, retained across restarts.
        unacknowledged_inputs: Submitted input item IDs that OpenAI has not yet added to the conversation.
        speech_pending: Whether user speech started and OpenAI has not yet committed it.
        response_owed: Whether submitted input still needs a response.
        response_requested: Whether a response was requested and not yet created.
        response_lock: Serializes response requests.
    """

    started_at: float = field(default_factory=time.monotonic)
    transcription_enabled: bool = False
    transcripts: dict[str, bool] = field(default_factory=dict)
    assistant_parts: dict[str, tuple[str, int]] = field(default_factory=dict)
    audio_ids: dict[str, str] = field(default_factory=dict)
    responses: set[str] = field(default_factory=set)
    pending_tools: set[str] = field(default_factory=set)
    unacknowledged_inputs: set[str] = field(default_factory=set)
    speech_pending: bool = False
    response_owed: bool = False
    response_requested: bool = False
    response_lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class OpenAIRealtimeModel(BidiModel, AudioCapable, Restartable):
    """OpenAI Realtime provider using the OpenAI Python client.

    OpenAI's server voice activity detection ends user turns, creates their responses, and handles
    interruptions. The provider requests responses for messages and tool results, waiting while the
    user speaks, another response is active, or tool calls are pending.
    Restarts open a new session and replay conversation history.

    Services that speak the OpenAI Realtime protocol connect through ``url`` and ``auth_headers``.
    """

    def __init__(
        self,
        *,
        transcription_model_id: str | None,
        api_key: str | None = None,
        organization: str | None = None,
        project: str | None = None,
        url: str = OPENAI_REALTIME_URL,
        auth_headers: dict[str, str] | None = None,
        timeout_s: int = OPENAI_MAX_TIMEOUT_S,
        voice: str = "alloy",
        **model_config: Unpack[ModelConfig],
    ) -> None:
        """Initialize the provider and client without opening a connection.

        Args:
            transcription_model_id: Input transcription model identifier. Pass ``None`` to disable user transcription.
            api_key: OpenAI API key. Defaults to ``OPENAI_API_KEY``.
            organization: OpenAI organization. Defaults to ``OPENAI_ORGANIZATION``, then ``OPENAI_ORG_ID``.
            project: OpenAI project. Defaults to ``OPENAI_PROJECT``, then ``OPENAI_PROJECT_ID``.
            url: Realtime WebSocket endpoint, ending in ``/realtime``. Defaults to OpenAI's.
            auth_headers: Headers that authenticate the connection instead of an OpenAI API key, organization,
                and project.
            timeout_s: Maximum connection duration in seconds. Unless ``connection.restart_after_s`` is
                set, the agent restarts the connection 5 minutes before this limit, so a value of 300 or
                less disables the proactive restart.
            voice: Output voice identifier. Defaults to ``alloy``.
            **model_config: Model configuration.

        Raises:
            ValueError: If any of the following conditions apply:

                - Required model configuration fields are missing.
                - ``model_id`` is not a non-empty string.
                - ``url`` does not end in ``/realtime``.
                - ``auth_headers`` is combined with an API key, organization, or project.
                - The API key is missing.
                - ``timeout_s`` exceeds the maximum.
                - The configured audio formats are unsupported.
        """
        _validate_model_config(model_config)

        if not url.endswith("/realtime"):
            raise ValueError(f"url=<{url}> | url must end in /realtime")

        if auth_headers is None:
            self.api_key = api_key if api_key is not None else os.getenv("OPENAI_API_KEY")
            if not self.api_key:
                raise ValueError(
                    "OpenAI API key is required. Provide via api_key or set OPENAI_API_KEY environment variable."
                )

            env_organization = os.getenv("OPENAI_ORGANIZATION") or os.getenv("OPENAI_ORG_ID")
            env_project = os.getenv("OPENAI_PROJECT") or os.getenv("OPENAI_PROJECT_ID")
            self.organization = organization if organization is not None else env_organization
            self.project = project if project is not None else env_project
            self._headers: dict[str, str | Omit] = {}
        else:
            if api_key is not None or organization is not None or project is not None:
                raise ValueError("auth_headers replaces api_key, organization, and project")

            self.api_key = self.organization = self.project = None
            self._headers = {"Authorization": Omit(), "OpenAI-Organization": Omit(), "OpenAI-Project": Omit()}
            self._headers.update(auth_headers)

        self.timeout_s = timeout_s
        if timeout_s > OPENAI_MAX_TIMEOUT_S:
            raise ValueError(
                f"timeout_s=<{timeout_s}>, max_timeout_s=<{OPENAI_MAX_TIMEOUT_S}> | timeout exceeds max limit"
            )

        self._transcription_model_id = transcription_model_id
        self._voice = voice
        self._config: ModelConfig = {
            **model_config,
            "params": dict(model_config.get("params") or {}),
            "connection": {
                "restart_after_s": timeout_s - OPENAI_PROACTIVE_RESTART_MARGIN_S,
                **model_config.get("connection", {}),
            },
        }
        self._validate_audio_params(self._config["params"])
        self._audio_config: AudioConfig = {
            "input": {"format": "pcm", "sample_rate": DEFAULT_SAMPLE_RATE, "channels": 1},
            "output": {"format": "pcm", "sample_rate": DEFAULT_SAMPLE_RATE, "channels": 1},
        }

        # The client requires an API key even when auth_headers omit it, and appends /realtime to its base URL.
        self._client = AsyncOpenAI(
            api_key=self.api_key or "unused",
            organization=self.organization or None,
            project=self.project or None,
            websocket_base_url=url.removesuffix("/realtime"),
        )
        self._connection: AsyncRealtimeConnection | None = None
        self._connection_id: str | None = None
        self._state = _RealtimeSessionState()

    @override
    def update_config(self, **model_config: Unpack[ModelUpdateConfig]) -> None:  # type: ignore[override]
        """Update the model configuration, replacing each provided top-level setting.

        Args:
            **model_config: Configuration overrides.

        Raises:
            ValueError: If any of the following conditions apply:

                - The resulting configuration is missing required fields.
                - ``model_id`` is not a non-empty string.
                - The configured audio formats are unsupported.
        """
        _validate_model_config(self._config | model_config)
        if "params" in model_config:
            self._validate_audio_params(model_config["params"])

        self._config.update(model_config)

    @override
    def get_config(self) -> ModelConfig:
        """Return the model configuration by reference."""
        return self._config

    @override
    def get_audio_config(self) -> AudioConfig:
        """Return the audio configuration for input and output."""
        return self._audio_config

    @override
    async def start(
        self,
        system_prompt: str | None = None,
        tools: list[ToolSpec] | None = None,
        messages: Messages | None = None,
        **kwargs: Any,
    ) -> None:
        """Open a Realtime session and replay conversation history.

        Call ``stop()`` if startup fails or is cancelled after the connection opens.

        Args:
            system_prompt: System instructions for the model.
            tools: Tool specifications available to the model.
            messages: Conversation history to replay.
            **kwargs: Unused.

        Raises:
            RuntimeError: If the model is already started or the session configuration is rejected.
            ValueError: If turn detection, automatic responses, or interruption are disabled, or a history tool
                result contains unsupported content.
        """
        if self._connection_id is not None:
            raise RuntimeError("model already started | call stop before starting again")

        session_config = self._to_openai_session_config(system_prompt, tools)
        history = self._to_openai_history_items(messages)

        # Recent openai releases turn off compression, which saves over a third of audio bandwidth.
        self._connection = await self._client.realtime.connect(
            model=self.model_id,
            extra_headers=self._headers,
            websocket_connection_options={"compression": "deflate"},
        ).enter()
        self._connection_id = str(uuid4())
        self._state = _RealtimeSessionState(
            transcription_enabled=session_config["audio"]["input"]["transcription"] is not None
        )
        logger.debug("connection_id=<%s> | openai realtime connection opened", self._connection_id)

        await self._connection.session.update(session=cast(RealtimeSessionCreateRequestParam, session_config))
        await self._receive_session_update(self._connection, self._state)
        for item in history:
            await self._connection.conversation.item.create(item=item)

    @override
    async def restart(
        self,
        system_prompt: str | None = None,
        tools: list[ToolSpec] | None = None,
        messages: Messages | None = None,
        **restart_kwargs: Any,
    ) -> None:
        """Close the connection and open a new session that replays conversation history.

        OpenAI Realtime cannot resume a session, so pending tool calls carry over and a system
        message asks the new session to continue the conversation.

        Args:
            system_prompt: System instructions for the new connection.
            tools: Tool specifications for the new connection.
            messages: Conversation history to replay.
            **restart_kwargs: Unused.

        Raises:
            RuntimeError: If closing the connection fails.
            ValueError: If the new session configuration or history is invalid.
        """
        pending_tools = self._state.pending_tools.copy()
        await self.stop()
        await self.start(system_prompt, tools, messages, **restart_kwargs)
        self._state.pending_tools = pending_tools

        assert self._connection is not None
        restart_item: ConversationItemParam = {
            "type": "message",
            "role": "system",
            "content": [{"type": "input_text", "text": _RESTART_INSTRUCTION}],
        }
        try:
            await self._connection.conversation.item.create(item=restart_item)
        except Exception as error:
            logger.warning("error=<%s> | failed to send openai realtime restart instruction | continuing", error)

    @override
    async def stop(self) -> None:
        """Close the connection. Repeated calls are safe.

        Raises:
            RuntimeError: If closing the connection fails.
        """

        async def stop_connection() -> None:
            try:
                if self._connection is not None:
                    await self._connection.close()
            finally:
                self._connection = None
                self._connection_id = None

        await stop_all(stop_connection)

    @override
    async def send(self, content: BidiMessage | BidiContentDelta) -> None:
        """Send audio, user content, or tool results.

        Args:
            content: An audio delta or a message containing text, images, or tool results.

        Raises:
            RuntimeError: If the model is not started.
            ValueError: If the content is unsupported.
        """
        if self._connection_id is None:
            raise RuntimeError("model not started | call start before sending")

        if isinstance(content, BidiMessage):
            await self._send_blocks(content)
        elif isinstance(content, AudioDelta):
            await self._send_delta(content)
        else:
            raise ValueError(f"content_type={type(content)} | content not supported")

    @override
    async def receive(self) -> AsyncGenerator[BidiOutputEvent, None]:
        """Receive Strands events until the connection closes, times out, or fails.

        Each receiver stays on the connection it started with. After a restart or stop, it reads
        only that closed connection and requests no responses.

        Raises:
            RuntimeError: If the model is not started or OpenAI fails to transcribe user speech.
            ConnectionTimeoutError: If the connection reaches ``timeout_s``.
            ValueError: If tool arguments contain invalid JSON.
        """
        if self._connection_id is None:
            raise RuntimeError("model not started | call start before receiving")

        assert self._connection is not None
        connection, state = self._connection, self._state
        yield BidiConnectionStartEvent(connection_id=self._connection_id, model=self.model_id)

        while True:
            event = await self._receive(connection, state)
            for output_event in self._to_strands_events(state, event):
                yield output_event

            if event.type == "response.done" and connection is self._connection:
                await self._request_response(state)

    @staticmethod
    def _validate_audio_params(params: dict[str, Any] | None) -> None:
        audio = (params or {}).get("audio", {})
        for direction in ("input", "output"):
            audio_format = audio.get(direction, {}).get("format", {})

            format_type = audio_format.get("type", "audio/pcm")
            if format_type != "audio/pcm":
                raise ValueError(f"Unsupported audio format: {format_type}. Expected audio/pcm.")

            sample_rate = audio_format.get("rate", DEFAULT_SAMPLE_RATE)
            if sample_rate != DEFAULT_SAMPLE_RATE:
                raise ValueError(f"Unsupported sample rate: {sample_rate}. Expected {DEFAULT_SAMPLE_RATE}.")

    def _to_openai_session_config(self, system_prompt: str | None, tools: list[ToolSpec] | None) -> dict[str, Any]:
        """Apply direct options over the defaults, then ``params`` over both."""
        transcription = {"model": self._transcription_model_id} if self._transcription_model_id is not None else None
        options = {
            **({"instructions": system_prompt} if system_prompt else {}),
            **({"tools": [self._to_openai_tool(tool) for tool in tools]} if tools else {}),
            "audio": {"input": {"transcription": transcription}, "output": {"voice": self._voice}},
        }
        session_config = _merge_config(_merge_config(DEFAULT_SESSION_CONFIG, options), self._config.get("params") or {})

        turn_detection = session_config["audio"]["input"]["turn_detection"]
        if (
            turn_detection is None
            or not turn_detection.get("create_response", True)
            or not turn_detection.get("interrupt_response", True)
        ):
            raise ValueError(
                "OpenAIRealtimeModel requires turn detection with create_response=True and interrupt_response=True."
            )

        return session_config

    @staticmethod
    def _to_openai_tool(tool: ToolSpec) -> dict[str, Any]:
        schema = tool["inputSchema"].get("json", tool["inputSchema"])
        return {
            "type": "function",
            "name": tool["name"],
            "description": tool["description"],
            "parameters": json.loads(schema) if isinstance(schema, str) else schema,
        }

    def _to_openai_history_items(self, messages: Messages | None) -> list[ConversationItemParam]:
        """Convert tool calls and results to their own items, followed by each message's text.

        Call IDs are truncated to OpenAI's 32-character limit. Results without a call are skipped.
        """
        messages = messages or []
        call_ids = {
            block["toolUse"]["toolUseId"] for message in messages for block in message["content"] if "toolUse" in block
        }

        items: list[dict[str, Any]] = []
        for message in messages:
            text_type = "input_text" if message["role"] == "user" else "output_text"
            parts = []
            for block in message["content"]:
                if "text" in block:
                    parts.append({"type": text_type, "text": block["text"]})
                elif "toolUse" in block:
                    tool_use = block["toolUse"]
                    items.append(
                        {
                            "type": "function_call",
                            "call_id": tool_use["toolUseId"][:32],
                            "name": tool_use["name"],
                            "arguments": json.dumps(tool_use["input"]),
                        }
                    )
                elif "toolResult" in block:
                    tool_result = block["toolResult"]
                    output = self._to_openai_tool_output(tool_result["toolUseId"], tool_result["content"])
                    if tool_result["toolUseId"] in call_ids:
                        items.append(
                            {"type": "function_call_output", "call_id": tool_result["toolUseId"][:32], "output": output}
                        )

            if parts:
                items.append({"type": "message", "role": message["role"], "content": parts})

        return cast(list[ConversationItemParam], items)

    def _to_openai_input_items(self, message: BidiMessage) -> list[dict[str, Any]]:
        """Convert tool results to their own items, followed by one message with any text and images."""
        items: list[dict[str, Any]] = []
        parts: list[dict[str, Any]] = []
        for block in message.content:
            if isinstance(block, TextBlock):
                parts.append({"type": "input_text", "text": block.text})
            elif isinstance(block, ImageBlock):
                parts.append(self._to_openai_image(block))
            elif isinstance(block, ToolResultBlock):
                output = self._to_openai_tool_output(block.tool_use_id, block.content)
                items.append({"type": "function_call_output", "call_id": block.tool_use_id, "output": output})
            else:
                raise ValueError(f"content_type={type(block)} | content not supported by OpenAI Realtime")

        if parts:
            items.append({"type": "message", "role": "user", "content": parts})

        return [{"id": uuid4().hex, **item} for item in items]

    @staticmethod
    def _to_openai_image(block: ImageBlock) -> dict[str, Any]:
        image_bytes = block.source.get("bytes")
        if image_bytes is None:
            raise ValueError("image source must contain bytes for OpenAI Realtime")

        encoded = base64.b64encode(image_bytes).decode("utf-8")
        image: dict[str, Any] = {"type": "input_image", "image_url": f"data:image/{block.format};base64,{encoded}"}
        if block.detail is not None:
            image["detail"] = block.detail
        return image

    @staticmethod
    def _to_openai_tool_output(tool_use_id: str, content: list[ToolResultContent]) -> str:
        """Serialize text and JSON tool result content as a JSON array."""
        for part in content:
            if "text" not in part and "json" not in part:
                raise ValueError(
                    f"tool_use_id=<{tool_use_id}>, content_types=<{list(part)}> | "
                    "Content type not supported by OpenAI Realtime API"
                )

        return json.dumps(content)

    async def _send_delta(self, content: AudioDelta) -> None:
        assert self._connection is not None

        audio = content.source.get("bytes")
        if audio is None:
            raise ValueError("audio source must contain bytes for OpenAI Realtime")

        await self._connection.input_audio_buffer.append(audio=base64.b64encode(audio).decode("utf-8"))

    async def _send_blocks(self, message: BidiMessage) -> None:
        """Submit message items, then request a response once nothing else will produce one."""
        assert self._connection is not None

        items = self._to_openai_input_items(message)

        state = self._state
        for item in items:
            state.unacknowledged_inputs.add(item["id"])
            state.response_owed = True
            await self._connection.conversation.item.create(item=cast(ConversationItemParam, item))
            if item["type"] == "function_call_output":
                state.pending_tools.discard(item["call_id"])

        await self._request_response(state)

    async def _request_response(self, state: _RealtimeSessionState) -> None:
        """Request a response for submitted input unless speech, a response, or a tool call is pending."""
        assert self._connection is not None

        async with state.response_lock:
            if (
                not state.response_owed
                or state.speech_pending
                or state.response_requested
                or state.responses
                or state.pending_tools
            ):
                return

            state.response_owed = False
            state.response_requested = True
            # WebSocket ordering includes every submitted input in the requested response.
            state.unacknowledged_inputs.clear()
            try:
                await self._connection.response.create()
            except BaseException:
                state.response_owed = True
                state.response_requested = False
                raise

    async def _receive(self, connection: AsyncRealtimeConnection, state: _RealtimeSessionState) -> RealtimeServerEvent:
        """Receive one OpenAI event before the connection times out."""
        timeout = state.started_at + self.timeout_s - time.monotonic()
        try:
            return await asyncio.wait_for(connection.recv(), timeout)
        except asyncio.TimeoutError:
            raise ConnectionTimeoutError(f"timeout_s=<{self.timeout_s}>") from None

    async def _receive_session_update(self, connection: AsyncRealtimeConnection, state: _RealtimeSessionState) -> None:
        """Wait for the session configuration to apply, raising if the server rejects all of it."""
        while (event := await self._receive(connection, state)).type != "session.updated":
            if event.type == "error":
                raise RuntimeError(f"OpenAI Realtime rejected the session: {event.error.message}")

    def _to_strands_events(self, state: _RealtimeSessionState, event: RealtimeServerEvent) -> Iterator[BidiOutputEvent]:
        if event.type == "input_audio_buffer.speech_started":
            yield from self._to_strands_speech_start_event(state, event.item_id)
        elif event.type == "input_audio_buffer.committed":
            yield from self._to_strands_speech_commit_event(state, event.item_id)
        elif event.type == "conversation.item.added":
            yield from self._to_strands_item_added_event(state, event.item)
        elif event.type == "conversation.item.input_audio_transcription.delta":
            if event.delta:
                yield from self._to_strands_transcript_delta_events(state, "user", event.item_id, event.delta)
        elif event.type == "conversation.item.input_audio_transcription.completed":
            yield from self._to_strands_transcript_stop_events(state, "user", event.item_id, event.transcript)
        elif event.type == "conversation.item.input_audio_transcription.failed":
            raise RuntimeError(event.error.message or "Transcription failed.")
        elif event.type == "response.created":
            yield from self._to_strands_response_start_event(state, event.response)
        elif event.type == "response.done":
            yield from self._to_strands_response_stop_events(state, event.response)
        elif event.type == "response.content_part.added":
            if event.part.type == "audio":
                yield from self._to_strands_audio_start_event(state, event.response_id)
        elif event.type == "response.output_audio.delta":
            yield from self._to_strands_audio_delta_events(state, event.response_id, event.delta)
        elif event.type == "response.output_audio.done":
            yield from self._to_strands_audio_stop_event(state, event.response_id)
        elif event.type == "response.output_text.delta":
            if event.delta:
                yield from self._to_strands_text_delta_events(state, event)
        elif event.type == "response.output_audio_transcript.delta":
            if event.delta:
                yield from self._to_strands_output_transcript_delta_events(state, event)
        elif event.type == "response.output_item.done":
            yield from self._to_strands_tool_use_event(state, event.item)
        elif event.type == "error":
            self._handle_openai_error(state, event.error)

    def _to_strands_speech_start_event(self, state: _RealtimeSessionState, item_id: str) -> Iterator[BidiOutputEvent]:
        state.speech_pending = True

        if state.transcription_enabled:
            yield from self._to_strands_transcript_start_event(state, "user", item_id)

    def _to_strands_speech_commit_event(self, state: _RealtimeSessionState, item_id: str) -> Iterator[BidiOutputEvent]:
        """Open the user transcript of committed speech, which OpenAI answers itself."""
        state.speech_pending = False
        state.response_requested = True

        if state.transcription_enabled:
            yield from self._to_strands_transcript_start_event(state, "user", item_id)

    def _to_strands_item_added_event(
        self, state: _RealtimeSessionState, item: ConversationItem
    ) -> Iterator[BidiOutputEvent]:
        """Acknowledge submitted input and open the user transcript of added speech."""
        if item.id is None:
            return

        state.unacknowledged_inputs.discard(item.id)

        is_speech = item.type == "message" and any(part.type == "input_audio" for part in item.content)
        if state.transcription_enabled and is_speech:
            yield from self._to_strands_transcript_start_event(state, "user", item.id)

    def _to_strands_response_start_event(
        self, state: _RealtimeSessionState, response: RealtimeResponse
    ) -> Iterator[BidiOutputEvent]:
        """Start a response, which includes the inputs OpenAI has acknowledged."""
        if response.id is None or response.id in state.responses:
            return

        state.responses.add(response.id)
        state.response_requested = False
        state.response_owed = bool(state.unacknowledged_inputs)

        yield BidiResponseStartEvent(response.id)

    def _to_strands_response_stop_events(
        self, state: _RealtimeSessionState, response: RealtimeResponse
    ) -> Iterator[BidiOutputEvent]:
        """Close the response's audio, transcript, and text, then report usage and stop the response."""
        if response.id is None or response.id not in state.responses:
            return

        state.responses.remove(response.id)

        details = response.status_details
        if response.status == "cancelled" and details is not None and details.reason == "turn_detected":
            yield BidiBargeInEvent()

        yield from self._to_strands_audio_stop_event(state, response.id)

        parts = [
            part
            for item in response.output or []
            if item.type == "message" and item.role == "assistant"
            for part in item.content
        ]
        transcripts = [part.transcript or "" for part in parts if part.type == "output_audio"]
        texts = [part.text or "" for part in parts if part.type == "output_text"]
        yield from self._to_strands_output_transcript_stop_events(state, response.id, transcripts)
        yield from self._to_strands_text_stop_events(state, f"{response.id}:text", texts)

        if response.usage is not None:
            yield self._to_strands_usage_event(response.usage)

        yield BidiResponseStopEvent(response.id)

    def _to_strands_audio_start_event(
        self, state: _RealtimeSessionState, response_id: str
    ) -> Iterator[BidiOutputEvent]:
        if response_id not in state.audio_ids:
            state.audio_ids[response_id] = str(uuid4())
            yield BidiAudioStartEvent(state.audio_ids[response_id])

    def _to_strands_audio_delta_events(
        self, state: _RealtimeSessionState, response_id: str, audio: str
    ) -> Iterator[BidiOutputEvent]:
        yield from self._to_strands_audio_start_event(state, response_id)

        audio_config = self._audio_config["output"]
        yield BidiAudioDeltaEvent(
            audio=audio,
            format=audio_config["format"],
            sample_rate=audio_config["sample_rate"],
            channels=audio_config["channels"],
            content_id=state.audio_ids[response_id],
        )

    def _to_strands_audio_stop_event(self, state: _RealtimeSessionState, response_id: str) -> Iterator[BidiOutputEvent]:
        audio_id = state.audio_ids.pop(response_id, None)
        if audio_id is not None:
            yield BidiAudioStopEvent(audio_id)

    def _to_strands_text_delta_events(
        self, state: _RealtimeSessionState, event: ResponseTextDeltaEvent
    ) -> Iterator[BidiOutputEvent]:
        content_id = f"{event.response_id}:text"
        if content_id not in state.assistant_parts:
            yield BidiTextStartEvent(content_id)

        yield BidiTextDeltaEvent(self._to_strands_assistant_delta(state, content_id, event), content_id)

    def _to_strands_text_stop_events(
        self, state: _RealtimeSessionState, content_id: str, texts: list[str]
    ) -> Iterator[BidiOutputEvent]:
        """Close streamed text, or emit completed text that was not streamed."""
        if state.assistant_parts.pop(content_id, None) is None:
            if not texts:
                return

            yield BidiTextStartEvent(content_id)
            if text := "\n\n".join(texts):
                yield BidiTextDeltaEvent(text, content_id)

        yield BidiTextStopEvent(content_id)

    def _to_strands_output_transcript_delta_events(
        self, state: _RealtimeSessionState, event: ResponseAudioTranscriptDeltaEvent
    ) -> Iterator[BidiOutputEvent]:
        content_id = event.response_id
        delta = self._to_strands_assistant_delta(state, content_id, event)
        yield from self._to_strands_transcript_delta_events(state, "assistant", content_id, delta)

    def _to_strands_output_transcript_stop_events(
        self, state: _RealtimeSessionState, content_id: str, transcripts: list[str]
    ) -> Iterator[BidiOutputEvent]:
        """Close the streamed transcript, or emit a completed transcript that was not streamed."""
        if state.assistant_parts.pop(content_id, None) is None and not transcripts:
            return

        yield from self._to_strands_transcript_stop_events(state, "assistant", content_id, "\n\n".join(transcripts))

    @staticmethod
    def _to_strands_assistant_delta(
        state: _RealtimeSessionState,
        content_id: str,
        event: ResponseTextDeltaEvent | ResponseAudioTranscriptDeltaEvent,
    ) -> str:
        """Record the streamed content part, separating a new part from the previous one."""
        part = (event.item_id, event.content_index)
        previous_part = state.assistant_parts.get(content_id, part)
        state.assistant_parts[content_id] = part

        return event.delta if previous_part == part else f"\n\n{event.delta}"

    def _to_strands_transcript_start_event(
        self, state: _RealtimeSessionState, role: Role, content_id: str
    ) -> Iterator[BidiOutputEvent]:
        if content_id not in state.transcripts:
            state.transcripts[content_id] = False
            yield BidiTranscriptStartEvent(role, content_id)

    def _to_strands_transcript_delta_events(
        self, state: _RealtimeSessionState, role: Role, content_id: str, delta: str
    ) -> Iterator[BidiOutputEvent]:
        yield from self._to_strands_transcript_start_event(state, role, content_id)

        state.transcripts[content_id] = True
        yield BidiTranscriptDeltaEvent(delta, role, content_id)

    def _to_strands_transcript_stop_events(
        self, state: _RealtimeSessionState, role: Role, content_id: str, transcript: str
    ) -> Iterator[BidiOutputEvent]:
        """Close a transcript, emitting the completed transcript if no deltas were streamed."""
        yield from self._to_strands_transcript_start_event(state, role, content_id)

        streamed = state.transcripts.pop(content_id)
        if transcript and not streamed:
            yield BidiTranscriptDeltaEvent(transcript, role, content_id)

        yield BidiTranscriptStopEvent(role, content_id)

    def _to_strands_tool_use_event(
        self, state: _RealtimeSessionState, item: ConversationItem
    ) -> Iterator[BidiOutputEvent]:
        if item.type != "function_call" or item.status != "completed" or item.call_id is None:
            return

        tool_use: ToolUse = {"toolUseId": item.call_id, "name": item.name, "input": json.loads(item.arguments)}
        state.pending_tools.add(tool_use["toolUseId"])
        yield BidiToolUseBlocksEvent([tool_use])

    def _to_strands_usage_event(self, usage: RealtimeResponseUsage) -> BidiUsageEvent:
        return BidiUsageEvent(
            input_tokens=usage.input_tokens or 0,
            output_tokens=usage.output_tokens or 0,
            total_tokens=usage.total_tokens or 0,
            input_token_details=self._to_strands_token_details(usage.input_token_details),
            output_token_details=self._to_strands_token_details(usage.output_token_details),
        )

    @staticmethod
    def _to_strands_token_details(
        details: RealtimeResponseUsageInputTokenDetails | RealtimeResponseUsageOutputTokenDetails | None,
    ) -> TokenDetails | None:
        """Map OpenAI's token counts, including ones the installed client does not declare."""
        token_details = {
            name: value for key, name in _TOKEN_DETAILS.items() if (value := getattr(details, key, None)) is not None
        }
        return cast(TokenDetails, token_details) if token_details else None

    @staticmethod
    def _handle_openai_error(state: _RealtimeSessionState, error: RealtimeError) -> None:
        """Retry a response request that raced a voice response, and log other errors without raising."""
        if error.code == "conversation_already_has_active_response":
            state.response_requested = False
            state.response_owed = True
        else:
            logger.error("error=<%s> | openai realtime error", error)
