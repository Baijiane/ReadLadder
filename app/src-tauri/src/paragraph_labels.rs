//! P4 v3 paragraph_labels: user-owned labels (fixed 10-value vocabulary), one
//! current revision per (session, block), and optional AI comparison run id
//! attached only while that exact revision remains current.

use crate::reading::PARAGRAPH_LABELS;
use crate::sessions::{self, EventInput};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParagraphLabel {
    pub id: String,
    pub session_id: String,
    pub block_id: String,
    pub user_label: String,
    pub custom_note: Option<String>,
    pub revision: i64,
    pub is_current: bool,
    pub ai_comparison_run_id: Option<String>,
    pub created_at: String,
}

fn row_to_label(r: &rusqlite::Row<'_>) -> rusqlite::Result<ParagraphLabel> {
    Ok(ParagraphLabel {
        id: r.get(0)?, session_id: r.get(1)?, block_id: r.get(2)?, user_label: r.get(3)?,
        custom_note: r.get(4)?, revision: r.get(5)?, is_current: r.get::<_, i64>(6)? != 0,
        ai_comparison_run_id: r.get(7)?, created_at: r.get(8)?,
    })
}
const COLS: &str = "id,session_id,block_id,user_label,custom_note,revision,is_current,ai_comparison_run_id,created_at";

fn new_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("plbl_{:x}{:x}", n, SEQ.fetch_add(1, Ordering::Relaxed))
}

pub fn current_label(conn: &Connection, session_id: &str, block_id: &str) -> Result<Option<ParagraphLabel>, String> {
    conn.query_row(
        &format!("SELECT {COLS} FROM paragraph_labels WHERE session_id=?1 AND block_id=?2 AND is_current=1"),
        params![session_id, block_id], row_to_label,
    ).optional().map_err(|e| e.to_string())
}

