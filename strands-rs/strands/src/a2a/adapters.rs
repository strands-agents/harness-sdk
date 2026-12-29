//! Conversion between Strands content blocks and A2A parts: text, audio, images, videos, documents
//! and structured data.

use serde::de::DeserializeOwned;

use super::types::{Part, PartContent};
use crate::mime::{to_audio_media_format, to_audio_mime_type, to_media_format, to_mime_type, wire_name};
use crate::types::{
    AudioBlock, AudioSource, ContentBlock, DocumentBlock, DocumentSource, ImageBlock, ImageSource, JsonValue,
    VideoBlock, VideoSource,
};

/// Converts A2A parts to content blocks (`partsToContentBlocks`).
///
/// Text parts become text blocks, raw parts become audio, image, video or document blocks by
/// media type, URL parts and data parts become descriptive text. A part that cannot be converted
/// is skipped with a warning.
pub(crate) fn parts_to_content_blocks(parts: &[Part]) -> Vec<ContentBlock> {
    parts
        .iter()
        .filter_map(|part| {
            let block = match &part.content {
                PartContent::Text(text) => Some(ContentBlock::text(text.clone())),
                PartContent::Raw(bytes) => convert_raw_part(part, bytes),
                PartContent::Url(url) => {
                    let name = part.filename.as_deref().unwrap_or("file");
                    Some(ContentBlock::text(format!("[File: {name} ({url})]")))
                }
                PartContent::Data(data) => serde_json::to_string_pretty(data)
                    .ok()
                    .map(|json| ContentBlock::text(format!("[Structured Data]\n{json}"))),
            };
            if block.is_none() {
                tracing::warn!(
                    "part_kind=<{}> | failed to convert A2A part to content block",
                    part_kind(part)
                );
            }
            block
        })
        .collect()
}

/// Converts content blocks to A2A parts (`contentBlocksToParts`).
///
/// Text and media blocks convert; media with bytes become raw parts, image URLs become URL parts
/// and text documents become text parts. Other blocks are skipped.
pub(crate) fn content_blocks_to_parts(blocks: &[ContentBlock]) -> Vec<Part> {
    blocks
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(Part::text(text.text.clone())),
            ContentBlock::Image(image) => image_block_to_part(image),
            ContentBlock::Video(video) => video_block_to_part(video),
            ContentBlock::Audio(audio) => audio_block_to_part(audio),
            ContentBlock::Document(document) => document_block_to_part(document),
            _ => None,
        })
        .collect()
}

fn part_kind(part: &Part) -> &'static str {
    match part.content {
        PartContent::Text(_) => "text",
        PartContent::Raw(_) => "raw",
        PartContent::Url(_) => "url",
        PartContent::Data(_) => "data",
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FileType {
    Audio,
    Image,
    Video,
    Document,
    Unknown,
}

fn convert_raw_part(part: &Part, bytes: &[u8]) -> Option<ContentBlock> {
    let bytes = bytes.to_vec();
    let mime_type = part.media_type.as_deref();
    let file_type = file_type(mime_type);
    let format = format(mime_type, file_type);
    let block = match file_type {
        FileType::Image => ContentBlock::Image(ImageBlock::new(parse_format(&format)?, ImageSource::Bytes(bytes))),
        FileType::Video => ContentBlock::Video(VideoBlock::new(parse_format(&format)?, VideoSource::Bytes(bytes))),
        FileType::Audio => ContentBlock::Audio(AudioBlock::new(parse_format(&format)?, AudioSource::Bytes(bytes))),
        FileType::Document | FileType::Unknown => ContentBlock::Document(DocumentBlock::new(
            part.filename.as_deref().unwrap_or("document"),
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

fn raw_part(bytes: &[u8], mime_type: &str) -> Part {
    Part::raw(bytes.to_vec()).with_media_type(mime_type)
}

fn image_block_to_part(block: &ImageBlock) -> Option<Part> {
    let mime_type = to_mime_type(&wire_name(block.format))?;
    match &block.source {
        ImageSource::Bytes(bytes) => Some(raw_part(bytes, mime_type)),
        ImageSource::Url(url) => Some(Part::url(url).with_media_type(mime_type)),
        _ => None,
    }
}

fn video_block_to_part(block: &VideoBlock) -> Option<Part> {
    let mime_type = to_mime_type(&wire_name(block.format))?;
    match &block.source {
        VideoSource::Bytes(bytes) => Some(raw_part(bytes, mime_type)),
        _ => None,
    }
}

fn audio_block_to_part(block: &AudioBlock) -> Option<Part> {
    let AudioSource::Bytes(bytes) = &block.source else {
        tracing::warn!("source_type=<audioSourceS3Location> | unsupported audio source, skipping A2A conversion");
        return None;
    };
    Some(raw_part(bytes, to_audio_mime_type(&wire_name(block.format))?))
}

fn document_block_to_part(block: &DocumentBlock) -> Option<Part> {
    let mime_type = to_mime_type(&wire_name(block.format))?;
    match &block.source {
        DocumentSource::Bytes(bytes) => Some(raw_part(bytes, mime_type).with_filename(&block.name)),
        DocumentSource::Text(text) => Some(Part::text(text.clone())),
        _ => None,
    }
}

/// Ports `strands-ts/src/a2a/__tests__/adapters.test.ts`.
#[cfg(test)]
mod tests;
