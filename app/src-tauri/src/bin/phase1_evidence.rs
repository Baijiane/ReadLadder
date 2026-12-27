//! P1-00/P1-01 evidence generator (test-only tool; not part of the product UI).
//!
//! Usage (from app/):
//!   cargo run --bin phase1-evidence -- --out-dir ..\docs\evidence\phase1 --spike-db ..\spike\.data\spike.sqlite3

use research_reader_lib::db::{
    self, DbError, Migration, MigrationReport, DB_FILENAME, MIGRATIONS,
    PHASE1_BUSINESS_TABLES, PHASE2_AND_LATER_TABLES,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone)]
struct Check {
    id: String,
    passed: bool,
    detail: String,
}

impl Check {
    fn new(id: &str, passed: bool, detail: impl Into<String>) -> Self {
        Self {
            id: id.to_string(),
            passed,
            detail: detail.into(),
        }
    }
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn temp_root(tag: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "research-reader-p1-01-{tag}-{}-{}",
        std::process::id(),
        now_millis()
    ));
    fs::create_dir_all(&path).expect("create temp dir");
    path
}

fn cleanup(path: &Path) {
    let _ = fs::remove_dir_all(path);
}

fn insert_document(conn: &Connection, id: &str) {
    conn.execute_batch(&format!(
        "INSERT INTO documents (
            id, title, source_filename, stored_path, sha256, page_count,
            text_layer_status, metadata_origin
         ) VALUES (
            '{id}', 'Evidence document', 'evidence.pdf', 'docs/evidence.pdf',
            '{}', 1, 'ok', 'pdf'
         );
         INSERT INTO document_pages (
            id, document_id, page_index, width_pt, height_pt, has_text_layer,
            extraction_status, extractor_version
         ) VALUES (
            'page_evidence', '{id}', 1, 595.28, 841.89, 1, 'extracted', 'text-layer.v1'
         );",
        db::sha256_hex(format!("{id}:sha").as_bytes())
    ))
    .expect("insert evidence document");
}

fn fts_count(conn: &Connection, query: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH ?1",
        params![query],
        |row| row.get(0),
    )
    .unwrap_or(-1)
}

fn json_path(report: &MigrationReport) -> Value {
    serde_json::to_value(report).unwrap_or(Value::Null)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut out_dir: Option<PathBuf> = None;
    let mut spike_db: Option<PathBuf> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--out-dir" => {
                i += 1;
                out_dir = args.get(i).map(PathBuf::from);
            }
            "--spike-db" => {
                i += 1;
                spike_db = args.get(i).map(PathBuf::from);
            }
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }
    let Some(out_dir) = out_dir else {
        eprintln!("--out-dir is required");
        std::process::exit(2);
    };
    if let Err(error) = run(&out_dir, spike_db.as_deref()) {
        eprintln!("phase1-evidence failed: {error}");
        std::process::exit(1);
    }
}

