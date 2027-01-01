"""Google Gemini Live model provider using the Google GenAI SDK."""

import base64
import logging
from collections.abc import AsyncGenerator, Iterator
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from typing import Any, cast
from uuid import uuid4

from google import genai
from google.genai import types as genai_types
from google.genai.live import AsyncSession
from typing_extensions import Unpack, override

from ...models._validation import validate_config_keys
from ...types.content import Messages, TextBlock
from ...types.media import ImageBlock
from ...types.tools import ToolResultBlock, ToolSpec, ToolUse
from .._async import stop_all, stop_on_failure
from ..types.content import BidiContentDelta, BidiMessage
from ..types.events import (
    BidiAudioDeltaEvent,
    BidiAudioStartEvent,
    BidiAudioStopEvent,
    BidiBargeInEvent,
    BidiConnectionStartEvent,
    BidiOutputEvent,
    BidiReasoningDeltaEvent,
    BidiReasoningStartEvent,
    BidiReasoningStopEvent,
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
    TokenDetails,
)
from ..types.media import AudioDelta
from .configs import (
    AudioConfig,
    GoogleGeminiLiveAudioConfig,
    GoogleGeminiLiveAudioStreamConfig,
    ModelConfig,
    ModelUpdateConfig,
    _merge_config,
    _validate_model_config,
)
from .model import AudioCapable, BidiModel, ConnectionTimeoutError, Restartable

logger = logging.getLogger(__name__)


@dataclass
class _GeminiSessionState:
    """Event and turn state for one Gemini Live connection.

    Attributes:
        response_id: Active Strands response ID.
        audio_id: Active Strands audio content ID.
        text_stop: Stop event for the open text or reasoning stream.
        output_transcript_id: Open assistant transcript content ID.
        input_id: Latest open user transcript content ID.
        input_ids: Open user transcript content IDs.
        response_input_ids: User transcript content IDs that close with the active response.
        activity_input_id: User transcript content ID opened by the latest voice activity.
        interrupted: Whether the user interrupted the active response.
        tool_names: Tool names keyed by pending call ID, retained across restarts.
    """

    response_id: str | None = None
    audio_id: str | None = None
    text_stop: BidiTextStopEvent | BidiReasoningStopEvent | None = None
    output_transcript_id: str | None = None
    input_id: str | None = None
    input_ids: set[str] = field(default_factory=set)
    response_input_ids: list[str] = field(default_factory=list)
    activity_input_id: str | None = None
    interrupted: bool = False
    tool_names: dict[str, str] = field(default_factory=dict)


