use std::collections::HashSet;
use std::sync::Arc;

use serde_json::json;

use super::*;
use crate::storage::InMemoryStorage;
use crate::types::{
    ImageBlock, ImageFormat, ImageSource, OffloadMethod, Offloaded, Role, TextBlock, ToolResultContent,
};

fn archive() -> Archive {
    Archive::new(Arc::new(InMemoryStorage::new()), "test-session", "test-agent").unwrap()
}

fn bytes(value: &JsonValue) -> Vec<u8> {
    serde_json::to_vec(value).unwrap()
}

#[tokio::test]
async fn round_trips_text_content() {
    let archive = archive();
    let data = json!({"type": "text", "text": "hello world"});
    let reference = archive.store("tool-123", 0, &bytes(&data)).await.unwrap();
    assert!(reference.contains("tool-123"));
    assert_eq!(archive.retrieve(&reference).await.unwrap(), Some(data));
}

#[tokio::test]
async fn round_trips_json_content() {
    let archive = archive();
    let data = json!({"key": "value", "count": 42});
    let reference = archive.store("tool-456", 1, &bytes(&data)).await.unwrap();
    assert_eq!(archive.retrieve(&reference).await.unwrap(), Some(data));
}

#[tokio::test]
async fn returns_null_for_unknown_references() {
    assert_eq!(archive().retrieve("nonexistent").await.unwrap(), None);
}

#[tokio::test]
async fn lists_all_stored_references() {
    let archive = archive();
    let content = bytes(&json!("data"));
    let first = archive.store("tool-a", 0, &content).await.unwrap();
    let second = archive.store("tool-b", 0, &content).await.unwrap();
    let keys = archive.list("").await.unwrap();
    assert!(keys.contains(&first));
    assert!(keys.contains(&second));
}

#[tokio::test]
async fn removes_an_archived_entry() {
    let archive = archive();
    let reference = archive.store("tool-x", 0, &bytes(&json!("data"))).await.unwrap();
    archive.delete(&reference).await.unwrap();
    assert_eq!(archive.retrieve(&reference).await.unwrap(), None);
}

#[tokio::test]
async fn does_not_conflict_with_other_storage_users() {
    let storage = Arc::new(InMemoryStorage::new());
    let archive = Archive::new(storage.clone(), "test-session", "test-agent").unwrap();
    archive
        .store("tool-1", 0, &bytes(&json!("archive data")))
        .await
        .unwrap();
    storage.write("other-key", b"other").await.unwrap();
    let keys = storage.list("").await.unwrap();
    assert!(keys.iter().any(|key| key.starts_with("context/")));
    assert!(keys.contains(&"other-key".to_owned()));
}

#[tokio::test]
async fn uses_the_view_as_the_exact_root() {
    let storage = InMemoryStorage::new();
    let view = Arc::new(storage.namespace("tenants/t1/research").unwrap());
    let archive = Archive::with_namespace(view, "sess-1", "agent-a", true).unwrap();
    archive
        .store("tool-1", 0, &bytes(&json!({"text": "test"})))
        .await
        .unwrap();
    assert_eq!(storage.list("").await.unwrap(), ["tenants/t1/research/tool-1_0"]);
}

#[tokio::test]
async fn uses_the_per_agent_root_under_a_view_unless_allowed() {
    let storage = InMemoryStorage::new();
    let archive = Archive::new(Arc::new(storage.namespace("tenant").unwrap()), "sess-1", "agent-a").unwrap();
    archive
        .store("tool-1", 0, &bytes(&json!({"text": "test"})))
        .await
        .unwrap();
    assert_eq!(
        storage.list("").await.unwrap(),
        ["tenant/context/sess-1/scopes/agent/agent-a/tool-1_0"]
    );
}

#[tokio::test]
async fn lets_agents_in_different_sessions_sharing_a_view_read_each_other_entries() {
    let storage = InMemoryStorage::new();
    let first =
        Archive::with_namespace(Arc::new(storage.namespace("team").unwrap()), "sess-1", "agent-a", true).unwrap();
    let second =
        Archive::with_namespace(Arc::new(storage.namespace("team").unwrap()), "sess-2", "agent-b", true).unwrap();
    first
        .store("tool-1", 0, &bytes(&json!({"text": "from a"})))
        .await
        .unwrap();
    assert_eq!(
        second.retrieve("tool-1_0").await.unwrap(),
        Some(json!({"text": "from a"}))
    );
}

