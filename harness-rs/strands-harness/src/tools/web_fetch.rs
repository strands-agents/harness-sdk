//! `web_fetch`: fetch a URL and answer a prompt about its content.
//!
//! The tool fetches the URL, reduces it to text, and asks a small fast summarizer model to answer
//! the prompt over that content, so large pages never reach the main agent's context. By default
//! the request runs as `curl` inside the agent's sandbox (the same seam `shell` and the file tools
//! use), so a sandbox with network isolation or egress rules covers `web_fetch` too;
//! [`WebFetchTransport::Direct`] fetches from the harness process instead. Fetched pages are
//! cached per tool for 15 minutes.
//!
//! The tool follows redirects itself, one request per hop, and runs each hop through the agent's
//! tool-call hooks as a `web_fetch` call for the target, so a permission rule sees every URL read.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use base64::Engine;
use futures::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use strands::models::Model;
use strands::sandbox::{ExecuteOptions, Sandbox, shell_quote};
use strands::tools::{FunctionTool, ToolContext, ToolError};
use strands::types::{JsonSchema, JsonValue, ToolResultBlock, ToolResultContent, ToolUse};
use strands::{Agent, ModelSource, ToolCallCheck};
use tokio::time::Instant;

use crate::sandbox::{SandboxShell, shell_of};

/// The `User-Agent` of every request.
pub(crate) const USER_AGENT: &str = "strands-harness/1.0";
const TIMEOUT_SECONDS: u64 = 30;
/// The most bytes read from a response body.
pub(crate) const MAX_BYTES: usize = 5 * 1024 * 1024;
/// The most characters of page text kept.
pub(crate) const MAX_CHARS: usize = 50_000;
const CACHE_TTL: Duration = Duration::from_secs(15 * 60);
/// The longest redirect target the tool names in its result.
const MAX_REDIRECT_CHARS: usize = 8192;
const MAX_REDIRECTS: usize = 5;

const SUMMARIZER_PROMPT: &str = concat!(
    "You answer a request about a single fetched web page. Use only the provided content; if it ",
    "does not contain the answer, say so plainly. Be concise and factual, and preserve concrete ",
    "details (names, numbers, quotes, links) relevant to the request."
);

/// The `web_fetch` tool description.
pub(crate) const WEB_FETCH_DESCRIPTION: &str = concat!(
    "Fetch a URL and answer a prompt about its content. Performs an HTTP GET, reduces the ",
    "response to text, and asks a small fast model to answer the prompt using only that content, ",
    "returning the answer rather than the raw page so large pages do not flood the conversation. ",
    "Fetched content is cached for 15 minutes, so repeated fetches of the same URL are fast while ",
    "each prompt is answered fresh. Redirects are followed, up to 5, and each one is checked like a new ",
    "web_fetch call."
);

/// How `web_fetch` makes its request (`WebFetchTransport`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum WebFetchTransport {
    /// `curl` inside the agent's sandbox, so the sandbox's network controls apply (the default).
    #[default]
    Curl,
    /// An HTTP client in the harness process, bypassing the sandbox.
    Direct,
}

/// Per-tool config for the `web_fetch` built-in (`WebFetchConfig`).
#[derive(Debug, Clone, Default, bon::Builder)]
pub struct WebFetchConfig {
    /// The model the summarizer runs on: a model instance, a router (its default model is used)
    /// or a `"provider/name"` string. A string is resolved by the harness (`resolve_web_fetch_model`)
    /// before the tool is built; with none the harness picks the small fast model for the main
    /// agent's provider.
    #[builder(into)]
    pub model: Option<ModelSource>,
    /// [`WebFetchTransport::Curl`] (the default) or [`WebFetchTransport::Direct`].
    pub transport: Option<WebFetchTransport>,
}

fn input_schema() -> JsonSchema {
    json!({
        "type": "object",
        "properties": {
            "url": {"type": "string", "description": "The http(s) URL to fetch."},
            "prompt": {
                "description": "What to extract from or answer about the fetched content. Leave empty to get the whole page content back verbatim instead of a model-generated answer.",
                "type": "string"
            }
        },
        "required": ["url"],
        "additionalProperties": false
    })
}

/// One response: the page text, or the target of a redirect.
#[derive(Debug, Clone)]
enum Hop {
    Text(String),
    Redirect(String),
}

struct Cached {
    expires: Instant,
    hop: Hop,
}

