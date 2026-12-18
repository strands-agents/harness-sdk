"""HttpDecisionModel and sigv4_auth tests."""

import asyncio
import contextlib
import datetime
import hashlib
import hmac
import http.server
import inspect
import json
import threading
import time
import unittest.mock
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any
from urllib.parse import quote, unquote_plus

import boto3
import botocore.auth
import httpx
import pytest
from botocore.credentials import Credentials, RefreshableCredentials
from botocore.exceptions import NoCredentialsError

from strands.decisions import HttpDecisionModel, Uncertain, sigv4_auth
from strands.types.exceptions import DecisionProviderResponseException, ModelThrottledException

_LOCAL_ENDPOINT = "http://localhost:8000/v1/systemone"
_LAMBDA_ENDPOINT = "https://abc123.lambda-url.us-east-1.on.aws/v1/systemone"
_LAMBDA_HOST = "abc123.lambda-url.us-east-1.on.aws"
_CREDENTIALS = Credentials("AKIDEXAMPLE", "secret", "session-token")
_QUESTIONS: dict[str, Any] = {"urgent": {"question": "Is this urgent?", "choices": "boolean"}}
_SIGNING_TIME = datetime.datetime(2025, 1, 1)


def _system_one_body(noul: float = 0.9) -> dict[str, Any]:
    return {"model": "resolved-model", "answers": {"urgent": {"type": "noul", "noul": noul}}}


def _fake_client(
    payload: Any = None, *, status: int = 200, captured: list[httpx.Request] | None = None
) -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        if captured is not None:
            captured.append(request)
        return httpx.Response(status, json=_system_one_body() if payload is None else payload)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    # Keeps the pinned header lists short: httpx's default Accept and Accept-Encoding would be signed.
    client.headers.clear()
    return client


def _client(handler: Any, **kwargs: Any) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler), **kwargs)


def _create(**kwargs: Any) -> HttpDecisionModel:
    kwargs.setdefault("endpoint", _LOCAL_ENDPOINT)
    return HttpDecisionModel(**kwargs)


def _session(credentials: Any = _CREDENTIALS, region_name: str | None = None) -> Any:
    session = unittest.mock.Mock(spec=boto3.Session)
    session.region_name = region_name
    session.get_credentials.return_value = credentials
    return session


def _sigv4(service: str = "lambda", region_name: str | None = "us-east-1", **kwargs: Any) -> httpx.Auth:
    kwargs.setdefault("boto_session", _session())
    return sigv4_auth(service=service, region_name=region_name, **kwargs)


class _Auth(httpx.Auth):
    """Sends what ``step``, sync or async, returns for the request."""

    def __init__(self, step: Callable[[httpx.Request], Any]) -> None:
        self._step = step

    async def async_auth_flow(self, request: httpx.Request) -> AsyncIterator[httpx.Request]:
        sent = self._step(request)
        yield await sent if inspect.isawaitable(sent) else sent


def _set_bearer(request: httpx.Request) -> httpx.Request:
    request.headers["authorization"] = "Bearer tok"
    return request


# The base httpx.Auth sends the request unchanged.
_passthrough = httpx.Auth()


def _hmac(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode(), hashlib.sha256).digest()


def _expected_authorization(
    request: httpx.Request, service: str, region: str, credentials: Credentials = _CREDENTIALS
) -> str:
    """Signs the sent request again, independently of botocore; a match proves what was sent is what was signed."""
    amz_date = request.headers["x-amz-date"]
    # Only the unsignable headers the tests send; the full set is _UNSIGNABLE_HEADERS.
    unsigned = ("authorization", "content-length", "connection", "user-agent")
    names = sorted(name for name in request.headers.keys() if name not in unsigned)
    canonical_headers = "".join(f"{name}:{request.headers[name].strip()}\n" for name in names)
    raw_path, _, raw_query = request.url.raw_path.decode().partition("?")
    # AWS decodes each key and value, a raw + as a space, and encodes them strictly.
    query = sorted(
        (quote(unquote_plus(key), safe="-_.~"), quote(unquote_plus(value), safe="-_.~"))
        for key, _, value in (pair.partition("=") for pair in raw_query.split("&") if pair)
    )
    canonical_request = "\n".join(
        [
            request.method,
            # Non-S3 services sign the already-encoded path encoded once more.
            quote(raw_path, safe="/~"),
            "&".join(f"{key}={value}" for key, value in query),
            canonical_headers,
            ";".join(names),
            hashlib.sha256(request.content).hexdigest(),
        ]
    )
    scope = f"{amz_date[:8]}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical_request.encode()).hexdigest()]
    )
    key = f"AWS4{credentials.secret_key}".encode()
    for part in (amz_date[:8], region, service, "aws4_request"):
        key = _hmac(key, part)
    signature = hmac.new(key, string_to_sign.encode(), hashlib.sha256).hexdigest()
    return (
        f"AWS4-HMAC-SHA256 Credential={credentials.access_key}/{scope}, "
        f"SignedHeaders={';'.join(names)}, Signature={signature}"
    )


class _StallingStream(httpx.AsyncByteStream):
    async def __aiter__(self) -> AsyncIterator[bytes]:
        await asyncio.Event().wait()
        yield b""


class _ResetStream(httpx.AsyncByteStream):
    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b'{"model":'
        raise httpx.ReadError("terminated")


@pytest.fixture
def frozen_signing_time() -> Iterator[None]:
    if hasattr(botocore.auth, "get_current_datetime"):
        clock = unittest.mock.patch("botocore.auth.get_current_datetime", return_value=_SIGNING_TIME)
    else:  # Older botocore, such as the 1.29.0 that pyproject.toml allows, calls utcnow() directly.
        clock = unittest.mock.patch("botocore.auth.datetime.datetime", **{"utcnow.return_value": _SIGNING_TIME})
    with clock:
        yield


@contextlib.contextmanager
def _stalled_session() -> Iterator[Any]:
    # Released before the test ends: the event loop's teardown waits for the worker thread.
    release = threading.Event()
    session = _session()
    session.get_credentials.side_effect = lambda: release.wait() and _CREDENTIALS
    try:
        yield session
    finally:
        release.set()


