//! Conversion between Strands content blocks and A2A parts: text, audio, images, videos, documents
//! and structured data.

use serde::de::DeserializeOwned;

use super::types::{FileContent, FileWithBytes, FileWithUri, Part};
use crate::mime::{to_audio_media_format, to_audio_mime_type, to_media_format, to_mime_type, wire_name};
use crate::types::media::base64_bytes;
use crate::types::{
    AudioBlock, AudioSource, ContentBlock, DocumentBlock, DocumentSource, ImageBlock, ImageSource, JsonValue,
    VideoBlock, VideoSource,
};

/// Converts A2A parts to content blocks (`partsToContentBlocks`).
///
/// Text parts become text blocks, files with bytes become audio, image, video or document blocks
/// by MIME type, files by URI and data parts become descriptive text. A part that cannot be
/// converted is skipped with a warning.
#[must_use]
pub fn parts_to_content_blocks(parts: &[Part]) -> Vec<ContentBlock> {
    parts
        .iter()
        .filter_map(|part| {
            let block = match part {
                Part::Text { text, .. } => Some(ContentBlock::text(text.clone())),
                Part::File { file, .. } => convert_file_part(file),
                Part::Data { data, .. } => serde_json::to_string_pretty(data)
                    .ok()
                    .map(|json| ContentBlock::text(format!("[Structured Data]\n{json}"))),
            };
            if block.is_none() {
                tracing::warn!(
                    "part_kind=<{}> | failed to convert A2A part to content block",
                    part.kind()
                );
            }
            block
        })
        .collect()
}

/// Converts content blocks to A2A parts (`contentBlocksToParts`).
///
/// Text and media blocks convert; media with bytes become base64 file parts, image URLs become
/// URI file parts and text documents become text parts. Other blocks are skipped.
#[must_use]
pub fn content_blocks_to_parts(blocks: &[ContentBlock]) -> Vec<Part> {
    blocks
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(Part::text(text.text.clone())),
            ContentBlock::Image(image) => image_block_to_file_part(image),
            ContentBlock::Video(video) => video_block_to_file_part(video),
            ContentBlock::Audio(audio) => audio_block_to_file_part(audio),
            ContentBlock::Document(document) => document_block_to_file_part(document),
            _ => None,
        })
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FileType {
    Audio,
    Image,
    Video,
    Document,
    Unknown,
}

fn convert_file_part(file: &FileContent) -> Option<ContentBlock> {
    let file = match file {
        FileContent::Uri(file) => {
            let name = file.name.as_deref().unwrap_or("file");
            return Some(ContentBlock::text(format!("[File: {name} ({})]", file.uri)));
        }
        FileContent::Bytes(file) => file,
    };
    let bytes = base64_bytes::decode(&file.bytes).ok()?;
    let mime_type = file.mime_type.as_deref();
    let file_type = file_type(mime_type);
    let format = format(mime_type, file_type);
    let block = match file_type {
        FileType::Image => ContentBlock::Image(ImageBlock::new(parse_format(&format)?, ImageSource::Bytes(bytes))),
        FileType::Video => ContentBlock::Video(VideoBlock::new(parse_format(&format)?, VideoSource::Bytes(bytes))),
        FileType::Audio => ContentBlock::Audio(AudioBlock::new(parse_format(&format)?, AudioSource::Bytes(bytes))),
        FileType::Document | FileType::Unknown => ContentBlock::Document(DocumentBlock::new(
            file.name.as_deref().unwrap_or("document"),
            parse_format(&format)?,
            DocumentSource::Bytes(bytes),
        )),
    };
    Some(block)
}

/// A format enum from its wire name; formats the enums cannot hold fail the conversion.
fn parse_format<T: DeserializeOwned>(format: &str) -> Option<T> {
    serde_json::from_value(JsonValue::from(format)).ok()
}

fn file_type(mime_type: Option<&str>) -> FileType {
    let Some(mime_type) = mime_type else {
        return FileType::Unknown;
    };
    let lower = normalize_mime_type(mime_type);
    if lower.starts_with("audio/") {
        // An audio block holds only known formats; other audio falls back to a document.
        if to_audio_media_format(&lower).is_some() {
            return FileType::Audio;
        }
        tracing::warn!("mime_type=<{mime_type}> | unsupported audio MIME type, treating as document");
        return FileType::Unknown;
    }
    if lower.starts_with("image/") {
        FileType::Image
    } else if lower.starts_with("video/") {
        FileType::Video
    } else if lower.starts_with("text/") || lower.starts_with("application/") {
        FileType::Document
    } else {
        FileType::Unknown
    }
}

