"""Structured output parsing shared by the providers that read it from the message content.

Some providers occasionally return the structured output as the same JSON document repeated; these helpers recover
one copy and report how many there were so the caller can log it.
"""

import json
from typing import Any, TypeVar

from pydantic import BaseModel, ValidationError

T = TypeVar("T", bound=BaseModel)

_JSON_WHITESPACE = " \t\n\r"


def _repeated_json_document(content: str) -> tuple[str, int] | None:
    """Return the first document and the count if content is one JSON document repeated, else None."""
    decoder = json.JSONDecoder()
    documents: list[Any] = []
    first = ""
    remaining = content.strip(_JSON_WHITESPACE)
    while remaining:
        try:
            document, end = decoder.raw_decode(remaining)
        except (ValueError, RecursionError):  # JSONDecodeError is a ValueError
            return None
        first = first or remaining[:end]
        documents.append(document)
        remaining = remaining[end:].lstrip(_JSON_WHITESPACE)

    try:
        repeated = len(documents) > 1 and all(document == documents[0] for document in documents)
    except RecursionError:
        return None
    return (first, len(documents)) if repeated else None


def _load_json_allowing_repeats(content: str) -> tuple[Any, int]:
    """Return json.loads(content) and 1, or one copy and the count if content is one document repeated.

    Raises the original JSONDecodeError otherwise.
    """
    try:
        return json.loads(content), 1
    except json.JSONDecodeError:
        repeated = _repeated_json_document(content)
        if repeated is None:
            raise
        document, document_count = repeated
        return json.loads(document), document_count


def _parse_repeated_json(output_model: type[T], error: ValidationError) -> tuple[T, int]:
    """Parse the content behind a top-level ``json_invalid`` error if it is one document repeated.

    Returns the parsed output and the document count. Raises the original error for anything else.
    """
    errors = error.errors()
    content = errors[0].get("input") if len(errors) == 1 else None
    if not isinstance(content, str) or errors[0]["type"] != "json_invalid" or errors[0]["loc"] != ():
        raise error
    repeated = _repeated_json_document(content)
    if repeated is None:
        raise error
    document, document_count = repeated
    return output_model.model_validate_json(document), document_count


def _validate_json_allowing_repeats(output_model: type[T], content: str) -> tuple[T, int]:
    """Return output_model.model_validate_json(content) and 1, or one copy and the count if content is repeated.

    Raises the original ValidationError otherwise.
    """
    try:
        return output_model.model_validate_json(content), 1
    except ValidationError as error:
        return _parse_repeated_json(output_model, error)