@pytest.mark.asyncio
async def test_posts_the_system_one_request_to_the_endpoint_without_credentials():
    captured: list[httpx.Request] = []
    decision = _create(http_client=_fake_client(captured=captured))

    result = await decision.ask("Refund this today", _QUESTIONS)

    assert len(captured) == 1
    assert str(captured[0].url) == _LOCAL_ENDPOINT
    assert dict(captured[0].headers) == {
        "host": "localhost:8000",
        "content-type": "application/json",
        "content-length": str(len(captured[0].content)),
    }
    assert json.loads(captured[0].content) == {
        "state": "Refund this today",
        "questions": {"urgent": {"type": "noul", "instructions": "Is this urgent?"}},
    }
    assert result.answers == {"urgent": True}
    assert result.metadata.provider_name == "http"
    assert result.metadata.model_id == "resolved-model"
    assert result.metadata.probabilities == {"urgent": {"true": 0.9, "false": pytest.approx(0.1)}}
    assert result.metadata.confidence == {"urgent": pytest.approx(0.8)}
    assert isinstance(result.metadata.latency_ms, int)


@pytest.mark.asyncio
async def test_sends_no_model_so_the_server_answers_with_its_own():
    captured: list[httpx.Request] = []

    await _create(http_client=_fake_client(captured=captured)).ask("state", _QUESTIONS)

    assert "model" not in json.loads(captured[0].content)


@pytest.mark.asyncio
async def test_applies_default_min_confidence_to_the_answers():
    # A yes probability of 0.9 is a confidence of 0.8.
    client = _fake_client(_system_one_body(0.9))

    result = await _create(http_client=client, default_min_confidence=0.5).ask("state", _QUESTIONS)
    strict = await _create(http_client=client, default_min_confidence=0.85).ask("state", _QUESTIONS)

    assert result.answers == {"urgent": True}
    assert strict.answers == {"urgent": Uncertain()}


@pytest.mark.asyncio
async def test_defaults_the_minimum_confidence_to_0_5():
    # A yes probability of 0.7 is a confidence of 0.4.
    client = _fake_client(_system_one_body(0.7))

    result = await _create(http_client=client).ask("state", _QUESTIONS)
    permissive = await _create(http_client=client, default_min_confidence=0).ask("state", _QUESTIONS)

    assert result.answers == {"urgent": Uncertain()}
    assert permissive.answers == {"urgent": True}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options",
    [
        {"auth": _sigv4()},
        {"auth": _passthrough},
        {"headers": {"x-api-key": "key-1"}},
    ],
    ids=["sigv4", "custom-auth", "static-headers"],
)
async def test_adds_a_hint_when_an_endpoint_with_credentials_answers_403(options: dict[str, Any]):
    # What a Lambda Function URL answers: AWS services capitalize `Message`.
    decision = _create(
        endpoint=_LAMBDA_ENDPOINT, http_client=_fake_client({"Message": "Forbidden"}, status=403), **options
    )

    with pytest.raises(httpx.HTTPStatusError) as caught:
        await decision.ask("state", _QUESTIONS)

    assert str(caught.value) == (
        "http decision request failed with HTTP 403: Forbidden | check the credentials and endpoint permissions"
    )
    assert caught.value.response.status_code == 403
    assert isinstance(caught.value.__cause__, httpx.HTTPStatusError)


@pytest.mark.asyncio
async def test_adds_no_hint_without_auth_or_for_other_statuses():
    unauthenticated = _create(http_client=_fake_client({"Message": "Forbidden"}, status=403))
    server_error = _create(
        endpoint=_LAMBDA_ENDPOINT,
        headers={"Authorization": "Bearer t"},
        http_client=_fake_client({"message": "boom"}, status=500),
    )

    with pytest.raises(httpx.HTTPStatusError) as forbidden:
        await unauthenticated.ask("state", _QUESTIONS)
    with pytest.raises(httpx.HTTPStatusError) as failed:
        await server_error.ask("state", _QUESTIONS)

    assert str(forbidden.value) == "http decision request failed with HTTP 403: Forbidden"
    assert str(failed.value) == "http decision request failed with HTTP 500: boom"


@pytest.mark.asyncio
async def test_maps_http_failures_to_errors_that_name_the_provider_and_status():
    throttled = _create(http_client=_fake_client({"error": "slow down"}, status=429))
    forbidden = _create(http_client=_fake_client({"message": "Forbidden"}, status=403))

    with pytest.raises(ModelThrottledException, match="http decision request failed with HTTP 429: slow down"):
        await throttled.ask("state", _QUESTIONS)
    with pytest.raises(httpx.HTTPStatusError, match="http decision request failed with HTTP 403"):
        await forbidden.ask("state", _QUESTIONS)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [204, 205])
async def test_reports_an_empty_http_answer_as_an_invalid_response(status: int):
    decision = _create(http_client=_client(lambda request: httpx.Response(status)))

    with pytest.raises(DecisionProviderResponseException, match="decision provider response must be an object"):
        await decision.ask("state", _QUESTIONS)


@pytest.mark.asyncio
async def test_propagates_a_connection_that_drops_mid_body():
    decision = _create(http_client=_client(lambda request: httpx.Response(200, stream=_ResetStream())))

    with pytest.raises(httpx.ReadError, match="terminated"):
        await decision.ask("state", _QUESTIONS)


@pytest.mark.asyncio
async def test_sends_over_a_per_request_client_when_none_is_given():
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            body = json.dumps(_system_one_body()).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: Any) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        decision = _create(endpoint=f"http://127.0.0.1:{server.server_port}/v1/systemone")

        result = await decision.ask("state", _QUESTIONS)
    finally:
        server.shutdown()
        server.server_close()

    assert result.answers == {"urgent": True}


