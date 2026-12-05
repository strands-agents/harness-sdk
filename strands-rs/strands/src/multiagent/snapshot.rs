//! Snapshots of an orchestrator's execution state (`multiAgent` scope).
//!
//! `data` holds `orchestratorId`, checked on load, and `state`, the serialized
//! [`MultiAgentState`], absent for a nested orchestrator whose state is not reachable from outside.

use super::state::MultiAgentState;
use crate::clock::iso_timestamp;
use crate::error::{Error, Result};
use crate::types::{JsonObject, JsonValue, SNAPSHOT_SCHEMA_VERSION, Scope, Snapshot};

/// Captures the orchestrator `orchestrator_id`'s state (`takeSnapshot`).
///
/// # Errors
///
/// State that fails to serialize.
pub(crate) fn take_snapshot(
    orchestrator_id: &str,
    state: Option<&MultiAgentState>,
    app_data: Option<JsonObject>,
) -> Result<Snapshot> {
    let mut data = JsonObject::new();
    data.insert(
        "orchestratorId".to_owned(),
        JsonValue::String(orchestrator_id.to_owned()),
    );
    if let Some(state) = state {
        data.insert("state".to_owned(), serde_json::to_value(state)?);
    }
    Ok(Snapshot::new(Scope::MultiAgent, iso_timestamp(), data).with_app_data(app_data.unwrap_or_default()))
}

/// Loads a snapshot of the orchestrator `orchestrator_id`, restoring `state` from it when both are
/// present (`loadSnapshot`).
///
/// # Errors
///
/// Another scope, another schema version, another orchestrator's snapshot, or state that does not
/// load.
pub(crate) fn load_snapshot(
    orchestrator_id: &str,
    snapshot: &Snapshot,
    state: Option<&mut MultiAgentState>,
) -> Result<()> {
    if snapshot.scope != Scope::MultiAgent {
        let scope = serde_json::to_value(snapshot.scope)?;
        let scope = scope.as_str().unwrap_or_default().to_owned();
        return Err(Error::other(format!(
            "Expected snapshot scope 'multiAgent', got '{scope}'"
        )));
    }
    if snapshot.schema_version != SNAPSHOT_SCHEMA_VERSION {
        return Err(Error::other(format!(
            "Unsupported snapshot schema version: {}. Current version: {SNAPSHOT_SCHEMA_VERSION}",
            snapshot.schema_version
        )));
    }
    let saved_id = snapshot.data.get("orchestratorId");
    if saved_id.and_then(JsonValue::as_str) != Some(orchestrator_id) {
        let saved = match saved_id {
            Some(JsonValue::String(id)) => id.clone(),
            Some(other) => other.to_string(),
            None => "undefined".to_owned(),
        };
        return Err(Error::other(format!(
            "Snapshot orchestrator ID mismatch: expected '{orchestrator_id}', got '{saved}'"
        )));
    }
    if let (Some(state), Some(saved)) = (state, snapshot.data.get("state")) {
        state.load_json(saved.clone())?;
    }
    Ok(())
}

/// Ports `strands-ts/src/multiagent/__tests__/snapshot.test.ts`.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::clock::test_clock;
    use crate::multiagent::{NodeResult, Status};

    fn state() -> MultiAgentState {
        let mut state = MultiAgentState::new(["a", "b"]);
        state.steps = 2;
        state.results.push(NodeResult::new("a", Status::Completed, 5));
        state.app.set("k", "v").unwrap();
        state
    }

    #[test]
    fn captures_orchestrator_id_serialized_state_and_app_data() {
        let _clock = test_clock::fix("2026-11-11T12:00:00.000Z");
        let state = state();
        let app_data = json!({"note": "x"}).as_object().unwrap().clone();
        let snapshot = take_snapshot("graph", Some(&state), Some(app_data)).unwrap();
        assert_eq!(snapshot.scope, Scope::MultiAgent);
        assert_eq!(snapshot.schema_version, SNAPSHOT_SCHEMA_VERSION);
        assert_eq!(snapshot.created_at, "2026-11-11T12:00:00.000Z");
        assert_eq!(snapshot.data["orchestratorId"], json!("graph"));
        assert_eq!(snapshot.data["state"], serde_json::to_value(&state).unwrap());
        assert_eq!(snapshot.app_data["note"], json!("x"));
    }

    #[test]
    fn omits_state_when_state_parameter_is_undefined() {
        let snapshot = take_snapshot("graph", None, None).unwrap();
        assert_eq!(JsonValue::Object(snapshot.data), json!({"orchestratorId": "graph"}));
        assert!(snapshot.app_data.is_empty());
    }

    #[test]
    fn works_with_swarm_orchestrator() {
        let snapshot = take_snapshot("swarm", Some(&state()), None).unwrap();
        assert_eq!(snapshot.data["orchestratorId"], json!("swarm"));
        assert!(snapshot.data.contains_key("state"));
    }

    #[test]
    fn restores_multi_agent_state_for_both_graph_and_swarm() {
        for id in ["graph", "swarm"] {
            let snapshot = take_snapshot(id, Some(&state()), None).unwrap();
            let mut restored = MultiAgentState::default();
            load_snapshot(id, &snapshot, Some(&mut restored)).unwrap();
            assert_eq!(restored.steps, 2);
            assert_eq!(restored.results[0].node_id, "a");
            assert_eq!(restored.node("b").unwrap().status, Status::Pending);
            assert_eq!(restored.app.get_value("k"), Some(json!("v")));
        }
    }

    #[test]
    fn does_not_modify_state_when_snapshot_has_no_state_data() {
        let snapshot = take_snapshot("graph", None, None).unwrap();
        let mut target = state();
        load_snapshot("graph", &snapshot, Some(&mut target)).unwrap();
        assert_eq!(target.steps, 2);
        assert_eq!(target.results.len(), 1);
    }

    #[test]
    fn throws_on_wrong_scope() {
        let mut snapshot = take_snapshot("graph", None, None).unwrap();
        snapshot.scope = Scope::Agent;
        let error = load_snapshot("graph", &snapshot, None).unwrap_err();
        assert_eq!(error.to_string(), "Expected snapshot scope 'multiAgent', got 'agent'");
    }

    #[test]
    fn throws_on_unsupported_schema_version() {
        let mut snapshot = take_snapshot("graph", None, None).unwrap();
        snapshot.schema_version = "0.1".to_owned();
        let error = load_snapshot("graph", &snapshot, None).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("Unsupported snapshot schema version: 0.1. Current version: {SNAPSHOT_SCHEMA_VERSION}")
        );
    }

    #[test]
    fn throws_on_orchestrator_id_mismatch() {
        let snapshot = take_snapshot("other", None, None).unwrap();
        let error = load_snapshot("graph", &snapshot, None).unwrap_err();
        assert_eq!(
            error.to_string(),
            "Snapshot orchestrator ID mismatch: expected 'graph', got 'other'"
        );
    }

    #[test]
    fn snapshot_survives_json_round_trip() {
        let snapshot = take_snapshot("graph", Some(&state()), None).unwrap();
        let text = serde_json::to_string(&snapshot).unwrap();
        let parsed: Snapshot = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed, snapshot);
        let mut restored = MultiAgentState::default();
        load_snapshot("graph", &parsed, Some(&mut restored)).unwrap();
        assert_eq!(serde_json::to_value(&restored).unwrap(), parsed.data["state"]);
    }
}
