//! System prompt formatting tests: system prompt shapes, cache sections, caller-placed cache
//! points, per-call trailing blocks and the document rule.

use serde_json::{Value, json};

use super::*;
use crate::models::{CacheConfig, CacheSectionSetting, CacheStrategy};
use crate::types::{
    CachePointBlock, DocumentBlock, DocumentFormat, DocumentSource, GuardContentImage, GuardContentText,
    GuardImageFormat, GuardQualifier, SystemContentBlock,
};

fn cached(cache_config: CacheConfig) -> BedrockModelConfig {
    BedrockModelConfig {
        cache_config: Some(cache_config),
        ..BedrockModelConfig::default()
    }
}

fn auto() -> CacheConfig {
    CacheConfig {
        strategy: Some(CacheStrategy::Auto),
        ..CacheConfig::default()
    }
}

fn ttl(value: &str) -> Option<CacheSectionSetting> {
    Some(CacheSectionSetting::from(value))
}

fn off() -> Option<CacheSectionSetting> {
    Some(CacheSectionSetting::Enabled(false))
}

async fn sent(config: BedrockModelConfig, messages: Vec<Message>, options: Options) -> Value {
    let (model, transport) = provider(config);
    run(&model, request(messages, options)).await;
    transport.last()
}

async fn first_content(config: BedrockModelConfig, content: Vec<ContentBlock>, options: Options) -> Value {
    sent(config, vec![user(content)], options).await["messages"][0]["content"].clone()
}

fn text(value: &str) -> ContentBlock {
    ContentBlock::text(value)
}

fn point() -> ContentBlock {
    ContentBlock::CachePoint(CachePointBlock::new())
}

fn point_ttl(value: &str) -> ContentBlock {
    ContentBlock::CachePoint(CachePointBlock::new().with_ttl(value))
}

fn document(name: &str, format: DocumentFormat, byte: u8) -> ContentBlock {
    ContentBlock::Document(DocumentBlock::new(name, format, DocumentSource::Bytes(vec![byte])))
}

fn document_json(name: &str, format: &str, byte: u8) -> Value {
    let bytes = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [byte]);
    json!({"document": {"name": name, "format": format, "source": {"bytes": bytes}}})
}

fn system(system_prompt: impl Into<SystemPrompt>) -> Options {
    Options {
        system_prompt: Some(system_prompt.into()),
        ..Options::default()
    }
}

fn system_blocks(blocks: Vec<SystemContentBlock>) -> Options {
    system(SystemPrompt::Blocks(blocks))
}

fn calculator() -> Vec<ToolSpec> {
    vec![ToolSpec::new("calculator", "Calculate").with_input_schema(json!({"type": "object"}))]
}

fn with_tools(options: Options) -> Options {
    Options {
        tool_specs: calculator(),
        ..options
    }
}

fn tools_only() -> Options {
    with_tools(Options::default())
}

fn cache_point(ttl: Option<&str>) -> Value {
    match ttl {
        Some(ttl) => json!({"type": "default", "ttl": ttl}),
        None => json!({"type": "default"}),
    }
}

/// The auto-injected cache points as `[tools, last user message]`.
fn cache_points(request: &Value) -> [Value; 2] {
    let tools_last = request["toolConfig"]["tools"]
        .as_array()
        .and_then(|tools| tools.last())
        .cloned();
    let message_last = request["messages"][0]["content"]
        .as_array()
        .and_then(|content| content.last())
        .cloned();
    let point = |block: Option<Value>| {
        block
            .and_then(|block| block.get("cachePoint").cloned())
            .unwrap_or(Value::Null)
    };
    [point(tools_last), point(message_last)]
}

/// The cache points in `system`, in order.
fn system_cache_points(request: &Value) -> Vec<Value> {
    request["system"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block.get("cachePoint").cloned())
        .collect()
}

fn system_prompt_with(ttl: Option<&str>) -> Options {
    let point = match ttl {
        Some(ttl) => CachePointBlock::new().with_ttl(ttl),
        None => CachePointBlock::new(),
    };
    system_blocks(vec![
        SystemContentBlock::text("durable system prompt"),
        SystemContentBlock::CachePoint(point),
    ])
}

#[tokio::test]
async fn appends_a_cache_point_to_a_string_system_prompt_with_cache_config() {
    assert_eq!(
        sent(cached(auto()), hello(), system("You are a helpful assistant")).await,
        json!({
            "inferenceConfig": {"maxTokens": 128_000},
            "modelId": "global.anthropic.claude-sonnet-4-6",
            "messages": [{"role": "user", "content": [{"text": "Hello"}, {"cachePoint": {"type": "default"}}]}],
            "system": [{"text": "You are a helpful assistant"}, {"cachePoint": {"type": "default"}}]
        })
    );
}

#[tokio::test]
async fn formats_array_system_prompt_with_text_blocks_only() {
    let options = system_blocks(vec![
        SystemContentBlock::text("You are a helpful assistant"),
        SystemContentBlock::text("Additional context here"),
    ]);
    assert_eq!(
        sent(BedrockModelConfig::default(), hello(), options).await["system"],
        json!([{"text": "You are a helpful assistant"}, {"text": "Additional context here"}])
    );
}

#[tokio::test]
async fn formats_array_system_prompt_with_cache_points() {
    let options = system_blocks(vec![
        SystemContentBlock::text("You are a helpful assistant"),
        SystemContentBlock::text("Large context document"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
    ]);
    let request = sent(BedrockModelConfig::default(), hello(), options).await;
    assert_eq!(
        request["system"],
        json!([{"text": "You are a helpful assistant"}, {"text": "Large context document"}, {"cachePoint": {"type": "default"}}])
    );
    assert_eq!(
        request["messages"],
        json!([{"role": "user", "content": [{"text": "Hello"}]}])
    );
}

#[tokio::test]
async fn does_not_warn_when_array_system_prompt_is_provided_without_cache_config() {
    let (logs, _guard) = crate::test_support::record_logs();
    let options = system_blocks(vec![
        SystemContentBlock::text("You are a helpful assistant"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
    ]);
    let request = sent(with_model_id("global.anthropic.claude-sonnet-4-6"), hello(), options).await;
    assert!(!logs.text().contains("WARN"), "{}", logs.text());
    assert_eq!(
        request["system"],
        json!([{"text": "You are a helpful assistant"}, {"cachePoint": {"type": "default"}}])
    );
}

#[tokio::test]
async fn adds_cache_point_after_tools_when_cache_config_enabled() {
    assert_eq!(
        sent(cached(auto()), hello(), tools_only()).await,
        json!({
            "inferenceConfig": {"maxTokens": 128_000},
            "modelId": "global.anthropic.claude-sonnet-4-6",
            "messages": [{"role": "user", "content": [{"text": "Hello"}, {"cachePoint": {"type": "default"}}]}],
            "toolConfig": {"tools": [
                {"toolSpec": {"name": "calculator", "description": "Calculate", "inputSchema": {"json": {"type": "object"}}}},
                {"cachePoint": {"type": "default"}}
            ]}
        })
    );
}

#[tokio::test]
async fn adds_cache_points_to_tools_and_messages_when_cache_config_enabled() {
    let messages = vec![Message::user("Hello"), Message::assistant("Hi")];
    let request = sent(
        cached(auto()),
        messages,
        with_tools(system("You are a helpful assistant")),
    )
    .await;
    assert_eq!(
        request["system"],
        json!([{"text": "You are a helpful assistant"}, {"cachePoint": {"type": "default"}}])
    );
    assert_eq!(
        request["toolConfig"]["tools"][1],
        json!({"cachePoint": {"type": "default"}})
    );
    assert_eq!(
        request["messages"][0]["content"][1],
        json!({"cachePoint": {"type": "default"}})
    );
    assert_eq!(request["messages"][1]["content"], json!([{"text": "Hi"}]));
}

#[tokio::test]
async fn propagates_cache_config_ttls_independently_to_tools_and_last_user_message() {
    let config = cached(CacheConfig {
        tools_ttl: ttl("1h"),
        messages_ttl: ttl("5m"),
        ..auto()
    });
    let request = sent(config, hello(), tools_only()).await;
    assert_eq!(
        cache_points(&request),
        [cache_point(Some("1h")), cache_point(Some("5m"))]
    );
}

#[tokio::test]
async fn propagates_only_tools_ttl_when_messages_ttl_is_not_set() {
    let request = sent(
        cached(CacheConfig {
            tools_ttl: ttl("1h"),
            ..auto()
        }),
        hello(),
        tools_only(),
    )
    .await;
    assert_eq!(cache_points(&request), [cache_point(Some("1h")), cache_point(None)]);
}

#[tokio::test]
async fn raises_the_inherited_tools_ttl_to_a_longer_messages_ttl() {
    let request = sent(
        cached(CacheConfig {
            messages_ttl: ttl("1h"),
            ..auto()
        }),
        hello(),
        tools_only(),
    )
    .await;
    assert_eq!(
        cache_points(&request),
        [cache_point(Some("1h")), cache_point(Some("1h"))]
    );
}

#[tokio::test]
async fn raises_every_inherited_cache_point_to_a_longer_messages_ttl() {
    let config = cached(CacheConfig {
        messages_ttl: ttl("1h"),
        ..CacheConfig::default()
    });
    let request = sent(config, hello(), with_tools(system("static prompt"))).await;
    let [tools, message] = cache_points(&request);
    assert_eq!(
        (tools, system_cache_points(&request), message),
        (
            cache_point(Some("1h")),
            vec![cache_point(Some("1h"))],
            cache_point(Some("1h"))
        )
    );
}

#[tokio::test]
async fn omits_ttl_on_auto_injected_cache_points_when_no_ttl_is_set() {
    let request = sent(cached(auto()), hello(), tools_only()).await;
    assert_eq!(cache_points(&request), [cache_point(None), cache_point(None)]);
}

#[tokio::test]
async fn replaces_a_leading_caller_placed_cache_point_with_automatic_placement() {
    let content = first_content(cached(auto()), vec![point(), text("durable ask")], Options::default()).await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default"}}])
    );
}

#[tokio::test]
async fn leaves_a_message_that_was_only_a_cache_point_empty() {
    let content = first_content(cached(auto()), vec![point()], Options::default()).await;
    assert_eq!(content, json!([]));
}

#[tokio::test]
async fn honors_a_cache_point_the_caller_placed_in_the_last_user_message() {
    let content = first_content(
        cached(auto()),
        vec![
            text("durable ask"),
            point(),
            text("<context-status>rebuilt each call</context-status>"),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "durable ask"},
            {"cachePoint": {"type": "default"}},
            {"text": "<context-status>rebuilt each call</context-status>"}
        ])
    );
}

#[tokio::test]
async fn keeps_only_the_first_of_three_cache_points_and_gives_it_the_configured_ttl() {
    let content = first_content(
        cached(CacheConfig {
            messages_ttl: ttl("1h"),
            ..auto()
        }),
        vec![
            text("durable ask"),
            point(),
            text("per-call"),
            point(),
            text("more per-call"),
            point(),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "durable ask"},
            {"cachePoint": {"type": "default", "ttl": "1h"}},
            {"text": "per-call"},
            {"text": "more per-call"}
        ])
    );
}

#[tokio::test]
async fn relocates_an_honored_cache_point_over_the_adjacent_document_run_only() {
    let content = first_content(
        cached(auto()),
        vec![
            text("analyze these"),
            document("earlier", DocumentFormat::Md, 1),
            text("notes"),
            document("adjacent", DocumentFormat::Md, 2),
            point(),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "analyze these"},
            document_json("earlier", "md", 1),
            {"text": "notes"},
            {"cachePoint": {"type": "default"}},
            document_json("adjacent", "md", 2)
        ])
    );
}

