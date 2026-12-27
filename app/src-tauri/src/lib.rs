//! Research Reading Workbench — Phase 1 application skeleton.
//!
//! P1-00/P1-01 only: Tauri shell + formal database migration foundation.
//! Reading/extraction/anchors/security/Key paths arrive in later tasks.

pub mod db;
pub mod blocks;
pub mod anchors;
pub mod import;
pub mod sessions;
pub mod credentials;
pub mod errors;
pub mod reference;
pub mod provider;
pub mod skills;
pub mod reading;
pub mod paragraph_labels;
pub mod triggers;
pub mod postread;
pub mod self_check;
pub mod profile;
pub mod embedding;
pub mod translation;
pub mod layout_translation;
pub mod maintenance;
pub mod argument_trio;
pub mod knowledge;
pub mod coach;
pub mod learning;
pub mod update;

use serde::Serialize;
use std::path::PathBuf;
use tauri::Manager;

#[derive(Clone, Serialize)]
pub struct AppStatus {
    pub app_version: String,
    pub schema_version: i64,
    pub data_dir: String,
    pub db_file: String,
    pub applied_migrations: Vec<String>,
}

pub struct AppState {
    data_dir: PathBuf,
    db_path: PathBuf,
    backup_dir: PathBuf,
    status: AppStatus,
}

pub fn data_dir_from_env_or_app(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let data_dir = match std::env::var("RESEARCH_READER_DATA_DIR") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value),
        _ => app.path().app_data_dir()?,
    };
    std::fs::create_dir_all(&data_dir)?;
    Ok(data_dir)
}

#[tauri::command]
fn app_status(state: tauri::State<'_, AppState>) -> AppStatus {
    state.status.clone()
}