#[allow(unused_assignments)]
fn run(out_dir: &Path, spike_db: Option<&Path>) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(out_dir)?;
    let mut checks: Vec<Check> = Vec::new();
    let mut failure_notes: Vec<String> = Vec::new();
    let mut generated_at = String::new();
    let mut fresh_report: Option<MigrationReport> = None;
    let mut fresh_snapshot: Option<Value> = None;
    let mut fresh_settings: Vec<Value> = Vec::new();

    // ---- A. fresh migration + schema inventory + runtime checks ----
    let root_a = temp_root("fresh");
    {
        let db_path = root_a.join(DB_FILENAME);
        let backup_dir = root_a.join("backups");
        let (conn, report) = db::open_and_migrate(&db_path, &backup_dir)?;
        generated_at = conn
            .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))
            .unwrap_or_else(|_| "unknown".to_string());
        let snap = db::schema_snapshot(&conn)?;

        checks.push(Check::new(
            "fresh_migration_to_v1",
            report.to_version == 1
                && report.applied.len() == 1
                && report.applied[0].version == 1
                && report.applied[0].name == "0001_phase1_core",
            format!(
                "from={} to={} applied={:?}",
                report.from_version,
                report.to_version,
                report
                    .applied
                    .iter()
                    .map(|a| a.version)
                    .collect::<Vec<_>>()
            ),
        ));
        checks.push(Check::new(
            "fresh_backup_created_before_migration",
            report
                .backup_path
                .as_ref()
                .is_some_and(|p| Path::new(p).exists())
                && report.backup_sha256.as_ref().is_some_and(|s| s.len() == 64),
            format!(
                "backup={:?} sha_len={:?}",
                report.backup_path,
                report.backup_sha256.as_ref().map(|s| s.len())
            ),
        ));
        checks.push(Check::new(
            "journal_mode_wal",
            report.journal_mode.eq_ignore_ascii_case("wal"),
            format!("journal_mode={}", report.journal_mode),
        ));
        checks.push(Check::new(
            "integrity_ok",
            report.integrity_check == "ok" && report.foreign_key_violations == 0,
            format!(
                "integrity={} fk_violations={}",
                report.integrity_check, report.foreign_key_violations
            ),
        ));
        let actual_business: Vec<String> = snap
            .business_tables
            .iter()
            .map(|t| t.name.clone())
            .collect();
        let expected_business: Vec<String> = PHASE1_BUSINESS_TABLES
            .iter()
            .map(|s| s.to_string())
            .collect();
        checks.push(Check::new(
            "exactly_8_business_tables",
            actual_business == expected_business,
            format!("actual={actual_business:?}"),
        ));
        checks.push(Check::new(
            "no_phase2_tables",
            snap.forbidden_phase2_tables_present.is_empty(),
            format!("forbidden_present={:?}", snap.forbidden_phase2_tables_present),
        ));
        checks.push(Check::new(
            "no_reference_views_or_skill_runs",
            snap.views.is_empty(),
            format!("views={:?}", snap.views),
        ));
        checks.push(Check::new(
            "document_blocks_fts_present",
            snap.fts_tables == vec!["document_blocks_fts".to_string()]
                && snap.triggers.len() == 3,
            format!(
                "fts_tables={:?} triggers={:?}",
                snap.fts_tables, snap.triggers
            ),
        ));
        checks.push(Check::new(
            "schema_migrations_and_user_version",
            snap.schema_migrations_present && snap.user_version == 1,
            format!(
                "schema_migrations={} user_version={}",
                snap.schema_migrations_present, snap.user_version
            ),
        ));
        let provider_columns: Vec<String> = snap
            .business_tables
            .iter()
            .find(|t| t.name == "model_providers")
            .map(|t| t.columns.clone())
            .unwrap_or_default();
        checks.push(Check::new(
            "model_providers_has_no_secret_column",
            !provider_columns.iter().any(|c| {
                let c = c.to_ascii_lowercase();
                c.contains("api_key") || c.contains("secret") || c == "key"
            }) && provider_columns.iter().any(|c| c == "key_ref"),
            format!("columns={provider_columns:?}"),
        ));

        let settings_count: i64 = conn.query_row("SELECT COUNT(*) FROM app_settings", [], |r| r.get(0))?;
        {
            let mut stmt = conn.prepare("SELECT key, value_json, updated_at FROM app_settings ORDER BY key")?;
            let rows = stmt.query_map([], |r| {
                Ok(json!({"key": r.get::<_, String>(0)?, "value_json": r.get::<_, String>(1)?, "updated_at": r.get::<_, String>(2)?}))
            })?;
            for row in rows {
                fresh_settings.push(row?);
            }
        }
        checks.push(Check::new(
            "app_settings_defaults_seeded",
            settings_count == 8
                && fresh_settings.iter().all(|s| s["updated_at"].is_string())
                && fresh_settings
                    .iter()
                    .any(|s| s["key"] == "self_check_enabled" && s["value_json"] == "true")
                && fresh_settings
                    .iter()
                    .any(|s| s["key"] == "translation_enabled" && s["value_json"] == "false")
                && fresh_settings
                    .iter()
                    .any(|s| s["key"] == "next_session_mode" && s["value_json"] == "null"),
            format!("settings_count={settings_count} keys={:?}", fresh_settings.iter().map(|s| s["key"].as_str().unwrap_or("")).collect::<Vec<_>>()),
        ));

        // FTS trigger synchronization.
        insert_document(&conn, "doc_evidence");
        let text1 = "The findings show a significant effect.";
        conn.execute(
            "INSERT INTO document_blocks (id, document_id, page_index, order_index, text, text_hash, rects_json, kind, confidence)
             VALUES ('blk_evidence','doc_evidence',1,0,?1,?2,'[]','body',0.9)",
            params![text1, db::sha256_hex(text1.as_bytes())],
        )?;
        let fts_inserted = fts_count(&conn, "findings") == 1;
        conn.execute(
            "UPDATE document_blocks SET text='Revised wording about results.' WHERE id='blk_evidence'",
            [],
        )?;
        let fts_updated_old = fts_count(&conn, "findings");
        let fts_updated_new = fts_count(&conn, "Revised");
        conn.execute("DELETE FROM document_blocks WHERE id='blk_evidence'", [])?;
        let fts_deleted = fts_count(&conn, "Revised");
        checks.push(Check::new(
            "fts_follows_insert_update_delete",
            fts_inserted && fts_updated_old == 0 && fts_updated_new == 1 && fts_deleted == 0,
            format!(
                "inserted_findings_1={fts_inserted} old_after_update={fts_updated_old} new_after_update={fts_updated_new} after_delete={fts_deleted}"
            ),
        ));

        // Key constraints / guard rails.
        let provider_ok = conn
            .execute(
                "INSERT INTO model_providers (id, role, label, base_url, model) VALUES ('p1','chat','Chat','http://localhost:1','m')",
                [],
            )
            .is_ok();
        let provider_dup_rejected = conn
            .execute(
                "INSERT INTO model_providers (id, role, label, base_url, model) VALUES ('p2','chat','Chat 2','http://localhost:1','m')",
                [],
            )
            .is_err();
        checks.push(Check::new(
            "model_providers_role_unique",
            provider_ok && provider_dup_rejected,
            format!("first_ok={provider_ok} duplicate_role_rejected={provider_dup_rejected}"),
        ));

        let ts = "2026-12-25T00:00:00.000Z";
        let session_ok = conn
            .execute(
                "INSERT INTO reading_sessions (id, document_id, goal_text, goal_saved_at, initial_mode, current_mode, status)
                 VALUES ('s1','doc_evidence','goal',?1,'learning','learning','in_progress')",
                params![ts],
            )
            .is_ok();
        let session_dup_rejected = conn
            .execute(
                "INSERT INTO reading_sessions (id, document_id, goal_text, goal_saved_at, initial_mode, current_mode, status)
                 VALUES ('s2','doc_evidence','goal 2',?1,'learning','learning','in_progress')",
                params![ts],
            )
            .is_err();
        checks.push(Check::new(
            "one_in_progress_session_per_document",
            session_ok && session_dup_rejected,
            format!("first_ok={session_ok} second_in_progress_rejected={session_dup_rejected}"),
        ));

        let event_ok = conn
            .execute(
                "INSERT INTO learning_events (id, event_type, dedupe_key) VALUES ('e1','session_started','dedupe-evidence')",
                [],
            )
            .is_ok();
        let event_dup_rejected = conn
            .execute(
                "INSERT INTO learning_events (id, event_type, dedupe_key) VALUES ('e2','session_started','dedupe-evidence')",
                [],
            )
            .is_err();
        checks.push(Check::new(
            "learning_events_dedupe_key_unique",
            event_ok && event_dup_rejected,
            format!("first_ok={event_ok} duplicate_dedupe_rejected={event_dup_rejected}"),
        ));

        let long_text = "x".repeat(1201);
        let long_text_rejected = conn
            .execute(
                "INSERT INTO document_blocks (id, document_id, page_index, order_index, text, text_hash, kind, confidence)
                 VALUES ('blk_long','doc_evidence',1,0,?1,?2,'body',0.5)",
                params![long_text, db::sha256_hex(long_text.as_bytes())],
            )
            .is_err();
        checks.push(Check::new(
            "document_blocks_text_max_1200",
            long_text_rejected,
            format!("1201_chars_rejected={long_text_rejected}"),
        ));

        let bad_anchor = r#"{"schema_version":"anchor.v1","quote":"not the quote"}"#;
        let bad_highlight_rejected = conn
            .execute(
                "INSERT INTO highlights (id, document_id, quote, quote_hash, anchor_json, kind)
                 VALUES ('h_bad','doc_evidence','actual quote',?1,?2,'highlight')",
                params![db::sha256_hex(b"actual quote"), bad_anchor],
            )
            .is_err();
        let good_anchor = r#"{"schema_version":"anchor.v1","quote":"actual quote"}"#;
        let good_highlight_ok = conn
            .execute(
                "INSERT INTO highlights (id, document_id, quote, quote_hash, anchor_json, kind)
                 VALUES ('h_ok','doc_evidence','actual quote',?1,?2,'highlight')",
                params![db::sha256_hex(b"actual quote"), good_anchor],
            )
            .is_ok();
        checks.push(Check::new(
            "highlights_anchor_quote_invariant",
            bad_highlight_rejected && good_highlight_ok,
            format!("mismatched_quote_rejected={bad_highlight_rejected} matching_quote_ok={good_highlight_ok}"),
        ));

        conn.execute("DELETE FROM documents WHERE id='doc_evidence'", [])?;
        let residual_highlights: i64 =
            conn.query_row("SELECT COUNT(*) FROM highlights", [], |r| r.get(0))?;
        let residual_sessions: i64 =
            conn.query_row("SELECT COUNT(*) FROM reading_sessions", [], |r| r.get(0))?;
        checks.push(Check::new(
            "delete_document_cascades_phase1_children",
            residual_highlights == 0 && residual_sessions == 0,
            format!("highlights={residual_highlights} sessions={residual_sessions}"),
        ));

        // Idempotent second migration run (same DB) after data insertion.
        let mut conn = conn;
        let noop = db::apply_migrations(&mut conn, &backup_dir)?;
        let backup_count = fs::read_dir(&backup_dir)?.count();
        checks.push(Check::new(
            "second_run_is_noop_without_new_backup",
            noop.noop && noop.applied.is_empty() && noop.backup_path.is_none() && backup_count == 1,
            format!(
                "noop={} applied={} backup_path={:?} backup_count={backup_count}",
                noop.noop,
                noop.applied.len(),
                noop.backup_path
            ),
        ));

        fresh_report = Some(report);
        fresh_snapshot = Some(serde_json::to_value(&snap)?);
        drop(conn);
    }
    cleanup(&root_a);

    // ---- B. checksum mismatch fails closed ----
    {
        let root = temp_root("checksum");
        let db_path = root.join(DB_FILENAME);
        let backup_dir = root.join("backups");
        let (mut conn, _) = db::open_and_migrate(&db_path, &backup_dir)?;
        conn.execute(
            "UPDATE schema_migrations SET checksum='tampered' WHERE version=1",
            [],
        )?;
        let error = db::apply_migrations(&mut conn, &backup_dir);
        checks.push(Check::new(
            "checksum_tamper_fails_closed",
            matches!(&error, Err(DbError { kind, .. }) if kind == "checksum_mismatch"),
            format!("result={:?}", error.as_ref().map(|r| r.noop).map_err(|e| e.kind.clone())),
        ));
        drop(conn);
        cleanup(&root);
    }

    // ---- C. failed migration rolls back, previous schema/data remain ----
    {
        let root = temp_root("rollback");
        let db_path = root.join(DB_FILENAME);
        let backup_dir = root.join("backups");
        let (mut conn, _) = db::open_and_migrate(&db_path, &backup_dir)?;
        insert_document(&conn, "doc_rollback");
        const V2_FAIL: Migration = Migration {
            version: 2,
            name: "test_fail_v2",
            sql: "CREATE TABLE should_not_exist (id INTEGER); INSERT INTO no_such_table VALUES (1);",
        };
        let catalog = [MIGRATIONS[0].clone(), V2_FAIL];
        let error = db::apply_migrations_with(&mut conn, &catalog, &backup_dir);
        let error_kind = error.as_ref().err().map(|e| e.kind.clone()).unwrap_or_default();
        let bad_table_exists: i64 = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='should_not_exist')",
            [],
            |r| r.get(0),
        )?;
        let versions: Vec<i64> = {
            let mut stmt = conn.prepare("SELECT version FROM schema_migrations ORDER BY version")?;
            let rows = stmt.query_map([], |r| r.get(0))?;
            rows.collect::<Result<Vec<i64>, _>>()?
        };
        let doc_rows: i64 = conn.query_row(
            "SELECT COUNT(*) FROM documents WHERE id='doc_rollback'",
            [],
            |r| r.get(0),
        )?;
        let backups = fs::read_dir(&backup_dir)?.count();
        checks.push(Check::new(
            "failed_migration_rolls_back",
            error_kind == "apply_failed"
                && bad_table_exists == 0
                && versions == vec![1]
                && doc_rows == 1
                && backups >= 2,
            format!(
                "error_kind={error_kind} bad_table_exists={bad_table_exists} versions={versions:?} doc_rows={doc_rows} backups={backups}"
            ),
        ));
        drop(conn);
        cleanup(&root);
    }

    // ---- D. test-only v2 upgrade: backup preserves pre-upgrade data; newer DB refused ----
    {
        let root = temp_root("upgrade");
        let db_path = root.join(DB_FILENAME);
        let backup_dir = root.join("backups");
        let (mut conn, _) = db::open_and_migrate(&db_path, &backup_dir)?;
        insert_document(&conn, "doc_upgrade");
        let first_backup = fs::read_dir(&backup_dir)?.count();
        const V2_TEST: Migration = Migration {
            version: 2,
            name: "test_0002_upgrade",
            sql: "CREATE TABLE p1_test_v2 (id INTEGER PRIMARY KEY); INSERT INTO p1_test_v2(id) VALUES (42);",
        };
        let upgrade_catalog = [MIGRATIONS[0].clone(), V2_TEST];
        let upgrade = db::apply_migrations_with(&mut conn, &upgrade_catalog, &backup_dir)?;
        let backup_exists = upgrade
            .backup_path
            .as_ref()
            .is_some_and(|p| Path::new(p).exists());
        let backup_pre_upgrade_ok = if let Some(path) = &upgrade.backup_path {
            let backup = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            let doc_count: i64 =
                backup.query_row("SELECT COUNT(*) FROM documents WHERE id='doc_upgrade'", [], |r| r.get(0))?;
            let v2_exists: i64 = backup.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='p1_test_v2')",
                [],
                |r| r.get(0),
            )?;
            doc_count == 1 && v2_exists == 0
        } else {
            false
        };
        let live_v2_rows: i64 = conn.query_row("SELECT COUNT(*) FROM p1_test_v2", [], |r| r.get(0))?;
        let upgrade_backups = fs::read_dir(&backup_dir)?.count();
        checks.push(Check::new(
            "upgrade_creates_backup_with_preupgrade_data",
            upgrade.applied.len() == 1
                && upgrade.applied[0].version == 2
                && upgrade.to_version == 2
                && backup_exists
                && backup_pre_upgrade_ok
                && live_v2_rows == 1
                && upgrade_backups == first_backup + 1,
            format!(
                "applied={:?} to_version={} backup_exists={backup_exists} backup_pre_upgrade_ok={backup_pre_upgrade_ok} live_v2_rows={live_v2_rows} backups={upgrade_backups}",
                upgrade.applied.iter().map(|a| a.version).collect::<Vec<_>>(),
                upgrade.to_version
            ),
        ));
        let downgrade_error = db::apply_migrations(&mut conn, &backup_dir);
        checks.push(Check::new(
            "newer_database_refuses_downgrade",
            matches!(&downgrade_error, Err(DbError { kind, .. }) if kind == "newer_database"),
            format!("error={:?}", downgrade_error.as_ref().err().map(|e| e.kind.clone())),
        ));
        let noop = db::apply_migrations_with(&mut conn, &upgrade_catalog, &backup_dir)?;
        checks.push(Check::new(
            "upgrade_rerun_is_noop",
            noop.noop && noop.applied.is_empty(),
            format!("noop={} applied={}", noop.noop, noop.applied.len()),
        ));
        drop(conn);
        cleanup(&root);
    }

    // ---- E. legacy/foreign database is refused without modification ----
    let mut legacy_info = json!(null);
    {
        let root = temp_root("legacy");
        let source_path = spike_db
            .filter(|p| p.exists())
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| {
                let path = root.join("synthetic-legacy.sqlite3");
                let conn = Connection::open(&path).expect("create synthetic legacy");
                conn.execute_batch(
                    "CREATE TABLE documents (id INTEGER PRIMARY KEY, name TEXT);
                     CREATE TABLE chunks (id INTEGER PRIMARY KEY, text TEXT);
                     CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT);
                     INSERT INTO documents(name) VALUES ('old spike');",
                )
                .expect("seed synthetic legacy");
                path
            });
        let source_sha_before = db::sha256_file(&source_path).unwrap_or_default();
        let copied = root.join("legacy-copy.sqlite3");
        if source_path != copied {
            fs::copy(&source_path, &copied)?;
        }
        let copy_sha_before = db::sha256_file(&copied)?;
        let error = db::open_and_migrate(&copied, &root.join("backups"));
        let kind = error.as_ref().err().map(|e| e.kind.clone()).unwrap_or_default();
        let copy_sha_after = db::sha256_file(&copied)?;
        let source_sha_after = db::sha256_file(&source_path).unwrap_or_default();
        let has_schema_migrations: i64 = {
            let conn = Connection::open_with_flags(
                &copied,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='schema_migrations')",
                [],
                |r| r.get(0),
            )?
        };
        let passed = kind == "legacy_or_foreign_database"
            && copy_sha_before == copy_sha_after
            && source_sha_before == source_sha_after
            && has_schema_migrations == 0;
        legacy_info = json!({
            "source": source_path.to_string_lossy(),
            "source_is_real_spike_db": spike_db.is_some_and(|p| p.exists() && p == source_path),
            "source_sha256_before": source_sha_before,
            "source_sha256_after": source_sha_after,
            "copied_db_sha256_before": copy_sha_before,
            "copied_db_sha256_after": copy_sha_after,
            "error_kind": kind,
            "has_schema_migrations_after": has_schema_migrations
        });
        checks.push(Check::new(
            "legacy_phase0_or_foreign_db_refused_unmodified",
            passed,
            format!(
                "kind={kind} copy_hash_unchanged={} source_hash_unchanged={} schema_migrations_absent={}",
                copy_sha_before == copy_sha_after,
                source_sha_before == source_sha_after,
                has_schema_migrations == 0
            ),
        ));
        cleanup(&root);
    }

    let failures: Vec<Value> = checks
        .iter()
        .filter(|c| !c.passed)
        .map(|c| json!({"id": c.id, "detail": c.detail}))
        .collect();
    if !failures.is_empty() {
        failure_notes.push(format!("{} checks failed", failures.len()));
    }
    let passed_count = checks.iter().filter(|c| c.passed).count();
    let overall_pass = failures.is_empty();
    let checks_json: Vec<Value> = checks
        .iter()
        .map(|c| json!({"id": c.id, "passed": c.passed, "detail": c.detail}))
        .collect();

    let inventory = fresh_snapshot.clone().unwrap_or_else(|| json!({}));
    let schema_inventory = json!({
        "schema_version": "p1-01-schema-inventory.v1",
        "generated_at": generated_at,
        "task": "P1-01",
        "phase": "Phase 1",
        "expected_business_tables": PHASE1_BUSINESS_TABLES,
        "forbidden_phase2_plus_tables": PHASE2_AND_LATER_TABLES,
        "expected_business_table_count": 8,
        "actual_business_table_count": inventory.get("business_tables").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
        "snapshot": inventory,
        "app_settings_defaults": fresh_settings,
        "notes": [
            "schema_migrations, document_blocks_fts and FTS5 shadow tables are not business tables.",
            "Phase 2 reference/skill/embedding tables are intentionally not present.",
            "This evidence is from a fresh temporary database, not the user's profile."
        ]
    });
    fs::write(out_dir.join("schema-inventory.json"), serde_json::to_string_pretty(&schema_inventory)?)?;

    let migrations_evidence = json!({
        "schema_version": "p1-01-migrations-evidence.v1",
        "task": "P1-01",
        "generated_at": generated_at,
        "command": "cargo run --bin phase1-evidence -- --out-dir <docs/evidence/phase1> --spike-db <spike/.data/spike.sqlite3>",
        "environment": {
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "crate_version": env!("CARGO_PKG_VERSION")
        },
        "overall_pass": overall_pass,
        "checks_total": checks.len(),
        "checks_passed": passed_count,
        "checks": checks_json,
        "failures": failures,
        "failure_notes": failure_notes,
        "fresh_migration_report": fresh_report.as_ref().map(json_path).unwrap_or(Value::Null),
        "legacy_db_check": legacy_info,
        "scope_notes": [
            "Only P1-00/P1-01 migration + schema foundation is exercised.",
            "This is test-only evidence; no reference tables, Skill calls, API key, embedding or network were used.",
            "P1-02..P1-11 remain not run; do not read this as full Phase 1 acceptance."
        ]
    });
    fs::write(out_dir.join("migrations.json"), serde_json::to_string_pretty(&migrations_evidence)?)?;

    println!(
        "P1-01 evidence: overall_pass={} checks={}/{} out_dir={}",
        overall_pass,
        passed_count,
        checks.len(),
        out_dir.display()
    );
    if !overall_pass {
        for failure in &checks {
            if !failure.passed {
                eprintln!("FAIL {}: {}", failure.id, failure.detail);
            }
        }
        return Err(format!("{} checks failed", failures.len()).into());
    }
    Ok(())
}