pub fn list_current_labels(conn: &Connection, session_id: &str) -> Result<Vec<ParagraphLabel>, String> {
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM paragraph_labels WHERE session_id=?1 AND is_current=1 ORDER BY block_id")).map_err(|e| e.to_string())?;
    let rows = st.query_map(params![session_id], row_to_label).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

pub fn label_history(conn: &Connection, session_id: &str, block_id: &str) -> Result<Vec<ParagraphLabel>, String> {
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM paragraph_labels WHERE session_id=?1 AND block_id=?2 ORDER BY revision")).map_err(|e| e.to_string())?;
    let rows = st.query_map(params![session_id, block_id], row_to_label).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

/// Save a user-owned label. Same label/note is idempotent and preserves the
/// current comparison. A changed label/note creates a new revision, clears the
/// old row's ai_comparison_run_id (stale comparison cannot be current), and
/// inserts a new current row. AI code never calls this to set/overwrite labels.
pub fn save_paragraph_label(conn: &Connection, session_id: &str, block_id: &str, user_label: &str, custom_note: Option<&str>) -> Result<ParagraphLabel, String> {
    if !PARAGRAPH_LABELS.contains(&user_label) { return Err("invalid_paragraph_label".into()); }
    let note = custom_note.map(str::trim).filter(|s| !s.is_empty());
    if note.is_some_and(|n| n.chars().count() > 2000) { return Err("custom_note_too_long".into()); }
    let session: Option<(String, String)> = conn.query_row("SELECT document_id,status FROM reading_sessions WHERE id=?1", params![session_id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(|e| e.to_string())?;
    let Some((doc_id, status)) = session else { return Err("session_not_found".into()); };
    if status != "in_progress" { return Err("session_not_in_progress".into()); }
    let block_doc: Option<String> = conn.query_row("SELECT document_id FROM document_blocks WHERE id=?1", params![block_id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    let Some(block_doc) = block_doc else { return Err("paragraph_block_not_found".into()); };
    if block_doc != doc_id { return Err("block_not_in_session_document".into()); }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if let Some(cur) = current_label(&tx, session_id, block_id)? {
        if cur.user_label == user_label && cur.custom_note.as_deref() == note {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(cur);
        }
        tx.execute("UPDATE paragraph_labels SET is_current=0, ai_comparison_run_id=NULL WHERE id=?1", params![cur.id]).map_err(|e| e.to_string())?;
    }
    let next_rev: i64 = tx.query_row("SELECT COALESCE(MAX(revision),0)+1 FROM paragraph_labels WHERE session_id=?1 AND block_id=?2", params![session_id, block_id], |r| r.get(0)).map_err(|e| e.to_string())?;
    let id = new_id();
    tx.execute("INSERT INTO paragraph_labels(id,session_id,block_id,user_label,custom_note,revision,is_current) VALUES(?1,?2,?3,?4,?5,?6,1)", params![id, session_id, block_id, user_label, note, next_rev]).map_err(|e| e.to_string())?;
    let out = current_label(&tx, session_id, block_id)?.ok_or_else(|| "paragraph_label_missing_after_save".to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    let _ = sessions::record_event(conn, &EventInput {
        session_id: Some(session_id.into()), document_id: Some(doc_id.clone()), block_id: Some(block_id.into()),
        event_type: "paragraph_labeled".into(), dedupe_key: Some(format!("paragraph_labeled:{}", out.id)),
        payload: serde_json::json!({"labelId": out.id, "revision": out.revision, "qualifier": out.user_label, "hasNote": out.custom_note.is_some()}),
    });
    Ok(out)
}

/// Attach an AI comparison run only if the same label revision is still
/// current. Returns false when a concurrent label change made it stale.
pub fn attach_comparison(conn: &Connection, label_id: &str, expected_revision: i64, run_id: &str) -> Result<bool, String> {
    let n = conn.execute(
        "UPDATE paragraph_labels SET ai_comparison_run_id=?1 WHERE id=?2 AND revision=?3 AND is_current=1",
        params![run_id, label_id, expected_revision],
    ).map_err(|e| e.to_string())?;
    Ok(n == 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    #[test]
    fn label_revision_and_unique_current_are_consistent() {
        let d=std::env::temp_dir(); let p=d.join(format!("rr_p4_plbl_{}.sqlite",std::process::id())); let _=std::fs::remove_file(&p);
        let (c,_)=db::open_and_migrate(&p,&d.join("rr_p4_plbl_backups")).unwrap();
        c.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES('d','t','t.pdf','pdfs/t.pdf',?1,1,'ok','user')",params![format!("{:064x}",9u64)]).unwrap();
        c.execute("INSERT INTO reading_sessions(id,document_id,goal_text,goal_saved_at,initial_mode,current_mode,status) VALUES('s','d','g',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'learning','learning','in_progress')",[]).unwrap();
        c.execute("INSERT INTO document_blocks(id,document_id,page_index,order_index,text,text_hash,kind) VALUES('blk_plbl_test_01','d',1,0,'x',?1,'body')",params![crate::reference::sha256_hex(b"x")]).unwrap();
        let a=save_paragraph_label(&c,"s","blk_plbl_test_01","method",None).unwrap(); assert_eq!(a.revision,1);
        let same=save_paragraph_label(&c,"s","blk_plbl_test_01","method",None).unwrap(); assert_eq!(same.id,a.id);
        assert!(save_paragraph_label(&c,"s","blk_plbl_test_01","bad",None).is_err());
        let b=save_paragraph_label(&c,"s","blk_plbl_test_01","result",None).unwrap(); assert_eq!(b.revision,2);
        let hist=label_history(&c,"s","blk_plbl_test_01").unwrap(); assert_eq!(hist.len(),2); assert_eq!(hist.iter().filter(|x|x.is_current).count(),1); assert!(hist[0].ai_comparison_run_id.is_none());
        drop(c); let _=std::fs::remove_file(p);
    }
}