#[tokio::test]
async fn keeps_a_shared_view_on_clear_session() {
    let storage = InMemoryStorage::new();
    let archive =
        Archive::with_namespace(Arc::new(storage.namespace("team").unwrap()), "sess-1", "agent-a", true).unwrap();
    archive
        .store("tool-1", 0, &bytes(&json!({"text": "shared"})))
        .await
        .unwrap();
    archive.clear_session().await.unwrap();
    assert_eq!(storage.list("").await.unwrap(), ["team/tool-1_0"]);
}

#[tokio::test]
async fn clears_the_session_for_every_agent() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = Archive::new(storage.clone(), "sess-1", "agent-a").unwrap();
    let second = Archive::new(storage.clone(), "sess-1", "agent-b").unwrap();
    let other = Archive::new(storage.clone(), "sess-2", "agent-a").unwrap();
    for archive in [&first, &second, &other] {
        archive.store("tool-1", 0, b"{}").await.unwrap();
    }
    first.clear_session().await.unwrap();
    assert_eq!(
        storage.list("").await.unwrap(),
        ["context/sess-2/scopes/agent/agent-a/tool-1_0"]
    );
}

#[test]
fn round_trips_archive_keys() {
    for (id, index) in [("tu-1", 0), ("call_12", 3), ("removed-0199-abc", 0)] {
        let key = format_archive_key(id, index);
        assert_eq!(
            parse_archive_key(&key),
            Some(ArchiveKey {
                id: id.to_owned(),
                index
            })
        );
    }
}

#[test]
fn rejects_text_that_is_not_an_archive_key() {
    for key in ["tu-1", "tu-1_", "_0", "tu-1_x", "tu-1_1a"] {
        assert_eq!(parse_archive_key(key), None, "{key}");
    }
}

#[tokio::test]
async fn ensure_archived_references_a_tool_result_by_its_tool_use_id_and_any_other_block_by_its_position() {
    let archive = archive();
    let tool_result = ContentBlock::ToolResult(ToolResultBlock::success("tu-1", vec![ToolResultContent::text("a")]));
    let message =
        Message::new(Role::User, vec![ContentBlock::text("t"), tool_result.clone()]).with_tracking_id("track-1");
    assert_eq!(
        archive.ensure_archived(&tool_result, &message, 1).await.unwrap(),
        "tu-1"
    );
    assert_eq!(
        archive.ensure_archived(&message.content[0], &message, 0).await.unwrap(),
        "track-1_0"
    );
    assert_eq!(
        JsonValue::Object(archive.take_snapshot().await.unwrap()),
        json!({"track-1_0": {"text": "t"}, "tu-1_0": {"text": "a"}})
    );
}

#[tokio::test]
async fn ensure_archived_leaves_an_entry_already_stored_under_the_reference_untouched() {
    let archive = archive();
    archive
        .store("track-1", 0, &bytes(&json!({"text": "original"})))
        .await
        .unwrap();
    let message = Message::new(Role::User, vec![ContentBlock::text("edited")]).with_tracking_id("track-1");
    assert_eq!(
        archive.ensure_archived(&message.content[0], &message, 0).await.unwrap(),
        "track-1_0"
    );
    assert_eq!(
        archive.retrieve("track-1_0").await.unwrap(),
        Some(json!({"text": "original"}))
    );
}

#[tokio::test]
async fn archives_text_that_only_looks_like_a_placeholder() {
    let archive = archive();
    let message =
        Message::new(Role::User, vec![ContentBlock::text("[Dropped] [ref: tu-1]")]).with_tracking_id("track-1");
    archive.store_message(&message, None, None).await;
    assert_eq!(
        JsonValue::Object(archive.take_snapshot().await.unwrap()),
        json!({"track-1_0": {"text": "[Dropped] [ref: tu-1]"}})
    );
}

