//! The transports against localhost servers: streamable HTTP with headers, a token provider and
//! OAuth client credentials, and the legacy HTTP+SSE protocol, with transport resolution.

use std::collections::BTreeMap;

use serde_json::json;

use super::*;
use crate::logging::forget_warning;
use crate::mcp::http::{HttpAuth, is_secure_token_endpoint};
use crate::mcp::{
    McpAuthProvider, McpCallToolOptions, McpClientCredentials, McpConnectionState, StdioServerParameters,
};
use crate::test_support::record_logs;

/// A provider that always supplies the same token.
pub(super) struct StaticToken(pub(super) String);

#[crate::async_trait]
impl McpAuthProvider for StaticToken {
    async fn token(&self) -> Result<Option<String>, BoxError> {
        Ok(Some(self.0.clone()))
    }
}

async fn echo(client: &McpClient, value: &str) -> String {
    let tool = tool_named(client, "echo").await;
    let result = client
        .call_tool(&tool, json!({"value": value}), McpCallToolOptions::default())
        .await
        .unwrap();
    first_text(&result)
}

fn url_client(config: McpClientConfig) -> McpClient {
    McpClient::new(config).unwrap()
}

fn headers() -> BTreeMap<String, String> {
    BTreeMap::from([("X-Api-Key".to_owned(), "secret".to_owned())])
}

#[tokio::test]
async fn connects_over_streamable_http() {
    let http = serve_http(TestServer::new(), None).await;
    let client = url_client(McpClientConfig {
        url: Some(http.url("/mcp")),
        ..McpClientConfig::default()
    });
    assert_eq!(echo(&client, "over http").await, "over http");
    client.disconnect().await.unwrap();
}

#[tokio::test]
async fn passes_headers_as_request_init_to_transport() {
    let http = serve_http(TestServer::new(), None).await;
    let client = url_client(McpClientConfig {
        url: Some(http.url("/mcp")),
        headers: Some(headers()),
        ..McpClientConfig::default()
    });
    echo(&client, "hi").await;
    let keys = http.recorded.header("/mcp", "x-api-key");
    assert!(!keys.is_empty());
    assert!(keys.iter().all(|key| key.as_deref() == Some("secret")), "{keys:?}");
}

#[tokio::test]
async fn passes_custom_auth_provider_to_transport() {
    let http = serve_http(TestServer::new(), Some("provided")).await;
    let client = url_client(McpClientConfig {
        url: Some(http.url("/mcp")),
        auth_provider: Some(Arc::new(StaticToken("provided".to_owned()))),
        ..McpClientConfig::default()
    });
    assert_eq!(echo(&client, "authorized").await, "authorized");
}

#[tokio::test]
async fn passes_both_auth_and_headers_to_transport() {
    let http = serve_http(TestServer::new(), Some("provided")).await;
    let client = url_client(McpClientConfig {
        url: Some(http.url("/mcp")),
        auth_provider: Some(Arc::new(StaticToken("provided".to_owned()))),
        headers: Some(headers()),
        ..McpClientConfig::default()
    });
    echo(&client, "both").await;
    assert!(http.recorded.header("/mcp", "x-api-key").iter().all(Option::is_some));
    assert!(
        http.recorded
            .header("/mcp", "authorization")
            .iter()
            .all(|value| value.as_deref() == Some("Bearer provided"))
    );
}

#[tokio::test]
async fn fails_to_connect_without_the_required_token() {
    let http = serve_http(TestServer::new(), Some("provided")).await;
    let client = url_client(McpClientConfig {
        url: Some(http.url("/mcp")),
        ..McpClientConfig::default()
    });
    assert!(client.connect(false).await.is_err());
    assert_eq!(client.connection_state(), McpConnectionState::Disconnected);
}

