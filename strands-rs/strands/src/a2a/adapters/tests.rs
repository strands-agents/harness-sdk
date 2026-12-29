use serde_json::json;

use super::*;
use crate::types::media::base64_bytes;
use crate::types::{AudioFormat, DocumentFormat, ImageFormat, ReasoningBlock, TextBlock, ToolUseBlock, VideoFormat};

fn parts(value: JsonValue) -> Vec<Part> {
    serde_json::from_value(value).unwrap()
}

fn to_json(parts: &[Part]) -> JsonValue {
    serde_json::to_value(parts).unwrap()
}

fn fake_data() -> String {
    base64_bytes::encode(b"fake-data")
}

/// The block's variant and format wire name.
fn kind_and_format(block: &ContentBlock) -> (&'static str, String) {
    match block {
        ContentBlock::Image(block) => ("image", wire_name(block.format)),
        ContentBlock::Video(block) => ("video", wire_name(block.format)),
        ContentBlock::Audio(block) => ("audio", wire_name(block.format)),
        ContentBlock::Document(block) => ("document", wire_name(block.format)),
        ContentBlock::Text(_) => ("text", String::new()),
        _ => ("other", String::new()),
    }
}

#[test]
fn converts_text_parts_to_text_blocks() {
    let blocks = parts_to_content_blocks(&parts(json!([{"text": "Hello"}, {"text": "World"}])));
    assert_eq!(blocks, vec![ContentBlock::text("Hello"), ContentBlock::text("World")]);
}

#[test]
fn converts_file_with_bytes_and_mime_to_correct_block_with_format() {
    let cases = [
        ("image/png", "image", "png"),
        ("image/jpeg", "image", "jpeg"),
        ("video/mp4", "video", "mp4"),
        ("audio/mpeg", "audio", "mp3"),
        ("audio/wav", "audio", "wav"),
        ("audio/x-wav", "audio", "wav"),
        ("audio/wave", "audio", "wav"),
        ("application/pdf", "document", "pdf"),
        ("application/vnd.ms-excel", "document", "xls"),
    ];
    for (mime_type, kind, format) in cases {
        let blocks = parts_to_content_blocks(&parts(
            json!([{"raw": fake_data(), "mediaType": mime_type, "filename": "test"}]),
        ));
        assert_eq!(blocks.len(), 1, "{mime_type}");
        assert_eq!(kind_and_format(&blocks[0]), (kind, format.to_owned()), "{mime_type}");
    }
}

#[test]
fn skips_a_document_whose_format_strands_cannot_hold() {
    // TS keeps `application/octet-stream` as a document of format `octet-stream`; the Rust
    // document format enum has no such value (DIVERGENCES.md).
    let blocks = parts_to_content_blocks(&parts(
        json!([{"raw": fake_data(), "mediaType": "application/octet-stream"}]),
    ));
    assert_eq!(blocks, Vec::new());
}

#[test]
fn ignores_mime_parameters() {
    let cases = [
        ("text/plain; charset=utf-8", "document", "txt"),
        ("application/pdf; name=x", "document", "pdf"),
        ("audio/mpeg; charset=binary", "audio", "mp3"),
    ];
    for (mime_type, kind, format) in cases {
        let blocks = parts_to_content_blocks(&parts(json!([{"raw": fake_data(), "mediaType": mime_type}])));
        assert_eq!(kind_and_format(&blocks[0]), (kind, format.to_owned()), "{mime_type}");
    }
}

#[test]
fn treats_unsupported_audio_mime_types_as_documents() {
    // TS reads `audio/aiff` as a document of format `aiff`; the Rust document format enum has
    // no such value, so the part is skipped (DIVERGENCES.md). Either way it is not audio.
    let blocks = parts_to_content_blocks(&parts(
        json!([{"raw": base64_bytes::encode(b"audio"), "mediaType": "audio/aiff"}]),
    ));
    assert_eq!(blocks, Vec::new());
}

#[test]
fn round_trips_audio_x_m4a_as_audio_block_with_audio_mp4() {
    let data = base64_bytes::encode(b"audio");
    let blocks = parts_to_content_blocks(&parts(json!([{"raw": data, "mediaType": "audio/x-m4a"}])));
    assert_eq!(kind_and_format(&blocks[0]), ("audio", "m4a".to_owned()));
    assert_eq!(
        to_json(&content_blocks_to_parts(&blocks)),
        json!([{"raw": data, "mediaType": "audio/mp4"}])
    );
}

#[test]
fn canonicalizes_to_audio_wav_on_round_trip() {
    let data = base64_bytes::encode(b"audio");
    for mime_type in ["audio/x-wav", "audio/wave"] {
        let blocks = parts_to_content_blocks(&parts(json!([{"raw": data, "mediaType": mime_type}])));
        assert_eq!(
            to_json(&content_blocks_to_parts(&blocks)),
            json!([{"raw": data, "mediaType": "audio/wav"}]),
            "{mime_type}"
        );
    }
}

#[test]
fn converts_file_with_uri_to_text_block() {
    let cases = [
        (
            json!({"url": "https://example.com/file.txt", "filename": "readme.txt"}),
            "[File: readme.txt (https://example.com/file.txt)]",
        ),
        (
            json!({"url": "https://example.com/file.txt"}),
            "[File: file (https://example.com/file.txt)]",
        ),
    ];
    for (file, expected) in cases {
        let blocks = parts_to_content_blocks(&parts(json!([file])));
        assert_eq!(blocks, vec![ContentBlock::text(expected)]);
    }
}

