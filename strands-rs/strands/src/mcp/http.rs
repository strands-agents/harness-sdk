//! The streamable HTTP transport a URL-configured client builds, with OAuth client credentials
//! ([`McpClientCredentials`]) or a token provider ([`McpAuthProvider`]).

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use reqwest::header::{HeaderName, HeaderValue, WWW_AUTHENTICATE};
use reqwest::{StatusCode, Url};
use rmcp::model::ClientJsonRpcMessage;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::auth::{
    AuthClient, AuthError, AuthorizationMetadata, ClientCredentialsConfig, WWWAuthenticateParams,
};
use rmcp::transport::streamable_http_client::{
    StreamableHttpClient, StreamableHttpClientTransportConfig, StreamableHttpError, StreamableHttpPostResponse,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use sse_stream::{Error as SseError, Sse};

use super::error::McpError;
use super::transport::{BoxedTransport, McpTransport};
use crate::error::BoxError;
use crate::logging::warn_once;
use crate::types::JsonValue;

/// OAuth client credentials for machine-to-machine authentication (`McpClientCredentials`).
///
/// The client discovers the authorization server from the MCP server's protected resource
/// metadata and exchanges the credentials for a token on every connect, and again whenever the
/// server rejects the token or it expires. The credentials are only sent to an `https` token
/// endpoint or to one on a loopback host (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`).
///
/// Discovery refuses metadata that points at private addresses unless the server URL itself
/// names one of the same class (such as `localhost`); set
/// [`allow_private_addresses`](Self::allow_private_addresses) for an authorization server on a
/// private network. Link-local and other reserved addresses are always refused.
///
/// With [`issuer`](Self::issuer) set, the client does its own discovery instead. It reads
/// metadata only from the MCP server's origin and the issuer's, without the private-address
/// check, and these reads carry no secret. `allow_private_addresses` then applies only to the
/// token request, so a private-network issuer still needs it.
#[derive(Clone, Default, PartialEq, Eq, Deserialize, bon::Builder)]
#[serde(rename_all = "camelCase")]
#[builder(on(String, into))]
pub struct McpClientCredentials {
    /// The OAuth client id.
    pub client_id: String,
    /// The OAuth client secret.
    pub client_secret: String,
    /// The scopes to request.
    #[serde(default)]
    pub scopes: Option<Vec<String>>,
    /// Lets discovered metadata name hosts that resolve to private addresses
    /// (`allowPrivateAddresses`). With `issuer` set, it lets the token request reach one.
    /// Defaults to `false`.
    #[serde(default)]
    #[builder(default)]
    pub allow_private_addresses: bool,
    /// Issuer URL of the authorization server the credentials belong to. When set, they are only
    /// sent there.
    ///
    /// The first authorization server the MCP server advertises (else its origin) must equal it,
    /// and so must the `issuer` of the metadata this URL publishes; without metadata, `/token`
    /// on its origin is used. One trailing `/` is tolerated, with no other normalization (case,
    /// default port). Anything else fails the connect before a token request. A value that is
    /// not an `http://` or `https://` URL fails [`McpClient::new`](super::McpClient::new).
    #[serde(default)]
    pub issuer: Option<String>,
}

impl fmt::Debug for McpClientCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpClientCredentials")
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field("scopes", &self.scopes)
            .field("allow_private_addresses", &self.allow_private_addresses)
            .field("issuer", &self.issuer)
            .finish()
    }
}

/// Supplies the bearer token for each request of a URL-configured client (`authProvider`).
///
/// ```
/// use strands::mcp::McpAuthProvider;
///
/// struct StaticToken(String);
///
/// #[strands::async_trait]
/// impl McpAuthProvider for StaticToken {
///     async fn token(&self) -> Result<Option<String>, strands::BoxError> {
///         Ok(Some(self.0.clone()))
///     }
/// }
/// ```
#[async_trait]
pub trait McpAuthProvider: Send + Sync + 'static {
    /// The token to send as `Authorization: Bearer <token>`, or `None` to send none.
    async fn token(&self) -> Result<Option<String>, BoxError>;
}

#[derive(Clone)]
pub(crate) enum HttpAuth {
    None,
    Credentials(McpClientCredentials),
    Provider(Arc<dyn McpAuthProvider>),
}

#[derive(Clone)]
struct ProviderClient {
    inner: reqwest::Client,
    provider: Arc<dyn McpAuthProvider>,
}

type HttpResult<T> = Result<T, StreamableHttpError<reqwest::Error>>;

impl ProviderClient {
    async fn bearer(&self) -> HttpResult<Option<String>> {
        self.provider
            .token()
            .await
            .map_err(|error| StreamableHttpError::Auth(AuthError::InternalError(error.to_string())))
    }
}