#[tokio::test]
async fn reacquires_a_client_credentials_token_after_it_expires() {
    let options = server::HttpOptions {
        bearer: Some("token-123".to_owned()),
        token_expires_in: 1,
        ..server::HttpOptions::default()
    };
    let http = server::serve_http_with(TestServer::new(), options).await;
    let client = credentials_client(&http.url("/mcp"), None);
    assert_eq!(echo(&client, "first").await, "first");
    let grants = token_requests(&http);
    assert_eq!(echo(&client, "second").await, "second");
    assert!(token_requests(&http) > grants, "{:?}", http.recorded.paths());
}

fn token_requests(http: &server::HttpServer) -> usize {
    http.recorded.paths().iter().filter(|path| *path == "/token").count()
}

fn credentials_client(url: &str, scopes: Option<Vec<String>>) -> McpClient {
    let credentials = McpClientCredentials {
        client_id: "client".to_owned(),
        client_secret: "secret".to_owned(),
        scopes,
        ..McpClientCredentials::default()
    };
    let auth = HttpAuth::Credentials(credentials);
    let transport = crate::mcp::http::streamable_http(url, &BTreeMap::new(), auth).unwrap();
    McpClient::with_transport(transport)
}

#[tokio::test]
async fn constructs_client_credentials_provider_when_auth_is_provided() {
    let http = serve_http(TestServer::new(), Some("token-123")).await;
    let client = credentials_client(&http.url("/mcp"), None);
    assert_eq!(echo(&client, "machine").await, "machine");
    assert!(http.recorded.paths().contains(&"/token".to_owned()));
}

#[tokio::test]
async fn passes_scopes_as_space_separated_string() {
    let http = serve_http(TestServer::new(), Some("token-123")).await;
    let client = credentials_client(&http.url("/mcp"), Some(vec!["read".to_owned(), "write".to_owned()]));
    assert_eq!(echo(&client, "scoped").await, "scoped");
}

fn issuer_client(url: &str, issuer: Option<&str>) -> McpClient {
    url_client(McpClientConfig {
        url: Some(url.to_owned()),
        auth: Some(McpClientCredentials {
            client_id: "client".to_owned(),
            client_secret: "secret".to_owned(),
            issuer: issuer.map(str::to_owned),
            ..McpClientCredentials::default()
        }),
        ..McpClientConfig::default()
    })
}

#[tokio::test]
async fn passes_issuer_as_expected_issuer_without_warning() {
    let http = serve_http(TestServer::new(), Some("token-123")).await;
    let (logs, _guard) = record_logs();
    let client = issuer_client(&http.url("/mcp"), Some(&http.base));
    assert_eq!(echo(&client, "pinned").await, "pinned");
    assert!(http.recorded.paths().contains(&"/token".to_owned()));
    assert!(!logs.text().contains("have no issuer"), "{}", logs.text());
}

#[test]
fn warns_once_per_host_when_auth_has_no_issuer() {
    let warning = "host=<no-issuer.example.com> | oauth client credentials have no issuer, the mcp server decides which authorization server receives them | set the auth issuer to pin the authorization server";
    forget_warning(warning);
    let (logs, _guard) = record_logs();
    let url = "https://user:password@no-issuer.example.com/mcp?key=value";
    issuer_client(url, None);
    issuer_client(url, None);
    assert_eq!(logs.text().matches(warning).count(), 1, "{}", logs.text());
    assert!(!logs.text().contains("password"), "{}", logs.text());
}

/// A server whose `/mcp` challenge points at `resource_metadata`, whose protected resource
/// metadata names `authorization_server`, and whose authorization server metadata states `issuer`.
async fn serve_oauth(
    resource_metadata: Option<&str>,
    authorization_server: Option<&str>,
    issuer: Option<&str>,
) -> server::HttpServer {
    let options = server::HttpOptions {
        bearer: Some("token-123".to_owned()),
        resource_metadata: resource_metadata.map(str::to_owned),
        authorization_server: authorization_server.map(str::to_owned),
        issuer: issuer.map(str::to_owned),
        ..server::HttpOptions::default()
    };
    server::serve_http_with(TestServer::new(), options).await
}

