"""Unit tests for MCPClient OAuth authentication (url/auth/auth_provider constructor path)."""

import warnings
from unittest.mock import ANY, create_autospec, patch

import httpx
import pytest
from mcp.client.auth.exceptions import OAuthFlowError
from mcp.client.auth.extensions.client_credentials import ClientCredentialsOAuthProvider

from strands.tools.mcp import MCPClient, MCPClientCredentials
from strands.tools.mcp._compat import (
    MCP_V2,
    _require_secure_token_endpoint,
    client_credentials_auth,
    client_credentials_supports_issuer,
)
from strands.tools.mcp.mcp_client import _InMemoryTokenStorage

if MCP_V2:
    import httpx2 as http
else:
    http = httpx

# mcp 2.x renamed the provider's `scopes` keyword to `scope`.
SCOPE_KWARG = "scope" if MCP_V2 else "scopes"

pytestmark = pytest.mark.filterwarnings("ignore:MCPClient. 'auth' has no 'issuer':UserWarning")


@pytest.fixture
def streamablehttp_transport():
    """Patch streamable_http_transport as imported into mcp_client."""
    with patch("strands.tools.mcp.mcp_client.streamable_http_transport") as http:
        yield http


@pytest.fixture
def issuer_provider():
    """Patch the provider with one that takes `issuer`, as `mcp` 1.30.0 and 2.2.0 onwards do."""

    def provider(server_url, storage, client_id, client_secret, scope=None, scopes=None, issuer=None): ...

    with patch(
        "mcp.client.auth.extensions.client_credentials.ClientCredentialsOAuthProvider", create_autospec(provider)
    ) as provider_cls:
        yield provider_cls


# Transport resolution


def test_url_builds_streamable_http_transport(streamablehttp_transport):
    client = MCPClient(url="https://mcp.example.com")

    client._transport_callable()

    streamablehttp_transport.assert_called_once_with(url="https://mcp.example.com", headers=None, auth=None)


def test_transport_callable_passthrough(streamablehttp_transport):
    def transport_callable():
        return None

    client = MCPClient(transport_callable)

    assert client._transport_callable is transport_callable
    streamablehttp_transport.assert_not_called()


def test_headers_passed_to_transport(streamablehttp_transport):
    client = MCPClient(url="https://mcp.example.com", headers={"X-Api-Key": "abc"})

    client._transport_callable()

    streamablehttp_transport.assert_called_once_with(
        url="https://mcp.example.com", headers={"X-Api-Key": "abc"}, auth=None
    )


# Auth construction


def test_auth_builds_client_credentials_provider(streamablehttp_transport):
    with patch("mcp.client.auth.extensions.client_credentials.ClientCredentialsOAuthProvider") as provider_cls:
        client = MCPClient(
            url="https://mcp.example.com",
            auth=MCPClientCredentials(client_id="id", client_secret="secret"),
        )

    client._transport_callable()

    provider_cls.assert_called_once_with(
        server_url="https://mcp.example.com",
        storage=ANY,
        client_id="id",
        client_secret="secret",
        **{SCOPE_KWARG: None},
    )
    assert isinstance(provider_cls.call_args.kwargs["storage"], _InMemoryTokenStorage)
    assert streamablehttp_transport.call_args.kwargs["auth"].provider is provider_cls.return_value


def test_auth_scopes_joined_with_spaces():
    with patch("mcp.client.auth.extensions.client_credentials.ClientCredentialsOAuthProvider") as provider_cls:
        MCPClient(
            url="https://mcp.example.com",
            auth=MCPClientCredentials(client_id="id", client_secret="secret", scopes=["read", "write"]),
        )

    assert provider_cls.call_args.kwargs[SCOPE_KWARG] == "read write"


def test_auth_issuer_passed_to_provider(issuer_provider):
    MCPClient(
        url="https://mcp.example.com",
        auth=MCPClientCredentials(client_id="id", client_secret="secret", issuer="https://auth.example.com"),
    )

    issuer_provider.assert_called_once_with(
        server_url="https://mcp.example.com",
        storage=ANY,
        client_id="id",
        client_secret="secret",
        issuer="https://auth.example.com",
        **{SCOPE_KWARG: None},
    )


def test_auth_issuer_unsupported_by_installed_mcp_raises():
    def provider_without_issuer(server_url, storage, client_id, client_secret, scope=None, scopes=None):
        raise AssertionError("the provider must not be built without the issuer")

    with patch("mcp.client.auth.extensions.client_credentials.ClientCredentialsOAuthProvider", provider_without_issuer):
        with pytest.raises(ValueError, match="'issuer' requires mcp>=1.30.0"):
            MCPClient(
                url="https://mcp.example.com",
                auth=MCPClientCredentials(client_id="id", client_secret="secret", issuer="https://auth.example.com"),
            )


def test_auth_without_issuer_warns_at_the_caller(issuer_provider):
    with pytest.warns(UserWarning) as caught:
        MCPClient(
            url="https://user:password@mcp.example.com/mcp?key=value",
            auth=MCPClientCredentials(client_id="id", client_secret="secret"),
        )

    assert [str(warning.message) for warning in caught] == [
        "MCPClient: 'auth' has no 'issuer', so the MCP server at 'mcp.example.com' decides which authorization "
        "server receives the client credentials. Set 'issuer' to your authorization server's issuer URL to pin it."
    ]
    assert caught[0].filename == __file__


