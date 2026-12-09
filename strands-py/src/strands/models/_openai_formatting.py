"""Shared request formatting for OpenAI model providers."""

# DocumentFormat plus json and xml (document formats in the TypeScript SDK) and pptx, which Mantle accepts and A2A
# file parts can carry.
_DOCUMENT_EXTENSIONS = frozenset(
    {"pdf", "csv", "doc", "docx", "xls", "xlsx", "html", "txt", "md", "json", "xml", "pptx"}
)


def format_document_filename(name: str, document_format: str) -> str:
    """Return the document name, appending its format as the extension when the name has no document extension.

    OpenAI-compatible endpoints such as Bedrock Mantle reject a ``filename`` that has no extension. A name that
    already carries a document extension is kept as-is, even if it differs from ``document_format``. A name with any
    extension is also kept when ``document_format`` is not a known document format (such as an A2A MIME-subtype
    fallback like ``x-python``).
    """
    _, dot, ext = name.rpartition(".")
    if dot and ext and (ext.lower() in _DOCUMENT_EXTENSIONS or document_format not in _DOCUMENT_EXTENSIONS):
        return name
    return f"{name}.{document_format}"
