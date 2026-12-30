"""Send and receive audio and text over a WebRTC peer connection.

Reads user audio from the remote peer's audio track and sends agent audio on a local track using aiortc. Agent audio
is queued on the server and sent in real time, so if a user barges in, clearing the queue stops playback. A data
channel labeled ``strands`` carries typed text to the agent and transcripts back to the remote peer.

Requires Python 3.12+ and aiortc (pip install strands-agents[bidi-webrtc]).
"""

import asyncio
import base64
import fractions
import json
import logging
import time
from typing import TYPE_CHECKING, Any, Literal, cast

from aiortc import MediaStreamTrack, RTCDataChannel, RTCPeerConnection
from av import AudioFrame, AudioResampler

from ..models.configs import AudioStreamConfig
from ..models.model import AudioCapable
from ..types.events import (
    AudioChannel,
    BidiAudioDeltaEvent,
    BidiBargeInEvent,
    BidiOutputEvent,
    BidiTranscriptBlockEvent,
    BidiTranscriptDeltaEvent,
    BidiTranscriptStartEvent,
    BidiTranscriptStopEvent,
)
from ..types.io import InputStream, OutputStream
from ..types.media import AudioDelta

if TYPE_CHECKING:
    from ..agent.agent import BidiAgent

logger = logging.getLogger(__name__)

_LAYOUTS = {1: "mono", 2: "stereo"}


def _get_audio_config(agent: "BidiAgent", stream: Literal["input", "output"]) -> AudioStreamConfig:
    """Return the model's PCM format for one direction."""
    if not isinstance(agent.model, AudioCapable):
        raise TypeError("WebRTCIO requires a model that implements AudioCapable")

    config = agent.model.get_audio_config()[stream]
    if config["format"] != "pcm":
        raise ValueError(f"WebRTCIO requires signed 16-bit PCM, received {config['format']}")

    return config