const ADVERTISED: Option<&str> = Some("{base}/.well-known/oauth-protected-resource");
const OTHER_ISSUER: &str = "https://auth.example.com";

/// The connect error of a client with `issuer`, after checking `http` saw no token request.
async fn refusal(http: &server::HttpServer, issuer: &str) -> String {
    let client = issuer_client(&http.url("/mcp"), Some(issuer));
    let error = client.connect(false).await.unwrap_err().to_string();
    assert_eq!(token_requests(http), 0, "{:?}", http.recorded.paths());
    error
}

/// The refusal of a server that names `named` when the credentials belong to `issuer`.
fn names_another(named: &str, issuer: &str) -> String {
    format!(
        "MCP authorization failed: authorization server \"{named}\" does not match the configured issuer \"{issuer}\""
    )
}

#[tokio::test]
async fn refuses_to_send_credentials_to_an_authorization_server_with_another_issuer() {
    let http = serve_http(TestServer::new(), Some("token-123")).await;
    assert_eq!(
        refusal(&http, OTHER_ISSUER).await,
        names_another(&http.base, OTHER_ISSUER)
    );
}

#[tokio::test]
async fn refuses_authorization_server_metadata_at_an_advertised_url_that_claims_the_issuer() {
    let metadata_url = "{base}/tenant/.well-known/oauth-authorization-server";
    let http = serve_oauth(ADVERTISED, Some(metadata_url), Some(OTHER_ISSUER)).await;
    assert_eq!(
        refusal(&http, OTHER_ISSUER).await,
        names_another(
            &http.url("/tenant/.well-known/oauth-authorization-server"),
            OTHER_ISSUER
        )
    );
    assert_eq!(http.recorded.paths(), ["/mcp", "/.well-known/oauth-protected-resource"]);
}

#[tokio::test]
async fn refuses_authorization_server_metadata_that_states_another_issuer() {
    let http = serve_oauth(ADVERTISED, Some("{base}"), Some(OTHER_ISSUER)).await;
    assert_eq!(
        refusal(&http, &http.base).await,
        format!(
            "MCP authorization failed: authorization server issuer \"{OTHER_ISSUER}\" does not match the configured issuer \"{}\"",
            http.base
        )
    );
}

#[tokio::test]
async fn refuses_an_issuer_whose_metadata_is_unavailable() {
    let http = serve_oauth(ADVERTISED, Some("{base}/unavailable"), None).await;
    assert_eq!(
        refusal(&http, &http.url("/unavailable")).await,
        "MCP authorization failed: OAuth metadata discovery failed: 503 Service Unavailable"
    );
}

#[tokio::test]
async fn uses_the_token_path_of_an_issuer_without_metadata() {
    let http = serve_oauth(None, None, None).await;
    let client = issuer_client(&http.url("/mcp"), Some(&http.base));
    assert_eq!(echo(&client, "legacy").await, "legacy");
    assert_eq!(
        http.recorded.paths()[..6],
        [
            "/mcp",
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-authorization-server",
            "/.well-known/openid-configuration",
            "/token"
        ]
    );
}

#[tokio::test]
async fn uses_the_token_path_of_a_named_issuer_without_metadata() {
    let issuer = serve_oauth(None, None, None).await;
    let http = serve_oauth(ADVERTISED, Some(&issuer.base), None).await;
    let client = issuer_client(&http.url("/mcp"), Some(&issuer.base));
    assert_eq!(echo(&client, "named").await, "named");
    assert_eq!((token_requests(&http), token_requests(&issuer)), (0, 1));
}

#[tokio::test]
async fn refuses_a_server_without_metadata_that_is_not_the_issuer() {
    let http = serve_oauth(None, None, None).await;
    assert_eq!(
        refusal(&http, OTHER_ISSUER).await,
        names_another(&http.base, OTHER_ISSUER)
    );
}

