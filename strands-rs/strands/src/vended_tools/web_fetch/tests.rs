//! These tests fetch from a [`TestServer`] on a local port and run a real analyst on a
//! [`MockModel`].

use super::*;
use crate::agent::InvokeLimits;
use crate::cancel::{CancelHandle, CancelOptions};
use crate::models::streaming::Usage;
use crate::testing::{MockModel, MockTurn};
use crate::tools::Tool;
use crate::types::ReasoningBlock;
use crate::vended_tools::test_support::{
    RecordedRequest, Reply, TestServer, agent, direct_client, error_text, ok_text, run_with_signal, text,
};

fn markdown_tool(options: MakeWebFetchOptions) -> FunctionTool {
    let options = MakeWebFetchOptions {
        mode: Some(WebFetchMode::Markdown),
        ..options
    };
    make_web_fetch_with(options, LazyClient::with(direct_client())).unwrap()
}

fn agentic_tool(model: Option<MockModel>, options: MakeWebFetchOptions) -> FunctionTool {
    let options = MakeWebFetchOptions {
        model: model.map(|model| Arc::new(model) as Arc<dyn Model>),
        ..options
    };
    make_web_fetch_with(options, LazyClient::with(direct_client())).unwrap()
}

async fn serve(content_type: &'static str, body: &'static [u8]) -> TestServer {
    TestServer::start(move |_| Reply::ok(content_type, body.to_vec())).await
}

fn last_prompt(model: &MockModel) -> String {
    let request = model.requests().pop().unwrap();
    request.messages.last().unwrap().text()
}

#[test]
fn defaults_to_agentic_mode() {
    let tool = make_web_fetch(MakeWebFetchOptions::default()).unwrap();
    assert_eq!(tool.description(), WEB_FETCH_DESCRIPTION_AGENTIC);
    assert_eq!(web_fetch().name(), "web_fetch");
}

#[test]
fn markdown_mode_uses_markdown_description() {
    let tool = make_web_fetch(MakeWebFetchOptions::builder().mode(WebFetchMode::Markdown).build()).unwrap();
    assert_eq!(tool.description(), WEB_FETCH_DESCRIPTION_MARKDOWN);
}

#[test]
fn custom_name_and_description_override_defaults() {
    let tool = make_web_fetch(
        MakeWebFetchOptions::builder()
            .name("fetch_page")
            .description("custom desc")
            .build(),
    )
    .unwrap();
    assert_eq!(tool.name(), "fetch_page");
    assert_eq!(tool.description(), "custom desc");
}

#[test]
fn rejects_non_positive_limits() {
    let error = make_web_fetch(MakeWebFetchOptions::builder().max_bytes(0).build()).unwrap_err();
    assert!(error.to_string().contains("maxBytes"));
    let error = make_web_fetch(MakeWebFetchOptions::builder().max_content_chars(0).build()).unwrap_err();
    assert!(error.to_string().contains("maxContentChars"));
}

#[test]
fn exports_correct_default_constants() {
    assert_eq!(DEFAULT_MAX_BYTES, 5 * 1024 * 1024);
    assert_eq!(DEFAULT_MAX_CONTENT_CHARS, 50_000);
}

#[tokio::test]
async fn html_response_is_converted_to_markdown() {
    let server = serve("text/html", b"<h1>Hi</h1>").await;
    let result = ok_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": server.url}),
        &agent(),
    )
    .await;
    assert_eq!(result, "# Hi\n");
}

#[tokio::test]
async fn xml_content_type_is_also_converted_to_markdown() {
    let server = serve("application/xhtml+xml", b"<p>xhtml</p>").await;
    let result = ok_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": server.url}),
        &agent(),
    )
    .await;
    assert_eq!(result, "xhtml\n");
}

#[tokio::test]
async fn non_html_response_is_returned_as_is() {
    let server = serve("text/plain", b"plain text response").await;
    let url = format!("{}/robots.txt", server.url);
    let result = ok_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": url}),
        &agent(),
    )
    .await;
    assert_eq!(result, "plain text response");
}

#[tokio::test]
async fn content_is_truncated_at_max_content_chars() {
    let server = TestServer::start(|_| Reply::ok("text/plain", "x".repeat(200))).await;
    let tool = markdown_tool(MakeWebFetchOptions::builder().max_content_chars(50).build());
    let result = ok_text(&tool, json!({"url": server.url}), &agent()).await;
    assert_eq!(
        result,
        format!(
            "{}\n\n[content truncated: showing characters 0-50 of 200; pass offset=50 to read the next window]",
            "x".repeat(50)
        )
    );
}

