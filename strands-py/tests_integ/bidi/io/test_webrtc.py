import sys

if sys.version_info < (3, 12):
    import pytest

    pytest.skip(reason="WebRTCIO is only supported for Python 3.12+", allow_module_level=True)

import asyncio
import json
import os
import wave

import pytest
from aiortc import MediaStreamError, RTCConfiguration, RTCPeerConnection
from aiortc.contrib.media import MediaPlayer

from strands.bidi import BidiAgent
from strands.bidi.io import WebRTCIO
from strands.bidi.io.webrtc import _to_bytes
from strands.bidi.models import OpenAIRealtimeModel

pytestmark = pytest.mark.skipif(not os.getenv("OPENAI_API_KEY"), reason="OPENAI_API_KEY not available")


@pytest.mark.asyncio
async def test_webrtc_io_answers_spoken_and_typed_questions(audio_generator, tmp_path):
    speech = tmp_path / "question.wav"
    with wave.open(str(speech), "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(16000)
        file.writeframes(bytes(16000) + await audio_generator.generate_audio("What is 5 plus 3?") + bytes(96000))

    configuration = RTCConfiguration(iceServers=[])
    server, client = RTCPeerConnection(configuration), RTCPeerConnection(configuration)
    webrtc_io = WebRTCIO(server)
    client.addTrack(MediaPlayer(str(speech)).audio)
    channel = client.createDataChannel("strands")
    messages = asyncio.Queue()
    channel.on("message", messages.put_nowait)
    await client.setLocalDescription(await client.createOffer())
    await server.setRemoteDescription(client.localDescription)
    await server.setLocalDescription(await server.createAnswer())
    await client.setRemoteDescription(server.localDescription)

    agent = BidiAgent(
        model=OpenAIRealtimeModel(model_id="gpt-realtime-2.1", transcription_model_id="gpt-transcribe"),
        system_prompt="Answer in one short sentence.",
    )
    run = asyncio.create_task(agent.run(inputs=[webrtc_io.input()], outputs=[webrtc_io.output()]))

    async def reply():
        while True:
            event = json.loads(await messages.get())
            if event["type"] == "bidi_transcript_block" and event["role"] == "assistant":
                return event["transcript"].lower()

    try:
        agent_audio = client.getReceivers()[0].track

        async def hear_agent():
            while not any(_to_bytes(await agent_audio.recv())):
                pass

        await asyncio.wait_for(hear_agent(), timeout=30)
        spoken = await asyncio.wait_for(reply(), timeout=30)
        assert "8" in spoken or "eight" in spoken

        channel.send("What is 2 plus 2?")
        typed = await asyncio.wait_for(reply(), timeout=30)
        assert "4" in typed or "four" in typed

        await client.close()
        with pytest.raises(MediaStreamError):
            await asyncio.wait_for(run, timeout=10)
    finally:
        run.cancel()
        await client.close()
        await server.close()
