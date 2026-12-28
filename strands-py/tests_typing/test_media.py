"""Typing coverage for JSON and XML document formats."""

from strands.types.media import DocumentContent, DocumentFormat

JSON_FORMAT: DocumentFormat = "json"
XML_FORMAT: DocumentFormat = "xml"
JSON_DOCUMENT: DocumentContent = {
    "format": JSON_FORMAT,
    "name": "record",
    "source": {"bytes": b"{}"},
}
XML_DOCUMENT: DocumentContent = {
    "format": XML_FORMAT,
    "name": "record",
    "source": {"bytes": b"<record/>"},
}