#[tokio::test]
async fn tolerates_one_trailing_slash_in_the_issuer() {
    let http = serve_http(TestServer::new(), Some("token-123")).await;
    let client = issuer_client(&http.url("/mcp"), Some(&format!("{}/", http.base)));
    assert_eq!(echo(&client, "configured").await, "configured");

    let http = serve_oauth(ADVERTISED, Some("{base}/"), Some("{base}/")).await;
    let client = issuer_client(&http.url("/mcp"), Some(&http.base));
    assert_eq!(echo(&client, "published").await, "published");

    let http = serve_http(TestServer::new(), Some("token-123")).await;
    let two_slashes = format!("{}//", http.base);
    assert_eq!(
        refusal(&http, &two_slashes).await,
        names_another(&http.base, &two_slashes)
    );
}

#[tokio::test]
async fn ignores_protected_resource_metadata_advertised_on_another_origin() {
    let other = serve_oauth(ADVERTISED, Some(OTHER_ISSUER), None).await;
    let advertised = other.url("/.well-known/oauth-protected-resource");
    let http = serve_oauth(Some(&advertised), Some("{base}"), Some("{base}")).await;
    let client = issuer_client(&http.url("/mcp"), Some(&http.base));
    assert_eq!(echo(&client, "same origin").await, "same origin");
    assert_eq!(other.recorded.paths(), Vec::<String>::new());
}

#[tokio::test]
async fn follows_a_redirect_on_the_origin_of_the_server() {
    let issuer = serve_oauth(None, None, None).await;
    let advertised = "{base}/redirect?/.well-known/oauth-protected-resource";
    let http = serve_oauth(Some(advertised), Some(&issuer.base), None).await;
    let client = issuer_client(&http.url("/mcp"), Some(&issuer.base));
    assert_eq!(echo(&client, "followed").await, "followed");
}

#[tokio::test]
async fn does_not_follow_a_redirect_to_another_origin() {
    let other = serve_oauth(ADVERTISED, Some(OTHER_ISSUER), None).await;
    let advertised = format!(
        "{{base}}/redirect?{}",
        other.url("/.well-known/oauth-protected-resource")
    );
    let http = serve_oauth(Some(&advertised), Some("{base}"), Some("{base}")).await;
    let client = issuer_client(&http.url("/mcp"), Some(&http.base));
    assert_eq!(echo(&client, "not followed").await, "not followed");
    assert!(http.recorded.paths().contains(&"/redirect".to_owned()));
    assert_eq!(other.recorded.paths(), Vec::<String>::new());
}

#[tokio::test]
async fn reacquires_an_expired_token_from_the_issuer() {
    let options = server::HttpOptions {
        token_expires_in: 1,
        ..server::HttpOptions::default()
    };
    let issuer = server::serve_http_with(TestServer::new(), options).await;
    let http = serve_oauth(ADVERTISED, Some(&issuer.base), None).await;
    let client = issuer_client(&http.url("/mcp"), Some(&issuer.base));
    assert_eq!(echo(&client, "first").await, "first");
    assert_eq!(echo(&client, "second").await, "second");
    assert_eq!(token_requests(&http), 0, "{:?}", http.recorded.paths());
    assert!(token_requests(&issuer) > 1, "{:?}", issuer.recorded.paths());
}

const PROTECTED_RESOURCE: &str = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER: &str = "/.well-known/oauth-authorization-server";

/// A server that answers each `(path, status, body)` instead of its own route; `{base}` in a
/// body stands for the server's URL.
async fn serve_documents(documents: &[(&str, u16, JsonValue)]) -> server::HttpServer {
    let options = server::HttpOptions {
        bearer: Some("token-123".to_owned()),
        documents: documents
            .iter()
            .map(|(path, status, body)| ((*path).to_owned(), (*status, body.to_string())))
            .collect(),
        ..server::HttpOptions::default()
    };
    server::serve_http_with(TestServer::new(), options).await
}

