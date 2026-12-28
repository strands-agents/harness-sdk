"""Tests for media MIME type mappings."""

from typing import get_args

from strands.types._mime import _MEDIA_MIME_TYPES
from strands.types.media import DocumentFormat


def test_every_document_format_has_a_mime_type():
    assert set(_MEDIA_MIME_TYPES["document"]) == set(get_args(DocumentFormat))