fn format(mime_type: Option<&str>, file_type: FileType) -> String {
    let Some(mime_type) = mime_type else {
        let format = match file_type {
            FileType::Image => "png",
            FileType::Video => "mp4",
            _ => "txt",
        };
        return format.to_owned();
    };
    let lower = normalize_mime_type(mime_type);
    let known = if file_type == FileType::Audio {
        to_audio_media_format(&lower)
    } else {
        to_media_format(&lower)
    };
    if let Some(known) = known {
        return known.to_owned();
    }
    match lower.rsplit_once('/') {
        Some((_, subtype)) => subtype.to_owned(),
        None => "txt".to_owned(),
    }
}

/// Strips MIME parameters (`; charset=utf-8`) and lowercases the type.
fn normalize_mime_type(mime_type: &str) -> String {
    mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn bytes_part(bytes: &[u8], mime_type: &str) -> Part {
    Part::file(FileWithBytes::new(base64_bytes::encode(bytes)).with_mime_type(mime_type))
}

fn image_block_to_file_part(block: &ImageBlock) -> Option<Part> {
    let mime_type = to_mime_type(&wire_name(block.format))?;
    match &block.source {
        ImageSource::Bytes(bytes) => Some(bytes_part(bytes, mime_type)),
        ImageSource::Url(url) => Some(Part::file(FileWithUri::new(url).with_mime_type(mime_type))),
        _ => None,
    }
}

fn video_block_to_file_part(block: &VideoBlock) -> Option<Part> {
    let mime_type = to_mime_type(&wire_name(block.format))?;
    match &block.source {
        VideoSource::Bytes(bytes) => Some(bytes_part(bytes, mime_type)),
        _ => None,
    }
}

fn audio_block_to_file_part(block: &AudioBlock) -> Option<Part> {
    let AudioSource::Bytes(bytes) = &block.source else {
        tracing::warn!("source_type=<audioSourceS3Location> | unsupported audio source, skipping A2A conversion");
        return None;
    };
    Some(bytes_part(bytes, to_audio_mime_type(&wire_name(block.format))?))
}

fn document_block_to_file_part(block: &DocumentBlock) -> Option<Part> {
    let mime_type = to_mime_type(&wire_name(block.format))?;
    match &block.source {
        DocumentSource::Bytes(bytes) => Some(Part::file(
            FileWithBytes::new(base64_bytes::encode(bytes))
                .with_mime_type(mime_type)
                .with_name(&block.name),
        )),
        DocumentSource::Text(text) => Some(Part::text(text.clone())),
        _ => None,
    }
}

/// Ports `strands-ts/src/a2a/__tests__/adapters.test.ts`.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::types::{
        AudioFormat, DocumentFormat, ImageFormat, ReasoningBlock, TextBlock, ToolUseBlock, VideoFormat,
    };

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
        let blocks = parts_to_content_blocks(&parts(
            json!([{"kind": "text", "text": "Hello"}, {"kind": "text", "text": "World"}]),
        ));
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
                json!([{"kind": "file", "file": {"bytes": fake_data(), "mimeType": mime_type, "name": "test"}}]),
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
            json!([{"kind": "file", "file": {"bytes": fake_data(), "mimeType": "application/octet-stream"}}]),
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
            let blocks = parts_to_content_blocks(&parts(
                json!([{"kind": "file", "file": {"bytes": fake_data(), "mimeType": mime_type}}]),
            ));
            assert_eq!(kind_and_format(&blocks[0]), (kind, format.to_owned()), "{mime_type}");
        }
    }

    #[test]
    fn treats_unsupported_audio_mime_types_as_documents() {
        // TS reads `audio/aiff` as a document of format `aiff`; the Rust document format enum has
        // no such value, so the part is skipped (DIVERGENCES.md). Either way it is not audio.
        let blocks = parts_to_content_blocks(&parts(
            json!([{"kind": "file", "file": {"bytes": base64_bytes::encode(b"audio"), "mimeType": "audio/aiff"}}]),
        ));
        assert_eq!(blocks, Vec::new());
    }

    #[test]
    fn round_trips_audio_x_m4a_as_audio_block_with_audio_mp4() {
        let data = base64_bytes::encode(b"audio");
        let blocks = parts_to_content_blocks(&parts(
            json!([{"kind": "file", "file": {"bytes": data, "mimeType": "audio/x-m4a"}}]),
        ));
        assert_eq!(kind_and_format(&blocks[0]), ("audio", "m4a".to_owned()));
        assert_eq!(
            to_json(&content_blocks_to_parts(&blocks)),
            json!([{"kind": "file", "file": {"bytes": data, "mimeType": "audio/mp4"}}])
        );
    }

    #[test]
    fn canonicalizes_to_audio_wav_on_round_trip() {
        let data = base64_bytes::encode(b"audio");
        for mime_type in ["audio/x-wav", "audio/wave"] {
            let blocks = parts_to_content_blocks(&parts(
                json!([{"kind": "file", "file": {"bytes": data, "mimeType": mime_type}}]),
            ));
            assert_eq!(
                to_json(&content_blocks_to_parts(&blocks)),
                json!([{"kind": "file", "file": {"bytes": data, "mimeType": "audio/wav"}}]),
                "{mime_type}"
            );
        }
    }

    #[test]
    fn converts_file_with_uri_to_text_block() {
        let cases = [
            (
                json!({"uri": "https://example.com/file.txt", "name": "readme.txt"}),
                "[File: readme.txt (https://example.com/file.txt)]",
            ),
            (
                json!({"uri": "https://example.com/file.txt"}),
                "[File: file (https://example.com/file.txt)]",
            ),
        ];
        for (file, expected) in cases {
            let blocks = parts_to_content_blocks(&parts(json!([{"kind": "file", "file": file}])));
            assert_eq!(blocks, vec![ContentBlock::text(expected)]);
        }
    }

    #[test]
    fn converts_data_parts_to_text_block_with_json() {
        let blocks = parts_to_content_blocks(&parts(json!([{"kind": "data", "data": {"key": "value", "count": 42}}])));
        assert_eq!(blocks.len(), 1);
        let text = blocks[0].as_text().unwrap();
        assert!(text.contains("[Structured Data]"), "{text}");
        assert!(text.contains("\"key\": \"value\""), "{text}");
    }

    #[test]
    fn handles_mixed_part_types() {
        let blocks = parts_to_content_blocks(&parts(json!([
            {"kind": "text", "text": "Hello"},
            {"kind": "file", "file": {"uri": "file://test.txt"}},
            {"kind": "data", "data": {"foo": "bar"}}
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
            json!([{"kind": "text", "text": "Hello"}, {"kind": "text", "text": "World"}])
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
            json!([{"kind": "text", "text": "[Dropped] [ref: tu-1]"}])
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
                json!({"kind": "file", "file": {"bytes": base64_bytes::encode(&[137, 80, 78, 71]), "mimeType": "image/png"}}),
            ),
            (
                ContentBlock::Image(ImageBlock::new(
                    ImageFormat::Jpeg,
                    ImageSource::Url("https://example.com/img.jpg".into()),
                )),
                json!({"kind": "file", "file": {"uri": "https://example.com/img.jpg", "mimeType": "image/jpeg"}}),
            ),
            (
                ContentBlock::Video(VideoBlock::new(VideoFormat::Mp4, VideoSource::Bytes(vec![0, 0, 0]))),
                json!({"kind": "file", "file": {"bytes": base64_bytes::encode(&[0, 0, 0]), "mimeType": "video/mp4"}}),
            ),
            (
                ContentBlock::Audio(AudioBlock::new(AudioFormat::Mp3, AudioSource::Bytes(vec![0, 0, 0]))),
                json!({"kind": "file", "file": {"bytes": base64_bytes::encode(&[0, 0, 0]), "mimeType": "audio/mpeg"}}),
            ),
            (
                ContentBlock::Document(DocumentBlock::new(
                    "doc.pdf",
                    DocumentFormat::Pdf,
                    DocumentSource::Bytes(vec![37, 80]),
                )),
                json!({"kind": "file", "file": {"bytes": base64_bytes::encode(&[37, 80]), "mimeType": "application/pdf", "name": "doc.pdf"}}),
            ),
            (
                ContentBlock::Document(DocumentBlock::new(
                    "readme",
                    DocumentFormat::Txt,
                    DocumentSource::Text("Hello doc".into()),
                )),
                json!({"kind": "text", "text": "Hello doc"}),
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
                {"kind": "text", "text": "Caption"},
                {"kind": "file", "file": {"bytes": base64_bytes::encode(&[1, 2]), "mimeType": "image/png"}},
                {"kind": "text", "text": "End"}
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
        assert_eq!(
            to_json(&content_blocks_to_parts(&blocks)),
            json!([{"kind": "text", "text": "Hello"}])
        );
    }

    #[test]
    fn returns_empty_array_for_no_convertible_blocks() {
        assert_eq!(content_blocks_to_parts(&[]), Vec::new());
        let blocks = [ContentBlock::ToolUse(ToolUseBlock::new("test", "id-1", json!({})))];
        assert_eq!(content_blocks_to_parts(&blocks), Vec::new());
    }
}