#[tokio::test]
async fn offset_returns_the_next_window() {
    let body = format!("{}{}{}", "a".repeat(50), "b".repeat(50), "c".repeat(20));
    let server = TestServer::start(move |_| Reply::ok("text/plain", body.clone())).await;
    let tool = markdown_tool(MakeWebFetchOptions::builder().max_content_chars(50).build());

    let middle = ok_text(&tool, json!({"url": server.url, "offset": 50}), &agent()).await;
    assert_eq!(
        middle,
        format!(
            "{}\n\n[content truncated: showing characters 50-100 of 120; pass offset=100 to read the next window]",
            "b".repeat(50)
        )
    );

    let last = ok_text(&tool, json!({"url": server.url, "offset": 100}), &agent()).await;
    assert_eq!(
        last,
        format!(
            "{}\n\n[content truncated: showing characters 100-120 of 120; end of content]",
            "c".repeat(20)
        )
    );
}

#[tokio::test]
async fn no_marker_when_content_fits() {
    let server = serve("text/plain", b"short").await;
    let tool = markdown_tool(MakeWebFetchOptions::builder().max_content_chars(50).build());
    assert_eq!(ok_text(&tool, json!({"url": server.url}), &agent()).await, "short");
}

#[tokio::test]
async fn rejects_out_of_range_offset() {
    let server = serve("text/plain", b"short").await;
    let tool = markdown_tool(MakeWebFetchOptions::builder().max_content_chars(50).build());
    for (offset, expected) in [
        (-1, "offset must be non-negative, got -1"),
        (5, "past the end of the content (5 characters)"),
        (50, "past the end"),
    ] {
        let message = error_text(&tool, json!({"url": server.url, "offset": offset}), &agent()).await;
        assert!(message.contains(expected), "{offset}: {message}");
    }
}

#[tokio::test]
async fn rejects_non_http_scheme_and_invalid_url() {
    let tool = markdown_tool(MakeWebFetchOptions::default());
    let message = error_text(&tool, json!({"url": "file:///etc/passwd"}), &agent()).await;
    assert_eq!(
        message,
        "url=<file:///etc/passwd> | fetch failed: only http and https URLs are supported"
    );
    let message = error_text(&tool, json!({"url": "not a url"}), &agent()).await;
    assert_eq!(message, "url=<not a url> | fetch failed: invalid URL");
}

#[tokio::test]
async fn rejects_4xx_status() {
    let server = TestServer::start(|_| Reply::status("404 Not Found", "text/plain", "Not Found")).await;
    let url = format!("{}/missing", server.url);
    let message = error_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": url}),
        &agent(),
    )
    .await;
    assert_eq!(message, format!("HTTP 404 Not Found: GET {url}"));
}

#[tokio::test]
async fn rejects_response_body_exceeding_max_bytes() {
    let server = TestServer::start(|_| Reply::ok("text/plain", vec![b'a'; 101])).await;
    let tool = markdown_tool(MakeWebFetchOptions::builder().max_bytes(100).build());
    let message = error_text(&tool, json!({"url": server.url}), &agent()).await;
    assert_eq!(
        message,
        "Response body exceeded max_bytes=100. Refusing to buffer more."
    );
}

#[tokio::test]
async fn wraps_network_errors() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    drop(listener);
    let message = error_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": url}),
        &agent(),
    )
    .await;
    assert!(
        message.starts_with(&format!("url=<{url}> | fetch failed: ")),
        "{message}"
    );
}

#[tokio::test]
async fn throws_on_abort_signal() {
    let handle = CancelHandle::new();
    let canceller = handle.clone();
    let server = TestServer::start(move |_| {
        canceller.cancel(CancelOptions::default());
        Reply::Hang
    })
    .await;
    let tool = markdown_tool(MakeWebFetchOptions::default());
    let result = run_with_signal(&tool, json!({"url": server.url}), &agent(), handle.signal()).await;
    assert_eq!(text(&result), "Error: Web fetch tool request cancelled");
}

#[tokio::test]
async fn decodes_response_body_using_charset_from_content_type() {
    let server = serve(
        "text/plain; charset=iso-8859-1",
        &[0x3c, 0x70, 0x3e, 0xa9, 0x3c, 0x2f, 0x70, 0x3e],
    )
    .await;
    let result = ok_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": server.url}),
        &agent(),
    )
    .await;
    assert_eq!(result, "<p>\u{a9}</p>");
}