def _to_frame(data: bytes, sample_rate: int, channels: AudioChannel) -> AudioFrame:
    """Wrap 16-bit PCM in an audio frame."""
    frame = AudioFrame(format="s16", layout=_LAYOUTS[channels], samples=len(data) // (2 * channels))
    frame.planes[0].update(data)
    frame.sample_rate = sample_rate
    return frame


def _to_bytes(frame: AudioFrame) -> bytes:
    """Return the 16-bit PCM in an audio frame, without the plane's padding."""
    return bytes(frame.planes[0])[: frame.samples * frame.layout.nb_channels * 2]


class _AudioTrack(MediaStreamTrack):
    """Local audio track that sends queued agent audio in real time and silence when the queue is empty."""

    kind = "audio"

    SAMPLE_RATE = 48000
    _SAMPLES = 960

    def __init__(self) -> None:
        """Initialize an empty audio queue."""
        super().__init__()
        self._data = bytearray()
        self._timestamp = 0
        self._start: float | None = None

    def put(self, data: bytes) -> None:
        """Queue mono 16-bit PCM at the track's sample rate."""
        self._data.extend(data)

    def clear(self) -> None:
        """Drop queued audio."""
        self._data.clear()

    async def recv(self) -> AudioFrame:
        """Return the next 20 ms frame once it is due."""
        if self._start is None:
            self._start = time.monotonic()
        else:
            self._timestamp += self._SAMPLES
            await asyncio.sleep(self._start + self._timestamp / self.SAMPLE_RATE - time.monotonic())

        size = self._SAMPLES * 2
        data = bytes(self._data[:size]).ljust(size, b"\x00")
        del self._data[:size]

        frame = _to_frame(data, self.SAMPLE_RATE, 1)
        frame.pts = self._timestamp
        frame.time_base = fractions.Fraction(1, self.SAMPLE_RATE)
        return frame


class _TextChannel:
    """The remote peer's ``strands`` data channel: typed text in, transcripts out."""

    _LABEL = "strands"

    def __init__(self, peer_connection: RTCPeerConnection) -> None:
        """Listen for the remote peer to open the channel."""
        self._channel: RTCDataChannel | None = None
        self._texts: asyncio.Queue[str] = asyncio.Queue()
        peer_connection.on("datachannel", self._on_datachannel)

    async def receive(self) -> str:
        """Return the next text message from the remote peer."""
        return await self._texts.get()

    def send(self, event: BidiOutputEvent) -> None:
        """Send an event as JSON if the channel is open."""
        if self._channel is not None and self._channel.readyState == "open":
            self._channel.send(json.dumps(event))

    def _on_datachannel(self, channel: RTCDataChannel) -> None:
        if channel.label == self._LABEL:
            self._channel = channel
            channel.on("message", self._on_message)

    def _on_message(self, message: str | bytes) -> None:
        if isinstance(message, str):
            self._texts.put_nowait(message)


class _WebRTCInputStream(InputStream):
    """Read user audio from the remote peer's audio track and typed text from its data channel."""

    _resampler: AudioResampler
    _track: MediaStreamTrack

    def __init__(self, peer_connection: RTCPeerConnection, channel: _TextChannel) -> None:
        """Initialize input settings.

        Args:
            peer_connection: Peer connection that carries the user's audio.
            channel: Data channel that carries the user's text.
        """
        self._peer_connection = peer_connection
        self._channel = channel
        self._audio: asyncio.Task[Any] | None = None
        self._text: asyncio.Task[str] | None = None

    async def start(self, agent: "BidiAgent") -> None:
        """Find the remote audio track and prepare resampling to the model's input format.

        Args:
            agent: The BidiAgent instance, providing access to model configuration.

        Raises:
            ValueError: If the remote peer sends no audio or the model's input format is unsupported.
        """
        config = _get_audio_config(agent, "input")

        tracks = [receiver.track for receiver in self._peer_connection.getReceivers() if receiver.track]
        audio_tracks = [track for track in tracks if track.kind == "audio"]
        if not audio_tracks:
            raise ValueError("WebRTCIO requires a remote audio track. Start the agent after answering the offer.")

        self._track = audio_tracks[0]
        self._resampler = AudioResampler(
            format="s16", layout=_LAYOUTS[config["channels"]], rate=config["sample_rate"], threads=1
        )

    async def stop(self) -> None:
        """Cancel pending reads."""
        for pending in (self._audio, self._text):
            if pending is not None:
                pending.cancel()

    async def __call__(self) -> AudioDelta | str:
        """Read the next audio frame or typed message from the remote peer.

        Raises:
            MediaStreamError: If the remote track ends, such as when the peer connection closes.
        """
        self._audio = self._audio or asyncio.create_task(self._track.recv())
        self._text = self._text or asyncio.create_task(self._channel.receive())
        await asyncio.wait({self._audio, self._text}, return_when=asyncio.FIRST_COMPLETED)

        if self._text.done():
            text, self._text = self._text, None
            return text.result()

        audio, self._audio = self._audio, None
        frame = cast(AudioFrame, audio.result())
        data = b"".join(_to_bytes(resampled) for resampled in self._resampler.resample(frame))
        return AudioDelta(format="pcm", source={"bytes": data})


class _WebRTCOutputStream(OutputStream):
    """Send agent audio and transcripts to the remote peer."""

    _config: AudioStreamConfig
    _resampler: AudioResampler

    _TRANSCRIPTS = (
        BidiTranscriptStartEvent,
        BidiTranscriptDeltaEvent,
        BidiTranscriptStopEvent,
        BidiTranscriptBlockEvent,
    )

    def __init__(self, track: _AudioTrack, channel: _TextChannel) -> None:
        """Initialize output settings.

        Args:
            track: Local track that sends agent audio.
            channel: Data channel that carries transcripts.
        """
        self._track = track
        self._channel = channel

    async def start(self, agent: "BidiAgent") -> None:
        """Prepare resampling from the model's output format.

        Args:
            agent: The BidiAgent instance, providing access to model configuration.

        Raises:
            ValueError: If the model's output format is unsupported.
        """
        self._config = _get_audio_config(agent, "output")
        self._resampler = AudioResampler(format="s16", layout="mono", rate=_AudioTrack.SAMPLE_RATE, threads=1)

    async def __call__(self, event: BidiOutputEvent) -> None:
        """Queue agent audio, clear queued audio on barge-in, and send transcripts."""
        if isinstance(event, BidiAudioDeltaEvent):
            frame = _to_frame(base64.b64decode(event.audio), self._config["sample_rate"], self._config["channels"])
            for resampled in self._resampler.resample(frame):
                self._track.put(_to_bytes(resampled))

        elif isinstance(event, BidiBargeInEvent):
            logger.debug("clearing queued audio due to barge-in")
            self._track.clear()

        elif isinstance(event, self._TRANSCRIPTS):
            self._channel.send(event)


class WebRTCIO:
    """Send and receive audio and text over a WebRTC peer connection using aiortc.

    Reads the remote peer's microphone audio via ``input()`` and sends agent audio via ``output()``. Agent audio is
    queued on the server and sent in real time, so a barge-in clears the queue and the remote peer stops hearing the
    interrupted response almost at once.

    If the remote peer opens a data channel labeled ``strands``, each text message it sends there reaches the agent as
    typed input, and the agent's transcript events come back on it as JSON. Other data channels are left to the
    application.

    The application owns the peer connection: it handles signaling, configures ICE servers, and closes the connection.
    Create ``WebRTCIO`` before answering the remote offer, so the answer includes the agent's audio track. Browsers
    apply echo cancellation to microphone capture, so the server does not process the audio.

    Requires Python 3.12+ and aiortc (``pip install strands-agents[bidi-webrtc]``).

    Example:
        ```python
        from aiortc import MediaStreamError, RTCPeerConnection, RTCSessionDescription

        from strands.bidi.io import WebRTCIO

        peer_connection = RTCPeerConnection()
        webrtc_io = WebRTCIO(peer_connection)

        await peer_connection.setRemoteDescription(RTCSessionDescription(sdp=offer_sdp, type="offer"))
        await peer_connection.setLocalDescription(await peer_connection.createAnswer())
        # Return peer_connection.localDescription to the remote peer.

        try:
            await agent.run(inputs=[webrtc_io.input()], outputs=[webrtc_io.output()])
        except MediaStreamError:
            pass  # The remote peer hung up.
        finally:
            await peer_connection.close()
        ```
    """

    def __init__(self, peer_connection: RTCPeerConnection) -> None:
        """Add the agent's audio track to the peer connection and listen for the ``strands`` data channel.

        Args:
            peer_connection: Peer connection to the remote peer.
        """
        self._peer_connection = peer_connection
        self._track = _AudioTrack()
        self._channel = _TextChannel(peer_connection)
        peer_connection.addTrack(self._track)

    def input(self) -> _WebRTCInputStream:
        """Return the remote peer's audio and text input stream."""
        return _WebRTCInputStream(self._peer_connection, self._channel)

    def output(self) -> _WebRTCOutputStream:
        """Return the agent's audio and transcript output stream."""
        return _WebRTCOutputStream(self._track, self._channel)