struct Inner {
    summarizer: Option<Arc<dyn Model>>,
    transport: WebFetchTransport,
    cache: Mutex<HashMap<String, Cached>>,
    client: reqwest::Client,
    patterns: Patterns,
}

struct Patterns {
    url_chars: Regex,
    authority: Regex,
    script: Regex,
    style: Regex,
    tag: Regex,
    blanks: Regex,
    paragraphs: Regex,
    charset: Regex,
}

impl Patterns {
    fn new() -> Result<Self, regex::Error> {
        Ok(Self {
            url_chars: Regex::new(r"^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$")?,
            authority: Regex::new(r"(?i)^https?://[^/?#]")?,
            script: Regex::new(r"(?i)<script\b[^>]*>[\s\S]*?</script>")?,
            style: Regex::new(r"(?i)<style\b[^>]*>[\s\S]*?</style>")?,
            tag: Regex::new(r"<[^>]+>")?,
            blanks: Regex::new(r"[ \t]+")?,
            paragraphs: Regex::new(r"\n\s*\n\s*\n+")?,
            charset: Regex::new(r#"(?i)charset=["']?([\w.-]+)"#)?,
        })
    }

    fn html_to_text(&self, html: &str) -> String {
        let text = self.script.replace_all(html, " ");
        let text = self.style.replace_all(&text, " ");
        let text = self.tag.replace_all(&text, " ");
        let text = self.blanks.replace_all(&text, " ");
        self.paragraphs.replace_all(&text, "\n\n").trim().to_owned()
    }

    /// The trimmed `url`, or the error unless it is a well-formed http(s) URL.
    fn validate_url(&self, url: &str) -> Result<String, String> {
        let url = url.trim();
        if !self.url_chars.is_match(url) {
            return Err("web_fetch URLs may only contain the characters RFC 3986 allows; percent-encode spaces and non-ASCII characters (and punycode the host) and retry.".to_owned());
        }
        let quoted = JsonValue::from(url).to_string();
        let parsed = reqwest::Url::parse(url).map_err(|_| format!("web_fetch could not parse the URL {quoted}."))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(format!("web_fetch only supports http(s) URLs, got {quoted}."));
        }
        let has_host = parsed.host_str().is_some_and(|host| !host.is_empty());
        if !has_host || !self.authority.is_match(url) {
            return Err(format!("web_fetch URL has no host: {quoted}."));
        }
        Ok(url.to_owned())
    }

    /// Decodes with the response's charset, falling back to UTF-8 for an unknown one, as the
    /// WHATWG `TextDecoder` does.
    fn decode(&self, data: &[u8], content_type: &str) -> String {
        let encoding = self
            .charset
            .captures(content_type)
            .and_then(|captures| captures.get(1))
            .and_then(|label| encoding_rs::Encoding::for_label(label.as_str().as_bytes()))
            .unwrap_or(encoding_rs::UTF_8);
        encoding.decode_with_bom_removal(data).0.into_owned()
    }

    fn to_text(&self, data: &[u8], content_type: &str) -> String {
        let raw = self.decode(data, content_type);
        let text = if content_type.to_lowercase().contains("html") {
            self.html_to_text(&raw)
        } else {
            raw
        };
        text.chars().take(MAX_CHARS).collect()
    }

    /// The redirect of `url` to `location`, or the error unless the target is a URL `web_fetch`
    /// accepts.
    fn redirect(&self, location: &str, url: &str) -> Result<Hop, String> {
        reqwest::Url::parse(url)
            .and_then(|base| base.join(location))
            .ok()
            .and_then(|target| self.validate_url(&encode_unserialized(target.as_str())).ok())
            .filter(|target| target.len() <= MAX_REDIRECT_CHARS)
            .map(Hop::Redirect)
            .ok_or_else(|| "it redirects to a location web_fetch cannot fetch.".to_owned())
    }
}

/// Percent-encodes the characters the URL serializer leaves raw in a query, so a redirect target
/// that has them passes [`Patterns::validate_url`].
fn encode_unserialized(url: &str) -> String {
    let mut encoded = String::with_capacity(url.len());
    for c in url.chars() {
        match c {
            '\\' | '^' | '`' | '{' | '|' | '}' => encoded.push_str(&format!("%{:02X}", u32::from(c))),
            _ => encoded.push(c),
        }
    }
    encoded
}

