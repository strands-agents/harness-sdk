"""Decision model backed by any server that speaks the System One wire format over HTTP."""

import asyncio
import hashlib
import inspect
import math
import os
import re
import threading
from collections.abc import AsyncGenerator, Awaitable, Callable, Generator, Mapping
from typing import Any
from urllib.parse import unquote_plus

import boto3
import httpx
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials
from botocore.exceptions import NoCredentialsError

from ._system_one_http_adapter import (
    _ask_system_one,
    _raise_http_error,
    _read_payload,
    _resolve_default_min_confidence,
    _SystemOneRequestConfig,
)
from .decision_model import DecisionModel
from .types import DecisionInput, DecisionResult, Question

_CLASS_NAME = "HttpDecisionModel"
_PROVIDER_NAME = "http"
_DEFAULT_MIN_CONFIDENCE = 0.5
_DEFAULT_TIMEOUT_SECONDS = 60.0
_LOOPBACK_HOSTS = ("localhost", "127.0.0.1", "::1")
_HEADER_NAME = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+")
_HEADER_VALUE = re.compile(r"[\t\x20-\x7e]*")
# WHATWG forbidden host code points; httpx percent-encodes some of them instead of rejecting them.
_FORBIDDEN_HOST_CHARACTER = re.compile(r"[\s#%/<>?@\[\\\]^|]")
# Never signed, whatever botocore skips: Smithy's unsignable headers, and content-length, which fetch
# adds after the TypeScript SDK signs. Proxy-* and sec-* headers are skipped too.
_UNSIGNABLE_HEADERS = frozenset(
    {
        "authorization",
        "cache-control",
        "connection",
        "content-length",
        "expect",
        "from",
        "keep-alive",
        "max-forwards",
        "pragma",
        "referer",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "user-agent",
        "x-amzn-trace-id",
    }
)

HttpDecisionModelAuth = httpx.Auth | Callable[[httpx.Request], httpx.Request | Awaitable[httpx.Request]]
"""Authenticates each request: an ``httpx.Auth``, or a sync or async callable that receives the request
about to be sent and returns it authenticated.

It runs on every request under the request's ``timeout``. Every request it sends must still be https
unless its host is loopback or ``allow_insecure_http`` is enabled.
"""


