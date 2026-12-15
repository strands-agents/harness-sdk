"""Media-related type definitions for the SDK.

These types are modeled after the Bedrock API.

- Bedrock docs: https://docs.aws.amazon.com/bedrock/latest/APIReference/API_Types_Amazon_Bedrock_Runtime.html
"""

from dataclasses import dataclass
from typing import Literal, TypeAlias

from typing_extensions import NotRequired, Required, TypedDict

from .citations import CitationsConfig

DocumentFormat = Literal["pdf", "csv", "doc", "docx", "xls", "xlsx", "html", "txt", "md", "json", "xml"]
"""Supported document formats."""


class Location(TypedDict, total=False):
    """A location for a document.

    This type is a generic location for a document. Its usage is determined by the underlying model provider.
    """

    type: Required[str]


class S3Location(Location, total=False):
    """A storage location in an Amazon S3 bucket.

    Used by Bedrock to reference media files stored in S3 instead of passing raw bytes.

    - Docs: https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_S3Location.html

    Attributes:
        type: s3
        uri: An object URI starting with `s3://`. Required.
        bucketOwner: If the bucket belongs to another AWS account, specify that account's ID. Optional.
    """

    # mypy doesn't like overriding this field since its a subclass, but since its just a literal string, this is fine.

    type: Literal["s3"]  # type: ignore[misc]
    uri: Required[str]
    bucketOwner: str


SourceLocation: TypeAlias = Location | S3Location


AudioFormat = Literal[
    "mp3",
    "opus",
    "wav",
    "aac",
    "flac",
    "mp4",
    "ogg",
    "mkv",
    "mka",
    "x-aac",
    "m4a",
    "mpeg",
    "mpga",
    "pcm",
    "webm",
]
"""Supported audio formats."""


class AudioSource(TypedDict, total=False):
    """Contains the content of an audio block.

    Only one of `bytes` or `location` should be specified.

    Attributes:
        bytes: The binary content of the audio.
        location: Location of the audio.
    """

    bytes: bytes
    location: SourceLocation


class AudioContent(TypedDict):
    """Audio to include in a message.

    Attributes:
        format: The format of the audio.
        source: The source containing the audio content.
    """

    format: AudioFormat
    source: AudioSource


class _AudioBlockData(TypedDict):
    audio: AudioContent


@dataclass
class AudioBlock:
    """Audio content for a message.

    Attributes:
        format: Audio format.
        source: Source containing the audio.
    """

    format: AudioFormat
    source: AudioSource

    def to_dict(self) -> _AudioBlockData:
        """Return the dictionary form of this block."""
        return {"audio": {"format": self.format, "source": self.source}}


class DocumentSource(TypedDict, total=False):
    """Contains the content of a document.

    Only one of `bytes` or `s3Location` should be specified.

    Attributes:
        bytes: The binary content of the document.
        location: Location of the document.
    """

    bytes: bytes
    location: SourceLocation


class DocumentContent(TypedDict, total=False):
    """A document to include in a message.

    Attributes:
        format: The format of the document (e.g., "pdf", "txt").
        name: The name of the document.
        source: The source containing the document's binary content.
    """

    format: Literal["pdf", "csv", "doc", "docx", "xls", "xlsx", "html", "txt", "md", "json", "xml"]
    name: str
    source: DocumentSource
    citations: CitationsConfig | None
    context: str | None


ImageFormat = Literal["png", "jpeg", "gif", "webp"]
"""Supported image formats."""

ImageDetail = Literal["low", "high", "auto"]
"""Supported image detail levels."""


class ImageSource(TypedDict, total=False):
    """Contains the content of an image.

    Only one of `bytes` or `s3Location` should be specified.

    Attributes:
        bytes: The binary content of the image.
        location: Location of the image.
    """

    bytes: bytes
    location: SourceLocation


class ImageContent(TypedDict):
    """An image to include in a message.

    Attributes:
        format: The format of the image (e.g., "png", "jpeg").
        source: The source containing the image's binary content.
        detail: The resolution the model processes the image at. Used by `OpenAIModel`, `OpenAIResponsesModel`,
            `OpenAIRealtimeModel`, `OpenAILiveModel`, `LlamaCppModel`, and the providers built on `OpenAIModel`;
            ignored by other providers.
    """

    format: ImageFormat
    source: ImageSource
    detail: NotRequired[ImageDetail]


class _ImageBlockData(TypedDict):
    image: ImageContent


@dataclass
class ImageBlock:
    """Image content for a message.

    Attributes:
        format: Image format.
        source: Source containing the image.
        detail: Resolution the model processes the image at.
    """

    format: ImageFormat
    source: ImageSource
    detail: ImageDetail | None = None

    def to_dict(self) -> _ImageBlockData:
        """Return the dictionary form of this block."""
        image: ImageContent = {"format": self.format, "source": self.source}
        if self.detail is not None:
            image["detail"] = self.detail
        return {"image": image}


VideoFormat = Literal["flv", "mkv", "mov", "mpeg", "mpg", "mp4", "three_gp", "webm", "wmv"]
"""Supported video formats."""


class VideoSource(TypedDict, total=False):
    """Contains the content of a video.

    Only one of `bytes` or `s3Location` should be specified.

    Attributes:
        bytes: The binary content of the video.
        location: Location of the video.
    """

    bytes: bytes
    location: SourceLocation


class VideoContent(TypedDict):
    """A video to include in a message.

    Attributes:
        format: The format of the video (e.g., "mp4", "avi").
        source: The source containing the video's binary content.
    """

    format: VideoFormat
    source: VideoSource