/// A `Location` header as text: the bytes above ASCII are percent-encoded, which keeps them as
/// the server sent them.
fn location_text(value: &reqwest::header::HeaderValue) -> String {
    let mut text = String::with_capacity(value.len());
    for &byte in value.as_bytes() {
        if byte.is_ascii() {
            text.push(char::from(byte));
        } else {
            text.push_str(&format!("%{byte:02X}"));
        }
    }
    text
}

/// The sandbox pipeline for an `sh` sandbox. `-g` keeps `{}`/`[]` in the URL literal; `--proto`
/// keeps the request on http(s); `--no-location` stops at a redirect even when a curl config file
/// turns following on; `--fail` turns HTTP errors into a non-zero exit. The body is spooled to a
/// `mktemp` file (so the path only has to make sense inside the sandbox), truncated there and
/// returned as base64, which survives chunked stdout decoding; stdout is the content type and the
/// redirect target (empty unless the response is a redirect), then the body.
fn curl_command(url: &str) -> String {
    format!(
        "f=$(mktemp -t strands-web-fetch.XXXXXX) && curl -sS -g --fail --no-location --proto '=http,https' --max-time {TIMEOUT_SECONDS} -A {} -o \"$f\" -w '%{{content_type}}\\n%{{redirect_url}}\\n' -- {} && head -c {MAX_BYTES} \"$f\" | base64; s=$?; rm -f \"$f\"; exit $s",
        shell_quote(USER_AGENT),
        shell_quote(url)
    )
}

/// The same contract for a PowerShell sandbox: `curl.exe` (plain `curl` is an alias there), the
/// body truncated and base64-encoded in .NET, errors written through the console handle rather
/// than PowerShell's CLIXML-wrapped error stream, and the temp path taken literally.
fn powershell_curl_command(url: &str) -> String {
    let quoted = format!("'{}'", url.replace('\'', "''"));
    [
        "$f = Join-Path ([IO.Path]::GetTempPath()) \"strands-web-fetch-$([guid]::NewGuid())\"".to_owned(),
        "$s = 127".to_owned(),
        "try {".to_owned(),
        format!(
            "  curl.exe -sS -g --fail --no-location --proto '=http,https' --max-time {TIMEOUT_SECONDS} -A '{USER_AGENT}' -o $f --stderr \"$f.err\" -w '%{{content_type}}\\n%{{redirect_url}}\\n' {quoted}"
        ),
        "  $s = $LASTEXITCODE".to_owned(),
        "  if ($s -eq 0) {".to_owned(),
        "    $in = [IO.File]::OpenRead($f)".to_owned(),
        format!(
            "    try {{ $b = (New-Object IO.BinaryReader $in).ReadBytes([Math]::Min($in.Length, {MAX_BYTES})) }} finally {{ $in.Dispose() }}"
        ),
        "    [Convert]::ToBase64String($b)".to_owned(),
        "  } elseif (Test-Path -LiteralPath \"$f.err\") { [Console]::Error.Write([IO.File]::ReadAllText(\"$f.err\")) }"
            .to_owned(),
        "} catch { if ($s -eq 0) { $s = 1 }; [Console]::Error.Write($_.Exception.Message) }".to_owned(),
        "Remove-Item -Force -LiteralPath $f, \"$f.err\" -ErrorAction SilentlyContinue".to_owned(),
        "exit $s".to_owned(),
    ]
    .join("\n")
}

impl Inner {
    /// Fetches a validated `url` with `curl` inside `sandbox`; the error when curl fails.
    async fn fetch_curl(&self, sandbox: &Arc<dyn Sandbox>, url: &str) -> Result<Hop, String> {
        let shell = shell_of(sandbox).await.map_err(|error| error.to_string())?;
        let command = match shell {
            SandboxShell::PowerShell => powershell_curl_command(url),
            SandboxShell::Sh => curl_command(url),
        };
        let options = ExecuteOptions {
            timeout: Some(Duration::from_secs(TIMEOUT_SECONDS + 5)),
            ..ExecuteOptions::default()
        };
        let result = sandbox
            .execute(&command, options)
            .await
            .map_err(|error| error.to_string())?;
        if result.exit_code != 0 {
            let stderr = result.stderr.trim();
            return Err(if stderr.is_empty() {
                format!("curl exited with code {}", result.exit_code)
            } else {
                stderr.to_owned()
            });
        }
        let mut lines = result.stdout.split('\n');
        let content_type = lines.next().unwrap_or_default().trim().to_owned();
        let redirect_url = lines.next().unwrap_or_default().trim();
        if !redirect_url.is_empty() {
            return self.patterns.redirect(redirect_url, url);
        }
        let body: String = lines.flat_map(str::chars).filter(|c| !c.is_whitespace()).collect();
        let data = base64::engine::general_purpose::STANDARD
            .decode(body)
            .map_err(|error| error.to_string())?;
        Ok(Hop::Text(self.patterns.to_text(&data, &content_type)))
    }

