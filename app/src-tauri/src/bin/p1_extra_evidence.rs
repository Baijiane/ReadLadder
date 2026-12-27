//! P1-07/P1-08/P1-09 evidence generator (test-only).
//! Uses a fresh temp SQLite DB and the in-memory/synthetic mock paths; no
//! provider HTTP call, no real API key, no production skill_runs table.

use research_reader_lib::{credentials, db, errors, sessions};
use research_reader_lib::credentials::CredentialStore;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
struct Checks(Vec<Value>);
impl Checks {
    fn add(&mut self, id: &str, passed: bool, detail: impl Into<String>) {
        self.0.push(json!({"id": id, "passed": passed, "detail": detail.into()}));
    }
}

fn temp_root() -> std::path::PathBuf {
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let p = std::env::temp_dir().join(format!("rr_p1_extra_{}_{}", std::process::id(), n));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn main() {
    let mut out = std::path::PathBuf::from(r"..\docs\evidence\phase1\p1-07-08-09-evidence.json");
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|x| x == "--out") {
        if let Some(p) = args.get(i + 1) { out = std::path::PathBuf::from(p); }
    }
    let root = temp_root();
    let data = root.join("data");
    let (conn, _) = db::open_and_migrate(&data.join(db::DB_FILENAME), &data.join("backups")).unwrap();
    let mut checks = Checks::default();
    let doc_id = "doc_p1_extra";
    conn.execute(
        "INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin)
         VALUES(?1,'P1 extra fixture','fixture.pdf','pdfs/fixture.pdf',?2,1,'ok','user')",
        params![doc_id, format!("{:064x}", 0x1234_5678u64)],
    ).unwrap();

    // ---------- P1-07 ----------
    let st = sessions::read_settings(&conn).unwrap();
    checks.add("p1_07_defaults_seeded", st.get("mode.trigger_policy.learning") == Some(&json!("first_or_mark"))
        && st.get("mode.trigger_policy.checking") == Some(&json!("mark_only"))
        && st.get("mode.trigger_policy.independent") == Some(&json!("off"))
        && st.get("next_session_mode") == Some(&json!(null))
        && st.get("self_check_enabled") == Some(&json!(true))
        && st.get("translation_enabled") == Some(&json!(false))
        && st.get("fulltext_vector_enabled") == Some(&json!(false)), "seeded defaults read");
    let empty_goal_err = sessions::start_session(&conn, doc_id, "   ", None).unwrap_err().to_string();
    checks.add("p1_07_empty_goal_rejected", empty_goal_err == "empty_goal", empty_goal_err);
    let s1 = sessions::start_session(&conn, doc_id, "What is the central claim?", None).unwrap();
    checks.add("p1_07_start_session", s1.current_mode == "learning" && s1.initial_mode == "learning"
        && s1.status == "in_progress" && s1.goal_text == "What is the central claim?", format!("{:?}", s1));
    let dup_err = sessions::start_session(&conn, doc_id, "second", None).unwrap_err().to_string();
    checks.add("p1_07_unique_in_progress", dup_err == "session_already_in_progress", dup_err);
    sessions::set_next_session_mode(&conn, Some("independent")).unwrap();
    let after_pref = sessions::get_session(&conn, &s1.id).unwrap().unwrap();
    checks.add("p1_07_next_mode_stored_does_not_mutate_active", after_pref.current_mode == "learning", format!("current={}", after_pref.current_mode));
    let changed = sessions::set_current_mode(&conn, &s1.id, "checking").unwrap();
    checks.add("p1_07_explicit_mode_change_preserves_initial", changed.current_mode == "checking" && changed.initial_mode == "learning", format!("{:?}", changed));
    let hint = sessions::EventInput { session_id: Some(s1.id.clone()), document_id: Some(doc_id.into()), block_id: None,
        event_type: "hint_triggered".into(), dedupe_key: Some(format!("hint:{}", s1.id)), payload: json!({"n":1}) };
    let h1 = sessions::record_event(&conn, &hint).unwrap();
    let h2 = sessions::record_event(&conn, &hint).unwrap();
    let evs = sessions::list_events(&conn, &s1.id).unwrap();
    checks.add("p1_07_event_dedupe", h1 && !h2 && evs.iter().filter(|e| e.event_type == "hint_triggered").count() == 1,
        format!("first={h1} second={h2} event_types={:?}", evs.iter().map(|e| e.event_type.clone()).collect::<Vec<_>>()));
    let completed = sessions::end_session(&conn, &s1.id, "completed").unwrap();
    checks.add("p1_07_complete_sets_ended", completed.status == "completed" && completed.ended_at.is_some(), format!("{:?}", completed));
    let s2 = sessions::start_session(&conn, doc_id, "Next session goal", None).unwrap();
    checks.add("p1_07_next_session_uses_stored_mode", s2.initial_mode == "independent" && s2.current_mode == "independent", format!("{:?}", s2));
    sessions::end_session(&conn, &s2.id, "completed").unwrap();
    let s3 = sessions::start_session(&conn, doc_id, "Third goal", Some("checking")).unwrap();
    checks.add("p1_07_explicit_override", s3.current_mode == "checking", format!("{:?}", s3));
    sessions::end_session(&conn, &s3.id, "abandoned").unwrap();
    let s4 = sessions::start_session(&conn, doc_id, "Fourth goal", None).unwrap();
    checks.add("p1_07_stored_mode_is_reusable", s4.current_mode == "independent", format!("{:?}", s4));
    sessions::end_session(&conn, &s4.id, "completed").unwrap();
    let all_sessions = sessions::list_sessions(&conn, doc_id).unwrap();
    checks.add("p1_07_session_history_retained", all_sessions.len() == 4, format!("count={}", all_sessions.len()));

    // ---------- P1-08 ----------
    let cols: Vec<String> = conn.prepare("PRAGMA table_info(model_providers)").unwrap()
        .query_map([], |r| r.get::<_, String>(1)).unwrap().map(|r| r.unwrap()).collect();
    checks.add("p1_08_no_api_key_column", !cols.iter().any(|c| c == "api_key" || c.to_ascii_lowercase().contains("apikey")), format!("columns={cols:?}"));
    let mut mock = credentials::MockCredentialStore::new();
    let secret = "synthetic-p1-08-test-secret-not-real";
    mock.set_secret("chat_ref", secret).unwrap();
    let got = mock.get_secret("chat_ref").unwrap();
    let no_log = !mock.contain_secret(secret) && !mock.call_log.iter().any(|x| x.contains(secret));
    mock.delete_secret("chat_ref").unwrap();
    checks.add("p1_08_mock_store_roundtrip_no_secret_log", got.as_deref() == Some(secret) && no_log && mock.get_secret("chat_ref").unwrap().is_none(), "set/get/delete; call_log has no secret");
    let os_result = { let mut store = credentials::default_store(); let target = credentials::credential_target(&format!("p1_08_evidence_{}", std::process::id()));
        let set = store.set_secret(&target, "synthetic-os-roundtrip-not-real").map_err(|e| e.to_string());
        let read = store.get_secret(&target).map_err(|e| e.to_string());
        let del = store.delete_secret(&target).map_err(|e| e.to_string());
        json!({"set": set.is_ok(), "read_is_synthetic": read.as_ref().ok().and_then(|x| x.as_deref()) == Some("synthetic-os-roundtrip-not-real"), "delete": del.is_ok(), "error": set.err()}) };
    checks.add("p1_08_os_credential_store_synthetic_roundtrip", os_result["set"] == true && os_result["read_is_synthetic"] == true && os_result["delete"] == true, os_result.to_string());
    let chat = credentials::ProviderConfig { role:"chat".into(), label:"Local mock chat".into(), base_url:"https://example.invalid".into(), model:"mock-chat".into(), key_ref:Some("chat_ref".into()), dimension:None, enabled:true };
    credentials::configure_provider(&conn, &chat).unwrap();
    let plan_chat = credentials::capability_plan(&conn).unwrap();
    checks.add("p1_08_chat_only_fts_only", plan_chat.chat_ready && !plan_chat.embedding_ready && plan_chat.retrieval_mode == "fts_only" && !plan_chat.vector_search_enabled, serde_json::to_string(&plan_chat).unwrap());
    let emb = credentials::ProviderConfig { role:"embedding".into(), label:"Local mock embedding".into(), base_url:"https://example.invalid".into(), model:"mock-embed".into(), key_ref:Some("embed_ref".into()), dimension:Some(32), enabled:true };
    credentials::configure_provider(&conn, &emb).unwrap();
    let cprov = credentials::get_provider(&conn, "chat").unwrap().unwrap();
    let eprov = credentials::get_provider(&conn, "embedding").unwrap().unwrap();
    checks.add("p1_08_roles_key_refs_independent", cprov.key_ref.as_deref() == Some("chat_ref") && eprov.key_ref.as_deref() == Some("embed_ref") && cprov.id != eprov.id, format!("chat={} embedding={}", cprov.key_ref.unwrap_or_default(), eprov.key_ref.unwrap_or_default()));
    let plan_both = credentials::capability_plan(&conn).unwrap();
    checks.add("p1_08_embedding_ready_does_not_enable_vector_phase1", plan_both.embedding_ready && plan_both.retrieval_mode == "fts_only" && !plan_both.vector_search_enabled, serde_json::to_string(&plan_both).unwrap());
    let providers_count: i64 = conn.query_row("SELECT count(*) FROM model_providers", [], |r| r.get(0)).unwrap();
    checks.add("p1_08_two_role_rows", providers_count == 2, format!("rows={providers_count}"));

    // ---------- P1-09 ----------
    let mut run_checks = Vec::new();
    for (name, replies) in [
        ("transport_no_retry", vec![errors::MockReply::TransportError("mock reset".into()), errors::MockReply::Success(json!({"ok":true}))]),
        ("timeout_no_retry", vec![errors::MockReply::Timeout, errors::MockReply::Success(json!({"ok":true}))]),
        ("cancel_no_retry", vec![errors::MockReply::Cancelled, errors::MockReply::Success(json!({"ok":true}))]),
        ("parse_then_success_one_repair", vec![errors::MockReply::ParseError("not json".into()), errors::MockReply::Success(json!({"ok":true}))]),
        ("validate_then_success_one_repair", vec![errors::MockReply::ValidationError("missing field".into()), errors::MockReply::Success(json!({"ok":true}))]),
        ("parse_twice_then_fail", vec![errors::MockReply::ParseError("bad".into()), errors::MockReply::ParseError("still bad".into()), errors::MockReply::Success(json!({"ok":true}))]),
        ("validation_twice_then_fail", vec![errors::MockReply::ValidationError("bad".into()), errors::MockReply::ValidationError("still bad".into()), errors::MockReply::Success(json!({"ok":true}))]),
    ] {
        let r = errors::run_mock_skill(replies, None, name);
        run_checks.push(json!({"scenario": name, "state": r.state, "attempts": r.attempts, "repairs": r.repairs, "terminalError": r.terminal_error, "repairRequests": r.repair_requests.len(), "inMemoryOnly": r.in_memory_only, "attemptLog": r.attempt_log}));
        let ok = match name {
            "transport_no_retry" => r.state == errors::RunState::Failed && r.attempts == 1 && r.repairs == 0 && r.terminal_error == Some(errors::ErrorClass::Transport),
            "timeout_no_retry" => r.state == errors::RunState::Failed && r.attempts == 1 && r.repairs == 0 && r.terminal_error == Some(errors::ErrorClass::Timeout),
            "cancel_no_retry" => r.state == errors::RunState::Failed && r.attempts == 1 && r.repairs == 0 && r.terminal_error == Some(errors::ErrorClass::Cancelled),
            "parse_then_success_one_repair" | "validate_then_success_one_repair" => r.state == errors::RunState::Succeeded && r.attempts == 2 && r.repairs == 1,
            _ => r.state == errors::RunState::Failed && r.attempts == 2 && r.repairs == 1,
        };
        checks.add(&format!("p1_09_{name}"), ok, format!("state={:?} attempts={} repairs={}", r.state, r.attempts, r.repairs));
    }
    let skill_runs_tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='skill_runs'", [], |r| r.get(0)).unwrap();
    checks.add("p1_09_no_production_skill_runs_table", skill_runs_tables == 0, format!("tables={skill_runs_tables}; records are in-memory test-only"));
    let all_tables: Vec<String> = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").unwrap()
        .query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
    checks.add("phase1_no_phase2_tables", !all_tables.iter().any(|n| n.contains("skill_run") || n.contains("reference") || n.contains("vector")), format!("tables={all_tables:?}"));

    let passed = checks.0.iter().all(|c| c["passed"] == true);
    let report = json!({
        "schema_version": "p1-07-08-09-evidence.v1",
        "generated_at": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(),
        "all_checks_pass": passed,
        "checks_total": checks.0.len(), "checks_passed": checks.0.iter().filter(|c| c["passed"] == true).count(),
        "checks": checks.0,
        "p1_09_runs": run_checks,
        "notes": ["P1-07 runs against a fresh temp DB with a synthetic document; the SessionPanel UI uses these commands in the real app.", "P1-08 OS credential store test used a synthetic non-secret string and deleted it; the mock store never logs secrets. No real API key or provider request.", "P1-09 uses local scripted mock replies; no production skill_runs table; records live in memory only. Transport/timeout/cancel are terminal and never auto-retry; parse/validate allows at most one repair."]
    });
    std::fs::write(&out, serde_json::to_string_pretty(&report).unwrap() + "\n").unwrap();
    println!("{}", serde_json::to_string(&json!({"checks": report["checks_total"], "passed": report["checks_passed"], "all_checks_pass": report["all_checks_pass"], "out": out})).unwrap());
    // best-effort cleanup (keep DB file only if cleanup fails)
    drop(conn);
    let _ = std::fs::remove_dir_all(&root);
}