#[tokio::test]
async fn refuses_a_metadata_document_over_the_size_limit() {
    let padding = "a".repeat(1024 * 1024);
    let documents = [
        (
            PROTECTED_RESOURCE,
            json!({"authorization_servers": ["{base}"], "padding": padding}),
        ),
        (
            AUTHORIZATION_SERVER,
            json!({
                "issuer": "{base}",
                "authorization_endpoint": "{base}/authorize",
                "token_endpoint": "{base}/token",
                "padding": padding
            }),
        ),
    ];
    for (path, document) in documents {
        let http = serve_documents(&[(path, 200, document)]).await;
        assert_eq!(
            refusal(&http, &http.base).await,
            "MCP authorization failed: OAuth metadata discovery failed: response body exceeds 1048576 bytes",
            "{path}"
        );
    }
}

#[tokio::test]
async fn refuses_a_server_whose_protected_resource_metadata_is_unavailable() {
    let http = serve_documents(&[(PROTECTED_RESOURCE, 503, json!(null))]).await;
    assert_eq!(
        refusal(&http, &http.base).await,
        "MCP authorization failed: OAuth metadata discovery failed: 503 Service Unavailable"
    );
}

#[tokio::test]
async fn takes_the_server_origin_when_no_authorization_server_is_listed() {
    let http = serve_documents(&[(PROTECTED_RESOURCE, 200, json!({"authorization_servers": []}))]).await;
    assert_eq!(
        refusal(&http, OTHER_ISSUER).await,
        names_another(&http.base, OTHER_ISSUER)
    );
    let client = issuer_client(&http.url("/mcp"), Some(&http.base));
    assert_eq!(echo(&client, "origin").await, "origin");
}

#[tokio::test]
async fn reads_issuer_metadata_at_the_openid_configuration_suffix() {
    let http = serve_documents(&[
        (
            PROTECTED_RESOURCE,
            200,
            json!({"authorization_servers": ["{base}/tenant"]}),
        ),
        (
            "/tenant/.well-known/openid-configuration",
            200,
            json!({
                "issuer": "{base}/tenant",
                "authorization_endpoint": "{base}/tenant/authorize",
                "token_endpoint": "{base}/tenant/token"
            }),
        ),
        (
            "/tenant/token",
            200,
            json!({"access_token": "token-123", "token_type": "Bearer"}),
        ),
    ])
    .await;
    let client = issuer_client(&http.url("/mcp"), Some(&http.url("/tenant")));
    assert_eq!(echo(&client, "suffix").await, "suffix");
    assert_eq!(
        http.recorded.paths()[2..6],
        [
            "/.well-known/oauth-authorization-server/tenant",
            "/.well-known/openid-configuration/tenant",
            "/tenant/.well-known/openid-configuration",
            "/tenant/token"
        ]
    );
}

#[tokio::test]
async fn refuses_issuer_metadata_that_states_no_issuer() {
    let metadata = json!({"authorization_endpoint": "{base}/authorize", "token_endpoint": "{base}/token"});
    let http = serve_documents(&[(AUTHORIZATION_SERVER, 200, metadata)]).await;
    assert_eq!(
        refusal(&http, &http.base).await,
        format!(
            "MCP authorization failed: authorization server issuer \"\" does not match the configured issuer \"{}\"",
            http.base
        )
    );
}

#[tokio::test]
async fn refuses_a_token_endpoint_that_is_neither_https_nor_loopback() {
    let metadata = json!({
        "issuer": "{base}",
        "authorization_endpoint": "{base}/authorize",
        "token_endpoint": "http://auth.invalid/token"
    });
    let refused = "MCP authorization failed: refusing to send client credentials to the non-https token endpoint \"http://auth.invalid/token\"; only loopback hosts are exempt";
    let http = serve_documents(&[(AUTHORIZATION_SERVER, 200, metadata)]).await;
    assert_eq!(refusal(&http, &http.base).await, refused);
    let client = issuer_client(&http.url("/mcp"), None);
    assert_eq!(client.connect(false).await.unwrap_err().to_string(), refused);
}