#[test]
fn converts_data_parts_to_text_block_with_json() {
    let blocks = parts_to_content_blocks(&parts(json!([{"data": {"key": "value", "count": 42}}])));
    assert_eq!(blocks.len(), 1);
    let text = blocks[0].as_text().unwrap();
    assert!(text.contains("[Structured Data]"), "{text}");
    assert!(text.contains("\"key\": \"value\""), "{text}");
}

#[test]
fn handles_mixed_part_types() {
    let blocks = parts_to_content_blocks(&parts(json!([
        {"text": "Hello"},
        {"url": "file://test.txt"},
        {"data": {"foo": "bar"}}
    ])));
    assert_eq!(blocks.len(), 3);
    assert!(blocks.iter().all(|block| matches!(block, ContentBlock::Text(_))));
}

#[test]
fn returns_empty_array_for_empty_input() {
    assert_eq!(parts_to_content_blocks(&[]), Vec::new());
}

#[test]
fn converts_text_blocks_to_text_parts() {
    let blocks = [ContentBlock::text("Hello"), ContentBlock::text("World")];
    assert_eq!(
        to_json(&content_blocks_to_parts(&blocks)),
        json!([{"text": "Hello"}, {"text": "World"}])
    );
}

#[test]
fn converts_an_offloaded_block_to_the_text_the_model_receives() {
    let block: ContentBlock = serde_json::from_value(json!({
        "text": "[Dropped] [ref: tu-1]",
        "offloaded": {"method": "drop", "ref": "tu-1"}
    }))
    .unwrap();
    assert_eq!(
        to_json(&content_blocks_to_parts(&[block])),
        json!([{"text": "[Dropped] [ref: tu-1]"}])
    );
}

#[test]
fn converts_media_blocks_to_file_parts() {
    let cases = [
        (
            ContentBlock::Image(ImageBlock::new(
                ImageFormat::Png,
                ImageSource::Bytes(vec![137, 80, 78, 71]),
            )),
            json!({"raw": base64_bytes::encode(&[137, 80, 78, 71]), "mediaType": "image/png"}),
        ),
        (
            ContentBlock::Image(ImageBlock::new(
                ImageFormat::Jpeg,
                ImageSource::Url("https://example.com/img.jpg".into()),
            )),
            json!({"url": "https://example.com/img.jpg", "mediaType": "image/jpeg"}),
        ),
        (
            ContentBlock::Video(VideoBlock::new(VideoFormat::Mp4, VideoSource::Bytes(vec![0, 0, 0]))),
            json!({"raw": base64_bytes::encode(&[0, 0, 0]), "mediaType": "video/mp4"}),
        ),
        (
            ContentBlock::Audio(AudioBlock::new(AudioFormat::Mp3, AudioSource::Bytes(vec![0, 0, 0]))),
            json!({"raw": base64_bytes::encode(&[0, 0, 0]), "mediaType": "audio/mpeg"}),
        ),
        (
            ContentBlock::Document(DocumentBlock::new(
                "doc.pdf",
                DocumentFormat::Pdf,
                DocumentSource::Bytes(vec![37, 80]),
            )),
            json!({"raw": base64_bytes::encode(&[37, 80]), "filename": "doc.pdf", "mediaType": "application/pdf"}),
        ),
        (
            ContentBlock::Document(DocumentBlock::new(
                "readme",
                DocumentFormat::Txt,
                DocumentSource::Text("Hello doc".into()),
            )),
            json!({"text": "Hello doc"}),
        ),
    ];
    for (block, expected) in cases {
        assert_eq!(to_json(&content_blocks_to_parts(&[block])), json!([expected]));
    }
}

#[test]
fn handles_mixed_text_and_media_blocks() {
    let blocks = [
        ContentBlock::text("Caption"),
        ContentBlock::Image(ImageBlock::new(ImageFormat::Png, ImageSource::Bytes(vec![1, 2]))),
        ContentBlock::text("End"),
    ];
    assert_eq!(
        to_json(&content_blocks_to_parts(&blocks)),
        json!([
            {"text": "Caption"},
            {"raw": base64_bytes::encode(&[1, 2]), "mediaType": "image/png"},
            {"text": "End"}
        ])
    );
}

#[test]
fn skips_unsupported_block_types() {
    let blocks = [
        ContentBlock::Text(TextBlock::new("Hello")),
        ContentBlock::ToolUse(ToolUseBlock::new("test", "id-1", json!({}))),
        ContentBlock::Reasoning(ReasoningBlock::new().with_text("thinking")),
    ];
    assert_eq!(to_json(&content_blocks_to_parts(&blocks)), json!([{"text": "Hello"}]));
}

#[test]
fn returns_empty_array_for_no_convertible_blocks() {
    assert_eq!(content_blocks_to_parts(&[]), Vec::new());
    let blocks = [ContentBlock::ToolUse(ToolUseBlock::new("test", "id-1", json!({})))];
    assert_eq!(content_blocks_to_parts(&blocks), Vec::new());
}
