IO channel implementations for bidirectional streaming.

## AudioIO

```python
class AudioIO()
```

Defined in: [src/strands/bidi/io/audio.py:306](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/audio.py#L306)

Send and receive audio data from devices using PyAudio.

Reads microphone audio via `input()`, plays agent audio via `output()`, and displays user and assistant transcripts. Barge-ins clear the playback buffer to stop audio playback mid-response.

When `audio_processor=True` or an `AudioProcessorConfig` is passed, the microphone signal gets audio processing and, when echo cancellation is enabled, the agent’s speaker output is used as a reference to cancel echo from the mic input. A shared processor coordinates the input and output channels, so echo cancellation only works when both come from the *same* `AudioIO` instance.

Audio processing requires pywebrtc-audio (`pip install strands-agents[bidi-aec]`) and mono microphone audio. Sample rates are set through the model’s audio configuration.

Device audio requires PyAudio and console dependencies. Install the PortAudio system library, then install `strands-agents[bidi-pyaudio,bidi-io]`.

**Example**:

```python
from strands.bidi.io import AudioIO, AudioProcessorConfig

# Plain mic/speaker, no processing (a headset is recommended to avoid echo):
audio_io = AudioIO()
await agent.run(inputs=[audio_io.input()], outputs=[audio_io.output()])

# Full processing with defaults: echo cancellation, noise suppression, and auto gain control:
audio_io = AudioIO(audio_processor=True)
await agent.run(inputs=[audio_io.input()], outputs=[audio_io.output()])

# Noise suppression and auto gain control without echo cancellation (e.g. headset users):
audio_io = AudioIO(audio_processor=AudioProcessorConfig(echo_cancellation=False))
await agent.run(inputs=[audio_io.input()], outputs=[audio_io.output()])

# Processing on a specific input device:
audio_io = AudioIO(audio_processor=AudioProcessorConfig(), input_device_index=1)
await agent.run(inputs=[audio_io.input()], outputs=[audio_io.output()])
```

#### \_\_init\_\_

```python
def __init__(**config: Unpack[AudioIOConfig]) -> None
```

Defined in: [src/strands/bidi/io/audio.py:348](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/audio.py#L348)

Initialize audio devices.

**Arguments**:

-   `**config` - Optional configuration:
    
    -   audio\_processor (bool | AudioProcessorConfig): Set to True to enable microphone audio processing with defaults, or supply a configuration for custom options. False and None disable processing.
    -   console (ConsoleIO): Shared display. Defaults to a ConsoleIO with transcripts and tool calls enabled and a “Speak…” placeholder.
    -   input\_buffer\_size (int): Maximum input buffer size (default: None). Must be between 1 and 100 when echo cancellation is on; defaults to 100 so the mic and reference buffers remain aligned.
    -   input\_device\_index (int): Specific input device (default: None = system default)
    -   input\_frames\_per\_buffer (int): Input buffer size (default: 512). Must not be provided when echo cancellation is on because it is calculated from the model’s input rate.
    -   output\_buffer\_size (int): Maximum output buffer size (default: None)
    -   output\_device\_index (int): Specific output device (default: None = system default)
    -   output\_frames\_per\_buffer (int): Output buffer size (default: 512). Must not be provided when echo cancellation is on because it is calculated from the model’s output rate.

**Raises**:

-   `ImportError` - If audio processing is configured but its optional dependencies are unavailable.
-   `ValueError` - If the configuration is invalid.

#### input

```python
def input() -> _AudioInputStream
```

Defined in: [src/strands/bidi/io/audio.py:447](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/audio.py#L447)

Return the microphone input stream.

#### output

```python
def output() -> _AudioOutputStream
```

Defined in: [src/strands/bidi/io/audio.py:454](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/audio.py#L454)

Return the speaker and console output stream.

## ConsoleIO

```python
class ConsoleIO()
```

Defined in: [src/strands/bidi/io/console/\_io.py:33](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/console/_io.py#L33)

Type messages while displaying text, reasoning, speech transcripts, and tool calls.

Input and output share a terminal display, so streamed content preserves the unfinished input line. Enter sends a message.

#### \_\_init\_\_

```python
def __init__(**config: Unpack[ConsoleIOConfig]) -> None
```

Defined in: [src/strands/bidi/io/console/\_io.py:40](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/console/_io.py#L40)

Initialize the console.

**Arguments**:

-   `**config` - Optional configuration:
    
    -   placeholder (str): Hint displayed when the input block is empty (default: "").
    -   show\_text (bool): Display agent text responses (default: True).
    -   show\_reasoning (bool): Display agent reasoning (default: True).
    -   show\_transcript (bool): Display user and agent speech transcripts (default: True).
    -   show\_tools (bool): Display tool call names (default: True).

#### input

```python
def input() -> "_ConsoleInputStream"
```

Defined in: [src/strands/bidi/io/console/\_io.py:63](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/console/_io.py#L63)

Return the keyboard input stream.

#### output

```python
def output() -> "_ConsoleOutputStream"
```

Defined in: [src/strands/bidi/io/console/\_io.py:67](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/console/_io.py#L67)

Return the text, reasoning, transcript, and tool call output stream.

## AudioProcessorConfig

```python
class AudioProcessorConfig(TypedDict)
```

Defined in: [src/strands/bidi/io/configs.py:9](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/configs.py#L9)

Configure microphone audio processing.

**Attributes**:

-   `echo_cancellation` - Cancel the agent’s own speaker audio from the mic input.
-   `stream_delay_ms` - Playback-to-capture delay hint in milliseconds for AEC.

## AudioIOConfig

```python
class AudioIOConfig(TypedDict)
```

Defined in: [src/strands/bidi/io/configs.py:21](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/configs.py#L21)

Configure bidirectional audio input and output.

## ConsoleIOConfig

```python
class ConsoleIOConfig(TypedDict)
```

Defined in: [src/strands/bidi/io/configs.py:34](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/bidi/io/configs.py#L34)

Configure console input display and text, reasoning, transcript, and tool call output.