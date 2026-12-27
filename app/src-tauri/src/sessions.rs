//! P1-07: reading sessions, goals, mode defaults and deduplicated learning events.
//!
//! `next_session_mode` is a stored preference only: changing it never mutates
//! an active session. It is consulted only when a *new* session is started.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MODES: [&str; 3] = ["learning", "checking", "independent"];
pub const EVENT_TYPES: [&str; 16] = [
    "session_started", "goal_saved", "guess_saved", "hint_triggered", "hint_dismissed",
    "layer_opened", "paragraph_labeled", "comparison_requested", "output_saved",
    "output_finalized", "self_check_started", "self_check_skipped", "mode_changed",
    "mode_suggestion_shown", "mode_suggestion_accepted", "mode_suggestion_declined",
];
pub const TRIGGER_POLICIES: [&str; 4] = ["first_or_mark", "mark_only", "off", "every"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadingSession {
    pub id: String,
    pub document_id: String,
    pub goal_text: String,
    pub goal_saved_at: String,
    pub initial_mode: String,
    pub current_mode: String,
    pub status: String,
    pub started_at: String,
    pub ended_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventInput {
    pub session_id: Option<String>,
    pub document_id: Option<String>,
    pub block_id: Option<String>,
    pub event_type: String,
    pub dedupe_key: Option<String>,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LearningEvent {
    pub id: String,
    pub session_id: Option<String>,
    pub document_id: Option<String>,
    pub block_id: Option<String>,
    pub event_type: String,
    pub dedupe_key: Option<String>,
    pub payload_json: String,
    pub created_at: String,
}

#[derive(Debug)]
pub enum SessionError {
    InvalidMode(String),
    EmptyGoal,
    DocumentNotFound,
    AlreadyInProgress,
    SessionNotFound,
    NotInProgress,
    PostreadFinalRequired,
    InvalidEventType(String),
    Db(rusqlite::Error),
    Json(String),
}

impl std::fmt::Display for SessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidMode(m) => write!(f, "invalid_mode:{m}"),
            Self::EmptyGoal => write!(f, "empty_goal"),
            Self::DocumentNotFound => write!(f, "document_not_found"),
            Self::AlreadyInProgress => write!(f, "session_already_in_progress"),
            Self::SessionNotFound => write!(f, "session_not_found"),
            Self::NotInProgress => write!(f, "session_not_in_progress"),
            Self::PostreadFinalRequired => write!(f, "postread_final_required"),
            Self::InvalidEventType(t) => write!(f, "invalid_event_type:{t}"),
            Self::Db(e) => write!(f, "db:{e}"),
            Self::Json(e) => write!(f, "json:{e}"),
        }
    }
}
impl std::error::Error for SessionError {}
impl From<rusqlite::Error> for SessionError {
    fn from(value: rusqlite::Error) -> Self { Self::Db(value) }
}

fn valid_mode(mode: &str) -> Result<(), SessionError> {
    if MODES.contains(&mode) { Ok(()) } else { Err(SessionError::InvalidMode(mode.to_string())) }
}

fn row_to_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<ReadingSession> {
    Ok(ReadingSession {
        id: row.get("id")?, document_id: row.get("document_id")?,
        goal_text: row.get("goal_text")?, goal_saved_at: row.get("goal_saved_at")?,
        initial_mode: row.get("initial_mode")?, current_mode: row.get("current_mode")?,
        status: row.get("status")?, started_at: row.get("started_at")?, ended_at: row.get("ended_at")?,
    })
}

pub fn active_session(conn: &Connection, document_id: &str) -> Result<Option<ReadingSession>, SessionError> {
    Ok(conn.query_row(
        "SELECT * FROM reading_sessions WHERE document_id=?1 AND status='in_progress'",
        params![document_id], row_to_session,
    ).optional()?)
}

pub fn get_session(conn: &Connection, id: &str) -> Result<Option<ReadingSession>, SessionError> {
    Ok(conn.query_row("SELECT * FROM reading_sessions WHERE id=?1", params![id], row_to_session).optional()?)
}