class TestTimeout:
    @pytest.mark.asyncio
    async def test_defaults_to_60_seconds(self):
        with unittest.mock.patch("asyncio.wait", wraps=asyncio.wait) as wait:
            await _create(http_client=_fake_client()).ask("state", _QUESTIONS)

        assert wait.call_args.kwargs["timeout"] == 60.0

    @pytest.mark.asyncio
    async def test_propagates_a_timeout_error_from_auth_unchanged(self):
        error = TimeoutError("x")

        def auth(request: httpx.Request) -> httpx.Request:
            raise error

        with pytest.raises(TimeoutError) as caught:
            await _create(auth=_Auth(auth), http_client=_fake_client()).ask("state", _QUESTIONS)

        assert caught.value is error
        assert not isinstance(caught.value, httpx.TimeoutException)

    @pytest.mark.asyncio
    async def test_aborts_a_request_that_exceeds_timeout(self):
        async def hang(request: httpx.Request) -> httpx.Response:
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

        decision = _create(http_client=_client(hang), timeout=0.05)

        with pytest.raises(httpx.TimeoutException) as caught:
            await decision.ask("state", _QUESTIONS)

        assert str(caught.value) == "http decision request timed out after 0.05 seconds"
        assert str(caught.value.request.url) == _LOCAL_ENDPOINT

    @pytest.mark.asyncio
    async def test_covers_every_step_of_an_httpx_auth_flow(self):
        class Stalling(httpx.Auth):
            async def async_auth_flow(self, request: httpx.Request) -> AsyncIterator[httpx.Request]:
                yield request
                await asyncio.Event().wait()
                yield request

        decision = _create(auth=Stalling(), timeout=0.05, http_client=_fake_client({}, status=401))

        with pytest.raises(httpx.TimeoutException, match="timed out after 0.05 seconds"):
            await decision.ask("state", _QUESTIONS)

    @pytest.mark.asyncio
    async def test_covers_reading_the_response_body(self):
        decision = _create(
            http_client=_client(lambda request: httpx.Response(200, stream=_StallingStream())), timeout=0.05
        )

        with pytest.raises(httpx.TimeoutException, match="timed out after 0.05 seconds"):
            await decision.ask("state", _QUESTIONS)

    @pytest.mark.asyncio
    async def test_reports_a_caller_cancel_as_a_cancellation_not_a_timeout(self):
        started = asyncio.Event()

        async def hang(request: httpx.Request) -> httpx.Response:
            started.set()
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

        task = asyncio.create_task(_create(http_client=_client(hang)).ask("state", _QUESTIONS))
        await started.wait()
        task.cancel()

        with pytest.raises(asyncio.CancelledError):
            await task