#[tokio::test]
async fn still_strips_cache_points_in_earlier_messages() {
    let messages = vec![
        user(vec![text("old ask"), point()]),
        Message::assistant("reply"),
        user(vec![text("new ask"), point()]),
    ];
    let request = sent(cached(auto()), messages, Options::default()).await;
    let contents: Vec<Value> = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["content"].clone())
        .collect();
    assert_eq!(
        contents,
        [
            json!([{"text": "old ask"}]),
            json!([{"text": "reply"}]),
            json!([{"text": "new ask"}, {"cachePoint": {"type": "default"}}])
        ]
    );
}

#[tokio::test]
async fn applies_the_configured_messages_ttl_to_an_honored_cache_point_without_one() {
    let content = first_content(
        cached(CacheConfig {
            messages_ttl: ttl("1h"),
            ..auto()
        }),
        vec![text("durable ask"), point(), text("per-call")],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}, {"text": "per-call"}])
    );
}

#[tokio::test]
async fn applies_the_configured_messages_ttl_over_a_null_ttl_on_the_caller_point() {
    let content = first_content(
        cached(CacheConfig {
            messages_ttl: ttl("1h"),
            ..auto()
        }),
        vec![text("durable ask"), point_ttl("")],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}])
    );
}

#[tokio::test]
async fn does_not_forward_an_empty_configured_messages_ttl() {
    let content = first_content(
        cached(CacheConfig {
            messages_ttl: ttl(""),
            ..auto()
        }),
        vec![text("durable ask"), point_ttl("1h"), text("per-call")],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default"}}, {"text": "per-call"}])
    );
}

#[tokio::test]
async fn normalizes_the_ttl_of_a_relocated_cache_point() {
    let content = first_content(
        cached(CacheConfig {
            messages_ttl: ttl("5m"),
            ..auto()
        }),
        vec![
            text("analyze"),
            document("d", DocumentFormat::Md, 1),
            point_ttl("1h"),
            text("per-call"),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "analyze"},
            {"cachePoint": {"type": "default", "ttl": "5m"}},
            document_json("d", "md", 1),
            {"text": "per-call"}
        ])
    );
}

#[tokio::test]
async fn normalizes_a_hand_placed_ttl_to_the_configured_one() {
    let content = first_content(
        cached(CacheConfig {
            messages_ttl: ttl("1h"),
            ..auto()
        }),
        vec![text("durable ask"), point_ttl("5m"), text("per-call")],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}, {"text": "per-call"}])
    );
}

#[tokio::test]
async fn drops_a_hand_placed_ttl_when_no_messages_ttl_is_configured() {
    let content = first_content(
        cached(auto()),
        vec![text("durable ask"), point_ttl("1h"), text("per-call")],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default"}}, {"text": "per-call"}])
    );
}

#[tokio::test]
async fn relocates_an_honored_cache_point_ahead_of_a_directly_preceding_non_pdf_document() {
    let content = first_content(
        cached(auto()),
        vec![
            text("analyze this"),
            document("readme", DocumentFormat::Md, 1),
            point(),
            text("per-call"),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "analyze this"},
            {"cachePoint": {"type": "default"}},
            document_json("readme", "md", 1),
            {"text": "per-call"}
        ])
    );
}

#[tokio::test]
async fn does_not_relocate_an_honored_cache_point_a_document_does_not_directly_precede() {
    let content = first_content(
        cached(auto()),
        vec![
            text("analyze this"),
            document("readme", DocumentFormat::Md, 1),
            text("notes"),
            point(),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "analyze this"},
            document_json("readme", "md", 1),
            {"text": "notes"},
            {"cachePoint": {"type": "default"}}
        ])
    );
}

#[tokio::test]
async fn leaves_an_honored_cache_point_after_a_pdf_document() {
    let content = first_content(
        cached(auto()),
        vec![
            text("analyze this"),
            document("report", DocumentFormat::Pdf, 1),
            point(),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "analyze this"}, document_json("report", "pdf", 1), {"cachePoint": {"type": "default"}}])
    );
}

#[tokio::test]
async fn drops_an_honored_cache_point_when_a_non_pdf_document_leads_the_message() {
    let content = first_content(
        cached(auto()),
        vec![document("readme", DocumentFormat::Md, 1), point()],
        Options::default(),
    )
    .await;
    assert_eq!(content, json!([document_json("readme", "md", 1)]));
}

#[tokio::test]
async fn places_no_fallback_cache_point_after_one_dropped_behind_a_leading_document() {
    let content = first_content(
        cached(auto()),
        vec![document("readme", DocumentFormat::Md, 1), point(), text("per-call")],
        Options::default(),
    )
    .await;
    // The blocks after a caller-placed point are per-call content, so no fallback point lands after them.
    assert_eq!(content, json!([document_json("readme", "md", 1), {"text": "per-call"}]));
}

#[tokio::test]
async fn caches_every_section_when_no_strategy_is_given() {
    let request = sent(cached(CacheConfig::default()), hello(), tools_only()).await;
    assert_eq!(cache_points(&request), [cache_point(None), cache_point(None)]);
}

#[tokio::test]
async fn caches_only_the_tool_definitions_when_messages_ttl_is_false() {
    let request = sent(
        cached(CacheConfig {
            messages_ttl: off(),
            ..CacheConfig::default()
        }),
        hello(),
        tools_only(),
    )
    .await;
    assert_eq!(cache_points(&request), [cache_point(None), Value::Null]);
}

#[tokio::test]
async fn caches_only_the_conversation_when_tools_ttl_is_false() {
    let request = sent(
        cached(CacheConfig {
            tools_ttl: off(),
            ..CacheConfig::default()
        }),
        hello(),
        tools_only(),
    )
    .await;
    assert_eq!(cache_points(&request), [Value::Null, cache_point(None)]);
}

#[tokio::test]
async fn emits_nothing_when_every_section_is_disabled() {
    let config = cached(CacheConfig {
        tools_ttl: off(),
        messages_ttl: off(),
        ..CacheConfig::default()
    });
    let request = sent(config, hello(), tools_only()).await;
    assert_eq!(cache_points(&request), [Value::Null, Value::Null]);
}

#[tokio::test]
async fn warns_through_warn_once_when_auto_finds_no_caching_support() {
    let warning = "model_id=<meta.llama3-70b-instruct-v1:0> | cache_config is enabled but this model does not support automatic caching";
    crate::logging::forget_warning(warning);
    let (logs, guard) = crate::test_support::record_logs();
    let config = BedrockModelConfig {
        cache_config: Some(CacheConfig::default()),
        ..with_model_id("meta.llama3-70b-instruct-v1:0")
    };
    let request = sent(config, hello(), tools_only()).await;
    drop(guard);
    assert_eq!(cache_points(&request), [Value::Null, Value::Null]);
    assert!(logs.text().contains(warning), "{}", logs.text());
}

#[tokio::test]
async fn applies_the_shared_ttl_to_both_sections() {
    let request = sent(
        cached(CacheConfig {
            ttl: Some("1h".into()),
            ..CacheConfig::default()
        }),
        hello(),
        tools_only(),
    )
    .await;
    assert_eq!(
        cache_points(&request),
        [cache_point(Some("1h")), cache_point(Some("1h"))]
    );
}

#[tokio::test]
async fn lets_a_per_section_ttl_override_the_shared_ttl() {
    let config = cached(CacheConfig {
        ttl: Some("1h".into()),
        messages_ttl: ttl("5m"),
        ..CacheConfig::default()
    });
    let request = sent(config, hello(), tools_only()).await;
    assert_eq!(
        cache_points(&request),
        [cache_point(Some("1h")), cache_point(Some("5m"))]
    );
}

#[tokio::test]
async fn treats_an_empty_ttl_as_unset_rather_than_shipping_it() {
    let config = cached(CacheConfig {
        ttl: Some(String::new()),
        messages_ttl: ttl(""),
        ..CacheConfig::default()
    });
    let request = sent(config, hello(), tools_only()).await;
    assert_eq!(cache_points(&request), [cache_point(None), cache_point(None)]);
}

#[tokio::test]
async fn falls_through_an_empty_per_section_ttl_to_the_shared_ttl() {
    let config = cached(CacheConfig {
        ttl: Some("1h".into()),
        messages_ttl: ttl(""),
        ..CacheConfig::default()
    });
    let request = sent(config, hello(), tools_only()).await;
    assert_eq!(
        cache_points(&request),
        [cache_point(Some("1h")), cache_point(Some("1h"))]
    );
}

fn shared(ttl: &str) -> CacheConfig {
    CacheConfig {
        ttl: Some(ttl.to_owned()),
        ..CacheConfig::default()
    }
}

#[tokio::test]
async fn applies_the_shared_ttl_to_a_caller_placed_system_cache_point() {
    let request = sent(cached(shared("1h")), hello(), with_tools(system_prompt_with(None))).await;
    let [tools, message] = cache_points(&request);
    assert_eq!(
        (tools, system_cache_points(&request), message),
        (
            cache_point(Some("1h")),
            vec![cache_point(Some("1h"))],
            cache_point(Some("1h"))
        )
    );
}

async fn system_points(cache_config: Option<CacheConfig>, model_id: &str, options: Options) -> (Value, Vec<Value>) {
    let config = BedrockModelConfig {
        cache_config,
        ..with_model_id(model_id)
    };
    let request = sent(config, hello(), options).await;
    let [tools, _] = cache_points(&request);
    (tools, system_cache_points(&request))
}

const CLAUDE: &str = "global.anthropic.claude-sonnet-4-6";

#[tokio::test]
async fn falls_through_an_empty_system_cache_point_ttl_to_the_shared_ttl() {
    let (_, points) = system_points(Some(shared("1h")), CLAUDE, with_tools(system_prompt_with(Some("")))).await;
    assert_eq!(points, [cache_point(Some("1h"))]);
}

#[tokio::test]
async fn leaves_a_system_cache_point_ttl_the_caller_wrote_as_written() {
    let (_, points) = system_points(Some(shared("1h")), CLAUDE, with_tools(system_prompt_with(Some("5m")))).await;
    assert_eq!(points, [cache_point(Some("5m"))]);
}

#[tokio::test]
async fn leaves_a_system_cache_point_alone_when_no_ttl_is_configured() {
    let (_, points) = system_points(
        Some(CacheConfig::default()),
        CLAUDE,
        with_tools(system_prompt_with(None)),
    )
    .await;
    assert_eq!(points, [cache_point(None)]);
}

#[tokio::test]
async fn leaves_a_system_cache_point_alone_when_the_model_does_not_support_caching() {
    let (_, points) = system_points(
        Some(shared("1h")),
        "meta.llama3-70b-instruct-v1:0",
        with_tools(system_prompt_with(None)),
    )
    .await;
    assert_eq!(points, [cache_point(None)]);
}

#[tokio::test]
async fn does_not_mutate_the_system_prompt_blocks_the_caller_owns() {
    let options = with_tools(system_prompt_with(None));
    let original = options.system_prompt.clone();
    let (model, transport) = provider(cached(shared("1h")));
    let model_request = request(hello(), options);
    let kept = model_request.system_prompt.clone();
    run(&model, model_request).await;
    assert_eq!(system_cache_points(&transport.last()), [cache_point(Some("1h"))]);
    assert_eq!(kept, original);
}