pub fn list_sessions(conn: &Connection, document_id: &str) -> Result<Vec<ReadingSession>, SessionError> {
    let mut st = conn.prepare("SELECT * FROM reading_sessions WHERE document_id=?1 ORDER BY started_at, id")?;
    let rows = st.query_map(params![document_id], row_to_session)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn read_setting(conn: &Connection, key: &str) -> Result<Option<Value>, SessionError> {
    let raw: Option<String> = conn.query_row(
        "SELECT value_json FROM app_settings WHERE key=?1", params![key], |r| r.get(0),
    ).optional()?;
    raw.map(|s| serde_json::from_str(&s).map_err(|e| SessionError::Json(e.to_string()))).transpose()
}

pub fn read_settings(conn: &Connection) -> Result<serde_json::Map<String, Value>, SessionError> {
    let mut st = conn.prepare("SELECT key, value_json FROM app_settings ORDER BY key")?;
    let mut map = serde_json::Map::new();
    for row in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
        let (k, raw) = row?;
        map.insert(k, serde_json::from_str(&raw).map_err(|e| SessionError::Json(e.to_string()))?);
    }
    Ok(map)
}

pub fn next_session_mode(conn: &Connection) -> Result<String, SessionError> {
    Ok(match read_setting(conn, "next_session_mode")? {
        Some(Value::String(mode)) if MODES.contains(&mode.as_str()) => mode,
        _ => "learning".to_string(),
    })
}

/// Store the mode preference for the next session. This never touches an
/// existing `reading_sessions.current_mode`.
pub fn set_next_session_mode(conn: &Connection, mode: Option<&str>) -> Result<(), SessionError> {
    if let Some(m) = mode { valid_mode(m)?; }
    let value = match mode { Some(m) => Value::String(m.to_string()), None => Value::Null };
    conn.execute(
        "INSERT INTO app_settings(key,value_json,updated_at) VALUES('next_session_mode',?1,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![value.to_string()],
    )?;
    Ok(())
}

pub fn start_session(
    conn: &Connection,
    document_id: &str,
    goal_text: &str,
    mode_override: Option<&str>,
) -> Result<ReadingSession, SessionError> {
    let goal = goal_text.trim();
    if goal.is_empty() { return Err(SessionError::EmptyGoal); }
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM documents WHERE id=?1)", params![document_id], |r| r.get(0),
    )?;
    if !exists { return Err(SessionError::DocumentNotFound); }
    if active_session(conn, document_id)?.is_some() { return Err(SessionError::AlreadyInProgress); }
    let mode = match mode_override {
        Some(m) => { valid_mode(m)?; m.to_string() }
        None => next_session_mode(conn)?,
    };
    let id = format!("sess_{}", uuid_like());
    conn.execute(
        "INSERT INTO reading_sessions(id,document_id,goal_text,goal_saved_at,initial_mode,current_mode,status)
         VALUES(?1,?2,?3,strftime('%Y-%m-%dT%H:%M:%fZ','now'),?4,?4,'in_progress')",
        params![id, document_id, goal, mode],
    )?;
    let s = get_session(conn, &id)?.ok_or(SessionError::SessionNotFound)?;
    record_event(conn, &EventInput {
        session_id: Some(s.id.clone()), document_id: Some(document_id.to_string()), block_id: None,
        event_type: "session_started".into(), dedupe_key: Some(format!("session_started:{}", s.id)),
        payload: serde_json::json!({"initialMode": s.initial_mode}),
    })?;
    record_event(conn, &EventInput {
        session_id: Some(s.id.clone()), document_id: Some(document_id.to_string()), block_id: None,
        event_type: "goal_saved".into(), dedupe_key: Some(format!("goal_saved:{}", s.id)),
        payload: serde_json::json!({"goalLength": goal.chars().count()}),
    })?;
    Ok(s)
}

pub fn set_current_mode(conn: &Connection, session_id: &str, new_mode: &str) -> Result<ReadingSession, SessionError> {
    valid_mode(new_mode)?;
    let current = get_session(conn, session_id)?.ok_or(SessionError::SessionNotFound)?;
    if current.status != "in_progress" { return Err(SessionError::NotInProgress); }
    if current.current_mode != new_mode {
        conn.execute("UPDATE reading_sessions SET current_mode=?1 WHERE id=?2", params![new_mode, session_id])?;
        record_event(conn, &EventInput {
            session_id: Some(session_id.into()), document_id: Some(current.document_id.clone()), block_id: None,
            event_type: "mode_changed".into(), dedupe_key: None,
            payload: serde_json::json!({"from": current.current_mode, "to": new_mode}),
        })?;
    }
    get_session(conn, session_id)?.ok_or(SessionError::SessionNotFound)
}