class GoogleGeminiLiveModel(BidiModel, AudioCapable, Restartable):
    """Google Gemini Live provider using the Google GenAI SDK.

    Gemini's voice activity detection ends user turns and handles interruptions.
    Restarts resume the session through its resumption handle, or replay conversation
    history in a new session when no handle is available.
    """

    def __init__(
        self,
        *,
        client_args: dict[str, Any] | None = None,
        audio: GoogleGeminiLiveAudioConfig | None = None,
        voice: str | None = None,
        **model_config: Unpack[ModelConfig],
    ) -> None:
        """Initialize the provider and client without opening a connection.

        Args:
            client_args: Keyword arguments for ``google.genai.Client``.
            audio: Audio configuration. Defaults to a 16000 Hz input sample rate.
            voice: Prebuilt output voice name. Omission uses the API default.
            **model_config: Model configuration.

        Raises:
            ValueError: If any of the following conditions apply:

                - Required model configuration fields are missing.
                - ``model_id`` is not a non-empty string.
                - The input sample rate is not positive.
        """
        _validate_model_config(model_config)

        audio = audio or {}
        validate_config_keys(audio, GoogleGeminiLiveAudioConfig)
        input_audio = audio.get("input", {"sample_rate": 16000})
        validate_config_keys(input_audio, GoogleGeminiLiveAudioStreamConfig)
        sample_rate = input_audio["sample_rate"]
        if sample_rate <= 0:
            raise ValueError(f"Unsupported sample rate: {sample_rate}. Expected a positive value.")

        self._voice = voice
        self._config: ModelConfig = {
            **model_config,
            "params": dict(model_config.get("params") or {}),
            # Gemini closes a connection after about 10 minutes.
            "connection": {"restart_after_s": 540, **model_config.get("connection", {})},
        }
        self._audio_config: AudioConfig = {
            "input": {"format": "pcm", "sample_rate": sample_rate, "channels": 1},
            "output": {"format": "pcm", "sample_rate": 24000, "channels": 1},
        }

        self.client_args = dict(client_args or {})
        self._client = genai.Client(**self.client_args)
        self._session_context: AbstractAsyncContextManager[AsyncSession] | None = None
        self._session: AsyncSession | None = None
        self._session_handle: str | None = None
        self._connection_id: str | None = None
        self._state = _GeminiSessionState()

    @override
    def update_config(self, **model_config: Unpack[ModelUpdateConfig]) -> None:  # type: ignore[override]
        """Update the model configuration, replacing each provided top-level setting.

        Args:
            **model_config: Configuration overrides.

        Raises:
            ValueError: If any of the following conditions apply:

                - The resulting configuration is missing required fields.
                - ``model_id`` is not a non-empty string.
        """
        _validate_model_config(self._config | model_config)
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
        """Open a Gemini Live session, resuming one when given its handle.

        Args:
            system_prompt: System instructions for the model.
            tools: Tool specifications available to the model.
            messages: Conversation history to replay. Only text blocks are included, and a resumed
                session keeps its own history.
            **kwargs: ``live_session_handle`` resumes that session.

        Raises:
            RuntimeError: If the model is already started.
        """
        if self._connection_id is not None:
            raise RuntimeError("model already started | call stop before starting again")

        handle = kwargs.get("live_session_handle")
        if handle is None:
            self._session_handle = None

        history = self._to_google_history(messages) if handle is None else []
        session_config = self._to_google_session_config(system_prompt, tools, handle, bool(history))
        session_context = self._client.aio.live.connect(
            model=self.model_id, config=cast(genai_types.LiveConnectConfigOrDict, session_config)
        )
        self._session = await session_context.__aenter__()
        self._session_context = session_context
        self._connection_id = str(uuid4())
        self._state = _GeminiSessionState()

        async with stop_on_failure(self.stop):
            if history:
                await self._session.send_client_content(turns=history, turn_complete=True)

    @override
    async def restart(
        self,
        system_prompt: str | None = None,
        tools: list[ToolSpec] | None = None,
        messages: Messages | None = None,
        **restart_kwargs: Any,
    ) -> None:
        """Close the connection and resume the session through its handle.

        Without a handle, or when Gemini refuses it, a new session replays conversation history.
        Pending tool calls carry over either way.

        Args:
            system_prompt: System instructions for the new connection.
            tools: Tool specifications for the new connection.
            messages: Conversation history, replayed only in a new session.
            **restart_kwargs: ``live_session_handle`` overrides the latest tracked handle.

        Raises:
            RuntimeError: If closing the connection fails.
        """
        handle = restart_kwargs.pop("live_session_handle", None) or self._session_handle
        tool_names = self._state.tool_names.copy()
        await self.stop()

        if handle is not None:
            try:
                await self.start(system_prompt, tools, live_session_handle=handle, **restart_kwargs)
            except Exception as error:
                logger.warning("error=<%s> | gemini resume failed | starting a new session", error)
                handle = None

        if handle is None:
            await self.start(system_prompt, tools, messages, **restart_kwargs)

        self._state.tool_names = tool_names

    @override
    async def stop(self) -> None:
        """Close the connection. Repeated calls are safe.

        Raises:
            RuntimeError: If closing the connection fails.
        """

        async def stop_connection() -> None:
            try:
                if self._session_context is not None:
                    await self._session_context.__aexit__(None, None, None)
            finally:
                self._session_context = None
                self._session = None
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
        """Receive Strands events until the connection closes or fails.

        Each receiver stays on the connection it started with.

        Raises:
            RuntimeError: If the model is not started.
            ConnectionTimeoutError: If Gemini announces that it will close the connection.
        """
        if self._connection_id is None:
            raise RuntimeError("model not started | call start before receiving")

        assert self._session is not None
        session, state = self._session, self._state
        yield BidiConnectionStartEvent(connection_id=self._connection_id, model=self.model_id)

        # The SDK ends each receive() at a turn boundary.
        while True:
            async for message in session.receive():
                for event in self._to_strands_events(state, message):
                    yield event

    def _to_google_session_config(
        self, system_prompt: str | None, tools: list[ToolSpec] | None, handle: str | None, has_history: bool
    ) -> dict[str, Any]:
        """Merge ``params`` over the defaults and direct options."""
        session_config = {
            "response_modalities": ["AUDIO"],
            "input_audio_transcription": {},
            "output_audio_transcription": {},
            # Compression lifts the session length cap, so resumed sessions can continue.
            "context_window_compression": {"sliding_window": {}},
            "session_resumption": {"handle": handle},
            # Vertex AI doesn't support history_config.
            **(
                {"history_config": {"initial_history_in_client_content": True}}
                if has_history and not self._client.vertexai
                else {}
            ),
            **({"system_instruction": system_prompt} if system_prompt else {}),
            **({"tools": [self._to_google_tool(tools)]} if tools else {}),
            **(
                {"speech_config": {"voice_config": {"prebuilt_voice_config": {"voice_name": self._voice}}}}
                if self._voice is not None
                else {}
            ),
        }
        return _merge_config(session_config, self._config.get("params") or {})

    def _to_google_tool(self, tools: list[ToolSpec]) -> genai_types.Tool:
        declarations = []
        for tool in tools:
            declaration = genai_types.FunctionDeclaration(name=tool["name"], description=tool["description"])
            # Gemini 2.5 on the Gemini API accepts parameters_json_schema but ignores it.
            if "2.5" in self.model_id:
                declaration.parameters = genai_types.Schema.model_validate(tool["inputSchema"]["json"])
            else:
                declaration.parameters_json_schema = tool["inputSchema"]["json"]
            declarations.append(declaration)

        return genai_types.Tool(function_declarations=declarations)

    @staticmethod
    def _to_google_history(messages: Messages | None) -> list[genai_types.Content | genai_types.ContentDict]:
        """Include only history text."""
        history: list[genai_types.Content | genai_types.ContentDict] = []
        for message in messages or []:
            parts = [genai_types.Part(text=block["text"]) for block in message["content"] if "text" in block]
            if parts:
                role = "model" if message["role"] == "assistant" else "user"
                history.append(genai_types.Content(role=role, parts=parts))

        return history

    def _to_google_input(
        self, message: BidiMessage
    ) -> tuple[list[genai_types.Part], list[genai_types.FunctionResponse]]:
        """Convert text and images to parts, and tool results to function responses."""
        parts = []
        responses = []
        for block in message.content:
            if isinstance(block, TextBlock):
                parts.append(genai_types.Part(text=block.text))
            elif isinstance(block, ImageBlock):
                image_bytes = block.source.get("bytes")
                if image_bytes is None:
                    raise ValueError("image source must contain bytes for Gemini Live")
                parts.append(genai_types.Part.from_bytes(data=image_bytes, mime_type=f"image/{block.format}"))
            elif isinstance(block, ToolResultBlock):
                responses.append(self._to_google_function_response(block))
            else:
                raise ValueError(f"content_type={type(block)} | content not supported by Gemini Live")

        return parts, responses

    def _to_google_function_response(self, block: ToolResultBlock) -> genai_types.FunctionResponse:
        """Unwrap a single text or JSON result, and send several as a ``result`` list."""
        for part in block.content:
            if "text" not in part and "json" not in part:
                raise ValueError(
                    f"tool_use_id=<{block.tool_use_id}>, content_types=<{list(part)}> | "
                    "Content type not supported by Gemini Live API"
                )

        response = cast(dict[str, Any], block.content[0]) if len(block.content) == 1 else {"result": block.content}
        return genai_types.FunctionResponse(
            id=block.tool_use_id, name=self._state.tool_names[block.tool_use_id], response=response
        )

    async def _send_delta(self, content: AudioDelta) -> None:
        assert self._session is not None

        audio = content.source.get("bytes")
        if audio is None:
            raise ValueError("audio source must contain bytes for Gemini Live")

        mime_type = f"audio/pcm;rate={self._audio_config['input']['sample_rate']}"
        await self._session.send_realtime_input(audio=genai_types.Blob(data=audio, mime_type=mime_type))

    async def _send_blocks(self, message: BidiMessage) -> None:
        """Submit tool results, then any text and images as one completed user turn."""
        assert self._session is not None

        parts, responses = self._to_google_input(message)
        if responses:
            await self._session.send_tool_response(function_responses=responses)
            for response in responses:
                self._state.tool_names.pop(cast(str, response.id), None)

        if parts:
            await self._session.send_client_content(
                turns=genai_types.Content(role="user", parts=parts), turn_complete=True
            )

    def _to_strands_events(
        self, state: _GeminiSessionState, message: genai_types.LiveServerMessage
    ) -> Iterator[BidiOutputEvent]:
        """Open user transcripts, then the response, then convert content in receive order."""
        if message.go_away:
            raise ConnectionTimeoutError(message.go_away.model_dump_json(), live_session_handle=self._session_handle)

        update = message.session_resumption_update
        if update and update.resumable and update.new_handle:
            self._session_handle = update.new_handle
            logger.debug("session_handle=<%s> | updating gemini session handle", self._session_handle)

        content = message.server_content or genai_types.LiveServerContent()
        audio = message.data
        yield from self._to_strands_input_start_events(state, message, content)
        if state.response_id is None and self._has_model_output(message, content, audio):
            state.response_id = str(uuid4())
            state.response_input_ids = [state.input_id] if state.input_id is not None else []
            yield BidiResponseStartEvent(state.response_id)

        if content.interrupted:
            yield BidiBargeInEvent()

        yield from self._to_strands_input_transcript_events(state, content)
        yield from self._to_strands_output_transcript_events(state, content)
        yield from self._to_strands_text_events(state, content)
        yield from self._to_strands_audio_events(state, audio)
        yield from self._to_strands_tool_use_events(state, message)
        if message.usage_metadata:
            yield self._to_strands_usage_event(message.usage_metadata)

        if content.interrupted and state.response_id is not None:
            state.interrupted = True
        if state.audio_id is not None and (content.interrupted or content.turn_complete or content.generation_complete):
            yield BidiAudioStopEvent(state.audio_id)
            state.audio_id = None
        if content.turn_complete:
            yield from self._to_strands_response_stop_events(state)

    @staticmethod
    def _has_model_output(
        message: genai_types.LiveServerMessage, content: genai_types.LiveServerContent, audio: bytes | None
    ) -> bool:
        output_transcript = content.output_transcription
        parts = content.model_turn.parts if content.model_turn else None
        return bool(
            audio
            or (message.tool_call and message.tool_call.function_calls)
            or (output_transcript and output_transcript.text)
            or any(part.text for part in parts or [])
        )

    def _to_strands_input_start_events(
        self,
        state: _GeminiSessionState,
        message: genai_types.LiveServerMessage,
        content: genai_types.LiveServerContent,
    ) -> Iterator[BidiOutputEvent]:
        """Open a user transcript for new voice activity or for transcript text without one."""
        activity = message.voice_activity
        if activity and activity.voice_activity_type == genai_types.VoiceActivityType.ACTIVITY_START:
            if state.input_id is None or state.input_id == state.activity_input_id:
                yield self._to_strands_input_start_event(state)
            state.activity_input_id = state.input_id

        input_transcript = content.input_transcription
        if input_transcript and input_transcript.text and state.input_id is None:
            start_event = self._to_strands_input_start_event(state)
            yield start_event
            # Without a voice activity boundary, late transcript text closes with the current response.
            if state.response_id is not None and not state.interrupted and not content.interrupted:
                state.response_input_ids.append(start_event.content_id)

    def _to_strands_input_transcript_events(
        self, state: _GeminiSessionState, content: genai_types.LiveServerContent
    ) -> Iterator[BidiOutputEvent]:
        input_transcript = content.input_transcription
        if input_transcript is None or state.input_id is None:
            return

        if input_transcript.text:
            logger.debug("text_length=<%d> | gemini input transcription detected", len(input_transcript.text))
            yield BidiTranscriptDeltaEvent(input_transcript.text, "user", state.input_id)
        if input_transcript.finished is True:
            yield self._to_strands_input_stop_event(state, state.input_id)

    @staticmethod
    def _to_strands_output_transcript_events(
        state: _GeminiSessionState, content: genai_types.LiveServerContent
    ) -> Iterator[BidiOutputEvent]:
        output_transcript = content.output_transcription
        if output_transcript is None or not output_transcript.text:
            return

        logger.debug("text_length=<%d> | gemini output transcription detected", len(output_transcript.text))
        if state.output_transcript_id is None:
            state.output_transcript_id = str(uuid4())
            yield BidiTranscriptStartEvent("assistant", state.output_transcript_id)

        yield BidiTranscriptDeltaEvent(output_transcript.text, "assistant", state.output_transcript_id)

    def _to_strands_text_events(
        self, state: _GeminiSessionState, content: genai_types.LiveServerContent
    ) -> Iterator[BidiOutputEvent]:
        """Stream text and thought parts, opening a new stream when the kind changes."""
        parts = content.model_turn.parts if content.model_turn else None
        for part in parts or []:
            if not part.text:
                continue

            reasoning = part.thought is True
            stop_event = BidiReasoningStopEvent if reasoning else BidiTextStopEvent
            if not isinstance(state.text_stop, stop_event):
                yield from self._to_strands_text_stop_event(state)
                state.text_stop = stop_event(str(uuid4()))
                yield (BidiReasoningStartEvent if reasoning else BidiTextStartEvent)(state.text_stop.content_id)

            yield (BidiReasoningDeltaEvent if reasoning else BidiTextDeltaEvent)(part.text, state.text_stop.content_id)

    @staticmethod
    def _to_strands_text_stop_event(state: _GeminiSessionState) -> Iterator[BidiOutputEvent]:
        if state.text_stop is not None:
            yield state.text_stop
            state.text_stop = None

    def _to_strands_audio_events(self, state: _GeminiSessionState, audio: bytes | None) -> Iterator[BidiOutputEvent]:
        if not audio:
            return

        if state.audio_id is None:
            state.audio_id = str(uuid4())
            yield BidiAudioStartEvent(state.audio_id)

        audio_config = self._audio_config["output"]
        yield BidiAudioDeltaEvent(
            audio=base64.b64encode(audio).decode("utf-8"),
            format=audio_config["format"],
            sample_rate=audio_config["sample_rate"],
            channels=audio_config["channels"],
            content_id=state.audio_id,
        )

    @staticmethod
    def _to_strands_tool_use_events(
        state: _GeminiSessionState, message: genai_types.LiveServerMessage
    ) -> Iterator[BidiOutputEvent]:
        calls = message.tool_call.function_calls if message.tool_call else None
        if not calls:
            return

        tool_uses: list[ToolUse] = [
            {"toolUseId": cast(str, call.id), "name": cast(str, call.name), "input": call.args or {}} for call in calls
        ]
        state.tool_names.update((tool_use["toolUseId"], tool_use["name"]) for tool_use in tool_uses)
        yield BidiToolUseBlocksEvent(tool_uses)

    def _to_strands_response_stop_events(self, state: _GeminiSessionState) -> Iterator[BidiOutputEvent]:
        """Close the response's user transcripts, text, and assistant transcript, then stop the response."""
        if state.response_id is None:
            input_ids = [state.input_id] if state.input_id is not None else []
        else:
            input_ids = state.response_input_ids

        for input_id in input_ids:
            if input_id in state.input_ids:
                yield self._to_strands_input_stop_event(state, input_id)

        if state.response_id is None:
            return

        yield from self._to_strands_text_stop_event(state)
        if state.output_transcript_id is not None:
            yield BidiTranscriptStopEvent("assistant", state.output_transcript_id)

        yield BidiResponseStopEvent(state.response_id)
        state.response_id = None
        state.output_transcript_id = None
        state.interrupted = False

    @staticmethod
    def _to_strands_input_start_event(state: _GeminiSessionState) -> BidiTranscriptStartEvent:
        state.input_id = str(uuid4())
        state.input_ids.add(state.input_id)
        return BidiTranscriptStartEvent("user", state.input_id)

    @staticmethod
    def _to_strands_input_stop_event(state: _GeminiSessionState, input_id: str) -> BidiTranscriptStopEvent:
        """Close one user transcript without closing a newer one."""
        state.input_ids.remove(input_id)
        if state.input_id == input_id:
            state.input_id = None
        return BidiTranscriptStopEvent("user", input_id)

    def _to_strands_usage_event(self, usage: genai_types.UsageMetadata) -> BidiUsageEvent:
        input_details = self._to_strands_token_details(usage.prompt_tokens_details)
        output_details = self._to_strands_token_details(usage.response_tokens_details)
        if usage.cached_content_token_count is not None:
            input_details["cache_read"] = usage.cached_content_token_count
        if usage.thoughts_token_count is not None:
            output_details["reasoning"] = usage.thoughts_token_count

        return BidiUsageEvent(
            input_tokens=usage.prompt_token_count or 0,
            output_tokens=usage.response_token_count or 0,
            total_tokens=usage.total_token_count or 0,
            input_token_details=input_details or None,
            output_token_details=output_details or None,
        )

    @staticmethod
    def _to_strands_token_details(details: list[genai_types.ModalityTokenCount] | None) -> TokenDetails:
        names = {"TEXT": "text", "AUDIO": "audio", "IMAGE": "image", "VIDEO": "video"}
        token_details = {
            names[detail.modality]: detail.token_count
            for detail in details or []
            if detail.modality in names and detail.token_count is not None
        }
        return cast(TokenDetails, token_details)