class HttpDecisionModel(DecisionModel):
    """Decision model backed by any server that speaks the System One wire format over HTTP.

    Examples are a local ``strands-decider`` server, a Lambda Function URL, or an API Gateway
    route. Results report ``http`` as the provider name and the model the server names in its
    response; no ``model`` is sent.

    ``ask`` raises ``ModelThrottledException`` on throttling (HTTP 429/503/529, with the
    ``httpx.HTTPStatusError`` as ``__cause__``), ``ContextWindowOverflowException`` for HTTP 413,
    ``ValueError`` for request-level violations or a URL from ``auth`` that breaks the endpoint
    rules, ``httpx.HTTPStatusError`` for a redirect or any other non-2xx response,
    ``httpx.TimeoutException`` when the request exceeds ``timeout``, and
    ``DecisionProviderResponseException`` for a malformed response. Errors from ``auth`` and other
    transport errors propagate unchanged.

    Example:
        ```python
        from strands.decisions import HttpDecisionModel, sigv4_auth

        # A local server needs no authentication.
        local = HttpDecisionModel(endpoint="http://localhost:8000/v1/systemone")

        # A Lambda Function URL with AWS_IAM auth, signed with the standard AWS credential chain.
        lambda_url = HttpDecisionModel(
            endpoint="https://abc123.lambda-url.us-east-1.on.aws/v1/systemone",
            auth=sigv4_auth(service="lambda", region_name="us-east-1"),
        )

        # An API Gateway route, with a token fetched per request.
        async def bearer(request: httpx.Request) -> httpx.Request:
            request.headers["Authorization"] = f"Bearer {await get_token()}"
            return request

        gateway = HttpDecisionModel(endpoint="https://api.example.com/v1/systemone", auth=bearer)

        # Or any httpx.Auth, such as digest authentication.
        digest = HttpDecisionModel(
            endpoint="https://api.example.com/v1/systemone", auth=httpx.DigestAuth(user, password)
        )

        # Or a static API key.
        keyed = HttpDecisionModel(endpoint="https://api.example.com/v1/systemone", headers={"x-api-key": key})
        ```
    """

    def __init__(
        self,
        *,
        endpoint: str,
        auth: HttpDecisionModelAuth | None = None,
        headers: Mapping[str, str] | None = None,
        allow_insecure_http: bool = False,
        default_min_confidence: float = _DEFAULT_MIN_CONFIDENCE,
        timeout: float = _DEFAULT_TIMEOUT_SECONDS,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        """Create a decision model for a System One HTTP endpoint.

        Args:
            endpoint: Full URL, such as ``http://localhost:8000/v1/systemone``. It must not redirect.
            auth: Authenticates each request: an ``httpx.Auth`` such as ``sigv4_auth(service="lambda")``,
                or a sync or async callable that takes and returns an ``httpx.Request``. Every request
                it sends must be https unless the host is loopback or ``allow_insecure_http`` is set,
                with valid header values. It replaces ``http_client``'s own ``auth``.
            headers: Static request headers, such as ``Authorization`` or ``x-api-key``. Treated as secrets.
            allow_insecure_http: Allow ``auth``, ``headers``, or ``http_client``'s ``auth`` over plain http
                outside loopback. Defaults to ``False``.
            default_min_confidence: Default minimum confidence in ``[0.0, 1.0]``. Defaults to ``0.5``.
            timeout: Seconds the whole request may take, ``auth`` and the response body included.
                Defaults to ``60``. A given ``http_client``'s own timeouts still apply within it.
            http_client: ``httpx.AsyncClient`` used to send the request; the caller owns and closes
                it. Its own headers, params, cookies, and timeouts apply, and ``auth`` sees them.
                Without ``auth``, its own ``auth`` runs, read on each request, under the same checks.
                Its ``follow_redirects`` is ignored: a redirect always fails. When omitted, a client
                is created per request.

        Raises:
            ValueError: If the endpoint, headers, timeout, or confidence threshold is invalid, or
                ``auth``, ``headers``, or ``http_client``'s ``auth`` is set for a plain http endpoint
                that is not loopback without ``allow_insecure_http``.
            TypeError: If ``auth`` is neither an ``httpx.Auth`` nor callable, or ``http_client`` is not an
                ``httpx.AsyncClient``.
        """
        super().__init__()
        url = _parse_endpoint(endpoint)
        self._headers = _parse_headers(headers)
        if auth is not None and not isinstance(auth, httpx.Auth) and not callable(auth):
            raise TypeError(
                f"{_CLASS_NAME} auth must be an httpx.Auth or a callable that takes and returns an httpx.Request"
            )
        if http_client is not None and not isinstance(http_client, httpx.AsyncClient):
            raise TypeError(f"{_CLASS_NAME} http_client must be an httpx.AsyncClient")
        self._auth = None if auth is None else auth if isinstance(auth, httpx.Auth) else _CallableAuth(auth)
        self._http_client = http_client
        self._allow_insecure_http = allow_insecure_http is True
        if self._auth is not None or self._headers:
            _require_https(url, self._allow_insecure_http)
        elif http_client is not None and http_client.auth is not None:
            _require_https(url, self._allow_insecure_http, "http_client auth requires")
        self._endpoint = url
        self._request_config = _SystemOneRequestConfig(
            provider_name=_PROVIDER_NAME,
            default_min_confidence=_resolve_default_min_confidence(default_min_confidence, _CLASS_NAME),
        )
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 0 < timeout < math.inf:
            raise ValueError(f"{_CLASS_NAME} timeout must be a positive finite number of seconds")
        self._timeout = timeout

    async def _ask(self, state: DecisionInput, questions: dict[str, Question], **kwargs: Any) -> DecisionResult:
        try:
            return await _ask_system_one(self._request_config, self._transport, state, questions)
        except httpx.HTTPStatusError as error:
            # The server's own message, such as a Lambda's "Forbidden", does not say what to check.
            if (self._headers or self._request_auth() is not None) and error.response.status_code in (401, 403):
                raise httpx.HTTPStatusError(
                    f"{error} | check the credentials and endpoint permissions",
                    request=error.request,
                    response=error.response,
                ) from error
            raise

    async def _transport(self, body: str) -> Any:
        headers = httpx.Headers(self._headers)
        headers["Content-Type"] = "application/json"
        if self._http_client is not None:
            # Merges the client's headers, params, and cookies before auth signs the request.
            request = self._http_client.build_request("POST", self._endpoint, headers=headers, content=body)
        else:
            request = httpx.Request("POST", self._endpoint, headers=headers, content=body)
        # Not wait_for: on 3.11+ its TimeoutError would also catch a TimeoutError raised by auth or the transport.
        task = asyncio.ensure_future(self._send(request))
        try:
            done, _ = await asyncio.wait({task}, timeout=self._timeout)
            if not done:
                task.cancel()
                await asyncio.wait({task})
                raise httpx.TimeoutException(
                    f"{_PROVIDER_NAME} decision request timed out after {self._timeout} seconds", request=request
                )
        except asyncio.CancelledError:
            task.cancel()
            raise
        response = task.result()
        payload = _read_payload(response)
        if not response.is_success:
            _raise_http_error(_PROVIDER_NAME, response, payload)
        return payload

    def _request_auth(self) -> httpx.Auth | None:
        if self._auth is None and self._http_client is not None:
            return self._http_client.auth
        return self._auth

    async def _send(self, request: httpx.Request) -> httpx.Response:
        request_auth = self._request_auth()
        auth = None if request_auth is None else _CheckedAuth(request_auth, self._allow_insecure_http)
        # Redirects can forward secret headers and replay the request body to another host.
        if self._http_client is not None:
            response = await self._http_client.send(request, auth=auth, follow_redirects=False)
        else:
            # Created per call: a client held across calls breaks when reused over separate event loops.
            async with httpx.AsyncClient(timeout=None) as client:
                response = await client.send(request, auth=auth, follow_redirects=False)

        if 300 <= response.status_code < 400:
            ignored = (
                " (redirects are never followed, even when http_client sets follow_redirects=True)"
                if self._http_client is not None and self._http_client.follow_redirects
                else ""
            )
            raise httpx.HTTPStatusError(
                f"{_PROVIDER_NAME} decision request failed: redirected (HTTP {response.status_code}): "
                f"set the endpoint to the redirect target{ignored}",
                request=request,
                response=response,
            )
        return response


def sigv4_auth(
    *, service: str, region_name: str | None = None, boto_session: boto3.Session | None = None
) -> httpx.Auth:
    """Return an ``httpx.Auth`` that signs each request with AWS Signature Version 4.

    Use it as the ``auth`` of ``HttpDecisionModel``, or of an httpx client that calls a service with
    standard SigV4 signing, such as Lambda or API Gateway (S3 signs differently). A request raises
    ``botocore.exceptions.NoCredentialsError`` when the session has no credentials.

    Args:
        service: Service to sign for: ``lambda`` for a Lambda Function URL with ``AWS_IAM`` auth,
            ``execute-api`` for API Gateway with IAM auth.
        region_name: AWS region to sign for. Defaults to the session's region, then the
            ``AWS_REGION`` or ``AWS_DEFAULT_REGION`` environment variable.
        boto_session: Boto session whose credentials sign the request, for example one with a named
            profile. Defaults to a session over the standard AWS credential chain.

    Raises:
        ValueError: If the service is empty, the region is not a string, or no region is given or set
            in the environment.
    """
    signing_service = service.strip() if isinstance(service, str) else ""
    if not signing_service:
        raise ValueError("sigv4_auth requires a service")
    if region_name is not None and not isinstance(region_name, str):
        raise ValueError("sigv4_auth region_name must be a string")
    session = boto_session or boto3.Session()
    signing_region = (
        (region_name or "").strip()
        or session.region_name
        or os.environ.get("AWS_REGION")
        or os.environ.get("AWS_DEFAULT_REGION")
    )
    if not signing_region:
        raise ValueError("sigv4_auth requires a region: pass region_name or set AWS_REGION or AWS_DEFAULT_REGION")

    return _SigV4Auth(signing_service, signing_region, session)


class _SigV4Auth(httpx.Auth):
    requires_request_body = True

    def __init__(self, service: str, region: str, session: boto3.Session) -> None:
        self._service = service
        self._region = region
        self._session = session
        self._lookup = threading.Lock()
        self._credentials: Credentials | None = None

    def auth_flow(self, request: httpx.Request) -> Generator[httpx.Request, httpx.Response, None]:
        yield self._sign(request)

    async def async_auth_flow(self, request: httpx.Request) -> AsyncGenerator[httpx.Request, httpx.Response]:
        await request.aread()
        # Credential resolution can block on IMDS or STS, so it runs off the event loop.
        yield await asyncio.to_thread(self._sign, request)

    def _sign(self, request: httpx.Request) -> httpx.Request:
        # One shared lookup: boto3 sessions are not thread-safe, so concurrent first requests would each run the chain.
        with self._lookup:
            if self._credentials is None:
                self._credentials = self._session.get_credentials()
                if self._credentials is None:
                    raise NoCredentialsError()
            credentials = self._credentials
        # botocore 1.29 signs hop-by-hop headers such as connection, so the TypeScript SDK's set is skipped here.
        headers = {
            name: value
            for name, value in request.headers.items()
            if name.lower() not in _UNSIGNABLE_HEADERS and not name.lower().startswith(("proxy-", "sec-"))
        }
        headers["X-Amz-Content-SHA256"] = hashlib.sha256(request.content).hexdigest()
        # botocore signs a raw query as written (a/b, a+b), so it gets decoded pairs to encode strictly.
        # AWS decodes a raw + as a space; a list keeps repeated keys, though botocore's stubs say Mapping.
        params = [
            (unquote_plus(key), unquote_plus(value))
            for key, _, value in (pair.partition("=") for pair in request.url.query.decode().split("&") if pair)
        ]
        signed = AWSRequest(
            method=request.method,
            url=str(request.url.copy_with(query=None)),
            headers=headers,
            data=request.content,
            params=params,  # type: ignore[arg-type]
        )
        SigV4Auth(credentials.get_frozen_credentials(), self._service, self._region).add_auth(signed)
        for name, value in signed.headers.items():
            request.headers[name] = value
        return request


class _CallableAuth(httpx.Auth):
    """Runs a sync or async callable ``auth``, which httpx's own function auth cannot await."""

    def __init__(self, auth: Callable[[httpx.Request], httpx.Request | Awaitable[httpx.Request]]) -> None:
        self._auth = auth

    async def async_auth_flow(self, request: httpx.Request) -> AsyncGenerator[httpx.Request, httpx.Response]:
        authenticated = self._auth(request)
        if inspect.isawaitable(authenticated):
            authenticated = await authenticated
        if not isinstance(authenticated, httpx.Request):
            raise TypeError(f"{_CLASS_NAME} auth must return an httpx.Request")
        yield authenticated


class _CheckedAuth(httpx.Auth):
    """Checks every request an auth flow yields before httpx sends it."""

    def __init__(self, auth: httpx.Auth, allow_insecure_http: bool) -> None:
        self._auth = auth
        self._allow_insecure_http = allow_insecure_http

    async def async_auth_flow(self, request: httpx.Request) -> AsyncGenerator[httpx.Request, httpx.Response]:
        flow = self._auth.async_auth_flow(request)
        try:
            try:
                outgoing = await flow.__anext__()
            except StopAsyncIteration:
                outgoing = None
            while True:
                if not isinstance(outgoing, httpx.Request):
                    raise TypeError(f"{_CLASS_NAME} auth must send httpx.Request objects")
                # httpx quotes an invalid header value, which may be a secret, in its send error.
                if not all(_is_valid_header(name, value) for name, value in outgoing.headers.items()):
                    raise ValueError(f"{_CLASS_NAME} auth must send headers with valid names and printable values")
                _require_https(_check_endpoint(outgoing.url), self._allow_insecure_http)
                response = yield outgoing
                try:
                    outgoing = await flow.asend(response)
                except StopAsyncIteration:
                    return
        finally:
            await flow.aclose()


def _parse_endpoint(endpoint: str) -> httpx.URL:
    url: httpx.URL | None
    try:
        url = httpx.URL(endpoint)
    except (httpx.InvalidURL, TypeError):
        url = None
    # Raised outside the except block so the error carries no reference to the input.
    if url is None or not url.scheme:
        raise ValueError(f"{_CLASS_NAME} endpoint must be a valid URL")
    return _check_endpoint(url)


def _check_endpoint(url: httpx.URL) -> httpx.URL:
    # `localhost:8000/v1` parses with the scheme `localhost`, and would only fail on the first request.
    if url.scheme not in ("http", "https"):
        raise ValueError(f"{_CLASS_NAME} endpoint must use http or https")
    # An IPv6 host is the only one that may contain ":".
    if not url.host or (":" not in url.host and _FORBIDDEN_HOST_CHARACTER.search(url.host)):
        raise ValueError(f"{_CLASS_NAME} endpoint must be a valid URL")
    if url.userinfo:
        raise ValueError(f"{_CLASS_NAME} endpoint must not contain credentials: use auth instead")
    return url


def _parse_headers(headers: Mapping[str, str] | None) -> dict[str, str]:
    parsed: dict[str, str] = {}
    for name, value in (headers or {}).items():
        # Surrounding whitespace is trimmed, as fetch does; the value is never echoed, as it may be a secret.
        trimmed = value.strip(" \t\r\n") if isinstance(value, str) else value
        if not _is_valid_header(name, trimmed):
            raise ValueError(f"{_CLASS_NAME} headers must have valid names and printable values")
        parsed[name.lower()] = trimmed
    return parsed


def _is_valid_header(name: Any, value: Any) -> bool:
    return (
        isinstance(name, str)
        and isinstance(value, str)
        and _HEADER_NAME.fullmatch(name) is not None
        and _HEADER_VALUE.fullmatch(value) is not None
    )


def _require_https(url: httpx.URL, allow_insecure_http: bool, subject: str = "auth and headers require") -> None:
    """A credential or secret header sent in clear text is readable on the network."""
    if allow_insecure_http or url.scheme == "https" or url.host in _LOOPBACK_HOSTS:
        return
    raise ValueError(f"{_CLASS_NAME} {subject} an https endpoint unless the host is loopback")