/// Goal is editable while a session is in progress; the change persists and is
/// audited as a goal_saved event (append-only). Empty goals are rejected.
pub fn update_goal(conn: &Connection, session_id: &str, goal_text: &str) -> Result<ReadingSession, SessionError> {
    let goal = goal_text.trim();
    if goal.is_empty() { return Err(SessionError::EmptyGoal); }
    let current = get_session(conn, session_id)?.ok_or(SessionError::SessionNotFound)?;
    if current.status != "in_progress" { return Err(SessionError::NotInProgress); }
    conn.execute("UPDATE reading_sessions SET goal_text=?1, goal_saved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2", params![goal, session_id])?;
    record_event(conn, &EventInput {
        session_id: Some(session_id.into()), document_id: Some(current.document_id.clone()), block_id: None,
        event_type: "goal_saved".into(), dedupe_key: None,
        payload: serde_json::json!({"updated": true, "goalLength": goal.chars().count()}),
    })?;
    get_session(conn, session_id)?.ok_or(SessionError::SessionNotFound)
}

/// Adjust the per-mode trigger policy in app_settings. Values are closed:
/// first_or_mark | mark_only | off | every. `every` is explicit opt-in only.
pub fn set_trigger_policy(conn: &Connection, mode: &str, policy: &str) -> Result<(), SessionError> {
    valid_mode(mode)?;
    if !TRIGGER_POLICIES.contains(&policy) { return Err(SessionError::InvalidMode(format!("trigger_policy:{policy}"))); }
    let key = format!("mode.trigger_policy.{mode}");
    conn.execute(
        "INSERT INTO app_settings(key,value_json,updated_at) VALUES(?1,?2,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![key, serde_json::to_string(policy).unwrap_or_else(|_| "\"off\"".into())],
    )?;
    Ok(())
}

pub fn trigger_policy(conn: &Connection, mode: &str) -> Result<String, SessionError> {
    let settings = read_settings(conn)?;
    let key = format!("mode.trigger_policy.{mode}");
    let policy = settings.get(&key).and_then(Value::as_str).unwrap_or("off").to_string();
    if TRIGGER_POLICIES.contains(&policy.as_str()) { Ok(policy) } else { Ok("off".into()) }
}

pub fn end_session(conn: &Connection, session_id: &str, outcome: &str) -> Result<ReadingSession, SessionError> {
    if outcome != "completed" && outcome != "abandoned" {
        return Err(SessionError::InvalidMode(outcome.to_string()));
    }
    let current = get_session(conn, session_id)?.ok_or(SessionError::SessionNotFound)?;
    if current.status != "in_progress" { return Err(SessionError::NotInProgress); }
    if outcome == "completed" {
        let has_final: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM postread_outputs WHERE session_id=?1 AND status='final' AND length(trim(content))>0)",
            params![session_id], |r| r.get(0),
        )?;
        if !has_final { return Err(SessionError::PostreadFinalRequired); }
    }
    conn.execute(
        "UPDATE reading_sessions SET status=?1, ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![outcome, session_id],
    )?;
    get_session(conn, session_id)?.ok_or(SessionError::SessionNotFound)
}

/// Insert an event. Returns `true` when inserted, `false` when the same
/// non-null dedupe_key already exists (safe re-delivery).
pub fn record_event(conn: &Connection, ev: &EventInput) -> Result<bool, SessionError> {
    if !EVENT_TYPES.contains(&ev.event_type.as_str()) {
        return Err(SessionError::InvalidEventType(ev.event_type.clone()));
    }
    let payload = if ev.payload.is_null() { "{}".to_string() } else { ev.payload.to_string() };
    let changed = conn.execute(
        "INSERT OR IGNORE INTO learning_events(id,session_id,document_id,block_id,event_type,dedupe_key,payload_json)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![
            format!("evt_{}", uuid_like()), ev.session_id, ev.document_id, ev.block_id,
            ev.event_type, ev.dedupe_key, payload
        ],
    )?;
    Ok(changed == 1)
}

