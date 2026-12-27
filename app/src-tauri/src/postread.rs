//! Phase 5 postread three-choice outputs. ONLY user text is stored here: there
//! is no AI generation/rewrite endpoint for postread content. source_refs_json
//! may only contain existing local reference IDs.
use crate::sessions::{self, EventInput};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

pub const POSTREAD_KINDS: [&str; 3] = ["retell", "imitation", "critical_note"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PostreadOutput {
    pub id: String, pub session_id: String, pub kind: String, pub content: String,
    pub status: String, pub source_refs_json: String, pub created_at: String, pub updated_at: String,
}
const COLS: &str = "id,session_id,kind,content,status,source_refs_json,created_at,updated_at";
fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PostreadOutput> {
    Ok(PostreadOutput { id: r.get(0)?, session_id: r.get(1)?, kind: r.get(2)?, content: r.get(3)?, status: r.get(4)?, source_refs_json: r.get(5)?, created_at: r.get(6)?, updated_at: r.get(7)? })
}
fn new_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("po_{:x}{:x}", n, SEQ.fetch_add(1, Ordering::Relaxed))
}

pub fn list_postread_outputs(conn: &Connection, session_id: &str) -> Result<Vec<PostreadOutput>, String> {
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM postread_outputs WHERE session_id=?1 ORDER BY CASE status WHEN 'final' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC")).map_err(|e| e.to_string())?;
    let rows = st.query_map(params![session_id], row).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}
pub fn final_postread(conn: &Connection, session_id: &str) -> Result<Option<PostreadOutput>, String> {
    conn.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE session_id=?1 AND status='final'"), params![session_id], row).optional().map_err(|e| e.to_string())
}

/// Validate source refs: array of existing local reference IDs only. Never
/// creates a reference or a new sentence.
pub fn validate_source_refs(conn: &Connection, refs: &[String]) -> Result<(), String> {
    if refs.len() > 8 { return Err("too_many_source_refs".into()); }
    let mut seen = std::collections::HashSet::new();
    for id in refs {
        if !seen.insert(id) { return Err(format!("duplicate_source_ref:{id}")); }
        let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM reference_items WHERE id=?1)", params![id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if !exists { return Err(format!("unknown_source_ref:{id}")); }
    }
    Ok(())
}

/// Save user-authored postread content as draft or final. One final per session
/// (partial unique index). Finalizing a different kind is refused while a final
/// exists; editing the same final kind updates it in place. No AI content path.
#[allow(clippy::too_many_arguments)]
pub fn save_postread_output(conn: &Connection, session_id: &str, kind: &str, content: &str, source_refs: &[String], finalize: bool) -> Result<PostreadOutput, String> {
    if !POSTREAD_KINDS.contains(&kind) { return Err("invalid_postread_kind".into()); }
    if content.trim().is_empty() { return Err("postread_content_required".into()); }
    if content.chars().count() > 20000 { return Err("postread_content_too_long".into()); }
    validate_source_refs(conn, source_refs)?;
    let sess: Option<(String, String)> = conn.query_row("SELECT document_id,status FROM reading_sessions WHERE id=?1", params![session_id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(|e| e.to_string())?;
    let Some((doc_id, status)) = sess else { return Err("session_not_found".into()); };
    if status != "in_progress" { return Err("session_not_in_progress".into()); }
    let refs_json = serde_json::to_string(source_refs).map_err(|e| e.to_string())?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let draft: Option<PostreadOutput> = tx.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE session_id=?1 AND kind=?2 AND status='draft'"), params![session_id, kind], row).optional().map_err(|e| e.to_string())?;
    let final_row: Option<PostreadOutput> = tx.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE session_id=?1 AND status='final'"), params![session_id], row).optional().map_err(|e| e.to_string())?;
    let out = if finalize {
        if let Some(f) = final_row {
            if f.kind != kind { return Err("final_already_exists_for_different_kind".into()); }
            tx.execute("UPDATE postread_outputs SET content=?1, source_refs_json=?2, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?3", params![content, refs_json, f.id]).map_err(|e| e.to_string())?;
            if let Some(d) = draft { tx.execute("DELETE FROM postread_outputs WHERE id=?1", params![d.id]).map_err(|e| e.to_string())?; }
            tx.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE id=?1"), params![f.id], row).map_err(|e| e.to_string())?
        } else if let Some(d) = draft {
            tx.execute("UPDATE postread_outputs SET content=?1, source_refs_json=?2, status='final', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?3", params![content, refs_json, d.id]).map_err(|e| e.to_string())?;
            tx.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE id=?1"), params![d.id], row).map_err(|e| e.to_string())?
        } else {
            let id = new_id();
            tx.execute("INSERT INTO postread_outputs(id,session_id,kind,content,status,source_refs_json) VALUES(?1,?2,?3,?4,'final',?5)", params![id, session_id, kind, content, refs_json]).map_err(|e| e.to_string())?;
            tx.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE id=?1"), params![id], row).map_err(|e| e.to_string())?
        }
    } else if let Some(d) = draft {
        tx.execute("UPDATE postread_outputs SET content=?1, source_refs_json=?2, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?3", params![content, refs_json, d.id]).map_err(|e| e.to_string())?;
        tx.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE id=?1"), params![d.id], row).map_err(|e| e.to_string())?
    } else {
        let id = new_id();
        tx.execute("INSERT INTO postread_outputs(id,session_id,kind,content,status,source_refs_json) VALUES(?1,?2,?3,?4,'draft',?5)", params![id, session_id, kind, content, refs_json]).map_err(|e| e.to_string())?;
        tx.query_row(&format!("SELECT {COLS} FROM postread_outputs WHERE id=?1"), params![id], row).map_err(|e| e.to_string())?
    };
    tx.commit().map_err(|e| e.to_string())?;
    // Behavior-only events: no content, no self-check data.
    sessions::record_event(conn, &EventInput { session_id: Some(session_id.into()), document_id: Some(doc_id.clone()), block_id: None,
        event_type: "output_saved".into(), dedupe_key: None,
        payload: serde_json::json!({"outputId": out.id, "kind": kind, "status": out.status, "chars": content.chars().count(), "sourceRefCount": source_refs.len()}) }).map_err(|e| e.to_string())?;
    if finalize {
        sessions::record_event(conn, &EventInput { session_id: Some(session_id.into()), document_id: Some(doc_id), block_id: None,
            event_type: "output_finalized".into(), dedupe_key: Some(format!("output_finalized:{session_id}")),
            payload: serde_json::json!({"outputId": out.id, "kind": kind}) }).map_err(|e| e.to_string())?;
    }
    Ok(out)
}