def test_auth_without_issuer_warns_once_per_call_site(issuer_provider):
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("default")
        for _ in range(2):
            MCPClient(url="https://mcp.example.com", auth=MCPClientCredentials(client_id="id", client_secret="secret"))

    assert len(caught) == 1


def test_auth_without_issuer_on_mcp_without_issuer_support_names_the_required_version():
    def provider_without_issuer(server_url, storage, client_id, client_secret, scope=None, scopes=None): ...

    with patch("mcp.client.auth.extensions.client_credentials.ClientCredentialsOAuthProvider", provider_without_issuer):
        with pytest.warns(UserWarning) as caught:
            MCPClient(url="https://mcp.example.com", auth=MCPClientCredentials(client_id="id", client_secret="secret"))

    assert [str(warning.message) for warning in caught] == [
        "MCPClient: 'auth' has no 'issuer', so the MCP server at 'mcp.example.com' decides which authorization "
        "server receives the client credentials. Pinning it with 'issuer' requires mcp>=1.30.0 on the 1.x line "
        "or mcp>=2.2.0."
    ]


def test_auth_with_issuer_does_not_warn(issuer_provider):
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        MCPClient(
            url="https://mcp.example.com",
            auth=MCPClientCredentials(client_id="id", client_secret="secret", issuer="https://auth.example.com"),
        )


def test_auth_provider_passed_through(streamablehttp_transport):
    custom_provider = httpx.BasicAuth("user", "pass")
    client = MCPClient(url="https://mcp.example.com", auth_provider=custom_provider)

    client._transport_callable()

    assert streamablehttp_transport.call_args.kwargs["auth"] is custom_provider


def test_auth_and_headers_passed_together(streamablehttp_transport):
    client = MCPClient(
        url="https://mcp.example.com",
        auth=MCPClientCredentials(client_id="id", client_secret="secret"),
        headers={"X-Trace": "123"},
    )

    client._transport_callable()

    kwargs = streamablehttp_transport.call_args.kwargs
    assert kwargs["headers"] == {"X-Trace": "123"}
    assert isinstance(kwargs["auth"].provider, ClientCredentialsOAuthProvider)


# Constructor invariants


def test_both_transport_callable_and_url_raises():
    with pytest.raises(ValueError, match="either 'transport_callable' or 'url', not both"):
        MCPClient(lambda: None, url="https://mcp.example.com")


def test_neither_transport_callable_nor_url_raises():
    with pytest.raises(ValueError, match="must be provided"):
        MCPClient()


def test_empty_url_raises():
    with pytest.raises(ValueError, match="must be provided"):
        MCPClient(url="")


@pytest.mark.parametrize("url", ["not-a-url", "ftp://mcp.example.com", "mcp.example.com/mcp"])
def test_non_http_url_raises(url):
    with pytest.raises(ValueError, match="must be an http:// or https:// URL"):
        MCPClient(url=url)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"auth": MCPClientCredentials(client_id="x", client_secret="y")},
        {"auth_provider": httpx.BasicAuth("user", "pass")},
        {"headers": {"X-Foo": "bar"}},
    ],
)
def test_auth_or_headers_with_transport_callable_raises(kwargs):
    with pytest.raises(ValueError, match="require 'url'"):
        MCPClient(lambda: None, **kwargs)


def test_both_auth_and_auth_provider_raises():
    with pytest.raises(ValueError, match="either 'auth' or 'auth_provider', not both"):
        MCPClient(
            url="https://mcp.example.com",
            auth=MCPClientCredentials(client_id="x", client_secret="y"),
            auth_provider=httpx.BasicAuth("user", "pass"),
        )


def test_auth_missing_required_keys_raises():
    with pytest.raises(ValueError, match="missing required keys"):
        MCPClient(url="https://mcp.example.com", auth={"client_id": "id"})


def test_auth_non_string_credentials_raise():
    with pytest.raises(ValueError, match="'client_id' and 'client_secret' to be strings"):
        MCPClient(url="https://mcp.example.com", auth={"client_id": "id", "client_secret": 123})


@pytest.mark.parametrize("scopes", ["read write", [1, 2], {"read": 1}])
def test_auth_scopes_not_a_list_of_strings_raises(scopes):
    with pytest.raises(ValueError, match="'scopes' to be a list of strings"):
        MCPClient(
            url="https://mcp.example.com",
            auth={"client_id": "id", "client_secret": "secret", "scopes": scopes},
        )


@pytest.mark.parametrize("issuer", [123, "", "auth.example.com", "ftp://auth.example.com"])
def test_auth_issuer_not_an_http_url_raises(issuer):
    with pytest.raises(ValueError, match="'issuer' to be an http:// or https:// URL"):
        MCPClient(
            url="https://mcp.example.com",
            auth={"client_id": "id", "client_secret": "secret", "issuer": issuer},
        )


