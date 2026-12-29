"""Decision model backed by TypeSafe's hosted Jev API."""

from typing import Any

import httpx

from ..types.exceptions import ContextWindowOverflowException
from ._system_one_http_adapter import _ask_system_one, _http_transport, _resolve_system_one_provider_config
from .decision_model import DecisionModel
from .types import DecisionInput, DecisionResult, Question

_TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone"
_TYPESAFE_DEFAULT_MODEL_ID = "jev-latest"
_TYPESAFE_DEFAULT_MIN_CONFIDENCE = 0.5


class TypeSafeDecisionModel(DecisionModel):
    """Decision model backed by TypeSafe's hosted Jev API.

    ``ask`` raises ``ModelThrottledException`` on provider throttling (HTTP 429/503/529, with the
    ``httpx.HTTPStatusError`` as ``__cause__``), ``ContextWindowOverflowException`` when the request
    exceeds the provider's size limit (HTTP 413) or context window (HTTP 400 with
    ``max_tokens_exceeded``, with the ``httpx.HTTPStatusError`` as ``__cause__``), ``ValueError`` for
    request-level violations (too many choices, binary content, state that is not JSON-serializable
    or contains NaN/infinity), ``DecisionProviderResponseException`` for a malformed provider
    response, and ``httpx.HTTPStatusError`` for any other non-2xx response.
    Transport errors from the HTTP client (e.g. ``httpx.TimeoutException``, ``httpx.ConnectError``)
    propagate unchanged.

    Example:
        ```python
        decisions = TypeSafeDecisionModel()  # reads TYPESAFE_API_KEY from the environment
        result = await decisions.ask(
            "A customer needs a refund today.",
            {"urgent": {"question": "Is this urgent?", "choices": "boolean"}},
        )
        ```
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        model_id: str = _TYPESAFE_DEFAULT_MODEL_ID,
        default_min_confidence: float = _TYPESAFE_DEFAULT_MIN_CONFIDENCE,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        """Create a TypeSafe-backed decision model.

        Args:
            api_key: TypeSafe API key. Defaults to the ``TYPESAFE_API_KEY`` environment variable.
            model_id: Jev model identifier. Defaults to ``jev-latest``.
            default_min_confidence: Default minimum confidence in ``[0.0, 1.0]``. Defaults to ``0.5``.
            http_client: ``httpx.AsyncClient`` used for the request. The caller owns and closes it;
                pass one to reuse connections across decisions, set a timeout, or add headers. When
                omitted, a client with a 30-second timeout is created per request.

        Raises:
            ValueError: If the API key is missing, ``model_id`` is empty, or the confidence threshold
                is out of range.
            TypeError: If ``http_client`` is not an ``httpx.AsyncClient``.
        """
        super().__init__()
        self._provider_config = _resolve_system_one_provider_config(
            class_name="TypeSafeDecisionModel",
            provider_name="typesafe",
            endpoint=_TYPESAFE_ENDPOINT,
            api_key_environment_variable="TYPESAFE_API_KEY",
            api_key=api_key,
            model_id=model_id,
            min_confidence=default_min_confidence,
            http_client=http_client,
        )

    async def _ask(self, state: DecisionInput, questions: dict[str, Question], **kwargs: Any) -> DecisionResult:
        try:
            return await _ask_system_one(
                self._provider_config, _http_transport(self._provider_config), state, questions
            )
        except httpx.HTTPStatusError as error:
            if _is_context_overflow(error.response):
                raise ContextWindowOverflowException(str(error)) from error
            raise


def _is_context_overflow(response: httpx.Response) -> bool:
    # TypeSafe reports a request longer than the model's context as HTTP 400 `max_tokens_exceeded`.
    if response.status_code != 400:
        return False
    try:
        body = response.json()
    except ValueError:
        return False
    detail = body.get("detail") if isinstance(body, dict) else None
    return isinstance(detail, dict) and detail.get("error_type") == "max_tokens_exceeded"