#[test]
fn sends_the_secret_only_over_https_or_to_a_loopback_host() {
    for endpoint in [
        "https://auth.example.com/token",
        "http://localhost:8080/token",
        "http://auth.localhost/token",
        "http://127.0.0.1:8080/token",
        "http://[::1]:8080/token",
    ] {
        assert!(is_secure_token_endpoint(endpoint), "{endpoint}");
    }
    for endpoint in [
        "http://auth.example.com/token",
        "http://localhost.example.com/token",
        "http://notlocalhost/token",
        "http://127.0.0.2/token",
        "/token",
    ] {
        assert!(!is_secure_token_endpoint(endpoint), "{endpoint}");
    }
}

#[tokio::test]
async fn connects_over_the_legacy_sse_transport() {
    let http = serve_http(TestServer::new(), None).await;
    let client = McpClient::with_transport(McpTransport::sse(&http.url("/sse"), Some(headers())).unwrap());
    assert_eq!(echo(&client, "over sse").await, "over sse");
    assert_eq!(client.server_version().unwrap().name, "test-server");
    assert!(http.recorded.header("/sse", "x-api-key").iter().all(Option::is_some));
    assert!(
        http.recorded
            .header("/messages", "x-api-key")
            .iter()
            .all(|value| value.as_deref() == Some("secret"))
    );
}

#[tokio::test]
async fn reconnects_the_legacy_sse_transport_on_a_fresh_stream() {
    let http = serve_http(TestServer::new(), None).await;
    let client = McpClient::with_transport(McpTransport::sse(&http.url("/sse"), None).unwrap());
    client.connect(false).await.unwrap();
    client.connect(true).await.unwrap();
    assert_eq!(echo(&client, "again").await, "again");
    assert_eq!(http.recorded.header("/sse", "accept").len(), 2);
}

#[tokio::test]
async fn reopens_an_ended_sse_stream_and_follows_the_new_endpoint() {
    let options = server::HttpOptions {
        sse_messages_per_stream: Some(1),
        ..server::HttpOptions::default()
    };
    let http = server::serve_http_with(TestServer::new(), options).await;
    let client = McpClient::with_transport(McpTransport::sse(&http.url("/sse"), None).unwrap());

    assert_eq!(echo(&client, "after reopening").await, "after reopening");

    let last_event_ids = http.recorded.header("/sse", "last-event-id");
    assert!(last_event_ids.len() >= 2, "{last_event_ids:?}");
    assert_eq!(last_event_ids[0], None);
    assert!(
        last_event_ids[1].as_deref().is_some_and(|id| id.ends_with(":1")),
        "{last_event_ids:?}"
    );
    assert!(http.recorded.paths().contains(&"/messages2".to_owned()));
}

#[tokio::test]
async fn sends_the_negotiated_protocol_version_on_sse_requests() {
    let http = serve_http(TestServer::new(), None).await;
    let client = McpClient::with_transport(McpTransport::sse(&http.url("/sse"), None).unwrap());
    echo(&client, "versioned").await;
    let versions = http.recorded.header("/messages", "mcp-protocol-version");
    assert_eq!(versions[0], None, "the initialize request goes out before negotiation");
    assert!(
        versions[1..]
            .iter()
            .all(|version| version.as_deref() == Some("2025-11-25")),
        "{versions:?}"
    );
}

#[tokio::test]
async fn reports_a_failed_sse_stream() {
    let http = serve_http(TestServer::new(), None).await;
    let client = McpClient::with_transport(McpTransport::sse(&http.url("/missing"), None).unwrap());
    let error = client.connect(false).await.unwrap_err();
    assert_eq!(error.to_string(), "SSE error: Non-200 status code (404)");
}

#[tokio::test]
async fn fails_to_spawn_a_missing_stdio_command() {
    let client = McpClient::with_transport(McpTransport::stdio(StdioServerParameters::new(
        "strands-definitely-not-a-real-binary",
        Vec::<String>::new(),
    )));
    assert!(client.connect(false).await.is_err());
}