impl StreamableHttpClient for ProviderClient {
    type Error = reqwest::Error;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<StreamableHttpPostResponse> {
        let token = self.bearer().await?;
        self.inner
            .post_message(uri, message, session_id, token, custom_headers)
            .await
    }

    async fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> HttpResult<StreamableHttpPostResponse> {
        let token = self.bearer().await?;
        self.inner
            .post_message_with_max_sse_event_size(uri, message, session_id, token, custom_headers, max_sse_event_size)
            .await
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<()> {
        let token = self.bearer().await?;
        self.inner.delete_session(uri, session_id, token, custom_headers).await
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<BoxStream<'static, Result<Sse, SseError>>> {
        let token = self.bearer().await?;
        self.inner
            .get_stream(uri, session_id, last_event_id, token, custom_headers)
            .await
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> HttpResult<BoxStream<'static, Result<Sse, SseError>>> {
        let token = self.bearer().await?;
        self.inner
            .get_stream_with_max_sse_event_size(
                uri,
                session_id,
                last_event_id,
                token,
                custom_headers,
                max_sse_event_size,
            )
            .await
    }
}

/// A client-credentials session that runs the grant again, and retries once, when the server
/// rejects the request for authorization: rmcp's `AuthClient` cannot refresh a client-credentials
/// token, so an expired token would otherwise fail every later request.
#[derive(Clone)]
struct CredentialsClient {
    auth: AuthClient<reqwest::Client>,
    config: Arc<ClientCredentialsConfig>,
}

fn needs_grant<E: std::error::Error + Send + Sync + 'static>(error: &StreamableHttpError<E>) -> bool {
    matches!(
        error,
        StreamableHttpError::AuthRequired(_) | StreamableHttpError::Auth(AuthError::AuthorizationRequired)
    )
}

impl CredentialsClient {
    async fn grant(&self) -> HttpResult<String> {
        tracing::debug!("requesting a new mcp access token");
        let token = self
            .auth
            .auth_manager
            .lock()
            .await
            .exchange_client_credentials(&self.config)
            .await?;
        serde_json::to_value(&token)?
            .get("access_token")
            .and_then(JsonValue::as_str)
            .map(str::to_owned)
            .ok_or_else(|| AuthError::InternalError("token response without access_token".to_owned()).into())
    }

    async fn with_grant<T, F, Fut>(&self, call: F) -> HttpResult<T>
    where
        F: Fn(Option<String>) -> Fut,
        Fut: Future<Output = HttpResult<T>>,
    {
        match call(None).await {
            Err(error) if needs_grant(&error) => {
                let token = self.grant().await?;
                call(Some(token)).await
            }
            result => result,
        }
    }
}

impl StreamableHttpClient for CredentialsClient {
    type Error = reqwest::Error;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<StreamableHttpPostResponse> {
        self.with_grant(|token| {
            self.auth.post_message(
                uri.clone(),
                message.clone(),
                session_id.clone(),
                token,
                custom_headers.clone(),
            )
        })
        .await
    }