    /// Fetches a validated `url` from the harness process (bypasses the sandbox).
    async fn fetch_direct(&self, url: &str) -> Result<Hop, String> {
        let response = self
            .client
            .get(url)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .timeout(Duration::from_secs(TIMEOUT_SECONDS))
            .send()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    format!("web_fetch gave up after {TIMEOUT_SECONDS}s.")
                } else {
                    error.to_string()
                }
            })?;
        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .map(location_text)
                .unwrap_or_default();
            if !location.is_empty() {
                return self.patterns.redirect(&location, url);
            }
        }
        if !status.is_success() {
            return Err(format!(
                "HTTP {} {}",
                status.as_u16(),
                status.canonical_reason().unwrap_or_default()
            ));
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let data = read_capped(response).await?;
        Ok(Hop::Text(self.patterns.to_text(&data, &content_type)))
    }

    async fn fetch_hop(&self, sandbox: &Arc<dyn Sandbox>, url: &str) -> Result<Hop, String> {
        let url = self.patterns.validate_url(url)?;
        match self.transport {
            WebFetchTransport::Direct => self.fetch_direct(&url).await,
            _ => self.fetch_curl(sandbox, &url).await,
        }
    }

    fn cached(&self, url: &str) -> Option<Hop> {
        let cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        cache
            .get(url)
            .filter(|entry| entry.expires > Instant::now())
            .map(|entry| entry.hop.clone())
    }

    fn store(&self, url: &str, hop: Hop) {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        cache.retain(|_, entry| entry.expires > Instant::now());
        cache.insert(
            url.to_owned(),
            Cached {
                expires: Instant::now() + CACHE_TTL,
                hop,
            },
        );
    }

    async fn run(&self, input: JsonValue, context: ToolContext) -> Result<JsonValue, ToolError> {
        let url = input
            .get("url")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| ToolError::msg("Invalid input: expected string at \"url\"."))?;
        let prompt = input.get("prompt").and_then(JsonValue::as_str).unwrap_or_default();
        let (final_url, text) = match self.follow(&context, url).await {
            Ok(page) => page,
            Err(error) => return Ok(format!("Failed to fetch {url}: {error}").into()),
        };
        if prompt.trim().is_empty() {
            return Ok(text.into());
        }
        let model = self
            .summarizer
            .clone()
            .unwrap_or_else(|| context.agent().aux_model().clone());
        let mut summarizer = Agent::builder()
            .model(model)
            .system_prompt(SUMMARIZER_PROMPT)
            .printer(false)
            .build()?;
        let result = summarizer
            .invoke(format!(
                "Fetched URL: {final_url}\n\nRequest: {prompt}\n\n--- Content ---\n{text}"
            ))
            .await?;
        Ok(result.to_string().into())
    }

    /// Fetches `requested`, following up to [`MAX_REDIRECTS`] redirects; the final URL and its text.
    async fn follow(&self, context: &ToolContext, requested: &str) -> Result<(String, String), String> {
        let mut url = requested.to_owned();
        let mut hops = 0;
        loop {
            let hop = match self.cached(&url) {
                Some(hop) => hop,
                None => {
                    let hop = self.fetch_hop(context.agent().sandbox(), &url).await?;
                    self.store(&url, hop.clone());
                    hop
                }
            };
            let target = match hop {
                Hop::Text(text) => return Ok((url, text)),
                Hop::Redirect(target) => target,
            };
            if hops == MAX_REDIRECTS {
                return Err(format!(
                    "it redirects more than {MAX_REDIRECTS} times; the last redirect was to {target}."
                ));
            }
            hops += 1;
            url = check_redirect(context, requested, &target, hops).await?;
        }
    }
}