#[tokio::test]
async fn applies_the_shared_ttl_to_every_system_cache_point() {
    let options = with_tools(system_blocks(vec![
        SystemContentBlock::text("a"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
        SystemContentBlock::text("b"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
    ]));
    let (_, points) = system_points(Some(shared("1h")), CLAUDE, options).await;
    assert_eq!(points, [cache_point(Some("1h")), cache_point(Some("1h"))]);
}

#[tokio::test]
async fn treats_an_empty_shared_ttl_as_unconfigured() {
    let (_, points) = system_points(Some(shared("")), CLAUDE, system_prompt_with(None)).await;
    assert_eq!(points, [cache_point(None)]);
}

#[tokio::test]
async fn drops_an_empty_system_cache_point_ttl_when_no_ttl_is_configured() {
    let (_, points) = system_points(None, CLAUDE, with_tools(system_prompt_with(Some("")))).await;
    assert_eq!(points, [cache_point(None)]);
}

fn short_tools() -> CacheConfig {
    CacheConfig {
        ttl: Some("1h".into()),
        tools_ttl: ttl("5m"),
        messages_ttl: off(),
        ..CacheConfig::default()
    }
}

#[tokio::test]
async fn fills_an_empty_system_cache_point_ttl_with_the_shorter_tools_ttl() {
    let result = system_points(Some(short_tools()), CLAUDE, with_tools(system_prompt_with(Some("")))).await;
    assert_eq!(result, (cache_point(Some("5m")), vec![cache_point(Some("5m"))]));
}

#[tokio::test]
async fn does_not_mutate_a_system_cache_point_whose_empty_ttl_it_drops() {
    let options = with_tools(system_prompt_with(Some("")));
    let original = options.system_prompt.clone();
    let (_, points) = system_points(None, CLAUDE, options.clone()).await;
    assert_eq!(points, [cache_point(None)]);
    assert_eq!(options.system_prompt, original);
}

#[tokio::test]
async fn fills_a_system_cache_point_with_the_shared_ttl_lowered_to_a_shorter_tools_ttl() {
    // Bedrock rejects a TTL longer than an earlier checkpoint's, so the inherited ttl drops to the tools one.
    let result = system_points(Some(short_tools()), CLAUDE, with_tools(system_prompt_with(None))).await;
    assert_eq!(result, (cache_point(Some("5m")), vec![cache_point(Some("5m"))]));
}

#[tokio::test]
async fn fills_a_system_cache_point_with_the_shared_ttl_behind_a_longer_tools_ttl() {
    let config = CacheConfig {
        ttl: Some("5m".into()),
        tools_ttl: ttl("1h"),
        ..CacheConfig::default()
    };
    let result = system_points(Some(config), CLAUDE, with_tools(system_prompt_with(None))).await;
    assert_eq!(result, (cache_point(Some("1h")), vec![cache_point(Some("5m"))]));
}

#[tokio::test]
async fn applies_the_shared_ttl_when_the_tools_section_carries_it_too() {
    let config = CacheConfig {
        tools_ttl: ttl("1h"),
        ..shared("1h")
    };
    let (_, points) = system_points(Some(config), CLAUDE, with_tools(system_prompt_with(None))).await;
    assert_eq!(points, [cache_point(Some("1h"))]);
}

#[tokio::test]
async fn applies_the_shared_ttl_when_the_tools_section_is_disabled() {
    let config = CacheConfig {
        tools_ttl: off(),
        ..shared("1h")
    };
    let (_, points) = system_points(Some(config), CLAUDE, with_tools(system_prompt_with(None))).await;
    assert_eq!(points, [cache_point(Some("1h"))]);
}

fn three_system_points() -> Options {
    with_tools(system_blocks(vec![
        SystemContentBlock::text("a"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
        SystemContentBlock::text("b"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
        SystemContentBlock::text("c"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
    ]))
}

#[tokio::test]
async fn drops_the_tools_cache_point_when_a_request_would_carry_more_than_four() {
    // Three caller-placed system points plus the tools and message points make five; Bedrock accepts four.
    let request = sent(cached(CacheConfig::default()), hello(), three_system_points()).await;
    let [tools, conversation] = cache_points(&request);
    assert_eq!(
        (tools, system_cache_points(&request).len(), conversation),
        (Value::Null, 3, cache_point(None))
    );
}

#[tokio::test]
async fn keeps_the_1h_tools_cache_point_and_drops_the_first_system_point_instead() {
    // Dropping the earliest point would drop the only 1h point, and with it the 1h TTL the caller set.
    let config = cached(CacheConfig {
        tools_ttl: ttl("1h"),
        ..CacheConfig::default()
    });
    let request = sent(config, hello(), three_system_points()).await;
    let system: Vec<&str> = request["system"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|block| block["text"].as_str().unwrap_or("P"))
        .collect();
    assert_eq!(cache_points(&request), [cache_point(Some("1h")), cache_point(None)]);
    assert_eq!(system, ["a", "b", "P", "c", "P"]);
}

#[tokio::test]
async fn raises_the_system_cache_point_to_a_longer_messages_ttl_when_the_request_carries_no_tools() {
    let config = cached(CacheConfig {
        messages_ttl: ttl("1h"),
        ..CacheConfig::default()
    });
    let request = sent(config, hello(), system("durable system prompt")).await;
    let [_, message] = cache_points(&request);
    assert_eq!(
        (system_cache_points(&request), message),
        (vec![cache_point(Some("1h"))], cache_point(Some("1h")))
    );
}

#[tokio::test]
async fn keeps_the_shared_ttl_within_a_shorter_tools_ttl_when_the_request_carries_no_tools() {
    // The order is settled from the config, so a section's TTL does not change with the tools of one call.
    let config = CacheConfig {
        tools_ttl: ttl("5m"),
        ..shared("1h")
    };
    let (_, points) = system_points(Some(config), CLAUDE, system_prompt_with(None)).await;
    assert_eq!(points, [cache_point(Some("5m"))]);
}

#[tokio::test]
async fn resolves_the_ttl_for_a_caller_placed_cache_point_too() {
    let placed = || vec![text("durable prefix"), point()];
    let enabled = cached(CacheConfig {
        messages_ttl: Some(CacheSectionSetting::Enabled(true)),
        ..CacheConfig::default()
    });
    assert_eq!(
        first_content(enabled, placed(), Options::default()).await,
        json!([{"text": "durable prefix"}, {"cachePoint": {"type": "default"}}])
    );
    assert_eq!(
        first_content(cached(shared("1h")), placed(), Options::default()).await,
        json!([{"text": "durable prefix"}, {"cachePoint": {"type": "default", "ttl": "1h"}}])
    );
}

#[tokio::test]
async fn ignores_cache_key_it_does_not_change_the_request_shape() {
    let without_key = BedrockModelConfig {
        cache_config: Some(CacheConfig::default()),
        ..with_model_id("anthropic.claude-test-model")
    };
    let with_key = BedrockModelConfig {
        cache_config: Some(CacheConfig {
            cache_key: Some("tenant-42".into()),
            ..CacheConfig::default()
        }),
        ..with_model_id("anthropic.claude-test-model")
    };
    assert_eq!(
        sent(without_key, hello(), tools_only()).await,
        sent(with_key, hello(), tools_only()).await
    );
}

fn trailing(blocks: usize) -> Options {
    Options {
        dynamic_trailing_blocks: Some(blocks),
        ..Options::default()
    }
}

#[tokio::test]
async fn places_the_cache_point_ahead_of_the_per_call_tail() {
    let content = first_content(cached(auto()), vec![text("durable ask"), text("per-call")], trailing(1)).await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default"}}, {"text": "per-call"}])
    );
}

#[tokio::test]
async fn places_the_cache_point_ahead_of_every_block_of_a_multi_block_tail() {
    let content = first_content(
        cached(auto()),
        vec![text("durable ask"), text("injected"), text("status")],
        trailing(2),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default"}}, {"text": "injected"}, {"text": "status"}])
    );
}

#[tokio::test]
async fn appends_the_cache_point_at_the_end_when_no_per_call_tail_is_marked() {
    let content = first_content(cached(auto()), vec![text("a"), text("b")], Options::default()).await;
    assert_eq!(
        content,
        json!([{"text": "a"}, {"text": "b"}, {"cachePoint": {"type": "default"}}])
    );
}

#[tokio::test]
async fn skips_the_cache_point_when_the_whole_message_is_per_call_content() {
    let content = first_content(cached(auto()), vec![text("per-call only")], trailing(1)).await;
    assert_eq!(content, json!([{"text": "per-call only"}]));
}

#[tokio::test]
async fn steps_a_per_call_boundary_back_over_a_directly_preceding_non_pdf_document() {
    let content = first_content(
        cached(auto()),
        vec![
            text("analyze this"),
            document("readme", DocumentFormat::Md, 1),
            text("per-call"),
        ],
        trailing(1),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "analyze this"},
            {"cachePoint": {"type": "default"}},
            document_json("readme", "md", 1),
            {"text": "per-call"}
        ])
    );
}

#[tokio::test]
async fn applies_the_configured_messages_ttl_to_a_per_call_boundary() {
    let content = first_content(
        cached(CacheConfig {
            messages_ttl: ttl("1h"),
            ..auto()
        }),
        vec![text("durable ask"), text("per-call")],
        trailing(1),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "durable ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}, {"text": "per-call"}])
    );
}

#[tokio::test]
async fn emits_no_cache_point_for_a_per_call_tail_when_caching_is_not_configured() {
    let content = first_content(
        BedrockModelConfig::default(),
        vec![text("durable ask"), text("per-call")],
        trailing(1),
    )
    .await;
    assert_eq!(content, json!([{"text": "durable ask"}, {"text": "per-call"}]));
}

#[tokio::test]
async fn inserts_cache_point_before_a_trailing_non_pdf_document() {
    let content = first_content(
        cached(auto()),
        vec![text("Analyze this file"), document("readme", DocumentFormat::Md, 1)],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "Analyze this file"}, {"cachePoint": {"type": "default"}}, document_json("readme", "md", 1)])
    );
}

#[tokio::test]
async fn appends_cache_point_at_the_end_when_only_pdf_documents_are_present() {
    let content = first_content(
        cached(auto()),
        vec![text("Analyze this PDF"), document("report", DocumentFormat::Pdf, 1)],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([{"text": "Analyze this PDF"}, document_json("report", "pdf", 1), {"cachePoint": {"type": "default"}}])
    );
}

#[tokio::test]
async fn inserts_cache_point_before_the_trailing_non_pdf_documents_after_a_pdf() {
    let content = first_content(
        cached(auto()),
        vec![
            text("Analyze these files"),
            document("report", DocumentFormat::Pdf, 1),
            document("data", DocumentFormat::Csv, 2),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "Analyze these files"},
            document_json("report", "pdf", 1),
            {"cachePoint": {"type": "default"}},
            document_json("data", "csv", 2)
        ])
    );
}

#[tokio::test]
async fn inserts_cache_point_before_a_trailing_run_of_non_pdf_documents() {
    let content = first_content(
        cached(auto()),
        vec![
            text("Analyze these files"),
            document("first", DocumentFormat::Csv, 1),
            document("second", DocumentFormat::Csv, 2),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "Analyze these files"},
            {"cachePoint": {"type": "default"}},
            document_json("first", "csv", 1),
            document_json("second", "csv", 2)
        ])
    );
}

