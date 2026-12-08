"""HTTP request tool for making raw HTTP calls to external APIs.

Provides :func:`make_http_request` (a factory that lets the tool operator
supply a custom HTTP client) and :data:`http_request` (a default instance).

The tool is a thin shim over ``httpx.AsyncClient``. It delegates all
networking to the client instance provided by the operator, giving full
control over transport configuration, authentication, proxies, timeouts,
redirects, and connection pooling.

The parent agent's cancel signal (``Agent._cancel_signal``) is propagated so
an in-flight fetch aborts when the agent is cancelled. Cancellation is
signalled with :class:`asyncio.CancelledError`.
"""

from __future__ import annotations

import asyncio
import threading
from typing import TYPE_CHECKING, Any

import httpx

from ...tools.decorator import tool
from ...types.tools import ToolContext
from .types import DEFAULT_HTTP_REQUEST_DESCRIPTION, HttpMethod, HttpRequestOutput

if TYPE_CHECKING:
    from ...tools.decorator import DecoratedFunctionTool


class HttpRequestError(RuntimeError):
    """Raised when a request fails."""


# The timeout phases a request carries, in the order httpx documents them.
_TIMEOUT_PHASES = ("connect", "read", "write", "pool")


def make_http_request(
    *,
    name: str = "http_request",
    description: str = DEFAULT_HTTP_REQUEST_DESCRIPTION,
    client: httpx.AsyncClient | None = None,
) -> DecoratedFunctionTool:
    """Create an HTTP request tool.

    Args:
        name: Tool name shown to the model.
        description: Tool description shown to the model.
        client: Optional ``httpx.AsyncClient`` instance to use for requests.
            When provided, the tool uses this client directly — timeouts,
            redirects, proxies, auth, and all other transport settings are
            controlled by the client. The tool will not close it.
            When ``None``, a new client is created per request with httpx
            defaults.

    Returns:
        A decorated tool that makes HTTP requests.
    """
    external_client = client

    @tool(name=name, description=description, context=True)
    async def http_request_tool(
        method: HttpMethod,
        url: str,
        headers: dict[str, str] | None = None,
        body: str | None = None,
        timeout: float | None = None,
        tool_context: ToolContext | None = None,
    ) -> HttpRequestOutput:
        """Make an HTTP request to a URL and return the response.

        Args:
            method: HTTP method (``GET``, ``POST``, ``PUT``, ``DELETE``,
                ``PATCH``, ``HEAD``, ``OPTIONS``).
            url: Absolute URL to request.
            headers: Optional request headers.
            body: Optional request body as a string.
            timeout: Optional per-request timeout in seconds. When a client
                is provided, the timeout tightens each of the client's timeout
                phases without relaxing a finite client limit.
                When no client is provided, used as-is.
            tool_context: Framework-injected. Not model-visible. Carries the
                agent so the tool can read its cancel signal mid-flight.
        """
        cancel_signal = _extract_cancel_signal(tool_context)
        effective_timeout = _resolve_timeout(timeout, external_client)

        return await _perform_request(
            method=method,
            url=url,
            headers=headers or {},
            body=body,
            timeout=effective_timeout,
            client=external_client,
            cancel_signal=cancel_signal,
        )

    return http_request_tool


http_request = make_http_request()
"""Default HTTP request tool."""


# ---- Internals ----


def _resolve_timeout(
    model_timeout: float | None,
    client: httpx.AsyncClient | None,
) -> dict[str, float] | None:
    """Return the per-phase timeout to apply to a request.

    Returns ``None`` when the request should keep the client's own timeout
    limits — the request is then sent without a timeout extension, so the
    client applies its configured per-phase limits unchanged.

    When the model asks for a timeout, each phase is resolved separately:

    - Without a client, the requested timeout applies to every phase.
    - With a client, the requested timeout tightens a phase but never
      relaxes a finite limit the client already imposes on it. A phase the
      client leaves unbounded is tightened to the requested timeout.
    """
    if model_timeout is not None and model_timeout <= 0:
        raise HttpRequestError("timeout must be positive")

    client_timeout = client.timeout if client is not None else None
    if not isinstance(client_timeout, httpx.Timeout):
        client_timeout = None

    if model_timeout is None:
        # No requested timeout: keep the client's own per-phase limits.
        return None

    requested = float(model_timeout)
    if client_timeout is None:
        return {phase: requested for phase in _TIMEOUT_PHASES}

    resolved: dict[str, float] = {}
    for phase in _TIMEOUT_PHASES:
        limit = getattr(client_timeout, phase, None)
        resolved[phase] = requested if limit is None else min(requested, float(limit))
    return resolved