#[tokio::test]
async fn skips_a_placeholder_and_a_tool_result_that_holds_one_keeping_other_blocks() {
    let archive = archive();
    let dropped = TextBlock::offloaded(
        "[Dropped] [ref: track-0_0]",
        Offloaded::new(OffloadMethod::Drop).with_reference("track-0_0"),
    );
    let truncated = TextBlock::offloaded(
        "[Truncated: 1 block, ~10,973 tokens]\n\nrow-1 [ref: tu-1]",
        Offloaded::new(OffloadMethod::Truncate).with_reference("tu-1"),
    );
    let message = Message::new(
        Role::User,
        vec![
            ContentBlock::Text(dropped),
            ContentBlock::ToolResult(ToolResultBlock::success(
                "tu-1",
                vec![
                    ToolResultContent::Text(truncated),
                    ToolResultContent::Image(ImageBlock::new(ImageFormat::Png, ImageSource::Bytes(vec![1, 2, 3]))),
                ],
            )),
            ContentBlock::text("kept"),
        ],
    )
    .with_tracking_id("track-1");
    archive.store_message(&message, None, None).await;
    assert_eq!(
        JsonValue::Object(archive.take_snapshot().await.unwrap()),
        json!({"track-1_2": {"text": "kept"}})
    );
}

#[tokio::test]
async fn keeps_an_entry_already_stored_when_a_restored_history_holds_a_placeholder() {
    let archive = archive();
    archive
        .store("track-1", 0, &bytes(&json!({"text": "original"})))
        .await
        .unwrap();
    let message = Message::new(Role::User, vec![ContentBlock::text("edited")]).with_tracking_id("track-1");
    let stored: HashSet<String> = archive.list("").await.unwrap().into_iter().collect();
    archive.store_message(&message, None, Some(&stored)).await;
    assert_eq!(
        archive.retrieve("track-1_0").await.unwrap(),
        Some(json!({"text": "original"}))
    );
}

#[tokio::test]
async fn stores_removed_messages_under_one_reference() {
    let archive = archive();
    let removed = [Message::user("q1").with_tracking_id("m1"), Message::assistant("a1")];
    let reference = archive.store_removed(&removed).await.unwrap();
    assert!(reference.starts_with("removed-"));
    assert_eq!(archive.keys_of(&reference).await.unwrap(), [format!("{reference}_0")]);
}

/// Two removals can begin at the same message, so a reference derived from it would have the second
/// overwrite the first (https://github.com/strands-agents/harness-sdk/issues/6197).
#[tokio::test]
async fn gives_every_removal_its_own_reference() {
    let archive = archive();
    let opener = Message::user("start").with_tracking_id("m1");
    let run = |text: &str| [opener.clone(), Message::assistant(text).with_tracking_id("m2")];

    let first = archive.store_removed(&run("first")).await.unwrap();
    let second = archive.store_removed(&run("second")).await.unwrap();

    assert_ne!(first, second);
    assert!(
        uuid::Uuid::parse_str(first.trim_start_matches("removed-")).is_ok(),
        "{first}"
    );
    for (reference, text) in [(&first, "first"), (&second, "second")] {
        let stored = archive.retrieve(&format!("{reference}_0")).await.unwrap();
        assert_eq!(stored, Some(serde_json::to_value(run(text)).unwrap()), "{reference}");
    }
}

#[tokio::test]
async fn keys_of_leaves_out_ids_that_extend_the_id() {
    let archive = archive();
    for (id, index) in [("tu-1", 1), ("tu-1", 0), ("tu-10", 0), ("tu-1_x", 0)] {
        archive.store(id, index, &bytes(&json!("data"))).await.unwrap();
    }
    assert_eq!(archive.keys_of("tu-1").await.unwrap(), ["tu-1_0", "tu-1_1"]);
}

#[tokio::test]
async fn loads_a_snapshot_back_into_an_empty_archive() {
    let source = archive();
    source.store("tool-1", 0, &bytes(&json!({"text": "a"}))).await.unwrap();
    let entries = source.take_snapshot().await.unwrap();
    let target = archive();
    target.load_snapshot(&entries).await.unwrap();
    assert_eq!(target.take_snapshot().await.unwrap(), entries);
    assert_eq!(target.storage_type_name(), "InMemoryStorage");
}