    async fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> HttpResult<StreamableHttpPostResponse> {
        self.with_grant(|token| {
            self.auth.post_message_with_max_sse_event_size(
                uri.clone(),
                message.clone(),
                session_id.clone(),
                token,
                custom_headers.clone(),
                max_sse_event_size,
            )
        })
        .await
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<()> {
        self.with_grant(|token| {
            self.auth
                .delete_session(uri.clone(), session_id.clone(), token, custom_headers.clone())
        })
        .await
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<BoxStream<'static, Result<Sse, SseError>>> {
        self.with_grant(|token| {
            self.auth.get_stream(
                uri.clone(),
                session_id.clone(),
                last_event_id.clone(),
                token,
                custom_headers.clone(),
            )
        })
        .await
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        _auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> HttpResult<BoxStream<'static, Result<Sse, SseError>>> {
        self.with_grant(|token| {
            self.auth.get_stream_with_max_sse_event_size(
                uri.clone(),
                session_id.clone(),
                last_event_id.clone(),
                token,
                custom_headers.clone(),
                max_sse_event_size,
            )
        })
        .await
    }
}

fn auth_error(error: impl fmt::Display) -> McpError {
    McpError::transport(format!("MCP authorization failed: {error}"))
}

fn discovery_error(error: reqwest::Error) -> McpError {
    auth_error(format!("OAuth metadata discovery failed: {}", error.without_url()))
}

/// RFC 8414 issuer identifiers, tolerating one trailing `/` on either side.
fn issuers_match(a: &str, b: &str) -> bool {
    a == b || a.strip_suffix('/') == Some(b) || b.strip_suffix('/') == Some(a)
}

fn has_http_scheme(url: &str) -> bool {
    ["http://", "https://"].iter().any(|scheme| {
        url.get(..scheme.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
    })
}

/// Whether a client secret may go to `endpoint`: over https or to a loopback host, the rule of
/// the TypeScript client.
pub(crate) fn is_secure_token_endpoint(endpoint: &str) -> bool {
    Url::parse(endpoint).is_ok_and(|url| {
        let loopback = |host: &str| matches!(host, "localhost" | "127.0.0.1" | "[::1]") || host.ends_with(".localhost");
        url.scheme() == "https" || url.host_str().is_some_and(loopback)
    })
}

const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_DISCOVERY_REDIRECTS: usize = 5;
/// The limit rmcp puts on the metadata documents it reads.
const MAX_DISCOVERY_BODY_BYTES: usize = 1024 * 1024;

#[derive(Deserialize)]
struct ProtectedResourceMetadata {
    #[serde(default)]
    authorization_servers: Vec<String>,
}

/// `path` on the origin of `base`.
fn at(base: &Url, path: &str) -> Url {
    let mut url = base.clone();
    url.set_path(path);
    url.set_query(None);
    url.set_fragment(None);
    url
}

/// The JSON document at `url`, or `None` when it is not published there.
async fn metadata_document<T: DeserializeOwned>(http: &reqwest::Client, url: Url) -> Result<Option<T>, McpError> {
    let mut response = http.get(url).send().await.map_err(discovery_error)?;
    let status = response.status();
    if status.is_server_error() {
        return Err(auth_error(format!("OAuth metadata discovery failed: {status}")));
    }
    if status != StatusCode::OK {
        return Ok(None);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(discovery_error)? {
        if body.len() + chunk.len() > MAX_DISCOVERY_BODY_BYTES {
            return Err(auth_error(format!(
                "OAuth metadata discovery failed: response body exceeds {MAX_DISCOVERY_BODY_BYTES} bytes"
            )));
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|error| auth_error(format!("OAuth metadata discovery failed: {error}")))
}

/// The authorization server the MCP server at `url` names: the first in its protected resource
/// metadata, else its own origin. Reads only that origin.
async fn named_authorization_server(http: &reqwest::Client, url: &Url) -> Result<String, McpError> {
    let challenge = http.get(url.clone()).send().await.map_err(discovery_error)?;
    let advertised = challenge
        .headers()
        .get_all(WWW_AUTHENTICATE)
        .iter()
        .filter_map(|header| header.to_str().ok())
        .find_map(|header| WWWAuthenticateParams::parse(header, url).resource_metadata_url)
        .filter(|advertised| advertised.origin() == url.origin());
    let path = url.path().trim_end_matches('/');
    let mut documents = match advertised {
        Some(advertised) => vec![advertised],
        None => vec![
            at(url, &format!("/.well-known/oauth-protected-resource{path}")),
            at(url, "/.well-known/oauth-protected-resource"),
        ],
    };
    documents.dedup();
    let origin = url.origin().ascii_serialization();
    for document in documents {
        if let Some(resource) = metadata_document::<ProtectedResourceMetadata>(http, document).await? {
            return Ok(resource.authorization_servers.into_iter().next().unwrap_or(origin));
        }
    }
    Ok(origin)
}

/// The metadata of the authorization server `issuer`, read from `issuer` itself and only when
/// the MCP server at `url` names it. Without published metadata the endpoints are the legacy
/// `/authorize` and `/token` on the issuer's origin.
async fn pinned_metadata(url: &Url, issuer: &str) -> Result<AuthorizationMetadata, McpError> {
    let within_origin = reqwest::redirect::Policy::custom(|attempt| {
        let from = attempt.previous().last().map(Url::origin);
        if from == Some(attempt.url().origin()) && attempt.previous().len() <= MAX_DISCOVERY_REDIRECTS {
            attempt.follow()
        } else {
            attempt.stop()
        }
    });
    let http = reqwest::Client::builder()
        .redirect(within_origin)
        .timeout(DISCOVERY_TIMEOUT)
        .build()
        .map_err(discovery_error)?;
    let named = named_authorization_server(&http, url).await?;
    if !issuers_match(&named, issuer) {
        return Err(auth_error(format!(
            "authorization server {named:?} does not match the configured issuer {issuer:?}"
        )));
    }
    let base = Url::parse(issuer).map_err(|error| auth_error(format!("invalid issuer {issuer:?}: {error}")))?;
    let path = base.path().trim_end_matches('/');
    let mut documents = vec![
        format!("/.well-known/oauth-authorization-server{path}"),
        format!("/.well-known/openid-configuration{path}"),
        format!("{path}/.well-known/openid-configuration"),
    ];
    documents.dedup();
    for document in documents {
        let Some(metadata) = metadata_document::<AuthorizationMetadata>(&http, at(&base, &document)).await? else {
            continue;
        };
        let received = metadata.issuer.as_deref().unwrap_or_default();
        if !issuers_match(received, issuer) {
            return Err(auth_error(format!(
                "authorization server issuer {received:?} does not match the configured issuer {issuer:?}"
            )));
        }
        return Ok(metadata);
    }
    let mut metadata = AuthorizationMetadata::default();
    metadata.authorization_endpoint = at(&base, "/authorize").into();
    metadata.token_endpoint = at(&base, "/token").into();
    Ok(metadata)
}

async fn credentials_client(url: &Url, credentials: &McpClientCredentials) -> Result<CredentialsClient, McpError> {
    let mut manager = if credentials.allow_private_addresses {
        tracing::debug!(
            "client_id=<{}> | allowing private addresses in mcp authorization metadata",
            credentials.client_id
        );
        rmcp::transport::AuthorizationManager::new_allowing_private_addresses(url.as_str()).await
    } else {
        rmcp::transport::AuthorizationManager::new(url.as_str()).await
    }
    .map_err(|error| auth_error(&error))?;
    let metadata = match &credentials.issuer {
        Some(issuer) => pinned_metadata(url, issuer).await?,
        None => {
            manager
                .resolve_metadata()
                .await
                .map_err(|error| auth_error(&error))?
                .metadata
        }
    };
    if !is_secure_token_endpoint(&metadata.token_endpoint) {
        return Err(auth_error(format!(
            "refusing to send client credentials to the non-https token endpoint {:?}; only loopback hosts are exempt",
            metadata.token_endpoint
        )));
    }
    manager.set_metadata(metadata);
    let config = ClientCredentialsConfig::ClientSecret {
        client_id: credentials.client_id.clone(),
        client_secret: credentials.client_secret.clone(),
        scopes: credentials.scopes.clone().unwrap_or_default(),
        resource: Some(url.to_string()),
    };
    manager
        .validate_client_credentials_metadata(&config)
        .map_err(|error| auth_error(&error))?;
    manager
        .configure_client_credentials(&config)
        .map_err(|error| auth_error(&error))?;
    manager
        .exchange_client_credentials(&config)
        .await
        .map_err(|error| auth_error(&error))?;
    Ok(CredentialsClient {
        auth: AuthClient::new(reqwest::Client::new(), manager),
        config: Arc::new(config),
    })
}

fn header_map(headers: &BTreeMap<String, String>) -> Result<HashMap<HeaderName, HeaderValue>, McpError> {
    headers
        .iter()
        .map(|(name, value)| {
            let header = HeaderName::from_bytes(name.as_bytes())
                .map_err(|error| McpError::other(format!("Invalid header name \"{name}\": {error}")))?;
            let value = HeaderValue::from_str(value)
                .map_err(|error| McpError::other(format!("Invalid header value for \"{name}\": {error}")))?;
            Ok((header, value))
        })
        .collect()
}

async fn start(
    url: Url,
    headers: HashMap<HeaderName, HeaderValue>,
    auth: HttpAuth,
) -> Result<BoxedTransport, McpError> {
    let config = StreamableHttpClientTransportConfig::with_uri(url.as_str()).custom_headers(headers);
    let transport = match auth {
        HttpAuth::None => BoxedTransport::new(StreamableHttpClientTransport::with_client(
            reqwest::Client::new(),
            config,
        )),
        HttpAuth::Provider(provider) => BoxedTransport::new(StreamableHttpClientTransport::with_client(
            ProviderClient {
                inner: reqwest::Client::new(),
                provider,
            },
            config,
        )),
        HttpAuth::Credentials(credentials) => {
            let client = credentials_client(&url, &credentials).await?;
            BoxedTransport::new(StreamableHttpClientTransport::with_client(client, config))
        }
    };
    Ok(transport)
}

/// The streamable HTTP transport for `url`, built afresh on every connect.
pub(crate) fn streamable_http(
    url: &str,
    headers: &BTreeMap<String, String>,
    auth: HttpAuth,
) -> Result<McpTransport, McpError> {
    let url = Url::parse(url).map_err(|error| McpError::other(format!("Invalid URL \"{url}\": {error}")))?;
    let headers = header_map(headers)?;
    if let HttpAuth::Credentials(credentials) = &auth {
        match &credentials.issuer {
            Some(issuer) if !has_http_scheme(issuer) => {
                return Err(McpError::other(
                    "McpClientConfig: \"auth.issuer\" must be an http:// or https:// URL",
                ));
            }
            Some(_) => {}
            None => warn_once(&format!(
                "host=<{}> | oauth client credentials have no issuer, the mcp server decides which authorization server receives them | set the auth issuer to pin the authorization server",
                url.host_str().unwrap_or_default()
            )),
        }
    }
    let factory = Arc::new(move || -> BoxFuture<'static, Result<BoxedTransport, McpError>> {
        Box::pin(start(url.clone(), headers.clone(), auth.clone()))
    });
    Ok(McpTransport::from_factory("streamable-http", factory))
}