async def _perform_request(
    *,
    method: HttpMethod,
    url: str,
    headers: dict[str, str],
    body: str | None,
    timeout: dict[str, float] | None,
    client: httpx.AsyncClient | None,
    cancel_signal: threading.Event | None = None,
) -> HttpRequestOutput:
    """Perform the HTTP request, delegating all behavior to the client.

    The response body is streamed so the cancel signal can be checked between
    chunks, giving mid-flight abort granularity similar to AbortSignal in fetch.
    """
    owns_client = client is None

    active_client: httpx.AsyncClient
    if client is not None:
        active_client = client
    else:
        active_client = httpx.AsyncClient()

    try:
        _check_cancelled(cancel_signal)
        try:
            extensions: dict[str, object] = {}
            if timeout is not None:
                extensions["timeout"] = dict(timeout)
            request = active_client.build_request(
                method,
                url,
                headers=headers or None,
                content=body,
                extensions=extensions,
            )
            response = await active_client.send(request, stream=True)
        except httpx.TimeoutException as error:
            raise HttpRequestError(f"Request timed out: {error}") from error
        except httpx.TooManyRedirects as error:
            raise HttpRequestError(f"Too many redirects: {error}") from error
        except httpx.RequestError as error:
            raise HttpRequestError(f"Request failed: {error}") from error

        try:
            headers_out = _response_headers(response)

            if response.status_code >= 400:
                await response.aclose()
                raise HttpRequestError(f"HTTP {response.status_code} {response.reason_phrase}: {method} {url}")

            body_text = await _read_body(response, cancel_signal)
        finally:
            if not response.is_closed:
                await response.aclose()

        return HttpRequestOutput(
            status=response.status_code,
            status_text=response.reason_phrase or "",
            headers=headers_out,
            body=body_text,
        )
    finally:
        if owns_client:
            await active_client.aclose()


async def _read_body(
    response: httpx.Response,
    cancel_signal: threading.Event | None,
) -> str:
    """Read the response body, checking the cancel signal between chunks."""
    chunks: list[bytes] = []
    async for chunk in response.aiter_bytes():
        _check_cancelled(cancel_signal)
        chunks.append(chunk)
    raw = b"".join(chunks)
    encoding = response.encoding or "utf-8"
    try:
        return raw.decode(encoding, errors="replace")
    except LookupError:
        return raw.decode("utf-8", errors="replace")


def _response_headers(response: httpx.Response) -> dict[str, str]:
    r"""Return response headers as a lower-cased dict.

    ``multi_items`` preserves every occurrence, so a response with two
    ``Set-Cookie`` lines does not get comma-collapsed into an unparseable
    single value. Repeated headers are joined with a newline separator.
    """
    result: dict[str, str] = {}
    for key, value in response.headers.multi_items():
        lowered = key.lower()
        existing = result.get(lowered)
        result[lowered] = value if existing is None else f"{existing}\n{value}"
    return result


def _extract_cancel_signal(tool_context: ToolContext | None) -> threading.Event | None:
    """Return the agent's cancellation event when available."""
    if tool_context is None:
        return None
    agent: Any = getattr(tool_context, "agent", None)
    signal: Any = getattr(agent, "_cancel_signal", None)
    return signal if isinstance(signal, threading.Event) else None


def _check_cancelled(cancel_signal: threading.Event | None) -> None:
    """Raise :class:`asyncio.CancelledError` if the agent's cancel signal has been set."""
    if cancel_signal is not None and cancel_signal.is_set():
        raise asyncio.CancelledError("Request cancelled")