fn user_message(content: Vec<ContentBlock>) -> Message {
    Message::new(Role::User, content).with_tracking_id("msg")
}

fn texts_result(tool_use_id: &str, texts: &[&str]) -> ContentBlock {
    ContentBlock::ToolResult(ToolResultBlock::success(
        tool_use_id,
        texts.iter().map(|text| ToolResultContent::text(*text)).collect(),
    ))
}

async fn snapshot(archive: &Archive) -> JsonValue {
    JsonValue::Object(archive.take_snapshot().await.unwrap())
}

#[tokio::test]
async fn redact_message_replaces_multi_block_text() {
    let archive = archive();
    let message = user_message(vec![ContentBlock::text("first"), ContentBlock::text("second")]);
    archive.store_message(&message, None, None).await;
    let other = Message::new(Role::User, vec![ContentBlock::text("keep")]).with_tracking_id("msg_other");
    archive.store_message(&other, None, None).await;

    let owner_ids = Archive::owner_ids_of(&message);
    archive
        .redact_message(&user_message(vec![ContentBlock::text("redacted")]), &owner_ids)
        .await;

    assert_eq!(
        snapshot(&archive).await,
        json!({"msg_0": {"text": "redacted"}, "msg_other_0": {"text": "keep"}})
    );
}

#[tokio::test]
async fn redact_message_removes_text_and_stale_tool_result_items() {
    let archive = archive();
    let message = user_message(vec![
        ContentBlock::text("prompt"),
        texts_result("tool-1", &["first", "second"]),
    ]);
    archive.store_message(&message, None, None).await;

    let owner_ids = Archive::owner_ids_of(&message);
    archive
        .redact_message(&user_message(vec![texts_result("tool-1", &["redacted"])]), &owner_ids)
        .await;

    assert_eq!(snapshot(&archive).await, json!({"tool-1_0": {"text": "redacted"}}));
}

// The owner ids come from the pre-redaction message, so a redaction may drop the blocks they name.
#[tokio::test]
async fn redact_message_removes_tool_result_items_dropped_from_the_redacted_content() {
    let archive = archive();
    let message = user_message(vec![ContentBlock::text("prompt"), texts_result("tool-1", &["secret"])]);
    archive.store_message(&message, None, None).await;

    let owner_ids = Archive::owner_ids_of(&message);
    archive
        .redact_message(&user_message(vec![ContentBlock::text("redacted")]), &owner_ids)
        .await;

    assert_eq!(snapshot(&archive).await, json!({"msg_0": {"text": "redacted"}}));
}

/// A storage whose deletes fail, as a store outage would.
#[derive(Default)]
struct FailingDeletes {
    inner: InMemoryStorage,
}

#[async_trait::async_trait]
impl Storage for FailingDeletes {
    async fn write(&self, key: &str, data: &[u8]) -> Result<()> {
        self.inner.write(key, data).await
    }

    async fn read(&self, key: &str) -> Result<Option<Vec<u8>>> {
        self.inner.read(key).await
    }

    async fn delete(&self, _key: &str) -> Result<()> {
        Err(crate::Error::other("storage unavailable"))
    }

    async fn list(&self, prefix: &str) -> Result<Vec<String>> {
        self.inner.list(prefix).await
    }
}

#[tokio::test]
async fn redact_message_stores_the_redacted_content_when_the_archive_delete_fails() {
    let (logs, _guard) = crate::test_support::record_logs();
    let archive = Archive::new(Arc::new(FailingDeletes::default()), "test-session", "test-agent").unwrap();
    let message = user_message(vec![ContentBlock::text("first"), ContentBlock::text("second")]);
    archive.store_message(&message, None, None).await;

    let owner_ids = Archive::owner_ids_of(&message);
    archive
        .redact_message(&user_message(vec![ContentBlock::text("redacted")]), &owner_ids)
        .await;

    // The stale second block survives the failed delete, so the failure stays visible in the logs.
    assert_eq!(
        snapshot(&archive).await,
        json!({"msg_0": {"text": "redacted"}, "msg_1": {"text": "second"}})
    );
    assert!(logs.text().contains("failed to delete archived blocks"));
}