#[tauri::command]
fn import_pdf(
    state: tauri::State<'_, AppState>,
    file_name: String,
    data: Vec<u8>,
    pages: Vec<import::ImportPageInput>,
    suggested_title: Option<String>,
) -> Result<import::ImportOutcome, String> {
    let mut conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    import::import_pdf_with_title(
        &mut conn,
        &state.data_dir,
        &file_name,
        &data,
        &pages,
        suggested_title.as_deref(),
    )
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_documents(state: tauri::State<'_, AppState>) -> Result<Vec<import::DocumentSummary>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    import::list_documents(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
fn document_pages(
    state: tauri::State<'_, AppState>,
    document_id: String,
) -> Result<Vec<import::PageSummary>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    import::document_pages(&conn, &document_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_document_blocks(
    state: tauri::State<'_, AppState>,
    document_id: String,
    extractor_version: String,
    blocks: Vec<blocks::BlockInput>,
) -> Result<blocks::BlockWriteOutcome, String> {
    let mut conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    blocks::replace_document_blocks(&mut conn, &document_id, &extractor_version, &blocks)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn read_document_pdf(
    state: tauri::State<'_, AppState>,
    document_id: String,
) -> Result<Vec<u8>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    import::read_document_pdf(&conn, &state.data_dir, &document_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_anchor(
    state: tauri::State<'_, AppState>,
    document_id: String,
    anchor: serde_json::Value,
    kind: Option<String>,
    note: Option<String>,
    guess_text: Option<String>,
) -> Result<anchors::AnchorRecord, String> {
    let mut conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    anchors::save_anchor(
        &mut conn,
        &document_id,
        &anchor,
        kind.as_deref(),
        note.as_deref(),
        guess_text.as_deref(),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_anchors(
    state: tauri::State<'_, AppState>,
    document_id: String,
) -> Result<Vec<anchors::AnchorRecord>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    anchors::list_anchors(&conn, &document_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_anchor(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    anchors::delete_anchor(&conn, &id).map_err(|e| e.to_string())
}

/// P1-05 QA harness output: write geometry gate report under the app data dir.
/// This is a test/evidence command; it does not alter business tables.
#[tauri::command]
fn save_p1_05_evidence(
    state: tauri::State<'_, AppState>,
    document_id: String,
    report: serde_json::Value,
) -> Result<String, String> {
    let dir = state.data_dir.join("p1-05");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe_id: String = document_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let path = dir.join(format!("geometry-{safe_id}.json"));
    std::fs::write(&path, serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn qa_config() -> serde_json::Value {
    serde_json::json!({
        "autoGeometry": std::env::var("RESEARCH_READER_QA_AUTO_GEOMETRY").map(|v| v == "1").unwrap_or(false),
        "autoDocument": std::env::var("RESEARCH_READER_QA_DOCUMENT").ok().filter(|v| !v.trim().is_empty())
    })
}

// ---- P1-07 reading sessions / settings / learning events ----

#[tauri::command]
fn start_reading_session(
    state: tauri::State<'_, AppState>,
    document_id: String,
    goal_text: String,
    mode_override: Option<String>,
) -> Result<sessions::ReadingSession, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?.0;
    sessions::start_session(&conn, &document_id, &goal_text, mode_override.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_active_reading_session(state: tauri::State<'_, AppState>, document_id: String) -> Result<Option<sessions::ReadingSession>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::active_session(&conn, &document_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_reading_sessions(state: tauri::State<'_, AppState>, document_id: String) -> Result<Vec<sessions::ReadingSession>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::list_sessions(&conn, &document_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_reading_mode(state: tauri::State<'_, AppState>, session_id: String, mode: String) -> Result<sessions::ReadingSession, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::set_current_mode(&conn, &session_id, &mode).map_err(|e| e.to_string())
}

#[tauri::command]
fn end_reading_session(state: tauri::State<'_, AppState>, session_id: String, outcome: String) -> Result<sessions::ReadingSession, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::end_session(&conn, &session_id, &outcome).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_phase1_settings(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    Ok(serde_json::Value::Object(sessions::read_settings(&conn).map_err(|e| e.to_string())?))
}

#[tauri::command]
fn set_next_session_mode_pref(state: tauri::State<'_, AppState>, mode: Option<String>) -> Result<(), String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::set_next_session_mode(&conn, mode.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command]
fn record_learning_event(state: tauri::State<'_, AppState>, event: sessions::EventInput) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::record_event(&conn, &event).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_learning_events(state: tauri::State<'_, AppState>, session_id: String) -> Result<Vec<sessions::LearningEvent>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::list_events(&conn, &session_id).map_err(|e| e.to_string())
}

// ---- P1-08 provider/key-ref boundary ----

#[tauri::command]
fn configure_provider(state: tauri::State<'_, AppState>, config: credentials::ProviderConfig) -> Result<credentials::ProviderRow, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    credentials::configure_provider(&conn, &config)
}

#[tauri::command]
fn list_providers(state: tauri::State<'_, AppState>) -> Result<Vec<credentials::ProviderRow>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    credentials::list_providers(&conn)
}

#[tauri::command]
fn phase1_capabilities(state: tauri::State<'_, AppState>) -> Result<credentials::CapabilityPlan, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    credentials::capability_plan(&conn)
}

// ---- Phase 2: reference library, curation, provider UI commands ----

#[tauri::command]
fn list_reference_items(state: tauri::State<'_, AppState>, include_disabled: Option<bool>) -> Result<Vec<reference::ReferenceItem>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    reference::list_reference_items(&conn, include_disabled.unwrap_or(true))
}

#[tauri::command]
fn add_manual_reference(state: tauri::State<'_, AppState>, input: reference::ManualEntryInput) -> Result<reference::ReferenceItem, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    reference::insert_manual_entry(&conn, &input)
}

#[tauri::command]
fn promote_favorite_highlight(state: tauri::State<'_, AppState>, highlight_id: String) -> Result<reference::ReferenceItem, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    reference::promote_favorite_highlight(&conn, &highlight_id)
}

#[tauri::command]
fn set_reference_enabled_cmd(state: tauri::State<'_, AppState>, id: String, enabled: bool) -> Result<reference::ReferenceItem, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    reference::set_reference_enabled(&conn, &id, enabled)
}

// ---- v0.3: built-in open-license knowledge pack, favorites, argument trio ----

#[tauri::command]
fn knowledge_pack_status_cmd(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    knowledge::status(&conn)
}

#[tauri::command]
fn knowledge_pack_items_cmd(
    state: tauri::State<'_, AppState>,
    filter: Option<knowledge::KnowledgeItemFilter>,
) -> Result<Vec<reference::ReferenceItem>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    knowledge::items(&conn, &filter.unwrap_or_default())
}

#[tauri::command]
fn knowledge_pack_check_update_cmd(state: tauri::State<'_, AppState>, manifest_url: String) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    knowledge::check_update(&conn, &manifest_url)
}

#[tauri::command]
fn knowledge_pack_apply_update_cmd(
    state: tauri::State<'_, AppState>,
    manifest_url: String,
    expected_version: String,
    confirmed: bool,
) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    knowledge::apply_update(&conn, &manifest_url, &expected_version, confirmed)
}

#[tauri::command]
fn knowledge_pack_rollback_cmd(state: tauri::State<'_, AppState>, version: String, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    knowledge::rollback(&conn, &version, confirmed)
}

#[tauri::command]
fn favorite_from_reading_cmd(
    state: tauri::State<'_, AppState>,
    request: reference::FavoriteFromReadingInput,
) -> Result<reference::ReferenceItem, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    reference::favorite_from_reading(&conn, &request)
}

#[tauri::command]
fn get_argument_trio_cmd(
    state: tauri::State<'_, AppState>,
    document_id: String,
    block_id: Option<String>,
) -> Result<Option<argument_trio::ArgumentTrio>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    argument_trio::get(&conn, &document_id, block_id.as_deref())
}

#[tauri::command]
fn save_argument_trio_cmd(
    state: tauri::State<'_, AppState>,
    document_id: String,
    block_id: Option<String>,
    session_id: Option<String>,
    claim: String,
    evidence: String,
    reasoning: String,
) -> Result<argument_trio::ArgumentTrio, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    argument_trio::save(
        &conn,
        &argument_trio::ArgumentTrioInput {
            document_id,
            block_id,
            session_id,
            claim,
            evidence,
            reasoning,
        },
    )
}

#[tauri::command]
fn argument_trio_hints_cmd(claim: String, evidence: String, reasoning: String) -> serde_json::Value {
    argument_trio::hints(&claim, &evidence, &reasoning)
}

#[tauri::command]
fn retrieve_references(state: tauri::State<'_, AppState>, request: reference::RetrievalRequest) -> Result<reference::RetrievalResult, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    reference::retrieve(&conn, &request)
}

#[tauri::command]
fn run_retrieval_curation_cmd(state: tauri::State<'_, AppState>, request: reference::RetrievalRequest) -> Result<skills::RunOutcome, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let provider_row = credentials::get_provider(&conn, "chat")?;
    let secret = match provider_row.as_ref().and_then(|p| p.key_ref.as_deref()) {
        Some(kref) => provider::read_provider_secret(kref)?,
        None => None,
    };
    skills::run_retrieval_curation(&conn, &request, provider_row.as_ref(), secret.as_deref(), &skills::RunOptions { timeout_ms: provider::DEFAULT_TIMEOUT_MS, cancel: None })
}

#[tauri::command]
fn list_skill_runs(state: tauri::State<'_, AppState>, limit: Option<i64>) -> Result<Vec<serde_json::Value>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let lim = limit.unwrap_or(20).clamp(1, 100);
    let mut st = conn.prepare("SELECT id,request_id,skill,status,attempt_count,candidate_set_hash,allowed_reference_ids_json,failure_stage,grounding_status,error_json,validation_errors_json,output_json,latency_ms FROM skill_runs ORDER BY created_at DESC, rowid DESC LIMIT ?1").map_err(|e| e.to_string())?;
    let rows = st.query_map([lim], |r| Ok(serde_json::json!({
        "id": r.get::<_, String>(0)?, "requestId": r.get::<_, String>(1)?, "skill": r.get::<_, String>(2)?,
        "status": r.get::<_, String>(3)?, "attemptCount": r.get::<_, i64>(4)?, "candidateSetHash": r.get::<_, Option<String>>(5)?,
        "allowedReferenceIds": r.get::<_, String>(6)?, "failureStage": r.get::<_, Option<String>>(7)?,
        "groundingStatus": r.get::<_, Option<String>>(8)?, "errorJson": r.get::<_, Option<String>>(9)?,
        "validationErrorsJson": r.get::<_, Option<String>>(10)?, "outputJson": r.get::<_, Option<String>>(11)?,
        "latencyMs": r.get::<_, Option<i64>>(12)?,
    }))).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn list_favorite_highlights(state: tauri::State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let mut st = conn.prepare("SELECT h.id,h.document_id,h.quote,h.created_at,d.title FROM highlights h JOIN documents d ON d.id=h.document_id WHERE h.is_favorite=1 ORDER BY h.created_at DESC").map_err(|e| e.to_string())?;
    let rows = st.query_map([], |r| Ok(serde_json::json!({"id": r.get::<_, String>(0)?, "documentId": r.get::<_, String>(1)?, "quote": r.get::<_, String>(2)?, "createdAt": r.get::<_, String>(3)?, "title": r.get::<_, String>(4)?}))).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_highlight_favorite(state: tauri::State<'_, AppState>, highlight_id: String, is_favorite: bool) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let n = conn.execute("UPDATE highlights SET is_favorite=?1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2", rusqlite::params![if is_favorite {1} else {0}, highlight_id]).map_err(|e| e.to_string())?;
    Ok(n == 1)
}

#[tauri::command]
fn save_provider_config_with_secret(state: tauri::State<'_, AppState>, config: credentials::ProviderConfig, secret: Option<String>) -> Result<credentials::ProviderRow, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    provider::save_provider_with_secret(&conn, &config, secret.as_deref())
}

#[tauri::command]
fn provider_test(state: tauri::State<'_, AppState>, role: String) -> Result<provider::ProviderTestResult, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    provider::test_provider_with_timeout(&conn, &role, std::time::Duration::from_millis(provider::DEFAULT_TIMEOUT_MS))
}

#[tauri::command]
fn provider_secret_present_cmd(state: tauri::State<'_, AppState>, key_ref: String) -> Result<bool, String> {
    let _conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    provider::provider_secret_present(&key_ref)
}

// ---- P3 reading_parse commands ----

#[tauri::command]
fn run_reading_parse_cmd(state: tauri::State<'_, AppState>, request: reading::ReadingParseRequest) -> Result<reading::ReadingRunOutcome, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let provider_row = credentials::get_provider(&conn, "chat")?;
    let secret = match provider_row.as_ref().and_then(|p| p.key_ref.as_deref()) {
        Some(kref) => provider::read_provider_secret(kref)?,
        None => None,
    };
    reading::run_reading_parse(&conn, &request, provider_row.as_ref(), secret.as_deref(), &reading::ReadingRunOptions { timeout_ms: 120_000, cancel: None })
}

#[tauri::command]
fn list_document_blocks(state: tauri::State<'_, AppState>, document_id: String) -> Result<Vec<serde_json::Value>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let mut st = conn.prepare("SELECT id, page_index, order_index, text, kind FROM document_blocks WHERE document_id=?1 ORDER BY page_index, order_index").map_err(|e| e.to_string())?;
    let rows = st.query_map(rusqlite::params![document_id], |r| Ok(serde_json::json!({
        "id": r.get::<_,String>(0)?, "pageIndex": r.get::<_,i64>(1)?, "orderIndex": r.get::<_,i64>(2)?,
        "text": r.get::<_,String>(3)?, "kind": r.get::<_,String>(4)?
    }))).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_highlight_intensive(state: tauri::State<'_, AppState>, highlight_id: String, is_intensive: bool) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let n = conn.execute("UPDATE highlights SET is_intensive=?1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2", rusqlite::params![if is_intensive {1} else {0}, highlight_id]).map_err(|e| e.to_string())?;
    Ok(n == 1)
}

// ---- P4 session goal, trigger policy, paragraph_labels commands ----

#[tauri::command]
fn update_goal_cmd(state: tauri::State<'_, AppState>, session_id: String, goal_text: String) -> Result<sessions::ReadingSession, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::update_goal(&conn, &session_id, &goal_text).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_trigger_policy_cmd(state: tauri::State<'_, AppState>, mode: String, policy: String) -> Result<(), String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    sessions::set_trigger_policy(&conn, &mode, &policy).map_err(|e| e.to_string())
}

#[tauri::command]
fn evaluate_trigger_cmd(state: tauri::State<'_, AppState>, session_id: String, block_ref: String, trigger_kind: String,
    page_index: Option<i64>, block_refs: Option<Vec<String>>, page_indexes: Option<Vec<i64>>, trigger_token: Option<String>) -> Result<triggers::TriggerDecision, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    triggers::evaluate_trigger(&conn, &session_id, &block_ref, &trigger_kind, page_index, block_refs.as_deref(), page_indexes.as_deref(), trigger_token.as_deref())
}

#[tauri::command]
fn dismiss_hint_cmd(state: tauri::State<'_, AppState>, session_id: String, block_ref: String) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    triggers::dismiss_hint(&conn, &session_id, &block_ref)
}

#[tauri::command]
fn list_paragraph_labels_cmd(state: tauri::State<'_, AppState>, session_id: String) -> Result<Vec<paragraph_labels::ParagraphLabel>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    paragraph_labels::list_current_labels(&conn, &session_id)
}

#[tauri::command]
fn save_paragraph_label_cmd(state: tauri::State<'_, AppState>, session_id: String, block_id: String, user_label: String, custom_note: Option<String>) -> Result<paragraph_labels::ParagraphLabel, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    paragraph_labels::save_paragraph_label(&conn, &session_id, &block_id, &user_label, custom_note.as_deref())
}

// ---- Phase 5 postread / self-check / profile / vector-gate commands ----

#[tauri::command]
fn save_postread_output_cmd(state: tauri::State<'_, AppState>, session_id: String, kind: String, content: String, source_refs: Vec<String>, finalize: bool) -> Result<postread::PostreadOutput, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    postread::save_postread_output(&conn, &session_id, &kind, &content, &source_refs, finalize)
}
#[tauri::command]
fn list_postread_outputs_cmd(state: tauri::State<'_, AppState>, session_id: String) -> Result<Vec<postread::PostreadOutput>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    postread::list_postread_outputs(&conn, &session_id)
}
#[tauri::command]
fn get_self_check_state_cmd(state: tauri::State<'_, AppState>, session_id: String) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    self_check::get_state(&conn, &session_id)
}
#[tauri::command]
fn start_self_check_cmd(state: tauri::State<'_, AppState>, session_id: String) -> Result<self_check::SelfCheckAttempt, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    self_check::start_attempt(&conn, &session_id)
}
#[tauri::command]
fn run_self_check_questions_cmd(state: tauri::State<'_, AppState>, attempt_id: String, request_id: String) -> Result<self_check::SelfCheckOutcome, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let prow = credentials::get_provider(&conn, "chat")?; let secret = match prow.as_ref().and_then(|p| p.key_ref.as_deref()) { Some(k) => provider::read_provider_secret(k)?, None => None };
    self_check::run_questions(&conn, &attempt_id, &request_id, prow.as_ref(), secret.as_deref(), &self_check::SelfCheckRunOptions { timeout_ms: 120_000, cancel: None })
}
#[tauri::command]
fn run_self_check_checklist_cmd(state: tauri::State<'_, AppState>, attempt_id: String, request_id: String) -> Result<self_check::SelfCheckOutcome, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let prow = credentials::get_provider(&conn, "chat")?; let secret = match prow.as_ref().and_then(|p| p.key_ref.as_deref()) { Some(k) => provider::read_provider_secret(k)?, None => None };
    self_check::run_checklist(&conn, &attempt_id, &request_id, prow.as_ref(), secret.as_deref(), &self_check::SelfCheckRunOptions { timeout_ms: 120_000, cancel: None })
}
#[tauri::command]
fn save_self_check_answers_cmd(state: tauri::State<'_, AppState>, attempt_id: String, answers: Vec<self_check::SelfCheckAnswer>) -> Result<self_check::SelfCheckAttempt, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    self_check::save_answers(&conn, &attempt_id, &answers)
}
#[tauri::command]
fn save_self_check_marks_cmd(state: tauri::State<'_, AppState>, attempt_id: String, marks: serde_json::Value) -> Result<self_check::SelfCheckAttempt, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let m = marks.as_object().ok_or_else(|| "self_marks_must_be_object".to_string())?;
    self_check::save_self_marks(&conn, &attempt_id, m)
}
#[tauri::command]
fn complete_self_check_attempt_cmd(state: tauri::State<'_, AppState>, attempt_id: String) -> Result<self_check::SelfCheckAttempt, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    self_check::complete_attempt(&conn, &attempt_id)
}
#[tauri::command]
fn skip_self_check_cmd(state: tauri::State<'_, AppState>, session_id: String) -> Result<self_check::SelfCheckAttempt, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    self_check::skip_self_check(&conn, &session_id)
}
#[tauri::command]
fn set_self_check_enabled_cmd(state: tauri::State<'_, AppState>, enabled: bool) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    self_check::set_self_check_enabled(&conn, enabled)
}
#[tauri::command]
fn profile_suggestion_cmd(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    profile::profile(&conn)
}
#[tauri::command]
fn accept_mode_suggestion_cmd(state: tauri::State<'_, AppState>, suggested_mode: String) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    profile::accept_suggestion(&conn, &suggested_mode)
}
#[tauri::command]
fn decline_mode_suggestion_cmd(state: tauri::State<'_, AppState>, suggested_mode: String) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    profile::decline_suggestion(&conn, &suggested_mode)
}
#[tauri::command]
fn fulltext_vector_plan_cmd(state: tauri::State<'_, AppState>, document_id: String) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    embedding::fulltext_vector_plan(&conn, &document_id)
}
#[tauri::command]
fn confirm_fulltext_vectorization_cmd(state: tauri::State<'_, AppState>, document_id: String, expected_blocks: i64, expected_tokens: i64, acknowledged: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    embedding::confirm_fulltext_vectorization(&conn, &document_id, expected_blocks, expected_tokens, acknowledged)
}

#[tauri::command]
fn translation_plan_cmd(state: tauri::State<'_, AppState>, document_id: String, target_language: String, page_from: Option<i64>, page_to: Option<i64>) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    translation::translation_plan(&conn, &document_id, &target_language, page_from, page_to)
}
#[tauri::command]
fn run_translation_cmd(state: tauri::State<'_, AppState>, request: translation::TranslationRunRequest) -> Result<translation::TranslationOutcome, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let prow = credentials::get_provider(&conn, "chat")?; let secret = match prow.as_ref().and_then(|p| p.key_ref.as_deref()) { Some(k) => provider::read_provider_secret(k)?, None => None };
    translation::run_translation(&conn, &request, prow.as_ref(), secret.as_deref(), &translation::TranslationRunOptions { timeout_ms: 120_000, cancel: None })
}
#[tauri::command]
fn get_translation_view_cmd(state: tauri::State<'_, AppState>, document_id: String, target_language: String) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    translation::translation_view(&conn, &document_id, &target_language)
}

// ---- Phase 8 layout-aware translation (OCR rich layout recognition) ----
#[tauri::command]
fn layout_translation_plan_cmd(state: tauri::State<'_, AppState>, request: layout_translation::LayoutPlanRequest) -> Result<layout_translation::LayoutPlan, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    layout_translation::layout_translation_plan(&conn, &state.data_dir, &request)
}
#[tauri::command]
fn layout_translation_run_cmd(state: tauri::State<'_, AppState>, request: layout_translation::LayoutRunRequest) -> Result<layout_translation::LayoutRunOutcome, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    Ok(layout_translation::layout_translation_run(&conn, &state.data_dir, &request))
}

// ---- v0.8 update check / one-click installer (GitHub Releases or simple manifest) ----
#[tauri::command]
fn check_update_cmd(request: update::CheckUpdateRequest) -> update::UpdateCheckOutcome {
    update::check_update(&request)
}
#[tauri::command]
fn install_update_cmd(app: tauri::AppHandle, request: update::InstallUpdateRequest) -> update::InstallUpdateOutcome {
    update::install_update(&app, &request)
}

// ---- Phase 7 export / restore / deletion matrix commands ----
#[tauri::command]
fn export_preview_cmd(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::export_preview(&conn, &state.data_dir).map_err(|e| e.to_string())
}
#[tauri::command]
fn export_profile_cmd(state: tauri::State<'_, AppState>, mode: String, out_path: Option<String>, acknowledged: bool) -> Result<serde_json::Value, String> {
    let out = out_path.filter(|p| !p.trim().is_empty()).map(std::path::PathBuf::from).unwrap_or_else(|| state.data_dir.join("exports").join(format!("research-reader-{mode}-{}.zip", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs())));
    maintenance::export_profile(&state.db_path, &state.data_dir, &out, &mode, acknowledged).map_err(|e| e.to_string())
}
#[tauri::command]
fn restore_precheck_cmd(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    maintenance::restore_precheck(&state.db_path, &state.data_dir).map_err(|e| e.to_string())
}
#[tauri::command]
fn restore_profile_cmd(state: tauri::State<'_, AppState>, zip_path: String) -> Result<serde_json::Value, String> {
    maintenance::restore_profile(&state.db_path, &state.data_dir, &std::path::PathBuf::from(zip_path)).map_err(|e| e.to_string())
}
#[tauri::command]
fn data_preview_cmd(state: tauri::State<'_, AppState>, kind: String, id: Option<String>) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::preview(&conn, &kind, id.as_deref()).map_err(|e| e.to_string())
}
#[tauri::command]
fn delete_document_cmd(state: tauri::State<'_, AppState>, document_id: String, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::delete_document(&conn, &state.data_dir, &document_id, confirmed).map_err(|e| e.to_string())
}
#[tauri::command]
fn delete_reference_cmd(state: tauri::State<'_, AppState>, reference_id: String, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::delete_reference(&conn, &reference_id, confirmed).map_err(|e| e.to_string())
}
#[tauri::command]
fn delete_highlight_cmd(state: tauri::State<'_, AppState>, highlight_id: String, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::delete_highlight(&conn, &highlight_id, confirmed).map_err(|e| e.to_string())
}
#[tauri::command]
fn clear_translations_cmd(state: tauri::State<'_, AppState>, document_id: Option<String>, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::clear_translations(&conn, document_id.as_deref(), confirmed).map_err(|e| e.to_string())
}
#[tauri::command]
fn rebuild_search_indexes_cmd(state: tauri::State<'_, AppState>, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::rebuild_search_indexes(&conn, confirmed).map_err(|e| e.to_string())
}
#[tauri::command]
fn delete_provider_cmd(state: tauri::State<'_, AppState>, role: String, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let mut store = credentials::default_store();
    maintenance::delete_provider(&conn, &role, store.as_mut(), confirmed).map_err(|e| e.to_string())
}
#[tauri::command]
fn clear_workspace_cmd(state: tauri::State<'_, AppState>, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    maintenance::clear_workspace(&conn, &state.data_dir, confirmed).map_err(|e| e.to_string())
}
#[tauri::command]
fn wipe_all_cmd(state: tauri::State<'_, AppState>, confirmed: bool) -> Result<serde_json::Value, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir).map_err(|e| e.to_string())?.0;
    let mut store = credentials::default_store();
    // Only credentials referenced by this profile's provider rows are deleted,
    // so wiping a separate/test profile cannot touch unrelated OS vault entries.
    maintenance::wipe_all(&conn, &state.data_dir, store.as_mut(), confirmed, &[]).map_err(|e| e.to_string())
}

#[tauri::command]
fn coach_selection_cmd(state: tauri::State<'_, AppState>, request: coach::CoachRequest) -> coach::CoachResponse {
    match db::open_and_migrate(&state.db_path, &state.backup_dir) {
        Ok((conn, _)) => coach::run_coach_selection(&conn, &request),
        Err(e) => {
            eprintln!("[coach] open db failed: {e}");
            coach::internal_error(&request)
        }
    }
}

// ---- v0.6 Phase 8: library folders, annotations, word/sentence books, translation marks ----

#[tauri::command]
fn list_folders_cmd(state: tauri::State<'_, AppState>) -> Result<Vec<learning::FolderRecord>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::list_folders(&conn)
}

#[tauri::command]
fn create_folder_cmd(
    state: tauri::State<'_, AppState>,
    name: String,
) -> Result<learning::FolderRecord, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::create_folder(&conn, &name)
}

#[tauri::command]
fn rename_folder_cmd(
    state: tauri::State<'_, AppState>,
    id: String,
    name: String,
) -> Result<learning::FolderRecord, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::rename_folder(&conn, &id, &name)
}

#[tauri::command]
fn delete_folder_cmd(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<learning::FolderDeleteResult, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::delete_folder(&conn, &id)
}

#[tauri::command]
fn move_document_cmd(
    state: tauri::State<'_, AppState>,
    document_id: String,
    folder_id: Option<String>,
) -> Result<import::DocumentSummary, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::move_document(&conn, &document_id, folder_id.as_deref())
}

#[tauri::command]
fn rename_document_cmd(
    state: tauri::State<'_, AppState>,
    document_id: String,
    title: String,
    title_source: Option<String>,
) -> Result<import::DocumentSummary, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::rename_document(&conn, &document_id, &title, title_source.as_deref())
}

#[tauri::command]
fn save_annotation_cmd(
    state: tauri::State<'_, AppState>,
    document_id: String,
    anchor: serde_json::Value,
    kind: Option<String>,
    note: Option<String>,
    guess_text: Option<String>,
    style: Option<String>,
) -> Result<anchors::AnchorRecord, String> {
    let mut conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    anchors::save_annotation(
        &mut conn,
        &document_id,
        &anchor,
        kind.as_deref(),
        note.as_deref(),
        guess_text.as_deref(),
        style.as_deref(),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn update_annotation_note_cmd(
    state: tauri::State<'_, AppState>,
    id: String,
    note: Option<String>,
) -> Result<anchors::AnchorRecord, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    anchors::update_annotation_note(&conn, &id, note.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_word_book_cmd(state: tauri::State<'_, AppState>) -> Result<Vec<learning::WordBookEntry>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::list_word_book(&conn)
}

#[tauri::command]
fn save_word_cmd(
    state: tauri::State<'_, AppState>,
    term: String,
    meaning: String,
    example_text: Option<String>,
    document_id: Option<String>,
    source_title: Option<String>,
    page_index: Option<i64>,
) -> Result<learning::WordBookEntry, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::save_word(
        &conn,
        &learning::WordDraft {
            term,
            meaning,
            example_text,
            document_id,
            source_title,
            page_index,
        },
    )
}

#[tauri::command]
fn delete_word_cmd(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::delete_word(&conn, &id)
}

#[tauri::command]
fn list_sentence_book_cmd(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<learning::SentenceBookEntry>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::list_sentence_book(&conn)
}

#[tauri::command]
fn save_sentence_cmd(
    state: tauri::State<'_, AppState>,
    entry_type: String,
    original_text: String,
    part_label: Option<String>,
    note: Option<String>,
    meaning: Option<String>,
    sentence_text: Option<String>,
    writing_label: Option<String>,
    tags: Option<Vec<String>>,
    document_id: Option<String>,
    source_title: Option<String>,
    page_index: Option<i64>,
) -> Result<learning::SentenceBookEntry, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::save_sentence(
        &conn,
        &learning::SentenceDraft {
            entry_type,
            original_text,
            part_label,
            note,
            meaning,
            sentence_text,
            writing_label,
            tags: tags.unwrap_or_default(),
            document_id,
            source_title,
            page_index,
        },
    )
}

#[tauri::command]
fn delete_sentence_cmd(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::delete_sentence(&conn, &id)
}

#[tauri::command]
fn list_translation_marks_cmd(
    state: tauri::State<'_, AppState>,
    document_id: String,
) -> Result<Vec<learning::TranslationMark>, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::list_translation_marks(&conn, &document_id)
}

#[tauri::command]
fn save_translation_mark_cmd(
    state: tauri::State<'_, AppState>,
    document_id: String,
    block_id: String,
    page_index: i64,
    quote: String,
    start_offset: i64,
    end_offset: i64,
    kind: String,
    note: Option<String>,
) -> Result<learning::TranslationMark, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::save_translation_mark(
        &conn,
        &learning::TranslationMarkDraft {
            document_id,
            block_id,
            page_index,
            quote,
            start_offset,
            end_offset,
            kind,
            note,
        },
    )
}

#[tauri::command]
fn delete_translation_mark_cmd(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    let conn = db::open_and_migrate(&state.db_path, &state.backup_dir)
        .map_err(|e| e.to_string())?
        .0;
    learning::delete_translation_mark(&conn, &id)
}

#[tauri::command]
fn lookup_word_cmd(
    state: tauri::State<'_, AppState>,
    request: coach::WordLookupRequest,
) -> coach::WordLookupResponse {
    match db::open_and_migrate(&state.db_path, &state.backup_dir) {
        Ok((conn, _)) => coach::run_word_lookup(&conn, &request),
        Err(e) => {
            eprintln!("[coach] open db failed: {e}");
            coach::lookup_internal_error(&request)
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let data_dir = data_dir_from_env_or_app(app)?;
            let db_path = data_dir.join(db::DB_FILENAME);
            let backup_dir = data_dir.join("backups");
            let (conn, report) = db::open_and_migrate(&db_path, &backup_dir)?;
            let _ = reference::ensure_builtin_catalog(&conn).map_err(|e| format!("builtin catalog: {e}"))?;
            let seeded = knowledge::ensure_bundled_pack(&conn).map_err(|e| format!("knowledge pack: {e}"))?;
            if seeded > 0 {
                eprintln!("[research-reader] bundled knowledge pack seeded: {seeded} items");
            }
            let applied_migrations: Vec<String> = db::applied_migrations(&conn)?
                .iter()
                .map(|m| format!("{}:{}", m.version, m.name))
                .collect();
            eprintln!(
                "[research-reader] data_dir={} schema_version={} applied={:?} noop={} integrity={} fk_violations={}",
                data_dir.display(),
                report.to_version,
                applied_migrations,
                report.noop,
                report.integrity_check,
                report.foreign_key_violations
            );
            drop(conn);
            app.manage(AppState {
                data_dir: data_dir.clone(),
                db_path: db_path.clone(),
                backup_dir,
                status: AppStatus {
                    app_version: env!("CARGO_PKG_VERSION").to_string(),
                    schema_version: report.to_version,
                    data_dir: data_dir.to_string_lossy().to_string(),
                    db_file: db_path.to_string_lossy().to_string(),
                    applied_migrations,
                },
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_status,
            import_pdf,
            list_documents,
            document_pages,
            save_document_blocks,
            read_document_pdf,
            save_anchor,
            list_anchors,
            delete_anchor,
            save_p1_05_evidence,
            qa_config,
            start_reading_session,
            get_active_reading_session,
            list_reading_sessions,
            set_reading_mode,
            end_reading_session,
            get_phase1_settings,
            set_next_session_mode_pref,
            record_learning_event,
            list_learning_events,
            configure_provider,
            list_providers,
            phase1_capabilities,
            list_reference_items,
            add_manual_reference,
            promote_favorite_highlight,
            set_reference_enabled_cmd,
            knowledge_pack_status_cmd,
            knowledge_pack_items_cmd,
            knowledge_pack_check_update_cmd,
            knowledge_pack_apply_update_cmd,
            knowledge_pack_rollback_cmd,
            favorite_from_reading_cmd,
            get_argument_trio_cmd,
            save_argument_trio_cmd,
            argument_trio_hints_cmd,
            retrieve_references,
            run_retrieval_curation_cmd,
            list_skill_runs,
            list_favorite_highlights,
            set_highlight_favorite,
            save_provider_config_with_secret,
            provider_test,
            provider_secret_present_cmd,
            run_reading_parse_cmd,
            list_document_blocks,
            set_highlight_intensive,
            update_goal_cmd,
            set_trigger_policy_cmd,
            evaluate_trigger_cmd,
            dismiss_hint_cmd,
            list_paragraph_labels_cmd,
            save_paragraph_label_cmd
            ,save_postread_output_cmd
            ,list_postread_outputs_cmd
            ,get_self_check_state_cmd
            ,start_self_check_cmd
            ,run_self_check_questions_cmd
            ,run_self_check_checklist_cmd
            ,save_self_check_answers_cmd
            ,save_self_check_marks_cmd
            ,complete_self_check_attempt_cmd
            ,skip_self_check_cmd
            ,set_self_check_enabled_cmd
            ,profile_suggestion_cmd
            ,accept_mode_suggestion_cmd
            ,decline_mode_suggestion_cmd
            ,fulltext_vector_plan_cmd
            ,confirm_fulltext_vectorization_cmd
            ,translation_plan_cmd
            ,run_translation_cmd
            ,get_translation_view_cmd
            ,layout_translation_plan_cmd
            ,layout_translation_run_cmd
            ,export_preview_cmd
            ,export_profile_cmd
            ,restore_precheck_cmd
            ,restore_profile_cmd
            ,data_preview_cmd
            ,delete_document_cmd
            ,delete_reference_cmd
            ,delete_highlight_cmd
            ,clear_translations_cmd
            ,rebuild_search_indexes_cmd
            ,delete_provider_cmd
            ,clear_workspace_cmd
            ,wipe_all_cmd
            ,coach_selection_cmd
            ,list_folders_cmd
            ,create_folder_cmd
            ,rename_folder_cmd
            ,delete_folder_cmd
            ,move_document_cmd
            ,rename_document_cmd
            ,save_annotation_cmd
            ,update_annotation_note_cmd
            ,list_word_book_cmd
            ,save_word_cmd
            ,delete_word_cmd
            ,list_sentence_book_cmd
            ,save_sentence_cmd
            ,delete_sentence_cmd
            ,list_translation_marks_cmd
            ,save_translation_mark_cmd
            ,delete_translation_mark_cmd
            ,lookup_word_cmd
            ,check_update_cmd
            ,install_update_cmd
        ])
        .run(tauri::generate_context!())
        .expect("error while running Research Reading Workbench");
}