#[tokio::test]
async fn appends_cache_point_after_text_that_follows_a_leading_non_pdf_document() {
    let content = first_content(
        cached(auto()),
        vec![document("data", DocumentFormat::Csv, 1), text("Analyze this file")],
        Options::default(),
    )
    .await;
    // Bedrock rejects a cache point only directly after a non-PDF document, so the end of the message is legal.
    assert_eq!(
        content,
        json!([document_json("data", "csv", 1), {"text": "Analyze this file"}, {"cachePoint": {"type": "default"}}])
    );
}

#[tokio::test]
async fn appends_cache_point_after_text_that_follows_a_non_pdf_document() {
    let content = first_content(
        cached(auto()),
        vec![
            text("Here is a file"),
            document("data", DocumentFormat::Csv, 1),
            text("Analyze it"),
        ],
        Options::default(),
    )
    .await;
    assert_eq!(
        content,
        json!([
            {"text": "Here is a file"},
            document_json("data", "csv", 1),
            {"text": "Analyze it"},
            {"cachePoint": {"type": "default"}}
        ])
    );
}

#[tokio::test]
async fn skips_cache_point_when_the_message_holds_only_non_pdf_documents() {
    let content = first_content(
        cached(auto()),
        vec![document("data", DocumentFormat::Csv, 1)],
        Options::default(),
    )
    .await;
    assert_eq!(content, json!([document_json("data", "csv", 1)]));
}

#[tokio::test]
async fn does_not_mutate_the_original_messages_array() {
    let messages = vec![Message::user("Hello"), Message::assistant("Hi")];
    let before = serde_json::to_string(&messages).unwrap();
    let (model, _) = provider(cached(auto()));
    run(&model, request(messages.clone(), Options::default())).await;
    assert_eq!(serde_json::to_string(&messages).unwrap(), before);
}

#[tokio::test]
async fn logs_warning_and_disables_caching_for_non_caching_models() {
    let warning = "model_id=<amazon.titan-text-express-v1> | cache_config is enabled but this model does not support automatic caching";
    crate::logging::forget_warning(warning);
    let (logs, guard) = crate::test_support::record_logs();
    let config = BedrockModelConfig {
        cache_config: Some(auto()),
        ..with_model_id("amazon.titan-text-express-v1")
    };
    let request = sent(config, hello(), system("You are a helpful assistant")).await;
    drop(guard);
    assert!(logs.text().contains(warning), "{}", logs.text());
    assert_eq!(
        request,
        json!({
            "modelId": "amazon.titan-text-express-v1",
            "messages": [{"role": "user", "content": [{"text": "Hello"}]}],
            "system": [{"text": "You are a helpful assistant"}]
        })
    );
}

fn anthropic_strategy(model_id: &str) -> BedrockModelConfig {
    BedrockModelConfig {
        cache_config: Some(CacheConfig {
            strategy: Some(CacheStrategy::Anthropic),
            ..CacheConfig::default()
        }),
        ..with_model_id(model_id)
    }
}

#[tokio::test]
async fn enables_caching_with_anthropic_strategy_for_application_inference_profiles() {
    let config = anthropic_strategy("arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123");
    let request = sent(
        config,
        vec![Message::user("Hello"), Message::assistant("Hi")],
        Options::default(),
    )
    .await;
    assert_eq!(
        request["messages"][0]["content"][1],
        json!({"cachePoint": {"type": "default"}})
    );
}

#[tokio::test]
async fn handles_empty_array_system_prompt() {
    let request = sent(BedrockModelConfig::default(), hello(), system_blocks(Vec::new())).await;
    assert_eq!(
        request,
        json!({
            "inferenceConfig": {"maxTokens": 128_000},
            "modelId": "global.anthropic.claude-sonnet-4-6",
            "messages": [{"role": "user", "content": [{"text": "Hello"}]}]
        })
    );
}

fn guard_text(qualifiers: Vec<GuardQualifier>, text: &str) -> SystemContentBlock {
    SystemContentBlock::GuardContent(GuardContentText::new(qualifiers, text).into())
}

#[tokio::test]
async fn formats_array_system_prompt_with_guard_content() {
    let options = system_blocks(vec![
        SystemContentBlock::text("You are a helpful assistant"),
        guard_text(
            vec![GuardQualifier::GroundingSource],
            "This content should be evaluated for grounding.",
        ),
    ]);
    assert_eq!(
        sent(BedrockModelConfig::default(), hello(), options).await["system"],
        json!([
            {"text": "You are a helpful assistant"},
            {"guardContent": {"text": {"text": "This content should be evaluated for grounding.", "qualifiers": ["grounding_source"]}}}
        ])
    );
}

