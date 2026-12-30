import sys

if sys.version_info < (3, 12):
    import pytest

    pytest.skip(reason="WebRTCIO is only supported for Python 3.12+", allow_module_level=True)

import array
import asyncio
import base64
import json
import math
import time
import unittest.mock
from types import SimpleNamespace

import pytest
from aiortc import AudioStreamTrack, MediaStreamError, RTCConfiguration, RTCPeerConnection
from av import AudioFrame

from strands.bidi.io import WebRTCIO
from strands.bidi.io.webrtc import _AudioTrack, _TextChannel, _to_bytes, _WebRTCInputStream, _WebRTCOutputStream
from strands.bidi.models import AudioCapable
from strands.bidi.types import (
    AudioDelta,
    BidiAudioDeltaEvent,
    BidiBargeInEvent,
    BidiResponseStartEvent,
    BidiTranscriptBlockEvent,
)


def tone(sample_rate, samples, channels=1):
    values = [int(8000 * math.sin(2 * math.pi * 440 * i / sample_rate)) for i in range(samples)]
    return array.array("h", [value for value in values for _ in range(channels)]).tobytes()


def peak(data):
    return max(map(abs, array.array("h", data)), default=0)


class ToneTrack(AudioStreamTrack):
    async def recv(self):
        frame = await super().recv()
        frame.planes[0].update(tone(frame.sample_rate, frame.samples))
        return frame


@pytest.fixture
def agent():
    mock = unittest.mock.MagicMock()
    mock.model = unittest.mock.MagicMock(spec=AudioCapable)
    mock.model.get_audio_config.return_value = {
        "input": {"sample_rate": 16000, "channels": 1, "format": "pcm"},
        "output": {"sample_rate": 24000, "channels": 1, "format": "pcm"},
    }
    return mock


def audio_event(data, sample_rate=24000):
    return BidiAudioDeltaEvent(
        audio=base64.b64encode(data).decode(), format="pcm", sample_rate=sample_rate, channels=1, content_id="c1"
    )


@pytest.mark.asyncio
async def test_webrtc_io_streams_audio_and_text_both_ways(agent):
    configuration = RTCConfiguration(iceServers=[])
    server, client = RTCPeerConnection(configuration), RTCPeerConnection(configuration)
    try:
        webrtc_io = WebRTCIO(server)
        client.addTrack(ToneTrack())
        strands, app = client.createDataChannel("strands"), client.createDataChannel("app")
        transcripts = asyncio.Queue()
        strands.on("message", transcripts.put_nowait)
        await client.setLocalDescription(await client.createOffer())
        await server.setRemoteDescription(client.localDescription)
        await server.setLocalDescription(await server.createAnswer())
        await client.setRemoteDescription(server.localDescription)

        input_, output = webrtc_io.input(), webrtc_io.output()
        await input_.start(agent)
        await output.start(agent)

        async def user_audio():
            while not peak((await input_()).source["bytes"]):
                pass

        await asyncio.wait_for(user_audio(), timeout=5)

        async def user_text():
            while strands.readyState != "open" or app.readyState != "open":
                await asyncio.sleep(0.01)
            app.send("for the app")
            strands.send("hello")
            while isinstance(item := await input_(), AudioDelta):
                pass
            return item

        assert await asyncio.wait_for(user_text(), timeout=5) == "hello"

        transcript = BidiTranscriptBlockEvent(transcript="hi", role="assistant", content_id="c1")
        await output(BidiResponseStartEvent(response_id="r1"))
        await output(transcript)
        assert json.loads(await asyncio.wait_for(transcripts.get(), timeout=5)) == transcript

        await output(audio_event(tone(24000, 24000)))
        agent_track = client.getReceivers()[0].track

        async def agent_audio():
            while not peak(_to_bytes(await agent_track.recv())):
                pass

        await asyncio.wait_for(agent_audio(), timeout=5)

        await client.close()

        async def hang_up():
            while True:
                await input_()

        with pytest.raises(MediaStreamError):
            await asyncio.wait_for(hang_up(), timeout=5)
    finally:
        await input_.stop()
        await client.close()
        await server.close()


@pytest.mark.asyncio
async def test_text_channel_takes_only_text_and_drops_events_before_it_opens():
    peer_connection = unittest.mock.Mock()
    channel = _TextChannel(peer_connection)
    transcript = BidiTranscriptBlockEvent(transcript="hi", role="assistant", content_id="c1")
    channel.send(transcript)

    data_channel = unittest.mock.Mock(label="strands", readyState="connecting")
    peer_connection.on.call_args.args[1](data_channel)
    channel.send(transcript)
    data_channel.send.assert_not_called()

    data_channel.on.call_args.args[1](b"bytes")
    data_channel.on.call_args.args[1]("text")
    assert await channel.receive() == "text"
    assert channel._texts.empty()