class TestAuth:
    @pytest.mark.asyncio
    async def test_authenticates_a_request_synchronously_without_consuming_its_body(self):
        def auth(request: httpx.Request) -> httpx.Request:
            request.headers["authorization"] = "Bearer tok"
            return request

        captured: list[httpx.Request] = []
        await _create(auth=_Auth(auth), http_client=_fake_client(captured=captured)).ask("state", _QUESTIONS)

        assert str(captured[0].url) == _LOCAL_ENDPOINT
        assert captured[0].headers["authorization"] == "Bearer tok"
        assert captured[0].headers["content-type"] == "application/json"
        assert json.loads(captured[0].content) == {
            "state": "state",
            "questions": {"urgent": {"type": "noul", "instructions": "Is this urgent?"}},
        }

    @pytest.mark.asyncio
    async def test_sends_a_new_request_returned_asynchronously_by_auth_without_following_redirects(self):
        async def auth(request: httpx.Request) -> httpx.Request:
            return httpx.Request(
                request.method,
                f"{_LAMBDA_ENDPOINT}?version=live",
                headers={"content-type": "application/json", "authorization": "Bearer tok"},
                content=request.content,
            )

        captured: list[httpx.Request] = []
        await _create(auth=_Auth(auth), http_client=_fake_client(captured=captured)).ask("state", _QUESTIONS)

        assert str(captured[0].url) == f"{_LAMBDA_ENDPOINT}?version=live"
        assert captured[0].headers["authorization"] == "Bearer tok"
        assert captured[0].headers["content-type"] == "application/json"

    @pytest.mark.asyncio
    async def test_passes_auth_the_request_about_to_be_sent(self):
        seen: list[httpx.Request] = []

        async def auth(request: httpx.Request) -> httpx.Request:
            seen.append(request)
            return request

        captured: list[httpx.Request] = []
        decision = _create(
            auth=_Auth(auth), headers={"x-api-key": "key-1"}, http_client=_fake_client(captured=captured)
        )

        await decision.ask("state", _QUESTIONS)

        assert len(seen) == 1
        assert str(seen[0].url) == _LOCAL_ENDPOINT
        assert dict(seen[0].headers) == {
            "host": "localhost:8000",
            "x-api-key": "key-1",
            "content-type": "application/json",
            "content-length": str(len(captured[0].content)),
        }
        assert seen[0].content == captured[0].content

    @pytest.mark.asyncio
    async def test_sends_the_request_auth_returns_which_may_be_the_same_one(self):
        def auth(request: httpx.Request) -> httpx.Request:
            request.headers["authorization"] = "Bearer tok"
            return request

        captured: list[httpx.Request] = []
        decision = _create(
            auth=_Auth(auth),
            headers={"content-type": "text/plain", "Authorization": "Bearer other"},
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert captured[0].headers.get_list("authorization") == ["Bearer tok"]
        assert captured[0].headers.get_list("content-type") == ["application/json"]

    @pytest.mark.asyncio
    async def test_rejects_invalid_header_values_from_auth_without_echoing_them(self):
        def auth(request: httpx.Request) -> httpx.Request:
            request.headers["authorization"] = "Bearer private-token\nvalue"
            return request

        captured: list[httpx.Request] = []
        decision = _create(auth=_Auth(auth), http_client=_fake_client(captured=captured))

        with pytest.raises(ValueError) as caught:
            await decision.ask("state", _QUESTIONS)

        assert str(caught.value) == "HttpDecisionModel auth must send headers with valid names and printable values"
        assert caught.value.__context__ is None
        assert captured == []

    @pytest.mark.asyncio
    async def test_rejects_a_request_that_auth_points_at_plain_http(self):
        captured: list[httpx.Request] = []
        decision = _create(
            auth=_Auth(
                lambda request: httpx.Request("POST", "http://example.com/v1/systemone", content=request.content)
            ),
            http_client=_fake_client(captured=captured),
        )

        with pytest.raises(
            ValueError,
            match="^HttpDecisionModel auth and headers require an https endpoint unless the host is loopback$",
        ):
            await decision.ask("state", _QUESTIONS)
        assert captured == []

    @pytest.mark.asyncio
    async def test_propagates_an_auth_failure_without_sending_the_request(self):
        async def auth(request: httpx.Request) -> httpx.Request:
            raise RuntimeError("token expired")

        captured: list[httpx.Request] = []
        decision = _create(auth=_Auth(auth), http_client=_fake_client(captured=captured))

        with pytest.raises(RuntimeError, match="^token expired$"):
            await decision.ask("state", _QUESTIONS)
        assert captured == []

    @pytest.mark.asyncio
    async def test_allows_remote_http_at_construction_and_after_auth_only_with_an_explicit_opt_in(self):
        endpoint = "http://decider:8000/v1/systemone"

        def auth(request: httpx.Request) -> httpx.Request:
            return httpx.Request("POST", "http://other-decider:8000/v1/systemone", content=request.content)

        with pytest.raises(ValueError, match="auth and headers require an https endpoint"):
            _create(endpoint=endpoint, auth=_Auth(auth), allow_insecure_http=False)
        captured: list[httpx.Request] = []
        await _create(
            endpoint=endpoint, auth=_Auth(auth), allow_insecure_http=True, http_client=_fake_client(captured=captured)
        ).ask("state", _QUESTIONS)

        assert str(captured[0].url) == "http://other-decider:8000/v1/systemone"

    @pytest.mark.asyncio
    async def test_rejects_unsupported_protocols_returned_by_auth_even_with_insecure_http_enabled(self):
        captured: list[httpx.Request] = []
        decision = _create(
            auth=_Auth(lambda request: httpx.Request("POST", "ftp://localhost/v1/systemone", content=request.content)),
            allow_insecure_http=True,
            http_client=_fake_client(captured=captured),
        )

        with pytest.raises(ValueError, match="^HttpDecisionModel endpoint must use http or https$"):
            await decision.ask("state", _QUESTIONS)
        assert captured == []

    @pytest.mark.asyncio
    async def test_runs_a_multi_step_httpx_auth_flow(self):
        sent: list[str | None] = []

        def handler(request: httpx.Request) -> httpx.Response:
            sent.append(request.headers.get("authorization"))
            if "authorization" not in request.headers:
                return httpx.Response(401, headers={"WWW-Authenticate": 'Digest realm="r", nonce="n", qop="auth"'})
            return httpx.Response(200, json=_system_one_body())

        await _create(auth=httpx.DigestAuth("user", "secret"), http_client=_client(handler)).ask("state", _QUESTIONS)

        assert len(sent) == 2
        assert sent[0] is None
        assert (sent[1] or "").startswith('Digest username="user", realm="r"')

    @pytest.mark.asyncio
    async def test_checks_every_request_an_httpx_auth_flow_sends(self):
        class Redirecting(httpx.Auth):
            def auth_flow(self, request: httpx.Request) -> Iterator[httpx.Request]:
                yield request
                yield httpx.Request("POST", "http://example.com/v1/systemone", content=request.content)

        captured: list[httpx.Request] = []
        decision = _create(auth=Redirecting(), http_client=_fake_client({}, status=401, captured=captured))

        with pytest.raises(ValueError, match="^HttpDecisionModel auth and headers require an https endpoint"):
            await decision.ask("state", _QUESTIONS)
        assert [str(request.url) for request in captured] == [_LOCAL_ENDPOINT]

    @pytest.mark.asyncio
    async def test_replaces_the_http_client_auth(self):
        captured: list[httpx.Request] = []
        client = _fake_client(captured=captured)
        client.auth = httpx.BasicAuth("client", "secret")

        await _create(auth=_Auth(_set_bearer), http_client=client).ask("state", _QUESTIONS)

        assert captured[0].headers["authorization"] == "Bearer tok"

    @pytest.mark.asyncio
    async def test_runs_the_http_client_auth_of_each_request_under_the_same_checks(self):
        captured: list[httpx.Request] = []
        client = _fake_client({"Message": "Forbidden"}, status=403, captured=captured)
        decision = _create(http_client=client)
        client.auth = httpx.BasicAuth("client", "secret")

        with pytest.raises(httpx.HTTPStatusError, match="check the credentials and endpoint permissions"):
            await decision.ask("state", _QUESTIONS)
        client.auth = lambda request: httpx.Request("POST", "http://example.com/x")
        with pytest.raises(ValueError, match="^HttpDecisionModel auth and headers require an https endpoint"):
            await decision.ask("state", _QUESTIONS)

        assert [request.headers["authorization"] for request in captured] == ["Basic Y2xpZW50OnNlY3JldA=="]
        with pytest.raises(ValueError, match="^HttpDecisionModel http_client auth requires an https endpoint"):
            _create(endpoint="http://example.com/v1/systemone", http_client=client)

    @pytest.mark.asyncio
    async def test_rejects_an_auth_flow_that_sends_no_request(self):
        class Empty(httpx.Auth):
            async def async_auth_flow(self, request: httpx.Request) -> AsyncIterator[httpx.Request]:
                return
                yield request

        client = _fake_client()
        client.auth = lambda request: None

        for decision in (_create(http_client=client), _create(auth=Empty(), http_client=_fake_client())):
            with pytest.raises(TypeError, match="^HttpDecisionModel auth must send httpx.Request objects$"):
                await decision.ask("state", _QUESTIONS)

    @pytest.mark.asyncio
    async def test_sends_static_headers_without_auth(self):
        captured: list[httpx.Request] = []
        decision = _create(headers={"x-api-key": "key-1"}, http_client=_fake_client(captured=captured))

        await decision.ask("state", _QUESTIONS)

        assert dict(captured[0].headers) == {
            "host": "localhost:8000",
            "x-api-key": "key-1",
            "content-type": "application/json",
            "content-length": str(len(captured[0].content)),
        }

    @pytest.mark.asyncio
    async def test_sends_a_bearer_token_from_the_static_headers_trimmed(self):
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint="https://gateway.example.com/prod/v1/systemone",
            headers={"Authorization": " Bearer tok \n", "x-api-key": "key-1"},
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert captured[0].headers["authorization"] == "Bearer tok"
        assert captured[0].headers["x-api-key"] == "key-1"

    @pytest.mark.asyncio
    async def test_allows_static_headers_over_remote_http_only_with_an_explicit_opt_in(self):
        endpoint = "http://decider:8000/v1/systemone"
        headers = {"x-api-key": "key-1"}
        with pytest.raises(ValueError, match="auth and headers require an https endpoint"):
            _create(endpoint=endpoint, headers=headers, allow_insecure_http=False)

        captured: list[httpx.Request] = []
        await _create(
            endpoint=endpoint, headers=headers, allow_insecure_http=True, http_client=_fake_client(captured=captured)
        ).ask("state", _QUESTIONS)

        assert str(captured[0].url) == endpoint
        assert captured[0].headers["x-api-key"] == "key-1"


class TestRedirects:
    @pytest.mark.asyncio
    async def test_rejects_redirects_even_with_insecure_http_enabled(self):
        client = _client(
            lambda request: httpx.Response(307, headers={"Location": "http://other-decider:8000/v1/systemone"})
        )

        with pytest.raises(httpx.HTTPStatusError) as caught:
            await _create(
                endpoint="http://decider:8000/v1/systemone",
                auth=_passthrough,
                allow_insecure_http=True,
                http_client=client,
            ).ask("state", _QUESTIONS)

        assert str(caught.value) == (
            "http decision request failed: redirected (HTTP 307): set the endpoint to the redirect target"
        )
        assert caught.value.response.status_code == 307

    @pytest.mark.asyncio
    async def test_fails_instead_of_replaying_the_request_to_the_redirect_target(self):
        received: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.host == "target":
                received.append(request)
                return httpx.Response(200, json=_system_one_body())
            return httpx.Response(302, headers={"Location": "https://target/v1/systemone"})

        # The caller's client follows redirects; the model still does not.
        decision = _create(
            endpoint="https://origin/v1/systemone",
            headers={"x-api-key": "key-1"},
            http_client=_client(handler, follow_redirects=True),
        )

        with pytest.raises(httpx.HTTPStatusError) as caught:
            await decision.ask("state", _QUESTIONS)
        assert str(caught.value) == (
            "http decision request failed: redirected (HTTP 302): set the endpoint to the redirect target "
            "(redirects are never followed, even when http_client sets follow_redirects=True)"
        )
        assert received == []


class TestSigV4Auth:
    @pytest.mark.asyncio
    async def test_sends_exactly_the_headers_a_reference_implementation_signs(self, frozen_signing_time: None):
        # The TypeScript SDK's Smithy signer produces this signature for the same request, credentials and clock.
        captured: list[httpx.Request] = []
        decision = _create(endpoint=_LAMBDA_ENDPOINT, auth=_sigv4(), http_client=_fake_client(captured=captured))

        await decision.ask("Refund this today", _QUESTIONS)

        assert len(captured) == 1
        assert str(captured[0].url) == _LAMBDA_ENDPOINT
        assert captured[0].content == (
            b'{"state":"Refund this today","questions":{"urgent":{"type":"noul","instructions":"Is this urgent?"}}}'
        )
        assert dict(captured[0].headers) == {
            "host": _LAMBDA_HOST,
            "content-type": "application/json",
            "content-length": "101",
            "authorization": (
                "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20250101/us-east-1/lambda/aws4_request, "
                "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, "
                "Signature=28c06bbba2d7124a34910841b248e482099aff90df4ae39081c9eb05549cf83a"
            ),
            "x-amz-content-sha256": "ece0a488cf6a03d34d97a98a7fc8e2fc5977d41a09624b292eb34551d0b461e5",
            "x-amz-date": "20250101T000000Z",
            "x-amz-security-token": "session-token",
        }
        assert captured[0].headers["authorization"] == _expected_authorization(captured[0], "lambda", "us-east-1")

    @pytest.mark.asyncio
    async def test_signs_the_query_string(self):
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=f"{_LAMBDA_ENDPOINT}?Qualifier=live&note=a%20b",
            auth=_sigv4(),
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert captured[0].headers["authorization"] == _expected_authorization(captured[0], "lambda", "us-east-1")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("query", ["x=a/b&y=c:d", "x=a,b", "x=a%2fb", "x=a%2Fb&x=a/b", "q=a+b&q=a%2Bb"])
    async def test_signs_the_query_string_in_the_strict_canonical_form(self, query: str):
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=f"{_LAMBDA_ENDPOINT}?{query}", auth=_sigv4(), http_client=_fake_client(captured=captured)
        )

        await decision.ask("state", _QUESTIONS)

        assert captured[0].url.query.decode() == query
        assert captured[0].headers["authorization"] == _expected_authorization(captured[0], "lambda", "us-east-1")

    @pytest.mark.asyncio
    async def test_sends_and_signs_the_http_client_default_headers(self):
        captured: list[httpx.Request] = []
        client = _fake_client(captured=captured)
        client.headers["x-api-key"] = "client-key"
        decision = _create(endpoint=_LAMBDA_ENDPOINT, auth=_sigv4(), http_client=client)

        await decision.ask("state", _QUESTIONS)

        assert captured[0].headers["x-api-key"] == "client-key"
        assert ";x-api-key," in captured[0].headers["authorization"]
        assert captured[0].headers["authorization"] == _expected_authorization(captured[0], "lambda", "us-east-1")

    @pytest.mark.asyncio
    async def test_signs_a_raw_plus_in_the_query_as_a_space(self, frozen_signing_time: None):
        # Live STS, Lambda and API Gateway decode a raw + as a space, as the TypeScript SDK signs it.
        plus: list[httpx.Request] = []
        space: list[httpx.Request] = []
        await _create(endpoint=f"{_LAMBDA_ENDPOINT}?q=a+b", auth=_sigv4(), http_client=_fake_client(captured=plus)).ask(
            "state", _QUESTIONS
        )
        await _create(
            endpoint=f"{_LAMBDA_ENDPOINT}?q=a%20b", auth=_sigv4(), http_client=_fake_client(captured=space)
        ).ask("state", _QUESTIONS)

        assert plus[0].url.query == b"q=a+b"
        assert plus[0].headers["authorization"] == space[0].headers["authorization"]

    @pytest.mark.asyncio
    async def test_signs_none_of_the_headers_the_typescript_sdk_never_signs(self):
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return httpx.Response(200, json=_system_one_body())

        # Default headers left in place: on botocore 1.29, Connection: keep-alive would be signed.
        client = _client(handler)
        client.headers.update({"Proxy-Authorization": "p", "Sec-Fetch-Mode": "cors", "TE": "trailers", "From": "me"})
        decision = _create(endpoint=_LAMBDA_ENDPOINT, auth=_sigv4(), http_client=client)

        await decision.ask("state", _QUESTIONS)

        assert captured[0].headers["connection"] == "keep-alive"
        assert "user-agent" in captured[0].headers
        for name in ("proxy-authorization", "sec-fetch-mode", "te", "from"):
            assert name in captured[0].headers
        assert (
            "SignedHeaders=accept;accept-encoding;content-type;host;x-amz-content-sha256;x-amz-date;"
            "x-amz-security-token, "
        ) in captured[0].headers["authorization"]

    @pytest.mark.asyncio
    async def test_signs_as_the_auth_of_any_httpx_client(self):
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return httpx.Response(200)

        url = f"{_LAMBDA_ENDPOINT}?x=a/b&q=a+b"
        async with httpx.AsyncClient(auth=_sigv4(), transport=httpx.MockTransport(handler)) as client:
            await client.post(url, content=b"async")
        with httpx.Client(auth=_sigv4(), transport=httpx.MockTransport(handler)) as sync_client:
            sync_client.post(url, content=b"sync")

        assert [request.content for request in captured] == [b"async", b"sync"]
        for request in captured:
            assert request.headers["authorization"] == _expected_authorization(request, "lambda", "us-east-1")

    @pytest.mark.asyncio
    async def test_signs_repeated_query_parameters(self, frozen_signing_time: None):
        # The TypeScript SDK pins this signature, computed with Node crypto independently of Smithy.
        captured: list[httpx.Request] = []
        await _create(
            endpoint=f"{_LAMBDA_ENDPOINT}?a=2&a=1", auth=_sigv4(), http_client=_fake_client(captured=captured)
        ).ask("state", _QUESTIONS)

        assert captured[0].headers["authorization"] == (
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20250101/us-east-1/lambda/aws4_request, "
            "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, "
            "Signature=656e5384c656ce1dfbc280b54d68f9e230666486b31ce460e14eea43280c9b7f"
        )

    @pytest.mark.asyncio
    async def test_signs_the_body_that_is_sent_whatever_the_state_contains(self):
        captured: list[httpx.Request] = []
        decision = _create(endpoint=_LAMBDA_ENDPOINT, auth=_sigv4(), http_client=_fake_client(captured=captured))

        await decision.ask("Remboursement \u00e9t\u00e9 \u2603 \U0001f600", _QUESTIONS)

        assert "\U0001f600" in captured[0].content.decode()
        assert captured[0].headers["authorization"] == _expected_authorization(captured[0], "lambda", "us-east-1")

    @pytest.mark.asyncio
    async def test_signs_a_non_default_port_a_path_and_static_headers(self):
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint="http://127.0.0.1:8123/prod/v1/system%20one",
            auth=_sigv4(service="execute-api", region_name="eu-west-1"),
            headers={"x-api-key": "key-1"},
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert captured[0].headers["host"] == "127.0.0.1:8123"
        assert (
            "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-api-key"
            in (captured[0].headers["authorization"])
        )
        assert captured[0].headers["authorization"] == _expected_authorization(captured[0], "execute-api", "eu-west-1")

    @pytest.mark.asyncio
    async def test_omits_the_security_token_for_long_term_credentials(self):
        long_term = Credentials("AKIDEXAMPLE", "secret")
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=_sigv4(boto_session=_session(long_term)),
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert "x-amz-security-token" not in captured[0].headers
        assert captured[0].headers["authorization"] == _expected_authorization(
            captured[0], "lambda", "us-east-1", long_term
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("expires_in", "exp_refreshes"),
        [(datetime.timedelta(hours=1), 0), (datetime.timedelta(minutes=1), 1)],
        ids=["an-hour-from-expiring", "a-minute-from-expiring"],
    )
    async def test_reuses_or_refreshes_credentials_across_concurrent_and_sequential_requests(
        self, expires_in: datetime.timedelta, exp_refreshes: int
    ):
        def metadata(access_key: str, expires_in: datetime.timedelta) -> dict[str, str]:
            expiry = datetime.datetime.now(datetime.timezone.utc) + expires_in
            return {"access_key": access_key, "secret_key": "secret", "token": "t", "expiry_time": expiry.isoformat()}

        refresh = unittest.mock.Mock(return_value=metadata("AKIDREFRESHED", datetime.timedelta(hours=1)))
        credentials = RefreshableCredentials.create_from_metadata(
            metadata("AKIDEXAMPLE", expires_in), refresh_using=refresh, method="test"
        )
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=_sigv4(boto_session=_session(credentials)),
            http_client=_fake_client(captured=captured),
        )

        await asyncio.gather(decision.ask("one", _QUESTIONS), decision.ask("two", _QUESTIONS))
        await decision.ask("three", _QUESTIONS)

        assert refresh.call_count == exp_refreshes
        exp_key = "AKIDREFRESHED" if exp_refreshes else "AKIDEXAMPLE"
        assert [f"Credential={exp_key}/" in request.headers["authorization"] for request in captured] == [True] * 3

    @pytest.mark.asyncio
    async def test_reuses_credentials_without_an_expiration_across_requests(self, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIDFROMENV")
        monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "env-secret")
        monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
        monkeypatch.delenv("AWS_SECURITY_TOKEN", raising=False)
        monkeypatch.delenv("AWS_PROFILE", raising=False)
        session = boto3.Session()
        resolver = session._session.get_component("credential_provider")
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=sigv4_auth(service="lambda", region_name="us-east-1", boto_session=session),
            http_client=_fake_client(captured=captured),
        )

        load_credentials = resolver.load_credentials

        def slow_lookup() -> Any:
            time.sleep(0.05)
            return load_credentials()

        with unittest.mock.patch.object(resolver, "load_credentials", side_effect=slow_lookup) as load:
            await asyncio.gather(*(decision.ask("first", _QUESTIONS) for _ in range(5)))
            await decision.ask("second", _QUESTIONS)

        assert load.call_count == 1
        assert ["Credential=AKIDFROMENV/" in request.headers["authorization"] for request in captured] == [True] * 6

    @pytest.mark.asyncio
    async def test_reports_missing_credentials_without_sending_and_recovers_on_the_next_call(self):
        session = _session()
        session.get_credentials.side_effect = [None, _CREDENTIALS]
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=_sigv4(boto_session=session),
            http_client=_fake_client(captured=captured),
        )

        with pytest.raises(NoCredentialsError):
            await decision.ask("state", _QUESTIONS)
        assert captured == []

        await decision.ask("state", _QUESTIONS)
        assert len(captured) == 1

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("variable", "region"), [("AWS_REGION", "us-west-2"), ("AWS_DEFAULT_REGION", "eu-central-1")]
    )
    async def test_takes_the_region_from_the_environment_when_none_is_given(
        self, monkeypatch: pytest.MonkeyPatch, variable: str, region: str
    ):
        monkeypatch.delenv("AWS_REGION", raising=False)
        monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
        monkeypatch.setenv(variable, region)
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT, auth=_sigv4(region_name=None), http_client=_fake_client(captured=captured)
        )

        await decision.ask("state", _QUESTIONS)

        assert f"/{region}/lambda/aws4_request" in captured[0].headers["authorization"]

    @pytest.mark.asyncio
    async def test_prefers_an_explicit_region_to_the_session_and_the_environment(self, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("AWS_REGION", "us-west-2")
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=_sigv4(region_name="ap-south-1", boto_session=_session(region_name="eu-west-3")),
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert "/ap-south-1/lambda/aws4_request" in captured[0].headers["authorization"]

    @pytest.mark.asyncio
    async def test_prefers_the_session_region_to_the_environment(self, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("AWS_REGION", "us-west-2")
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=_sigv4(region_name=None, boto_session=_session(region_name="eu-west-3")),
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert "/eu-west-3/lambda/aws4_request" in captured[0].headers["authorization"]

    @pytest.mark.asyncio
    async def test_takes_the_region_from_the_session_profile(self, monkeypatch: pytest.MonkeyPatch, tmp_path: Any):
        config = tmp_path / "config"
        config.write_text(
            "[profile decider]\nregion = eu-north-1\naws_access_key_id = AKIDPROFILE\naws_secret_access_key = s\n"
        )
        monkeypatch.setenv("AWS_CONFIG_FILE", str(config))
        monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "credentials"))
        monkeypatch.setenv("AWS_REGION", "us-west-2")
        monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=sigv4_auth(service="lambda", boto_session=boto3.Session(profile_name="decider")),
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert "Credential=AKIDPROFILE/" in captured[0].headers["authorization"]
        assert "/eu-north-1/lambda/aws4_request" in captured[0].headers["authorization"]

    @pytest.mark.asyncio
    async def test_takes_the_region_from_the_default_session_when_no_session_is_given(
        self, monkeypatch: pytest.MonkeyPatch
    ):
        monkeypatch.setenv("AWS_REGION", "us-west-2")
        captured: list[httpx.Request] = []
        with unittest.mock.patch("boto3.Session", return_value=_session(region_name="sa-east-1")):
            auth = sigv4_auth(service="lambda")
        decision = _create(endpoint=_LAMBDA_ENDPOINT, auth=auth, http_client=_fake_client(captured=captured))

        await decision.ask("state", _QUESTIONS)

        assert "/sa-east-1/lambda/aws4_request" in captured[0].headers["authorization"]

    @pytest.mark.asyncio
    async def test_uses_the_standard_aws_credential_chain_when_no_session_is_given(
        self, monkeypatch: pytest.MonkeyPatch
    ):
        monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIDFROMENV")
        monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "env-secret")
        monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
        monkeypatch.delenv("AWS_SECURITY_TOKEN", raising=False)
        # A profile outranks environment credentials, so a developer's own profile must not leak in.
        monkeypatch.delenv("AWS_PROFILE", raising=False)
        captured: list[httpx.Request] = []
        decision = _create(
            endpoint=_LAMBDA_ENDPOINT,
            auth=sigv4_auth(service="lambda", region_name="us-east-1"),
            http_client=_fake_client(captured=captured),
        )

        await decision.ask("state", _QUESTIONS)

        assert "Credential=AKIDFROMENV/" in captured[0].headers["authorization"]