#[tokio::test]
async fn formats_mixed_system_prompt_with_text_guard_content_and_cache_points() {
    let options = system_blocks(vec![
        SystemContentBlock::text("You are a helpful assistant"),
        guard_text(
            vec![GuardQualifier::GroundingSource, GuardQualifier::Query],
            "Guard content",
        ),
        SystemContentBlock::text("Additional context"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
    ]);
    assert_eq!(
        sent(BedrockModelConfig::default(), hello(), options).await["system"],
        json!([
            {"text": "You are a helpful assistant"},
            {"guardContent": {"text": {"text": "Guard content", "qualifiers": ["grounding_source", "query"]}}},
            {"text": "Additional context"},
            {"cachePoint": {"type": "default"}}
        ])
    );
}

#[tokio::test]
async fn formats_guard_content_with_all_qualifier_types() {
    let options = system_blocks(vec![guard_text(
        vec![
            GuardQualifier::GroundingSource,
            GuardQualifier::Query,
            GuardQualifier::GuardContent,
        ],
        "Multi-qualifier guard content",
    )]);
    assert_eq!(
        sent(BedrockModelConfig::default(), hello(), options).await["system"],
        json!([{"guardContent": {"text": {
            "text": "Multi-qualifier guard content",
            "qualifiers": ["grounding_source", "query", "guard_content"]
        }}}])
    );
}

#[tokio::test]
async fn formats_guard_content_with_image_in_system_prompt() {
    let options = system_blocks(vec![SystemContentBlock::GuardContent(
        GuardContentImage::new(GuardImageFormat::Jpeg, vec![1, 2, 3, 4]).into(),
    )]);
    assert_eq!(
        sent(BedrockModelConfig::default(), hello(), options).await["system"],
        json!([{"guardContent": {"image": {"format": "jpeg", "source": {"bytes": "AQIDBA=="}}}}])
    );
}

#[tokio::test]
async fn carries_cache_config_ttl_into_the_appended_system_cache_point() {
    let config = cached(CacheConfig {
        ttl: Some("1h".into()),
        ..auto()
    });
    assert_eq!(
        sent(config, hello(), system("static prompt")).await["system"],
        json!([{"text": "static prompt"}, {"cachePoint": {"type": "default", "ttl": "1h"}}])
    );
}

#[tokio::test]
async fn does_not_inject_a_system_cache_point_when_system_prompt_ttl_is_false() {
    let config = cached(CacheConfig {
        system_prompt_ttl: off(),
        ..auto()
    });
    assert_eq!(
        sent(config, hello(), system("static prompt")).await["system"],
        json!([{"text": "static prompt"}])
    );
}

#[tokio::test]
async fn fills_a_caller_placed_system_point_from_ttl_when_system_prompt_ttl_is_false() {
    let config = cached(CacheConfig {
        ttl: Some("1h".into()),
        system_prompt_ttl: off(),
        ..auto()
    });
    let options = system_blocks(vec![
        SystemContentBlock::text("static prompt"),
        SystemContentBlock::CachePoint(CachePointBlock::new()),
    ]);
    assert_eq!(
        sent(config, hello(), options).await["system"],
        json!([{"text": "static prompt"}, {"cachePoint": {"type": "default", "ttl": "1h"}}])
    );
}

fn calc_tool() -> Vec<ToolSpec> {
    vec![ToolSpec::new("calc", "Calculator").with_input_schema(json!({"type": "object", "properties": {}}))]
}

const TTL_ORDER: &str =
    "cache checkpoints are read as tools, system prompt, messages, and a longer ttl may not follow a shorter one";

#[tokio::test]
async fn rejects_an_explicit_system_prompt_ttl_longer_than_an_explicit_tools_ttl() {
    // `BedrockModel::new` cannot fail, so construction logs the error and every request fails with it unsent.
    let error =
        format!("cache_config.tools_ttl=<5m> is shorter than cache_config.system_prompt_ttl=<1h> | {TTL_ORDER}");
    let config = cached(CacheConfig {
        system_prompt_ttl: ttl("1h"),
        tools_ttl: ttl("5m"),
        ..CacheConfig::default()
    });
    let ((model, transport), logs) = crate::test_support::capture_logs(|| provider(config));
    assert!(
        logs.lines()
            .any(|line| line.contains("ERROR") && line.ends_with(&error)),
        "{logs}"
    );
    let options = Options {
        tool_specs: calc_tool(),
        ..system("static prompt")
    };
    assert_eq!(run_error(&model, request(hello(), options)).await.to_string(), error);
    assert!(transport.requests(Command::ConverseStream).is_empty());
}

#[tokio::test]
async fn rejects_a_misordered_cache_config_for_a_model_that_places_no_cache_points() {
    let error = format!("cache_config.tools_ttl=<5m> is shorter than cache_config.messages_ttl=<1h> | {TTL_ORDER}");
    // One model caches on its own and one has no caching, so neither formats a cache section.
    for model_id in ["us.openai.gpt-5.4", "amazon.titan-text-express-v1"] {
        let config = BedrockModelConfig {
            cache_config: Some(CacheConfig {
                tools_ttl: ttl("5m"),
                messages_ttl: ttl("1h"),
                ..auto()
            }),
            ..with_model_id(model_id)
        };
        let ((model, transport), _) = crate::test_support::capture_logs(|| provider(config));
        assert_eq!(
            run_error(&model, request(hello(), system("static prompt")))
                .await
                .to_string(),
            error,
            "{model_id}"
        );
        assert!(transport.requests(Command::ConverseStream).is_empty(), "{model_id}");
    }
}

#[tokio::test]
async fn rejects_a_conflicting_cache_config_passed_to_update_config() {
    let (model, _) = provider(cached(shared("1h")));
    let update = BedrockModelConfig {
        cache_config: Some(CacheConfig {
            tools_ttl: ttl("5m"),
            messages_ttl: ttl("1h"),
            ..CacheConfig::default()
        }),
        ..BedrockModelConfig::default()
    };
    assert_eq!(
        model.update_config(update).unwrap_err().to_string(),
        format!("cache_config.tools_ttl=<5m> is shorter than cache_config.messages_ttl=<1h> | {TTL_ORDER}")
    );
    assert_eq!(model.config().cache_config, Some(shared("1h")));
}

#[tokio::test]
async fn carries_an_explicit_system_prompt_ttl_into_the_appended_cache_point_without_a_shared_ttl() {
    let config = cached(CacheConfig {
        system_prompt_ttl: ttl("1h"),
        ..auto()
    });
    assert_eq!(
        sent(config, hello(), system("static prompt")).await["system"],
        json!([{"text": "static prompt"}, {"cachePoint": {"type": "default", "ttl": "1h"}}])
    );
}

#[tokio::test]
async fn honors_a_caller_placed_system_cache_point_anywhere_in_the_prefix() {
    let options = system_blocks(vec![
        SystemContentBlock::text("static prompt"),
        SystemContentBlock::CachePoint(CachePointBlock::new().with_ttl("1h")),
        SystemContentBlock::text("trailing instructions"),
    ]);
    assert_eq!(
        sent(cached(auto()), hello(), options).await["system"],
        json!([
            {"text": "static prompt"},
            {"cachePoint": {"type": "default", "ttl": "1h"}},
            {"text": "trailing instructions"}
        ])
    );
}

#[tokio::test]
async fn lowers_the_inherited_system_cache_point_ttl_to_a_shorter_tools_ttl() {
    let config = cached(CacheConfig {
        ttl: Some("1h".into()),
        tools_ttl: ttl("5m"),
        ..auto()
    });
    let options = Options {
        tool_specs: calc_tool(),
        ..system("static prompt")
    };
    assert_eq!(
        sent(config, hello(), options).await["system"],
        json!([{"text": "static prompt"}, {"cachePoint": {"type": "default", "ttl": "5m"}}])
    );
}

#[tokio::test]
async fn skips_the_system_cache_point_when_the_system_prompt_is_absent() {
    assert!(
        sent(cached(auto()), hello(), Options::default())
            .await
            .get("system")
            .is_none()
    );
}

#[tokio::test]
async fn appends_a_system_cache_point_under_explicit_anthropic_strategy_for_arn_inference_profiles() {
    let config = anthropic_strategy("arn:aws:bedrock:us-east-1:123:application-inference-profile/abc");
    assert_eq!(
        sent(config, hello(), system("static prompt")).await["system"],
        json!([{"text": "static prompt"}, {"cachePoint": {"type": "default"}}])
    );
}

/// Cache config portability: one `cache_config` means the same on every provider, compared as the
/// TTLs of the cache points per section.
#[tokio::test]
async fn agrees_on_cache_config_across_providers() {
    let cases = [
        (CacheConfig::default(), json!({"tools": [null], "messages": [null]})),
        (
            CacheConfig::builder().ttl("1h").build(),
            json!({"tools": ["1h"], "messages": ["1h"]}),
        ),
        (
            CacheConfig::builder().ttl("1h").messages_ttl(false).build(),
            json!({"tools": ["1h"], "messages": []}),
        ),
        (
            CacheConfig::builder().ttl("1h").tools_ttl(false).build(),
            json!({"tools": [], "messages": ["1h"]}),
        ),
        (
            CacheConfig::builder().ttl("1h").messages_ttl("5m").build(),
            json!({"tools": ["1h"], "messages": ["5m"]}),
        ),
        (
            CacheConfig::builder().ttl("").build(),
            json!({"tools": [null], "messages": [null]}),
        ),
        (
            CacheConfig::builder().tools_ttl(false).messages_ttl(false).build(),
            json!({"tools": [], "messages": []}),
        ),
        (
            CacheConfig::builder().messages_ttl("1h").build(),
            json!({"tools": ["1h"], "messages": ["1h"]}),
        ),
        (
            CacheConfig::builder().ttl("1h").tools_ttl("5m").build(),
            json!({"tools": ["5m"], "messages": ["5m"]}),
        ),
    ];
    let ttls = |points: Vec<&Value>| -> Vec<Value> {
        points
            .into_iter()
            .map(|point| point.get("ttl").cloned().unwrap_or(Value::Null))
            .collect()
    };
    for (cache_config, expected) in cases {
        let options = Options {
            tool_specs: vec![ToolSpec::new("calculator", "Calculate").with_input_schema(json!({"type": "object"}))],
            ..Options::default()
        };
        let config = BedrockModelConfig {
            cache_config: Some(cache_config.clone()),
            ..with_model_id("global.anthropic.claude-sonnet-4-6")
        };
        let sent = sent(config, vec![Message::user("durable prefix")], options).await;
        let tools: Vec<&Value> = sent["toolConfig"]["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.get("cachePoint"))
            .collect();
        let messages: Vec<&Value> = sent["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|message| message["content"].as_array().into_iter().flatten())
            .filter_map(|block| block.get("cachePoint"))
            .collect();
        assert_eq!(
            json!({"tools": ttls(tools), "messages": ttls(messages)}),
            expected,
            "{cache_config:?}"
        );
    }
}

mod nova_cache_points {
    use super::*;
    use crate::models::bedrock::BedrockGuardrailConfig;
    use crate::types::{
        ImageBlock, ImageFormat, ImageSource, ToolResultBlock, ToolResultContent, ToolUseBlock, VideoBlock,
        VideoFormat, VideoSource,
    };

    const NOVA: &str = "us.amazon.nova-pro-v1:0";

    fn nova(cache_config: CacheConfig) -> BedrockModelConfig {
        BedrockModelConfig {
            cache_config: Some(cache_config),
            ..with_model_id(NOVA)
        }
    }

    fn tool_turn() -> Vec<Message> {
        vec![
            Message::user("What is 6 x 7?"),
            assistant(vec![ContentBlock::ToolUse(ToolUseBlock::new(
                "calculator",
                "id-1",
                json!({}),
            ))]),
        ]
    }

    fn tool_result(id: &str, output: &str) -> ContentBlock {
        ToolResultBlock::success(id, vec![ToolResultContent::text(output)]).into()
    }

    fn image() -> ContentBlock {
        ContentBlock::Image(ImageBlock::new(ImageFormat::Png, ImageSource::Bytes(vec![1])))
    }

    fn last_content(request: &Value) -> Value {
        request["messages"].as_array().unwrap().last().unwrap()["content"].clone()
    }

    /// Every cache point in the request: tools, system, then messages.
    fn all_cache_points(request: &Value) -> Vec<Value> {
        let blocks = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let mut all = blocks(&request["toolConfig"]["tools"]);
        all.extend(blocks(&request["system"]));
        for message in blocks(&request["messages"]) {
            all.extend(blocks(&message["content"]));
        }
        all.into_iter()
            .filter_map(|block| block.get("cachePoint").cloned())
            .collect()
    }

    fn is_tool_result(block: &Value) -> bool {
        block["toolResult"]["toolUseId"] == json!("id-1")
    }

    fn tools_without_point(request: &Value) -> bool {
        let tools = request["toolConfig"]["tools"].as_array().unwrap();
        tools.len() == 1 && tools[0]["toolSpec"]["name"] == json!("calculator")
    }

    /// Serializes the tests that emit or expect the one-time Nova warnings, since a warning emitted
    /// by one test is not emitted again in another.
    static WARNINGS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn serial() -> tokio::sync::MutexGuard<'static, ()> {
        WARNINGS.lock().await
    }

    fn ttl_warning() -> String {
        format!("model_id=<{NOVA}> | ttl is not supported by this model, using the default cache duration")
    }

    fn default_point() -> Value {
        json!({"type": "default"})
    }

    #[tokio::test]
    async fn caches_the_system_prompt_and_conversation_but_not_the_tool_definitions_without_a_warning() {
        let warning =
            format!("model_id=<{NOVA}> | cache_config is enabled but this model does not support automatic caching");
        crate::logging::forget_warning(&warning);
        let (logs, guard) = crate::test_support::record_logs();
        let request = sent(nova(auto()), hello(), with_tools(system("Be helpful"))).await;
        drop(guard);
        assert_eq!(
            request["system"],
            json!([{"text": "Be helpful"}, {"cachePoint": {"type": "default"}}])
        );
        assert!(tools_without_point(&request), "{request}");
        assert_eq!(
            last_content(&request),
            json!([{"text": "Hello"}, {"cachePoint": {"type": "default"}}])
        );
        assert!(!logs.text().contains(&warning), "{}", logs.text());
    }

    #[tokio::test]
    async fn drops_a_configured_ttl_from_every_cache_point_and_warns() {
        let _serial = serial().await;
        crate::logging::forget_warning(&ttl_warning());
        let (logs, guard) = crate::test_support::record_logs();
        let request = sent(
            nova(CacheConfig {
                ttl: Some("1h".to_owned()),
                ..auto()
            }),
            hello(),
            with_tools(system("Be helpful")),
        )
        .await;
        drop(guard);
        assert_eq!(all_cache_points(&request), [default_point(), default_point()]);
        assert!(logs.text().contains(&ttl_warning()), "{}", logs.text());
    }

    #[tokio::test]
    async fn drops_a_system_prompt_ttl_and_warns() {
        let _serial = serial().await;
        crate::logging::forget_warning(&ttl_warning());
        let (logs, guard) = crate::test_support::record_logs();
        let request = sent(
            nova(CacheConfig {
                system_prompt_ttl: ttl("1h"),
                ..CacheConfig::default()
            }),
            hello(),
            system("Be helpful"),
        )
        .await;
        drop(guard);
        assert_eq!(
            request["system"],
            json!([{"text": "Be helpful"}, {"cachePoint": {"type": "default"}}])
        );
        assert!(logs.text().contains(&ttl_warning()), "{}", logs.text());
    }

    #[tokio::test]
    async fn drops_the_ttl_of_a_caller_placed_system_cache_point_and_warns() {
        let _serial = serial().await;
        crate::logging::forget_warning(&ttl_warning());
        let (logs, guard) = crate::test_support::record_logs();
        let blocks = vec![
            SystemContentBlock::text("Be helpful"),
            SystemContentBlock::CachePoint(CachePointBlock::new().with_ttl("5m")),
        ];
        let request = sent(nova(CacheConfig::default()), hello(), system_blocks(blocks)).await;
        drop(guard);
        assert_eq!(
            request["system"],
            json!([{"text": "Be helpful"}, {"cachePoint": {"type": "default"}}])
        );
        assert!(logs.text().contains(&ttl_warning()), "{}", logs.text());
    }

    #[tokio::test]
    async fn warns_that_an_explicit_tools_ttl_has_no_effect() {
        let warning = format!(
            "model_id=<{NOVA}>, tools_ttl=<1h> | this model accepts no tool-level cache point, tool definitions are cached only as part of the system prompt prefix"
        );
        crate::logging::forget_warning(&warning);
        let (logs, guard) = crate::test_support::record_logs();
        let request = sent(
            nova(CacheConfig {
                tools_ttl: ttl("1h"),
                ..CacheConfig::default()
            }),
            hello(),
            tools_only(),
        )
        .await;
        drop(guard);
        assert!(tools_without_point(&request), "{request}");
        assert!(logs.text().contains(&warning), "{}", logs.text());
    }

    #[tokio::test]
    async fn applies_the_nova_rules_under_the_anthropic_strategy() {
        let _serial = serial().await;
        crate::logging::forget_warning(&ttl_warning());
        let (logs, guard) = crate::test_support::record_logs();
        let mut messages = tool_turn();
        messages.push(user(vec![tool_result("id-1", "42")]));
        let config = nova(CacheConfig {
            strategy: Some(CacheStrategy::Anthropic),
            ttl: Some("1h".to_owned()),
            ..CacheConfig::default()
        });
        let request = sent(config, messages, with_tools(system("Be helpful"))).await;
        drop(guard);
        assert!(tools_without_point(&request), "{request}");
        assert_eq!(
            request["system"],
            json!([{"text": "Be helpful"}, {"cachePoint": {"type": "default"}}])
        );
        assert_eq!(
            request["messages"][0]["content"],
            json!([{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}])
        );
        let last = last_content(&request);
        assert!(
            last.as_array().unwrap().len() == 1 && is_tool_result(&last[0]),
            "{last}"
        );
        assert_eq!(all_cache_points(&request), [default_point(), default_point()]);
        assert!(logs.text().contains(&ttl_warning()), "{}", logs.text());
    }

    #[tokio::test]
    async fn keeps_the_conversation_cache_point_on_the_prompt_that_started_a_tool_loop() {
        let mut messages = tool_turn();
        messages.extend([
            user(vec![tool_result("id-1", "42")]),
            assistant(vec![ContentBlock::ToolUse(ToolUseBlock::new(
                "calculator",
                "id-2",
                json!({}),
            ))]),
            user(vec![tool_result("id-2", "84")]),
        ]);
        let request = sent(nova(auto()), messages, tools_only()).await;
        assert_eq!(
            request["messages"][0]["content"],
            json!([{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}])
        );
        assert_eq!(all_cache_points(&request), [default_point()]);
    }

    #[tokio::test]
    async fn keeps_the_conversation_cache_point_on_the_prompt_when_a_per_call_tail_follows_a_tool_result() {
        let mut messages = tool_turn();
        messages.push(user(vec![tool_result("id-1", "42"), text("per-call")]));
        let options = Options {
            dynamic_trailing_blocks: Some(1),
            ..tools_only()
        };
        let request = sent(nova(auto()), messages, options).await;
        assert_eq!(
            request["messages"][0]["content"],
            json!([{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}])
        );
        let last = last_content(&request);
        assert!(
            is_tool_result(&last[0]) && last[1] == json!({"text": "per-call"}),
            "{last}"
        );
        assert_eq!(all_cache_points(&request), [default_point()]);
    }

    #[tokio::test]
    async fn moves_a_caller_placed_cache_point_with_no_text_ahead_of_it_to_the_prompt_and_warns() {
        let _serial = serial().await;
        let warning = format!(
            "model_id=<{NOVA}> | dropped a caller-placed cache point with no text ahead of it, this model takes one only directly after text, placing it automatically instead"
        );
        crate::logging::forget_warning(&warning);
        let (logs, guard) = crate::test_support::record_logs();
        let mut messages = tool_turn();
        messages.push(user(vec![tool_result("id-1", "42"), image(), point()]));
        let request = sent(nova(CacheConfig::default()), messages, tools_only()).await;
        drop(guard);
        let last = last_content(&request);
        assert!(
            last.as_array().unwrap().len() == 2 && is_tool_result(&last[0]) && last[1].get("image").is_some(),
            "{last}"
        );
        assert_eq!(
            request["messages"][0]["content"],
            json!([{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}])
        );
        assert_eq!(all_cache_points(&request), [default_point()]);
        assert!(logs.text().contains(&warning), "{}", logs.text());
    }

    #[tokio::test]
    async fn places_the_cache_point_directly_after_the_text_ahead_of_name() {
        let video = ContentBlock::Video(VideoBlock::new(VideoFormat::Mp4, VideoSource::Bytes(vec![1])));
        let cases = [
            ("an image", vec![image()]),
            ("a PDF", vec![document("order", DocumentFormat::Pdf, 1)]),
            (
                "an image then a txt document",
                vec![image(), document("notes", DocumentFormat::Txt, 1)],
            ),
            ("a video", vec![video]),
        ];
        for (name, media) in cases {
            let count = media.len();
            let mut content = vec![text("Describe")];
            content.extend(media);
            let request = sent(nova(auto()), vec![user(content)], Options::default()).await;
            let last = last_content(&request);
            let last = last.as_array().unwrap();
            assert_eq!(last.len(), count + 2, "{name}");
            assert_eq!(
                last[..2],
                [json!({"text": "Describe"}), json!({"cachePoint": {"type": "default"}})],
                "{name}"
            );
            assert_eq!(all_cache_points(&request), [default_point()], "{name}");
        }
    }

    #[tokio::test]
    async fn moves_a_caller_placed_cache_point_after_an_image_back_to_the_text() {
        let request = sent(
            nova(auto()),
            vec![user(vec![text("Describe"), image(), point()])],
            Options::default(),
        )
        .await;
        let last = last_content(&request);
        assert_eq!(last[0], json!({"text": "Describe"}));
        assert_eq!(last[1], json!({"cachePoint": {"type": "default"}}));
        assert!(
            last[2].get("image").is_some() && last.as_array().unwrap().len() == 3,
            "{last}"
        );
    }

    #[tokio::test]
    async fn keeps_the_cache_point_after_an_image_on_claude() {
        let config = BedrockModelConfig {
            cache_config: Some(auto()),
            ..with_model_id("global.anthropic.claude-sonnet-4-6")
        };
        let request = sent(config, vec![user(vec![text("Describe"), image()])], Options::default()).await;
        let last = last_content(&request);
        assert_eq!(
            last.as_array().unwrap().last().unwrap(),
            &json!({"cachePoint": {"type": "default"}})
        );
    }

    #[tokio::test]
    async fn places_no_conversation_cache_point_when_the_only_user_text_is_wrapped_in_guard_content() {
        let config = BedrockModelConfig {
            guardrail_config: Some(BedrockGuardrailConfig {
                guardrail_identifier: "g".into(),
                guardrail_version: "1".into(),
                guard_latest_user_message: Some(true),
                ..BedrockGuardrailConfig::default()
            }),
            ..nova(auto())
        };
        let request = sent(config, hello(), system("Be helpful")).await;
        assert_eq!(
            last_content(&request),
            json!([{"guardContent": {"text": {"text": "Hello"}}}])
        );
        assert_eq!(all_cache_points(&request), [default_point()]);
    }

    #[tokio::test]
    async fn moves_a_caller_placed_cache_point_off_a_tool_result_back_to_the_prompt_never_past_the_boundary() {
        let _serial = serial().await;
        let mut messages = tool_turn();
        messages.push(user(vec![tool_result("id-1", "42"), point(), text("next")]));
        let request = sent(nova(auto()), messages, tools_only()).await;
        let last = last_content(&request);
        assert!(is_tool_result(&last[0]) && last[1] == json!({"text": "next"}), "{last}");
        assert_eq!(last.as_array().unwrap().len(), 2);
        assert_eq!(
            request["messages"][0]["content"],
            json!([{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}])
        );
        assert_eq!(all_cache_points(&request), [default_point()]);
    }

    /// User prompts, each after an assistant `Ok`.
    fn chat(prompts: &[&str]) -> Vec<Message> {
        let mut messages: Vec<Message> = prompts
            .iter()
            .flat_map(|prompt| [assistant(vec![text("Ok")]), Message::user(*prompt)])
            .collect();
        messages.remove(0);
        messages
    }

    fn user_content(request: &Value) -> Vec<Value> {
        request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|message| message["role"] == json!("user"))
            .map(|message| message["content"].clone())
            .collect()
    }

    fn marked(prompts: &[&str], marked: &[&str]) -> Vec<Value> {
        prompts
            .iter()
            .map(|prompt| match marked.contains(prompt) {
                true => json!([{"text": prompt}, {"cachePoint": {"type": "default"}}]),
                false => json!([{"text": prompt}]),
            })
            .collect()
    }

    fn system_points(count: usize) -> Options {
        let blocks = (0..count)
            .flat_map(|_| {
                [
                    SystemContentBlock::text("Be helpful"),
                    SystemContentBlock::CachePoint(CachePointBlock::new()),
                ]
            })
            .collect();
        system_blocks(blocks)
    }

    #[tokio::test]
    async fn keeps_the_earlier_prompts_cache_point_when_a_plain_text_user_message_follows_tool_calls() {
        let mut messages = tool_turn();
        messages.extend([
            user(vec![tool_result("id-1", "42")]),
            assistant(vec![text("42")]),
            Message::user("Thanks"),
        ]);
        let request = sent(nova(auto()), messages, tools_only()).await;
        assert_eq!(
            request["messages"][0]["content"],
            json!([{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}])
        );
        assert_eq!(
            last_content(&request),
            json!([{"text": "Thanks"}, {"cachePoint": {"type": "default"}}])
        );
        assert_eq!(all_cache_points(&request), [default_point(), default_point()]);
    }

    #[tokio::test]
    async fn keeps_cache_points_on_the_last_three_user_messages_with_text() {
        let prompts = ["One", "Two", "Three", "Four"];
        let request = sent(nova(auto()), chat(&prompts), Options::default()).await;
        assert_eq!(user_content(&request), marked(&prompts, &["Two", "Three", "Four"]));
    }

    #[tokio::test]
    async fn keeps_its_cache_points_in_place_through_a_tool_loop() {
        let mut messages = chat(&["One", "Two"]);
        messages.push(assistant(vec![text("Ok")]));
        messages.extend(tool_turn());
        messages.push(user(vec![tool_result("id-1", "42")]));
        let request = sent(nova(auto()), messages, tools_only()).await;
        let content = user_content(&request);
        assert_eq!(
            content[..3],
            marked(&["One", "Two", "What is 6 x 7?"], &["One", "Two", "What is 6 x 7?"])[..]
        );
        assert!(
            content[3].as_array().unwrap().len() == 1 && is_tool_result(&content[3][0]),
            "{}",
            content[3]
        );
    }

    #[tokio::test]
    async fn fits_its_conversation_cache_points_in_the_four_converse_accepts() {
        let prompts = ["One", "Two", "Three"];
        let cases: [(usize, &[&str]); 4] = [
            (1, &["One", "Two", "Three"]),
            (2, &["Two", "Three"]),
            (3, &["Three"]),
            (4, &[]),
        ];
        for (system_count, expected) in cases {
            let request = sent(nova(auto()), chat(&prompts), system_points(system_count)).await;
            assert_eq!(user_content(&request), marked(&prompts, expected), "{system_count}");
            assert!(all_cache_points(&request).len() <= 4, "{system_count}");
        }
    }

    #[tokio::test]
    async fn keeps_cache_points_on_earlier_user_messages_behind_a_caller_placed_one() {
        let prompts = ["One", "Two", "Three"];
        let cases: [(usize, &[&str], bool); 5] = [
            (0, &["Two", "Three"], true),
            (1, &["Two", "Three"], true),
            (2, &["Three"], true),
            (3, &[], true),
            (4, &[], false),
        ];
        for (system_count, expected, caller_point) in cases {
            let mut messages = chat(&prompts);
            messages.push(assistant(vec![text("Ok")]));
            messages.push(user(vec![text("Four"), point(), text("per-call")]));
            let request = sent(nova(auto()), messages, system_points(system_count)).await;
            let mut want = marked(&prompts, expected);
            want.push(match caller_point {
                true => json!([{"text": "Four"}, {"cachePoint": {"type": "default"}}, {"text": "per-call"}]),
                false => json!([{"text": "Four"}, {"text": "per-call"}]),
            });
            assert_eq!(user_content(&request), want, "{system_count}");
            assert!(all_cache_points(&request).len() <= 4, "{system_count}");
        }
    }

    #[tokio::test]
    async fn keeps_the_tools_cache_point_and_ttl_on_claude() {
        let (logs, guard) = crate::test_support::record_logs();
        let mut messages = tool_turn();
        messages.push(user(vec![tool_result("id-1", "42")]));
        let config = BedrockModelConfig {
            cache_config: Some(CacheConfig {
                ttl: Some("1h".to_owned()),
                ..auto()
            }),
            ..with_model_id("global.anthropic.claude-sonnet-4-6")
        };
        let request = sent(config, messages, with_tools(system("Be helpful"))).await;
        drop(guard);
        let tools = request["toolConfig"]["tools"].as_array().unwrap();
        assert_eq!(tools[1], json!({"cachePoint": {"type": "default", "ttl": "1h"}}));
        assert_eq!(
            request["system"],
            json!([{"text": "Be helpful"}, {"cachePoint": {"type": "default", "ttl": "1h"}}])
        );
        let last = last_content(&request);
        assert!(is_tool_result(&last[0]), "{last}");
        assert_eq!(last[1], json!({"cachePoint": {"type": "default", "ttl": "1h"}}));
        assert!(!logs.text().contains("ttl is not supported"), "{}", logs.text());
    }
}

mod gpt_cache_points {
    use super::*;
    use crate::models::model_info::PromptCaching;
    use crate::types::{ToolResultBlock, ToolResultContent, ToolUseBlock};

    fn tool_use(id: &str) -> Message {
        assistant(vec![ContentBlock::ToolUse(ToolUseBlock::new(
            "calculator",
            id,
            json!({}),
        ))])
    }

    fn tool_result(id: &str) -> ContentBlock {
        ToolResultBlock::success(id, vec![ToolResultContent::text("42")]).into()
    }

    fn tool_loop() -> Vec<Message> {
        vec![
            Message::user("What is 6 x 7?"),
            tool_use("id-1"),
            user(vec![tool_result("id-1")]),
            tool_use("id-2"),
            user(vec![tool_result("id-2")]),
        ]
    }

    fn gpt(model_id: &str, cache_config: CacheConfig) -> BedrockModelConfig {
        BedrockModelConfig {
            cache_config: Some(cache_config),
            ..with_model_id(model_id)
        }
    }

    /// Every cache point in the request: tools, system, then messages.
    fn all_cache_points(request: &Value) -> Vec<Value> {
        let blocks = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let mut all = blocks(&request["toolConfig"]["tools"]);
        all.extend(blocks(&request["system"]));
        for message in blocks(&request["messages"]) {
            all.extend(blocks(&message["content"]));
        }
        all.into_iter()
            .filter_map(|block| block.get("cachePoint").cloned())
            .collect()
    }

    fn tools_without_point(request: &Value) -> bool {
        let tools = request["toolConfig"]["tools"].as_array().unwrap();
        tools.len() == 1 && tools[0]["toolSpec"]["name"] == json!("calculator")
    }

    fn tool_use_id(message: &Value, key: &str) -> Value {
        message["content"][0][key]["toolUseId"].clone()
    }

    #[tokio::test]
    async fn caches_the_system_prompt_and_the_prompt_that_started_a_tool_loop_but_not_the_tool_definitions() {
        for model_id in [
            "us.openai.gpt-6-luna",
            "us.openai.gpt-5.6-sol",
            "global.openai.gpt-6.2-astra",
        ] {
            let (model, transport) = provider(gpt(model_id, CacheConfig::default()));
            let (logs, guard) = crate::test_support::record_logs();
            run(&model, request(tool_loop(), with_tools(system("Be helpful")))).await;
            drop(guard);
            let request = transport.last();
            assert_eq!(
                model.model_info().capabilities.prompt_caching,
                Some(PromptCaching::CachePoints),
                "{model_id}"
            );
            assert_eq!(
                request["system"],
                json!([{"text": "Be helpful"}, {"cachePoint": {"type": "default"}}]),
                "{model_id}"
            );
            assert!(tools_without_point(&request), "{request}");
            let messages = request["messages"].as_array().unwrap();
            assert_eq!(
                messages[0],
                json!({"role": "user", "content": [{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}]}),
                "{model_id}"
            );
            assert_eq!(messages.len(), 5, "{model_id}");
            for (message, (key, id)) in messages[1..].iter().zip([
                ("toolUse", "id-1"),
                ("toolResult", "id-1"),
                ("toolUse", "id-2"),
                ("toolResult", "id-2"),
            ]) {
                assert_eq!(message["content"].as_array().unwrap().len(), 1, "{message}");
                assert_eq!(tool_use_id(message, key), json!(id), "{message}");
            }
            assert!(
                !logs.text().contains("does not support automatic caching"),
                "{}",
                logs.text()
            );
        }
    }

    #[tokio::test]
    async fn keeps_per_call_text_after_a_tool_result_out_of_the_cached_prefix() {
        let mut messages: Vec<Message> = tool_loop().into_iter().take(2).collect();
        messages.push(user(vec![tool_result("id-1"), text("<reminder>turn 2</reminder>")]));
        let options = Options {
            dynamic_trailing_blocks: Some(1),
            ..system("Be helpful")
        };
        let request = sent(gpt("us.openai.gpt-6-luna", CacheConfig::default()), messages, options).await;
        assert_eq!(
            request["messages"][0]["content"],
            json!([{"text": "What is 6 x 7?"}, {"cachePoint": {"type": "default"}}])
        );
        let last = request["messages"].as_array().unwrap().last().unwrap()["content"].clone();
        assert_eq!(last.as_array().unwrap().len(), 2, "{last}");
        assert_eq!(last[0]["toolResult"]["toolUseId"], json!("id-1"));
        assert_eq!(last[1], json!({"text": "<reminder>turn 2</reminder>"}));
    }

    #[tokio::test]
    async fn drops_every_configured_ttl_and_warns() {
        let model_id = "us.openai.gpt-6-luna";
        let warning =
            format!("model_id=<{model_id}> | ttl is not supported by this model, using the default cache duration");
        crate::logging::forget_warning(&warning);
        let (logs, guard) = crate::test_support::record_logs();
        let config = gpt(
            model_id,
            CacheConfig {
                ttl: Some("1h".to_owned()),
                messages_ttl: ttl("1h"),
                system_prompt_ttl: ttl("1h"),
                ..CacheConfig::default()
            },
        );
        let request = sent(config, tool_loop(), with_tools(system("Be helpful"))).await;
        drop(guard);
        assert_eq!(
            all_cache_points(&request),
            [json!({"type": "default"}), json!({"type": "default"})]
        );
        assert!(logs.text().contains(&warning), "{}", logs.text());
    }

    #[tokio::test]
    async fn warns_that_an_explicit_tools_ttl_has_no_effect() {
        let model_id = "us.openai.gpt-6-luna";
        let warning = format!(
            "model_id=<{model_id}>, tools_ttl=<1h> | this model accepts no tool-level cache point, tool definitions are cached only as part of the system prompt prefix"
        );
        crate::logging::forget_warning(&warning);
        let (logs, guard) = crate::test_support::record_logs();
        let config = gpt(
            model_id,
            CacheConfig {
                tools_ttl: ttl("1h"),
                ..CacheConfig::default()
            },
        );
        let request = sent(config, tool_loop(), tools_only()).await;
        drop(guard);
        assert!(tools_without_point(&request), "{request}");
        assert!(logs.text().contains(&warning), "{}", logs.text());
    }

    #[tokio::test]
    async fn sends_no_cache_point_for_a_model_converse_does_not_take_them_for() {
        for model_id in [
            "openai.gpt-5.4",
            "us.openai.gpt-5.5",
            "openai.gpt-oss-120b-1:0",
            "us.xai.grok-4.7",
            "openai.gpt-5.6-cyber",
        ] {
            let request = sent(
                gpt(model_id, CacheConfig::default()),
                tool_loop(),
                with_tools(system("Be helpful")),
            )
            .await;
            assert_eq!(all_cache_points(&request), Vec::<Value>::new(), "{model_id}");
        }
    }
}

mod cache_point_fallback {
    //! Each test needs a model id no other test uses: refusals persist for the life of the process.

    use std::sync::Arc;

    use super::*;
    use crate::models::bedrock::format::FormatOptions;
    use crate::models::model_info::{ModelCapabilities, ModelInfo, PromptCaching};
    use crate::models::streaming::ModelStreamEvent;

    const UNSUPPORTED_MODEL: &str = "You invoked an unsupported model or your request did not allow prompt caching. See the documentation for more information.";

    fn unsupported_model() -> BedrockError {
        service_error("AccessDeniedException", UNSUPPORTED_MODEL)
    }

    fn throttle() -> BedrockError {
        service_error("ThrottlingException", "Too many requests")
    }

    fn options() -> Options {
        with_tools(system("Be helpful"))
    }

    fn gpt(model_id: &str) -> BedrockModelConfig {
        cached_with(model_id, CacheConfig::default())
    }

    fn cached_with(model_id: &str, cache_config: CacheConfig) -> BedrockModelConfig {
        BedrockModelConfig {
            cache_config: Some(cache_config),
            ..with_model_id(model_id)
        }
    }

    fn streaming(config: BedrockModelConfig, stream: bool) -> BedrockModelConfig {
        BedrockModelConfig {
            stream: Some(stream),
            ..config
        }
    }

    fn command(stream: bool) -> Command {
        if stream {
            Command::ConverseStream
        } else {
            Command::Converse
        }
    }

    fn on(transport: &Arc<MockTransport>, config: BedrockModelConfig) -> BedrockModel {
        BedrockModel::with_transport(config, transport.clone())
    }

    fn in_region(region: &str) -> Arc<MockTransport> {
        Arc::new(MockTransport {
            region: Some(region.to_owned()),
            ..MockTransport::default()
        })
    }

    fn cache_point_count(request: &Value) -> usize {
        let blocks = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let mut all = blocks(&request["toolConfig"]["tools"]);
        all.extend(blocks(&request["system"]));
        for message in blocks(&request["messages"]) {
            all.extend(blocks(&message["content"]));
        }
        all.iter().filter(|block| block.get("cachePoint").is_some()).count()
    }

    fn counts(requests: &[Value]) -> Vec<usize> {
        requests.iter().map(cache_point_count).collect()
    }

    fn fallback_warning(model_id: &str, region: &str) -> String {
        format!(
            "model_id=<{model_id}>, region=<{region}> | converse rejected cache points for this model, sending none"
        )
    }

    fn fallback_warnings(logs: &str, model_id: &str) -> Vec<String> {
        let prefix = format!("model_id=<{model_id}>, region=");
        logs.lines()
            .filter_map(|line| line.find(&prefix).map(|start| line[start..].to_owned()))
            .collect()
    }

    /// The request with its cache points stripped, for `Be helpful` and `Hello`.
    fn without_cache_points(request: &Value) -> Value {
        let mut stripped = request.clone();
        stripped["system"] = json!([{"text": "Be helpful"}]);
        stripped["messages"] = json!([{"role": "user", "content": [{"text": "Hello"}]}]);
        stripped
    }

    /// The request the provider formats for its next call, after resolving the region as a send does.
    async fn formatted(model: &BedrockModel, messages: &[Message], options: Options) -> Value {
        let mut call = model.call();
        call.resolve_cache_points_region().await;
        let model_request = request(messages.to_vec(), options);
        let format_options = FormatOptions::from_request(&model_request);
        JsonValue::Object(call.formatter().format_request(messages, &format_options).unwrap())
    }

    #[tokio::test]
    async fn resends_without_cache_points_after_a_prompt_caching_refusal_and_keeps_them_off_for_name_stream() {
        let marked = BedrockModelConfig {
            model_info: Some(ModelInfo {
                capabilities: ModelCapabilities {
                    prompt_caching: Some(PromptCaching::CachePoints),
                    ..ModelCapabilities::default()
                },
                ..ModelInfo::default()
            }),
            ..with_model_id("us.openai.gpt-5.2")
        };
        let cases = [
            ("a GPT-5.6+ id", with_model_id("us.openai.gpt-6-sol"), true),
            ("a GPT-5.6+ id", with_model_id("eu.openai.gpt-6-sol"), false),
            ("a GPT id marked as taking cache points", marked, true),
        ];
        for (name, config, stream) in cases {
            let model_id = config.model_id.clone().unwrap();
            let transport = Arc::new(MockTransport::default());
            transport.reject(unsupported_model());
            let (logs, guard) = crate::test_support::record_logs();
            let cached = streaming(
                BedrockModelConfig {
                    cache_config: Some(CacheConfig::default()),
                    ..config.clone()
                },
                stream,
            );
            let events = collect(&on(&transport, cached.clone()), request(hello(), options()))
                .await
                .unwrap();
            assert!(
                events
                    .iter()
                    .any(|event| matches!(event, ModelStreamEvent::MessageStop(_))),
                "{name}"
            );
            let sent = transport.requests(command(stream));
            assert_eq!(cache_point_count(&sent[0]), 2, "{name}");
            assert_eq!(sent[1], without_cache_points(&sent[0]), "{name}");

            let caller_placed = vec![user(vec![text("Hello"), point()])];
            let system_prompt = system_blocks(vec![
                SystemContentBlock::text("Be helpful"),
                SystemContentBlock::CachePoint(CachePointBlock::new()),
            ]);
            run(&on(&transport, cached), request(hello(), options())).await;
            run(
                &on(&transport, streaming(config, stream)),
                request(caller_placed, system_prompt),
            )
            .await;
            drop(guard);

            let sent = transport.requests(command(stream));
            assert_eq!(transport.call_count(), 4, "{name}");
            assert_eq!(counts(&sent[2..]), [0, 0], "{name}");
            assert_eq!(
                fallback_warnings(&logs.text(), &model_id),
                [fallback_warning(&model_id, "us-east-1")],
                "{name}"
            );
        }
    }

    #[tokio::test]
    async fn reports_implicit_caching_for_a_gpt_5_6_id_once_its_cache_points_are_refused() {
        let (model, transport) = provider(gpt("apac.openai.gpt-6-sol"));
        transport.reject(unsupported_model());
        run(&model, request(hello(), options())).await;
        assert_eq!(
            model.model_info().capabilities.prompt_caching,
            Some(PromptCaching::Auto)
        );
    }

    #[tokio::test]
    async fn rethrows_name_without_resending_or_turning_cache_points_off_stream() {
        let unsupported_field = "This model doesn't support the cachePoint field. Remove cachePoint and try again.";
        let unsupported_assistant_field =
            "This model doesn't support the cachePoint field for assistant messages. Remove cachePoint and try again.";
        let cases = [
            (unsupported_field, "us.openai.gpt-6.1-sol", true),
            (unsupported_field, "eu.openai.gpt-6.1-sol", false),
            (unsupported_assistant_field, "us.openai.gpt-6.2-astra", true),
            (unsupported_assistant_field, "eu.openai.gpt-6.2-astra", false),
        ];
        for (message, model_id, stream) in cases {
            let transport = Arc::new(MockTransport::default());
            transport.reject(validation(message));
            let (logs, guard) = crate::test_support::record_logs();
            let config = streaming(gpt(model_id), stream);
            let error = run_error(&on(&transport, config.clone()), request(hello(), options())).await;
            assert!(error.to_string().contains(message), "{error}");
            assert_eq!(transport.call_count(), 1, "{model_id}");

            run(&on(&transport, config), request(hello(), options())).await;
            drop(guard);

            assert_eq!(counts(&transport.requests(command(stream))), [2, 2], "{model_id}");
            assert_eq!(fallback_warnings(&logs.text(), model_id), Vec::<String>::new());
        }
    }

    #[tokio::test]
    async fn rethrows_a_prompt_caching_refusal_without_resending_or_turning_cache_points_off() {
        let anthropic = || CacheConfig {
            strategy: Some(CacheStrategy::Anthropic),
            ..CacheConfig::default()
        };
        let cases = [
            cached_with("us.anthropic.claude-sonnet-4-6", CacheConfig::default()),
            cached_with("us.meta.llama3-3-70b-instruct-v1:0", anthropic()),
            cached_with("mistral.mistral-large-2407-v1:0", anthropic()),
            cached_with("openai.gpt-oss-120b-1:0", anthropic()),
        ];
        for config in cases {
            let model_id = config.model_id.clone().unwrap();
            let transport = Arc::new(MockTransport::default());
            transport.reject(unsupported_model());
            let (logs, guard) = crate::test_support::record_logs();
            let error = run_error(&on(&transport, config.clone()), request(hello(), options())).await;
            assert!(error.to_string().contains(UNSUPPORTED_MODEL), "{error}");
            assert_eq!(transport.call_count(), 1, "{model_id}");

            run(&on(&transport, config), request(hello(), options())).await;
            drop(guard);

            let sent = counts(&transport.requests(Command::ConverseStream));
            assert!(sent[0] > 0, "{model_id}");
            assert_eq!(sent[1], sent[0], "{model_id}");
            assert_eq!(fallback_warnings(&logs.text(), &model_id), Vec::<String>::new());
        }
    }

    #[tokio::test]
    async fn keeps_cache_points_off_only_in_the_region_that_refused_them() {
        let model_id = "us.openai.gpt-5.6-luna";
        let west = in_region("us-west-2");
        west.reject(unsupported_model());
        let east = in_region("us-east-1");
        let west_again = in_region("us-west-2");
        let (logs, guard) = crate::test_support::record_logs();
        for transport in [&west, &east, &west_again] {
            run(&on(transport, gpt(model_id)), request(hello(), options())).await;
        }
        drop(guard);

        let sent: Vec<Value> = [&west, &east, &west_again]
            .iter()
            .flat_map(|transport| transport.requests(Command::ConverseStream))
            .collect();
        assert_eq!(sent.len(), 4);
        assert_eq!(counts(&sent), [2, 0, 2, 0]);
        assert_eq!(
            fallback_warnings(&logs.text(), model_id),
            [fallback_warning(model_id, "us-west-2")]
        );
    }

    #[tokio::test]
    async fn formats_the_first_request_of_a_new_instance_in_a_refusing_region_without_cache_points() {
        let model_id = "apac.openai.gpt-6.2-sol";
        let transport = Arc::new(MockTransport::default());
        transport.reject(unsupported_model());
        run(&on(&transport, gpt(model_id)), request(hello(), options())).await;
        let model = on(&transport, gpt(model_id));

        run(&model, request(hello(), options())).await;
        let placed = formatted(&on(&transport, gpt(model_id)), &hello(), options()).await;

        assert_eq!(transport.call_count(), 3);
        assert_eq!(cache_point_count(&placed), 0, "{placed}");
        assert_eq!(cache_point_count(&transport.requests(Command::ConverseStream)[2]), 0);
        assert_eq!(
            model.model_info().capabilities.prompt_caching,
            Some(PromptCaching::Auto)
        );
    }

    #[tokio::test]
    async fn strips_a_tools_cache_point_and_keeps_the_rest_of_the_tool_config() {
        let model_id = "global.openai.gpt-5.6-terra";
        let transport = Arc::new(MockTransport::default());
        transport.reject(unsupported_model());
        let mut tool_specs = calculator();
        tool_specs.push(ToolSpec::new("clock", "Tell the time").with_input_schema(json!({"type": "object"})));
        let tool_options = Options {
            tool_specs,
            tool_choice: Some(ToolChoice::Any),
            ..system("Be helpful")
        };
        run(&on(&transport, gpt(model_id)), request(hello(), tool_options.clone())).await;
        // In a refusing region the GPT placement rules no longer apply, so an explicit strategy places a tools point.
        let anthropic = CacheConfig {
            strategy: Some(CacheStrategy::Anthropic),
            ..CacheConfig::default()
        };
        let config = cached_with(model_id, anthropic);

        run(&on(&transport, config.clone()), request(hello(), tool_options.clone())).await;
        let placed = formatted(&on(&transport, config), &hello(), tool_options).await;

        assert_eq!(transport.call_count(), 3);
        let names = |config: &Value| -> Vec<Value> {
            config["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool.get("toolSpec").map_or(tool.clone(), |spec| spec["name"].clone()))
                .collect()
        };
        assert_eq!(
            names(&placed["toolConfig"]),
            [
                json!("calculator"),
                json!("clock"),
                json!({"cachePoint": {"type": "default"}})
            ]
        );
        assert_eq!(placed["toolConfig"]["toolChoice"], json!({"any": {}}));
        let sent = &transport.requests(Command::ConverseStream)[2];
        assert_eq!(cache_point_count(sent), 0, "{sent}");
        assert_eq!(names(&sent["toolConfig"]), [json!("calculator"), json!("clock")]);
        let mut expected = placed["toolConfig"].clone();
        expected["tools"].as_array_mut().unwrap().pop();
        assert_eq!(sent["toolConfig"], expected);
    }

    #[tokio::test]
    async fn keeps_cache_points_on_when_the_resend_is_rejected() {
        let model_id = "us.openai.gpt-5.6-terra";
        let (model, transport) = provider(gpt(model_id));
        transport.reject(unsupported_model());
        transport.reject(throttle());
        let (logs, guard) = crate::test_support::record_logs();

        let error = run_error(&model, request(hello(), options())).await;
        run(&model, request(hello(), options())).await;
        drop(guard);

        assert!(error.to_string().contains("Too many requests"), "{error}");
        assert_eq!(counts(&transport.requests(Command::ConverseStream)), [2, 0, 2]);
        assert_eq!(fallback_warnings(&logs.text(), model_id), Vec::<String>::new());
    }

    #[tokio::test]
    async fn rethrows_name_without_resending_or_turning_cache_points_off() {
        let cases = [
            ("a different validation error", validation("Malformed input request")),
            ("a throttle", throttle()),
            (
                "the prompt caching message under another error name",
                plain_error(UNSUPPORTED_MODEL),
            ),
        ];
        for (name, error) in cases {
            let message = error.message.clone();
            let (model, transport) = provider(gpt("us.openai.gpt-6-astra"));
            transport.reject(error);

            let error = run_error(&model, request(hello(), options())).await;
            assert!(error.to_string().contains(&message), "{name}: {error}");
            assert_eq!(transport.call_count(), 1, "{name}");

            run(&model, request(hello(), options())).await;
            assert_eq!(counts(&transport.requests(Command::ConverseStream)), [2, 2], "{name}");
        }
    }

    #[tokio::test]
    async fn rethrows_a_cache_point_rejection_for_a_request_without_cache_points() {
        let model_id = "eu.openai.gpt-6-astra";
        let transport = Arc::new(MockTransport::default());
        transport.reject(unsupported_model());

        let error = run_error(&on(&transport, with_model_id(model_id)), request(hello(), options())).await;
        assert!(error.to_string().contains(UNSUPPORTED_MODEL), "{error}");
        assert_eq!(transport.call_count(), 1);

        run(&on(&transport, gpt(model_id)), request(hello(), options())).await;
        assert_eq!(counts(&transport.requests(Command::ConverseStream)), [0, 2]);
    }

    #[tokio::test]
    async fn keeps_the_structured_output_mechanism_when_cache_points_are_rejected() {
        let schema = json!({
            "type": "object",
            "properties": {"answer": {"type": "string"}},
            "required": ["answer"]
        });
        let structured_output_options = Options {
            tool_specs: vec![ToolSpec::new("strands_structured_output", "Output").with_input_schema(schema.clone())],
            tool_choice: Some(ToolChoice::tool("strands_structured_output")),
            structured_output_schema: Some(schema),
            ..system("Be helpful")
        };
        let (model, transport) = provider(gpt("us.openai.gpt-6.2-sol"));
        transport.reject(unsupported_model());

        run(&model, request(hello(), structured_output_options.clone())).await;
        run(&model, request(hello(), structured_output_options)).await;

        let sent = transport.requests(Command::ConverseStream);
        assert_eq!(transport.call_count(), 3);
        let stripped = without_cache_points(&sent[0]);
        assert_eq!(sent[1..], [stripped.clone(), stripped]);
    }
}