/// Runs redirect hop `hop` to `target` through the agent's tool-call hooks as a `web_fetch` call
/// for the target, with a matching `AfterToolCallEvent`; the URL to fetch next, or the refusal.
async fn check_redirect(context: &ToolContext, requested: &str, target: &str, hop: usize) -> Result<String, String> {
    let agent = context.agent();
    let parent = context.tool_use();
    let mut input = parent.input.clone();
    if let Some(fields) = input.as_object_mut() {
        fields.insert("url".to_owned(), target.into());
    }
    let hop_use = ToolUse::new(
        parent.name.clone(),
        format!("{}-redirect-{hop}", parent.tool_use_id),
        input,
    );
    let checked = match agent.check_tool_call(hop_use.clone()).await {
        Ok(ToolCallCheck::Proceed(checked)) => Ok(checked),
        Ok(ToolCallCheck::NeedsApproval(_)) => Err(format!(
            "it redirects to {target}, which needs approval that web_fetch cannot ask for during a call. Call web_fetch with that URL to read it."
        )),
        Ok(ToolCallCheck::Cancelled) => Err(format!(
            "the call was cancelled before following the redirect to {target}."
        )),
        Ok(denied) => {
            let reason = match denied {
                ToolCallCheck::Denied(Some(reason)) => reason,
                _ => "a hook cancelled the call".to_owned(),
            };
            Err(format!("it redirects to {target}, which was refused: {reason}"))
        }
        Err(error) => Err(error.to_string()),
    };
    let id = hop_use.tool_use_id.clone();
    let result = match &checked {
        Ok(_) => ToolResultBlock::success(
            id,
            vec![ToolResultContent::text(format!("Following the redirect to {target}."))],
        ),
        Err(refusal) => ToolResultBlock::error(
            id,
            vec![ToolResultContent::text(format!(
                "Failed to fetch {requested}: {refusal}"
            ))],
        ),
    };
    agent
        .complete_tool_call(hop_use, result)
        .await
        .map_err(|error| error.to_string())?;
    let checked = checked?;
    Ok(checked
        .input
        .get("url")
        .and_then(JsonValue::as_str)
        .unwrap_or(target)
        .to_owned())
}

/// Reads at most [`MAX_BYTES`] of the (decoded) body, then drops the stream rather than buffering
/// the rest.
async fn read_capped(response: reqwest::Response) -> Result<Vec<u8>, String> {
    let mut stream = response.bytes_stream();
    let mut data = Vec::new();
    while data.len() < MAX_BYTES {
        let Some(chunk) = stream.next().await else {
            break;
        };
        let chunk = chunk.map_err(|error| error.to_string())?;
        let room = MAX_BYTES - data.len();
        data.extend_from_slice(&chunk[..chunk.len().min(room)]);
    }
    Ok(data)
}

/// Builds the `web_fetch` tool.
///
/// `summarizer` is the model that answers the prompt over the fetched page; the harness passes
/// the one it resolved from `config.model` and the main model. When it
/// is `None`, a model instance or router in `config.model` is used, and otherwise the calling
/// agent's [`aux_model`](strands::ToolAgent::aux_model) (the agent's model unless one is set):
/// this model > `agent.aux_model` > `agent.model`.
///
/// ```
/// use strands::Tool;
/// use strands_harness::tools::web_fetch::{WebFetchConfig, web_fetch_tool};
///
/// let tool = web_fetch_tool(WebFetchConfig::default(), None)?;
/// assert_eq!(tool.name(), "web_fetch");
/// # Ok::<(), strands::Error>(())
/// ```
///
/// # Errors
///
/// When the HTTP client for the direct transport cannot be built.
pub fn web_fetch_tool(config: WebFetchConfig, summarizer: Option<Arc<dyn Model>>) -> strands::Result<FunctionTool> {
    let summarizer = summarizer.or(match config.model {
        Some(ModelSource::Model(model)) => Some(model),
        Some(ModelSource::Router(router)) => Some(router.default_model()),
        _ => None,
    });
    let patterns = Patterns::new().map_err(strands::Error::other)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(strands::Error::other)?;
    let inner = Arc::new(Inner {
        summarizer,
        transport: config.transport.unwrap_or_default(),
        cache: Mutex::new(HashMap::new()),
        client,
        patterns,
    });
    Ok(FunctionTool::builder("web_fetch", WEB_FETCH_DESCRIPTION)
        .input_schema(input_schema())
        .callback(move |input, context| {
            let inner = inner.clone();
            async move { inner.run(input, context).await }
        }))
}

#[cfg(test)]
mod tests;