class TestStalledCredentials:
    @pytest.mark.asyncio
    async def test_times_out_a_credential_lookup_that_never_answers(self):
        captured: list[httpx.Request] = []
        with _stalled_session() as session:
            decision = _create(
                endpoint=_LAMBDA_ENDPOINT,
                auth=_sigv4(boto_session=session),
                timeout=0.05,
                http_client=_fake_client(captured=captured),
            )

            with pytest.raises(httpx.TimeoutException, match="timed out after 0.05 seconds"):
                await decision.ask("state", _QUESTIONS)
        assert captured == []

    @pytest.mark.asyncio
    async def test_does_not_start_signing_for_a_request_cancelled_before_it_is_sent(self):
        session = _session()
        decision = _create(endpoint=_LAMBDA_ENDPOINT, auth=_sigv4(boto_session=session), http_client=_fake_client())

        task = asyncio.create_task(decision.ask("state", _QUESTIONS))
        task.cancel()

        with pytest.raises(asyncio.CancelledError):
            await task
        session.get_credentials.assert_not_called()

    @pytest.mark.asyncio
    async def test_cancels_a_credential_lookup_that_never_answers(self):
        with _stalled_session() as session:
            decision = _create(endpoint=_LAMBDA_ENDPOINT, auth=_sigv4(boto_session=session), http_client=_fake_client())

            task = asyncio.create_task(decision.ask("state", _QUESTIONS))
            while not session.get_credentials.called:
                await asyncio.sleep(0.001)
            task.cancel()

            with pytest.raises(asyncio.CancelledError):
                await task