@pytest.mark.asyncio
async def test_audio_track_paces_frames_and_pads_silence():
    track = _AudioTrack()
    data = tone(48000, 1440)
    track.put(data)

    started = time.monotonic()
    frames = [await track.recv() for _ in range(3)]
    elapsed = time.monotonic() - started

    assert [bytes(frame.planes[0]) for frame in frames] == [
        data[:1920],
        data[1920:] + bytes(960),
        bytes(1920),
    ]
    assert [frame.pts for frame in frames] == [0, 960, 1920]
    assert frames[0].sample_rate == 48000
    assert elapsed >= 0.035


@pytest.mark.asyncio
async def test_output_resamples_agent_audio_to_the_track_rate(agent):
    track = _AudioTrack()
    output = _WebRTCOutputStream(track, _TextChannel(unittest.mock.Mock()))
    await output.start(agent)

    await output(audio_event(tone(16000, 1600), sample_rate=16000))
    frames = [await track.recv() for _ in range(6)]

    assert [bool(peak(bytes(frame.planes[0]))) for frame in frames] == [True] * 5 + [False]
    assert output._resampler.threads == 1


@pytest.mark.asyncio
async def test_output_clears_queued_audio_on_barge_in(agent):
    track = _AudioTrack()
    output = _WebRTCOutputStream(track, _TextChannel(unittest.mock.Mock()))
    await output.start(agent)

    await output(audio_event(tone(24000, 2400)))
    await output(BidiBargeInEvent())

    assert not peak(bytes((await track.recv()).planes[0]))


@pytest.fixture
def peer_connection():
    frame = AudioFrame(format="s16", layout="stereo", samples=960)
    frame.planes[0].update(tone(48000, 960, channels=2))
    frame.sample_rate = 48000
    audio_track = SimpleNamespace(kind="audio", recv=unittest.mock.AsyncMock(return_value=frame))
    receivers = [SimpleNamespace(track=None), SimpleNamespace(track=SimpleNamespace(kind="video"))]
    receivers.append(SimpleNamespace(track=audio_track))
    return unittest.mock.Mock(getReceivers=lambda: receivers)


@pytest.mark.asyncio
async def test_input_resamples_user_audio_to_the_model_format(agent, peer_connection):
    input_ = _WebRTCInputStream(peer_connection, _TextChannel(unittest.mock.Mock()))
    await input_.start(agent)
    await input_()
    delta = await input_()

    assert isinstance(delta, AudioDelta)
    assert delta.format == "pcm"
    assert len(delta.source["bytes"]) == 320 * 2
    assert peak(delta.source["bytes"])
    assert input_._resampler.threads == 1


@pytest.mark.asyncio
async def test_input_restarts_after_stop(agent, peer_connection):
    channel = _TextChannel(unittest.mock.Mock())
    input_ = _WebRTCInputStream(peer_connection, channel)
    await input_.start(agent)
    await input_()
    await input_.stop()

    channel._texts.put_nowait("after restart")
    await input_.start(agent)

    assert await input_() == "after restart"


@pytest.mark.asyncio
async def test_input_requires_a_remote_audio_track(agent):
    peer_connection = unittest.mock.Mock(getReceivers=lambda: [SimpleNamespace(track=None)])

    with pytest.raises(ValueError, match="requires a remote audio track"):
        await _WebRTCInputStream(peer_connection, _TextChannel(unittest.mock.Mock())).start(agent)


@pytest.mark.parametrize("stream", ["input", "output"])
@pytest.mark.asyncio
async def test_streams_require_pcm_audio_models(agent, stream):
    streams = {
        "input": _WebRTCInputStream(unittest.mock.Mock(), _TextChannel(unittest.mock.Mock())),
        "output": _WebRTCOutputStream(_AudioTrack(), _TextChannel(unittest.mock.Mock())),
    }

    agent.model.get_audio_config.return_value[stream]["format"] = "opus"
    with pytest.raises(ValueError, match="requires signed 16-bit PCM, received opus"):
        await streams[stream].start(agent)

    agent.model = object()
    with pytest.raises(TypeError, match="requires a model that implements AudioCapable"):
        await streams[stream].start(agent)