#[tokio::test]
async fn sends_correct_user_agent_header() {
    let server = serve("text/plain", b"ok").await;
    ok_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": server.url}),
        &agent(),
    )
    .await;
    let request: RecordedRequest = server.requests().remove(0);
    assert_eq!(request.header("user-agent"), Some("strands-agents-web-fetch/1.0"));
    assert_eq!(
        request.header("accept"),
        Some("text/html,application/xhtml+xml;q=0.9,*/*;q=0.8")
    );
}

/// A PNG signature and every byte value 188 times: 48,136 bytes, NULs and about half undecodable as UTF-8.
fn binary_body() -> Vec<u8> {
    let mut body = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for _ in 0..188 {
        body.extend(0..=255_u8);
    }
    body
}

async fn fetch_markdown(content_type: Option<&'static str>, body: Vec<u8>) -> String {
    let server = TestServer::start(move |_| Reply::Respond {
        status: "200 OK",
        headers: content_type
            .map(|value| ("content-type", value.to_owned()))
            .into_iter()
            .collect(),
        body: body.clone(),
    })
    .await;
    let url = format!("{}/file", server.url);
    ok_text(
        &markdown_tool(MakeWebFetchOptions::default()),
        json!({"url": url}),
        &agent(),
    )
    .await
}

#[tokio::test]
async fn body_returns_a_marker() {
    let pdf = [b"%PDF-1.7\n".as_slice(), &[0, 0xe2, 0xe3]].concat();
    let cases: [(Option<&'static str>, Vec<u8>, &str); 9] = [
        (
            Some("image/png"),
            binary_body(),
            "[binary image/png, 48,136 bytes; not shown]",
        ),
        (
            Some("Audio/MPEG; foo=bar"),
            vec![0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0],
            "[binary audio/mpeg, 10 bytes; not shown]",
        ),
        (
            Some("application/octet-stream"),
            binary_body(),
            "[binary application/octet-stream, 48,136 bytes; not shown]",
        ),
        (
            Some("application/pdf; charset=iso-8859-1"),
            pdf,
            "[binary application/pdf, 12 bytes; not shown]",
        ),
        (
            Some("text/html; charset=utf-8"),
            binary_body(),
            "[undecodable text/html, 48,136 bytes; not shown]",
        ),
        (
            Some("text/plain"),
            [[0x61; 6].as_slice(), &[0xff; 4]].concat(),
            "[undecodable text/plain, 10 bytes; not shown]",
        ),
        (None, vec![0, 1, 0, 2], "[binary content, 4 bytes; not shown]"),
        (
            Some("text/plain; charset=utf-16le"),
            vec![0x61, 0, 0, 0],
            "[undecodable text/plain, 4 bytes; not shown]",
        ),
        (
            Some("text/plain; charset=utf-16le"),
            [0x00, 0xD8].repeat(10),
            "[undecodable text/plain, 20 bytes; not shown]",
        ),
    ];
    for (content_type, body, expected) in cases {
        assert_eq!(fetch_markdown(content_type, body).await, expected, "{content_type:?}");
    }
}

#[tokio::test]
async fn text_body_is_returned_as_text() {
    let emoji = "\u{1f600}".repeat(35);
    let cases: [(&'static str, Vec<u8>, String); 6] = [
        (
            "application/octet-stream",
            b"plain notes".to_vec(),
            "plain notes".to_owned(),
        ),
        (
            "audio/mpegurl",
            b"#EXTM3U\nsegment1.ts\n".to_vec(),
            "#EXTM3U\nsegment1.ts\n".to_owned(),
        ),
        (
            "text/plain",
            [[0x63, 0x61, 0x66, 0xe9, 0x20].as_slice(), &[0x61; 20]].concat(),
            format!("caf\u{fffd} {}", "a".repeat(20)),
        ),
        (
            "text/plain",
            [[0x61; 7].as_slice(), &[0xff; 3]].concat(),
            format!("{}{}", "a".repeat(7), "\u{fffd}".repeat(3)),
        ),
        (
            "text/plain",
            [[0xff; 30].as_slice(), emoji.as_bytes()].concat(),
            format!("{}{emoji}", "\u{fffd}".repeat(30)),
        ),
        (
            "text/plain; charset=utf-16le",
            vec![0x68, 0, 0x69, 0, 0],
            "hi\u{fffd}".to_owned(),
        ),
    ];
    for (content_type, body, expected) in cases {
        assert_eq!(
            fetch_markdown(Some(content_type), body).await,
            expected,
            "{content_type}"
        );
    }
}

#[tokio::test]
async fn marker_is_not_truncated() {
    let server = TestServer::start(|_| Reply::ok("image/png", binary_body())).await;
    let tool = markdown_tool(MakeWebFetchOptions::builder().max_content_chars(10).build());
    let result = ok_text(&tool, json!({"url": server.url}), &agent()).await;
    assert_eq!(result, "[binary image/png, 48,136 bytes; not shown]");
}

#[tokio::test]
async fn marker_counts_decompressed_bytes() {
    // gzip of 1,000 NUL bytes.
    let gzipped = vec![
        0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff, 0x63, 0x60, 0x18, 0x05, 0xa3, 0x60, 0x14, 0x0c,
        0x77, 0x00, 0x00, 0x80, 0x17, 0x0b, 0x06, 0xe8, 0x03, 0x00, 0x00,
    ];
    let server = TestServer::start(move |_| Reply::Respond {
        status: "200 OK",
        headers: vec![
            ("content-type", "application/octet-stream".to_owned()),
            ("content-encoding", "gzip".to_owned()),
        ],
        body: gzipped.clone(),
    })
    .await;
    let tool = markdown_tool(MakeWebFetchOptions::default());
    let result = ok_text(&tool, json!({"url": server.url}), &agent()).await;
    assert_eq!(result, "[binary application/octet-stream, 1,000 bytes; not shown]");
}

#[test]
fn groups_sizes_in_thousands() {
    for (size, expected) in [
        (0, "0"),
        (999, "999"),
        (1_000, "1,000"),
        (48_136, "48,136"),
        (5_242_880, "5,242,880"),
    ] {
        assert_eq!(grouped(size), expected);
    }
}

#[tokio::test]
async fn agentic_mode_returns_the_marker_without_running_the_analyst() {
    let server = TestServer::start(|_| Reply::ok("image/png", binary_body())).await;
    let model = MockModel::new();
    let tool = agentic_tool(Some(model.clone()), MakeWebFetchOptions::default());
    let url = format!("{}/a.png", server.url);
    let result = ok_text(&tool, json!({"url": url, "prompt": "Describe it"}), &agent()).await;
    assert_eq!(result, "[binary image/png, 48,136 bytes; not shown]");
    assert!(model.requests().is_empty());
}

#[tokio::test]
async fn returns_the_marker_before_checking_the_offset() {
    // An offset past the end of the decoded body would fail if the window were selected first.
    let server = TestServer::start(|_| Reply::ok("image/png", binary_body())).await;
    let tool = markdown_tool(MakeWebFetchOptions::default());
    let result = ok_text(&tool, json!({"url": server.url, "offset": 1_000_000}), &agent()).await;
    assert_eq!(result, "[binary image/png, 48,136 bytes; not shown]");
}

#[tokio::test]
async fn empty_or_missing_prompt_returns_the_page_without_the_analyst() {
    let server = serve("text/plain", b"page content").await;
    let model = MockModel::new();
    let tool = agentic_tool(Some(model.clone()), MakeWebFetchOptions::default());
    for input in [json!({"url": server.url, "prompt": "   "}), json!({"url": server.url})] {
        assert_eq!(ok_text(&tool, input, &agent()).await, "page content");
    }
    assert!(model.requests().is_empty());
}

#[tokio::test]
async fn uses_factory_model_when_provided() {
    let server = serve("text/html", b"<p>page content</p>").await;
    let model = MockModel::new().with_turn("the answer");
    let tool = agentic_tool(Some(model.clone()), MakeWebFetchOptions::default());
    let result = ok_text(&tool, json!({"url": server.url, "prompt": "What is this?"}), &agent()).await;
    assert_eq!(result, "the answer");
    assert_eq!(model.requests().len(), 1);
}

#[tokio::test]
async fn falls_back_to_host_agent_aux_model() {
    let server = serve("text/html", b"<p>page content</p>").await;
    let aux = MockModel::new().with_turn("host answer");
    let host = agent().with_aux_model(Some(Arc::new(aux.clone())));
    let tool = agentic_tool(None, MakeWebFetchOptions::default());
    let result = ok_text(&tool, json!({"url": server.url, "prompt": "Summarize"}), &host).await;
    assert_eq!(result, "host answer");
    assert_eq!(aux.requests().len(), 1);
}

#[tokio::test]
async fn passes_prompt_and_page_content_to_analyst() {
    let server = serve("text/plain", b"page content").await;
    let model = MockModel::new().with_turn("the answer");
    let tool = agentic_tool(Some(model.clone()), MakeWebFetchOptions::default());
    let result = ok_text(
        &tool,
        json!({"url": server.url, "prompt": "What is this about?"}),
        &agent(),
    )
    .await;
    assert_eq!(result, "the answer");
    assert_eq!(
        last_prompt(&model),
        format!(
            "URL: {}\n\nRequest: What is this about?\n\n--- Content ---\npage content",
            server.url
        )
    );
    let system_prompt = model.requests()[0].system_prompt.clone().unwrap();
    assert_eq!(serde_json::to_value(system_prompt).unwrap(), json!(ANALYST_PROMPT));
}

#[tokio::test]
async fn strips_reasoning_blocks_from_analyst_result() {
    let server = serve("text/plain", b"page content").await;
    let model = MockModel::new().with_turn(MockTurn::content([
        ContentBlock::Reasoning(ReasoningBlock::new().with_text("internal chain-of-thought")),
        ContentBlock::text("the answer"),
    ]));
    let tool = agentic_tool(Some(model), MakeWebFetchOptions::default());
    let result = ok_text(&tool, json!({"url": server.url, "prompt": "Summarize"}), &agent()).await;
    assert_eq!(result, "the answer");
}

#[tokio::test]
async fn truncates_content_before_passing_to_analyst() {
    let server = TestServer::start(|_| Reply::ok("text/plain", "x".repeat(200))).await;
    let model = MockModel::new().with_turn("answer");
    let tool = agentic_tool(
        Some(model.clone()),
        MakeWebFetchOptions::builder().max_content_chars(50).build(),
    );
    let result = ok_text(&tool, json!({"url": server.url, "prompt": "Summarize"}), &agent()).await;
    let prompt = last_prompt(&model);
    // The analyst sees the bounds only; the paging hint is for the calling agent.
    assert!(
        prompt.ends_with(&format!(
            "--- Content ---\n{}\n\n[content truncated: showing characters 0-50 of 200]",
            "x".repeat(50)
        )),
        "{prompt}"
    );
    assert_eq!(
        result,
        "answer\n\n[content truncated: showing characters 0-50 of 200; pass offset=50 to read the next window]"
    );
}

#[tokio::test]
async fn offset_selects_the_window_passed_to_the_analyst() {
    let body = format!("{}{}", "a".repeat(50), "b".repeat(50));
    let server = TestServer::start(move |_| Reply::ok("text/plain", body.clone())).await;
    let model = MockModel::new().with_turn("answer");
    let tool = agentic_tool(
        Some(model.clone()),
        MakeWebFetchOptions::builder().max_content_chars(50).build(),
    );
    let input = json!({"url": server.url, "prompt": "Summarize", "offset": 50});
    let result = ok_text(&tool, input, &agent()).await;
    let prompt = last_prompt(&model);
    assert!(
        prompt.ends_with(&format!(
            "--- Content ---\n{}\n\n[content truncated: showing characters 50-100 of 100]",
            "b".repeat(50)
        )),
        "{prompt}"
    );
    assert_eq!(
        result,
        "answer\n\n[content truncated: showing characters 50-100 of 100; end of content]"
    );
}

#[tokio::test]
async fn wraps_analyst_error_with_url_context() {
    let server = serve("text/html", b"<p>content</p>").await;
    let model = MockModel::new().with_turn(MockTurn::error(|| Error::other("analyst boom")));
    let tool = agentic_tool(Some(model), MakeWebFetchOptions::default());
    let message = error_text(&tool, json!({"url": server.url, "prompt": "Summarize"}), &agent()).await;
    assert!(
        message.starts_with(&format!("url=<{}> | web fetch analyst failed: ", server.url)),
        "{message}"
    );
    assert!(message.contains("analyst boom"), "{message}");
}

#[tokio::test]
async fn adds_the_analyst_usage_to_the_request_total_and_runs_it_past_a_spent_limit() {
    let server = serve("text/plain", b"page content").await;
    let model = MockModel::new().with_turn(MockTurn::text("the answer").with_usage(Usage::new(20, 6, 26)));
    let parent = InvocationContext::new(Some(InvokeLimits {
        turns: Some(1),
        ..InvokeLimits::default()
    }));
    for _ in 0..5 {
        parent.record_turn();
    }
    let host = agent().with_invocation_context(Some(parent.clone()));
    let tool = agentic_tool(Some(model), MakeWebFetchOptions::default());
    let result = ok_text(&tool, json!({"url": server.url, "prompt": "Summarize"}), &host).await;
    assert_eq!(result, "the answer");
    let usage = parent.usage();
    assert_eq!(usage.turns_taken, 5);
    assert_eq!(usage.usage, Usage::new(20, 6, 26));
}

#[test]
fn parses_charsets_like_the_ts_pattern() {
    assert_eq!(charset("text/html; charset=\"ISO-8859-1\""), "iso-8859-1");
    assert_eq!(charset("text/html; charset='utf-16le'; x=y"), "utf-16le");
    assert_eq!(charset("text/html;charset=Shift_JIS"), "shift_jis");
    assert_eq!(charset("text/html"), "utf-8");
    assert_eq!(charset("text/html; charset=;charset=latin1"), "latin1");
}

#[test]
fn parses_the_charset_after_non_ascii_text() {
    assert_eq!(charset("text/html; \u{130}; charset=iso-8859-1"), "iso-8859-1");
    assert_eq!(
        charset("text/html; \u{130}\u{130}\u{130}\u{130}\u{130}\u{130}\u{130}\u{130}\u{130}\u{130} charset="),
        "utf-8"
    );
    assert_eq!(charset("text/html; CHARSET=UTF-16LE"), "utf-16le");
    assert_eq!(charset("text/html; char\u{17F}et=latin1"), "utf-8");
}

#[test]
fn decodes_every_whatwg_label_of_windows_1252_and_utf_16() {
    for label in [
        "ansi_x3.4-1968",
        "cp819",
        "csisolatin1",
        "ibm819",
        "iso-ir-100",
        "iso88591",
        "iso_8859-1:1987",
        "x-cp1252",
    ] {
        assert_eq!(decode(&[0x80, 0xe9], label), "\u{20ac}\u{e9}", "{label}");
    }
    for label in ["csunicode", "iso-10646-ucs-2", "ucs-2", "unicode", "unicodefeff"] {
        assert_eq!(decode(&[b'h', 0, b'i', 0], label), "hi", "{label}");
    }
    assert_eq!(decode(&[0, b'h', 0, b'i'], "unicodefffe"), "hi");
}

#[test]
fn decodes_windows_1252_and_utf_16() {
    assert_eq!(decode(&[0x80, 0xe9], "windows-1252"), "\u{20ac}\u{e9}");
    assert_eq!(decode(&[0xff, 0xfe, b'h', 0, b'i', 0], "utf-16le"), "hi");
    assert_eq!(decode(b"\xEF\xBB\xBFhi \xFF", "utf-8"), "hi \u{FFFD}");
}

#[test]
fn windows_count_utf_16_code_units_without_splitting_characters() {
    let window = |content: &str, offset: i64, max_chars: usize| {
        let window = select_window(content, offset, max_chars).unwrap();
        (window.text, window.offset, window.end, window.total)
    };
    assert_eq!(window("ab\u{1F600}c", 0, 3), ("ab".to_owned(), 0, 2, 5));
    assert_eq!(window("ab\u{1F600}c", 2, 3), ("\u{1F600}c".to_owned(), 2, 5, 5));
    assert_eq!(window("ab\u{1F600}c", 3, 3), ("c".to_owned(), 4, 5, 5));
    assert_eq!(window("\u{1F600}a", 0, 1), ("\u{1F600}".to_owned(), 0, 2, 3));
    assert_eq!(window("abc", 0, 3), ("abc".to_owned(), 0, 3, 3));
    assert_eq!(window("", 0, 3), (String::new(), 0, 0, 0));
    assert_eq!(window("a\u{1F600}b", 2, 3), ("b".to_owned(), 3, 4, 4));
    let Err(error) = select_window("a\u{1F600}", 2, 3) else {
        panic!("an offset inside the last character is past the end");
    };
    assert_eq!(
        error.to_string(),
        "offset 2 is past the end of the content (3 characters); omit offset or pass a value below 2"
    );
}
