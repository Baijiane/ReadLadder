//! P4 "think-first" trigger engine. Decides whether a hint may be auto-opened,
//! records hint_triggered with a unique dedupe_key (concurrency safety), and
//! records hint_dismissed so skipped/closed hints never auto-pop again for the
//! same session+block. Manual requests remain explicitly user-initiated.

use crate::sessions::{self, EventInput};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerDecision {
    pub should_trigger: bool,
    pub reason: String,
    pub mode: Option<String>,
    pub policy: Option<String>,
    pub trigger_kind: String,
    pub block_ref: String,
    pub dedupe_key: Option<String>,
    pub event_inserted: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_trigger(conn: &Connection, session_id: &str, block_ref: &str, trigger_kind: &str,
    page_index: Option<i64>, block_refs: Option<&[String]>, page_indexes: Option<&[i64]>, trigger_token: Option<&str>) -> Result<TriggerDecision, String> {
    if block_ref.trim().is_empty() { return Err("block_ref_required".into()); }
    if !["first_select", "intensive_mark", "manual"].contains(&trigger_kind) { return Err("invalid_trigger_kind".into()); }
    let row: Option<(String, String, String)> = conn.query_row(
        "SELECT current_mode,status,document_id FROM reading_sessions WHERE id=?1", params![session_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional().map_err(|e| e.to_string())?;
    if trigger_kind == "manual" {
        return Ok(TriggerDecision { should_trigger: true, reason: "manual_request".into(), mode: row.as_ref().map(|x| x.0.clone()), policy: None, trigger_kind: trigger_kind.into(), block_ref: block_ref.into(), dedupe_key: None, event_inserted: false });
    }
    let Some((mode, status, _doc)) = row else {
        return Ok(TriggerDecision { should_trigger: false, reason: "no_active_session".into(), mode: None, policy: None, trigger_kind: trigger_kind.into(), block_ref: block_ref.into(), dedupe_key: None, event_inserted: false });
    };
    if status != "in_progress" {
        return Ok(TriggerDecision { should_trigger: false, reason: "no_active_session".into(), mode: Some(mode), policy: None, trigger_kind: trigger_kind.into(), block_ref: block_ref.into(), dedupe_key: None, event_inserted: false });
    }
    // Cross-multi-block / cross-page selections never auto-trigger.
    if let Some(refs) = block_refs { if refs.len() != 1 || refs[0] != block_ref { return Ok(decision(false, "multi_block_or_cross_page_no_auto", &mode, None, trigger_kind, block_ref)); } }
    if let Some(pages) = page_indexes {
        if pages.len() != 1 { return Ok(decision(false, "multi_block_or_cross_page_no_auto", &mode, None, trigger_kind, block_ref)); }
        if let (Some(a), Some(b)) = (page_index, pages.first()) { if a != *b { return Ok(decision(false, "multi_block_or_cross_page_no_auto", &mode, None, trigger_kind, block_ref)); } }
    }
    let policy = sessions::trigger_policy(conn, &mode).map_err(|e| e.to_string())?;
    if policy == "off" { return Ok(decision(false, "mode_off", &mode, Some(&policy), trigger_kind, block_ref)); }
    if policy == "mark_only" && trigger_kind != "intensive_mark" { return Ok(decision(false, "mark_only_requires_mark", &mode, Some(&policy), trigger_kind, block_ref)); }
    if policy == "first_or_mark" && !["first_select", "intensive_mark"].contains(&trigger_kind) { return Ok(decision(false, "unsupported_auto_trigger", &mode, Some(&policy), trigger_kind, block_ref)); }
    // A dismissed/skipped hint blocks future auto hints for same session+block.
    let dismissed: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM learning_events WHERE session_id=?1 AND dedupe_key=?2)",
        params![session_id, format!("hint_dismissed:{session_id}:{block_ref}")], |r| r.get(0),
    ).map_err(|e| e.to_string())?;
    if dismissed { return Ok(decision(false, "dismissed_for_session_block", &mode, Some(&policy), trigger_kind, block_ref)); }
    let dedupe = if policy == "every" {
        let token = trigger_token.map(str::to_string).filter(|s| !s.is_empty()).unwrap_or_else(|| {
            format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos())
        });
        format!("auto_hint_every:{session_id}:{block_ref}:{token}")
    } else { format!("auto_hint:{session_id}:{block_ref}") };
    let inserted = sessions::record_event(conn, &EventInput {
        session_id: Some(session_id.into()), document_id: None, block_id: None,
        event_type: "hint_triggered".into(), dedupe_key: Some(dedupe.clone()),
        payload: serde_json::json!({"trigger_kind": trigger_kind, "policy": policy, "block_ref": block_ref, "page_index": page_index}),
    }).map_err(|e| e.to_string())?;
    if inserted {
        Ok(TriggerDecision { should_trigger: true, reason: if policy == "every" { "every_auto_trigger".into() } else { "auto_trigger".into() }, mode: Some(mode), policy: Some(policy), trigger_kind: trigger_kind.into(), block_ref: block_ref.into(), dedupe_key: Some(dedupe), event_inserted: true })
    } else {
        Ok(decision(false, "duplicate_auto_hint", &mode, Some(&policy), trigger_kind, block_ref))
    }
}

fn decision(should: bool, reason: &str, mode: &str, policy: Option<&str>, trigger_kind: &str, block_ref: &str) -> TriggerDecision {
    TriggerDecision { should_trigger: should, reason: reason.into(), mode: Some(mode.into()), policy: policy.map(str::to_string), trigger_kind: trigger_kind.into(), block_ref: block_ref.into(), dedupe_key: None, event_inserted: false }
}

/// User chose to skip/close a hint. Records hint_dismissed once (dedupe key);
/// subsequent automatic hint triggers for this session+block are suppressed.
pub fn dismiss_hint(conn: &Connection, session_id: &str, block_ref: &str) -> Result<bool, String> {
    if block_ref.trim().is_empty() { return Err("block_ref_required".into()); }
    let exists: i64 = conn.query_row("SELECT COUNT(*) FROM reading_sessions WHERE id=?1", params![session_id], |r| r.get(0)).map_err(|e| e.to_string())?;
    if exists == 0 { return Err("session_not_found".into()); }
    let key = format!("hint_dismissed:{session_id}:{block_ref}");
    let inserted = sessions::record_event(conn, &EventInput {
        session_id: Some(session_id.into()), document_id: None, block_id: None,
        event_type: "hint_dismissed".into(), dedupe_key: Some(key),
        payload: serde_json::json!({"block_ref": block_ref, "reason": "user_skip_or_close"}),
    }).map_err(|e| e.to_string())?;
    Ok(inserted)
}