class TestConstructorValidation:
    @pytest.mark.parametrize(
        "options",
        [
            {"endpoint": "https://user:hunter2@example.com/v1/systemone"},
            {"endpoint": "https://user:hunter2@bad host/v1/systemone"},
            {"headers": {"Authorization": "Bearer hunter2\u0000"}},
            {"headers": {"x-api-key": "hunter2\nX-Injected: 1"}},
        ],
        ids=["endpoint-credentials", "invalid-endpoint-with-credentials", "nul-in-header", "newline-in-header"],
    )
    def test_never_echoes_a_secret_in_a_validation_error(self, options: dict[str, Any]):
        with pytest.raises(ValueError) as caught:
            _create(**options)

        assert str(caught.value) != ""
        assert "hunter2" not in repr(caught.value)
        assert caught.value.__context__ is None

    @pytest.mark.parametrize(
        "endpoint",
        ["http://localhost:8000/v1/systemone", "http://127.0.0.1:8000/v1/systemone", "http://[::1]:8000/v1/systemone"],
    )
    def test_allows_credentials_over_plain_http_to_loopback(self, endpoint: str):
        _create(endpoint=endpoint, auth=_passthrough)

    @pytest.mark.parametrize(
        ("options", "exp_error", "message"),
        [
            ({"endpoint": "not a url"}, ValueError, "endpoint must be a valid URL"),
            ({"endpoint": "http://[::1"}, ValueError, "endpoint must be a valid URL"),
            ({"endpoint": "https://exa mple.com/v1/systemone"}, ValueError, "endpoint must be a valid URL"),
            ({"endpoint": "localhost:8000/v1/systemone"}, ValueError, "endpoint must use http or https"),
            (
                {"endpoint": "https://user:hunter2@example.com/v1/systemone"},
                ValueError,
                "endpoint must not contain credentials: use auth instead",
            ),
            ({"auth": {"type": "bearer", "token": "t"}}, TypeError, "auth must be an httpx.Auth$"),
            ({"auth": _set_bearer}, TypeError, "auth must be an httpx.Auth$"),
            (
                {"endpoint": "http://example.com/v1/systemone", "auth": _passthrough},
                ValueError,
                "auth and headers require an https endpoint",
            ),
            (
                {"endpoint": "http://localhost.evil.com/v1/systemone", "auth": _passthrough},
                ValueError,
                "auth and headers require an https endpoint",
            ),
            (
                {"endpoint": "http://abc.lambda-url.us-east-1.on.aws/v1/systemone", "auth": _sigv4()},
                ValueError,
                "auth and headers require an https endpoint",
            ),
            ({"headers": {"bad name": "x"}}, ValueError, "headers must have valid names"),
            ({"headers": {"x-api-key": "abc\ndef"}}, ValueError, "headers must have valid names"),
            (
                {"endpoint": "http://example.com/v1/systemone", "headers": {"x-api-key": "k"}},
                ValueError,
                "auth and headers require an https endpoint",
            ),
            ({"timeout": 0}, ValueError, "timeout must be a positive finite number of seconds"),
            ({"timeout": float("nan")}, ValueError, "timeout must be a positive finite number of seconds"),
            ({"timeout": float("inf")}, ValueError, "timeout must be a positive finite number of seconds"),
            ({"default_min_confidence": 1.5}, ValueError, "default_min_confidence must be in \\[0.0, 1.0\\]"),
            ({"http_client": object()}, TypeError, "http_client must be an httpx.AsyncClient"),
        ],
        ids=[
            "invalid-endpoint",
            "unclosed-ipv6-endpoint",
            "endpoint-host-with-space",
            "endpoint-without-scheme",
            "credentials-in-endpoint",
            "auth-not-httpx-auth",
            "auth-as-a-function",
            "auth-over-remote-http",
            "auth-over-http-to-localhost-prefix",
            "sigv4-over-remote-http",
            "invalid-header-name",
            "header-value-with-newline",
            "secret-header-over-remote-http",
            "zero-timeout",
            "nan-timeout",
            "infinite-timeout",
            "out-of-range-confidence",
            "non-httpx-client",
        ],
    )
    def test_rejects_invalid_options(self, options: dict[str, Any], exp_error: type[Exception], message: str):
        with pytest.raises(exp_error, match=f"^HttpDecisionModel {message}"):
            _create(**options)

    def test_allows_an_authorization_header_when_no_auth_is_set(self):
        _create(headers={"Authorization": "Custom abc"})

    def test_allows_a_signature_header_name_without_sigv4(self):
        _create(headers={"x-amz-date": "x"})


def test_exports_the_model_and_sigv4_auth_lazily():
    import strands.decisions

    assert strands.decisions.HttpDecisionModel is HttpDecisionModel
    assert strands.decisions.sigv4_auth is sigv4_auth
    with pytest.raises(AttributeError):
        strands.decisions.HttpDecisionModelAuth  # noqa: B018


class TestSigV4AuthValidation:
    @pytest.mark.parametrize("service", ["", " "])
    def test_requires_a_service(self, service: str):
        with pytest.raises(ValueError, match="^sigv4_auth requires a service$"):
            sigv4_auth(service=service, region_name="us-east-1")

    def test_rejects_a_region_that_is_not_a_string(self):
        with pytest.raises(ValueError, match="^sigv4_auth region_name must be a string$"):
            sigv4_auth(service="lambda", region_name=123)  # type: ignore[arg-type]

    def test_requires_a_region_from_the_option_the_session_or_the_environment(self, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.delenv("AWS_REGION", raising=False)
        monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)

        with pytest.raises(
            ValueError, match="^sigv4_auth requires a region: pass region_name or set AWS_REGION or AWS_DEFAULT_REGION$"
        ):
            sigv4_auth(service="lambda", boto_session=_session())