pub fn list_events(conn: &Connection, session_id: &str) -> Result<Vec<LearningEvent>, SessionError> {
    let mut st = conn.prepare(
        "SELECT id,session_id,document_id,block_id,event_type,dedupe_key,payload_json,created_at
         FROM learning_events WHERE session_id=?1 ORDER BY created_at, rowid",
    )?;
    let rows = st.query_map(params![session_id], |r| Ok(LearningEvent {
        id: r.get(0)?, session_id: r.get(1)?, document_id: r.get(2)?, block_id: r.get(3)?,
        event_type: r.get(4)?, dedupe_key: r.get(5)?, payload_json: r.get(6)?, created_at: r.get(7)?,
    }))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let s = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{:x}{:x}", n, s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> (Connection, std::path::PathBuf) {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("rr_p1_07_{}.sqlite", uuid_like()));
        let (conn, _) = crate::db::open_and_migrate(&path, &dir.join("rr_p1_07_backups")).unwrap();
        conn.execute(
            "INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin)
             VALUES('doc_test','Test','t.pdf','pdfs/t.pdf',?1,1,'ok','user')",
            params![format!("{:064x}", 7)],
        ).unwrap();
        (conn, path)
    }

    #[test]
    fn goal_and_unique_in_progress() {
        let (c, p) = temp_db();
        assert!(matches!(start_session(&c, "doc_test", "   ", None), Err(SessionError::EmptyGoal)));
        let s = start_session(&c, "doc_test", "  What is the claim? ", None).unwrap();
        assert_eq!(s.goal_text, "What is the claim?");
        assert_eq!(s.initial_mode, "learning");
        assert_eq!(s.current_mode, "learning");
        assert!(matches!(start_session(&c, "doc_test", "another", None), Err(SessionError::AlreadyInProgress)));
        c.execute("DELETE FROM reading_sessions", []).ok();
        drop(c); std::fs::remove_file(p).ok();
    }

    #[test]
    fn next_session_mode_is_stored_but_does_not_mutate_active_session() {
        let (c, p) = temp_db();
        let s = start_session(&c, "doc_test", "goal", None).unwrap();
        set_next_session_mode(&c, Some("independent")).unwrap();
        assert_eq!(get_session(&c, &s.id).unwrap().unwrap().current_mode, "learning");
        assert_eq!(next_session_mode(&c).unwrap(), "independent");
        crate::postread::save_postread_output(&c, &s.id, "retell", "My own retell text.", &[], true).unwrap();
        end_session(&c, &s.id, "completed").unwrap();
        let s2 = start_session(&c, "doc_test", "goal 2", None).unwrap();
        assert_eq!(s2.initial_mode, "independent");
        assert_eq!(s2.current_mode, "independent");
        crate::postread::save_postread_output(&c, &s2.id, "retell", "My own retell text 2.", &[], true).unwrap();
        // explicit override wins only for the new session
        end_session(&c, &s2.id, "abandoned").unwrap();
        let s3 = start_session(&c, "doc_test", "goal 3", Some("checking")).unwrap();
        assert_eq!(s3.current_mode, "checking");
        drop(c); std::fs::remove_file(p).ok();
    }

    #[test]
    fn mode_change_and_event_dedupe() {
        let (c, p) = temp_db();
        let s = start_session(&c, "doc_test", "goal", None).unwrap();
        let before = list_events(&c, &s.id).unwrap().len();
        let s2 = set_current_mode(&c, &s.id, "checking").unwrap();
        assert_eq!(s2.current_mode, "checking");
        assert_eq!(s2.initial_mode, "learning");
        let ev = EventInput { session_id: Some(s.id.clone()), document_id: Some("doc_test".into()),
            block_id: None, event_type: "hint_triggered".into(),
            dedupe_key: Some("hint:block1".into()), payload: serde_json::json!({"hint":"x"}) };
        assert!(record_event(&c, &ev).unwrap());
        assert!(!record_event(&c, &ev).unwrap());
        let rows = list_events(&c, &s.id).unwrap();
        assert_eq!(rows.len(), before + 2);
        assert_eq!(rows.iter().filter(|e| e.event_type == "hint_triggered").count(), 1);
        assert!(matches!(record_event(&c, &EventInput { event_type: "nope".into(), ..ev.clone() }), Err(SessionError::InvalidEventType(_))));
        drop(c); std::fs::remove_file(p).ok();
    }

    #[test]
    fn default_settings_are_seeded_and_top_level_only() {
        let (c, p) = temp_db();
        let st = read_settings(&c).unwrap();
        assert_eq!(st.get("mode.trigger_policy.learning").unwrap(), &serde_json::json!("first_or_mark"));
        assert_eq!(st.get("mode.trigger_policy.checking").unwrap(), &serde_json::json!("mark_only"));
        assert_eq!(st.get("mode.trigger_policy.independent").unwrap(), &serde_json::json!("off"));
        assert_eq!(st.get("next_session_mode").unwrap(), &Value::Null);
        assert_eq!(st.get("self_check_enabled").unwrap(), &Value::Bool(true));
        assert_eq!(st.get("translation_enabled").unwrap(), &Value::Bool(false));
        assert_eq!(st.get("fulltext_vector_enabled").unwrap(), &Value::Bool(false));
        assert_eq!(next_session_mode(&c).unwrap(), "learning");
        assert!(set_next_session_mode(&c, Some("bad")).is_err());
        assert!(set_next_session_mode(&c, None).is_ok());
        drop(c); std::fs::remove_file(p).ok();
    }
}