# Token endpoint transport security


async def run_client_credentials_flow(sent, token_endpoint, issuer=None, server="https://mcp.example.com"):
    """Authenticate one MCP request against a mock server advertising `token_endpoint`, recording requests in `sent`."""

    def handler(request):
        sent.append(request)
        if request.url.path == "/mcp":
            if request.headers.get("authorization", "").startswith("Bearer "):
                return http.Response(200)
            resource_metadata = f"{server}/.well-known/oauth-protected-resource"
            return http.Response(401, headers={"WWW-Authenticate": f'Bearer resource_metadata="{resource_metadata}"'})
        if request.url.path.startswith("/.well-known/oauth-protected-resource"):
            return http.Response(200, json={"resource": f"{server}/mcp", "authorization_servers": [server]})
        if request.url.path.startswith("/.well-known/"):
            metadata = {
                "issuer": server,
                "authorization_endpoint": f"{server}/authorize",
                "token_endpoint": token_endpoint,
                "response_types_supported": ["code"],
            }
            return http.Response(200, json=metadata)
        if request.method == "POST" and request.url.path == "/token":
            return http.Response(200, json={"access_token": "token", "token_type": "Bearer", "expires_in": 3600})
        return http.Response(404)

    auth = client_credentials_auth(f"{server}/mcp", _InMemoryTokenStorage(), "id", "secret", None, issuer)
    async with http.AsyncClient(transport=http.MockTransport(handler), auth=auth) as client:
        response = await client.post(f"{server}/mcp")
    assert response.status_code == 200


def token_requests(sent):
    return [request for request in sent if request.method == "POST" and request.url.path == "/token"]


requires_issuer_support = pytest.mark.skipif(
    not client_credentials_supports_issuer(), reason="the installed mcp does not take 'issuer'"
)


@pytest.mark.asyncio
@pytest.mark.filterwarnings("ignore:Omitting `issuer` is deprecated")
@pytest.mark.parametrize(
    "token_endpoint",
    [
        "https://auth.example.com/token",
        "http://localhost:8080/token",
        "http://LocalHost/token",
        "http://auth.localhost/token",
        "http://127.0.0.1:8080/token",
        "http://[::1]:8080/token",
    ],
)
async def test_auth_sends_client_credentials_to_secure_token_endpoint(token_endpoint):
    sent = []
    await run_client_credentials_flow(sent, token_endpoint)

    assert len(token_requests(sent)) == 1


@pytest.mark.asyncio
@pytest.mark.filterwarnings("ignore:Omitting `issuer` is deprecated")
@pytest.mark.parametrize("issuer", [pytest.param("https://mcp.example.com", marks=requires_issuer_support), None])
@pytest.mark.parametrize(
    "token_endpoint",
    [
        "http://auth.example.com/token",
        "http://10.0.0.1/token",
        "http://127.0.0.2/token",
        "http://localhost.example.com/token",
    ],
)
async def test_auth_refuses_non_https_token_endpoint(token_endpoint, issuer):
    sent = []
    with pytest.raises(OAuthFlowError) as raised:
        await run_client_credentials_flow(sent, token_endpoint, issuer)

    assert str(raised.value) == (
        f'MCPClient: refusing to send client credentials to the non-https token endpoint "{token_endpoint}"; '
        "only loopback hosts are exempt"
    )
    assert token_requests(sent) == []
    assert {request.method for request in sent[1:]} == {"GET"}


@pytest.mark.asyncio
@pytest.mark.filterwarnings("ignore:Omitting `issuer` is deprecated")
async def test_auth_allows_http_mcp_server_with_https_token_endpoint():
    sent = []
    await run_client_credentials_flow(sent, "https://auth.example.com/token", server="http://mcp.internal")

    assert len(token_requests(sent)) == 1
    assert sent[-1].url == "http://mcp.internal/mcp"


@pytest.mark.asyncio
async def test_auth_refuses_non_https_token_endpoint_after_the_first_request():
    closed = []

    class StubProvider:
        async def async_auth_flow(self, request):
            try:
                yield request
                yield http.Request("POST", "http://auth.example.com/token")
            finally:
                closed.append(True)

    request = http.Request("POST", "http://mcp.internal/mcp")
    flow = _require_secure_token_endpoint(StubProvider()).async_auth_flow(request)

    assert await flow.__anext__() is request
    with pytest.raises(OAuthFlowError, match="non-https token endpoint"):
        await flow.asend(http.Response(401))
    assert closed == [True]


# In-memory token storage


@pytest.mark.asyncio
async def test_in_memory_token_storage_round_trip():
    from mcp.shared.auth import OAuthClientInformationFull, OAuthToken

    storage = _InMemoryTokenStorage()
    assert await storage.get_tokens() is None
    assert await storage.get_client_info() is None

    tokens = OAuthToken(access_token="token", token_type="Bearer")
    client_info = OAuthClientInformationFull(client_id="id", redirect_uris=None)
    await storage.set_tokens(tokens)
    await storage.set_client_info(client_info)

    assert await storage.get_tokens() is tokens
    assert await storage.get_client_info() is client_info
