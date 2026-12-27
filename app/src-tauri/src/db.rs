//! Phase 1 database foundation: versioned migrations, backups, schema inventory.
//!
//! Phase 1 v1 creates only the 8 approved business tables plus the derived
//! `document_blocks_fts` index.  Reference-library tables (`reference_items`,
//! `skill_runs`, `embeddings`, `embedding_jobs`) are intentionally absent.

use rusqlite::{params, Connection};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DB_FILENAME: &str = "research-reader.sqlite3";
pub const SCHEMA_MIGRATIONS_TABLE: &str = "schema_migrations";
pub const SCHEMA_VERSION: i64 = 7;

/// The eight Phase 1 business tables (in dependency order for evidence).
pub const PHASE1_BUSINESS_TABLES: [&str; 8] = [
    "app_settings",
    "model_providers",
    "documents",
    "document_pages",
    "document_blocks",
    "reading_sessions",
    "highlights",
    "learning_events",
];

/// Phase 2 adds these four business tables. `reference_items` is the single
/// reference-library source; views and `reference_items_fts` are derived.
pub const PHASE2_BUSINESS_TABLES: [&str; 4] = [
    "reference_items",
    "skill_runs",
    "embedding_jobs",
    "embeddings",
];

/// Phase 4 authorizes exactly one new table: paragraph_labels (user-owned
/// paragraph function labels; AI comparisons attach only to the current row).
pub const PHASE4_BUSINESS_TABLES: [&str; 1] = ["paragraph_labels"];

/// Phase 5 authorizes exactly two new tables: postread_outputs and
/// self_check_attempts. No translations/other tables.
pub const PHASE5_BUSINESS_TABLES: [&str; 2] = ["postread_outputs", "self_check_attempts"];

/// Phase 6 authorizes exactly one new table: translations (block-level cache;
/// never reference/grounding/vector input; original text untouched).
pub const PHASE6_BUSINESS_TABLES: [&str; 1] = ["translations"];

/// Phase 7 / v0.3 authorizes two knowledge-pack metadata tables only:
/// `knowledge_packs` (versioned manifest/snapshot registry) and
/// `knowledge_pack_imports` (audit log). Article excerpts and their license
/// fields remain rows in `reference_items` — there is no parallel reference
/// store or retrieval channel.
pub const PHASE7_KNOWLEDGE_TABLES: [&str; 2] = ["knowledge_packs", "knowledge_pack_imports"];

/// Phase 8 / v0.6 authorizes four learning/organization tables:
/// `folders`, `word_book_entries`, `sentence_book_entries` and
/// `translation_marks`. Annotation styles and title provenance ride along as
/// additive columns on `highlights` / `documents` (no table rebuild).
pub const PHASE8_LEARNING_TABLES: [&str; 4] = [
    "folders",
    "word_book_entries",
    "sentence_book_entries",
    "translation_marks",
];

/// Tables that must NOT exist in a Phase 1 database.
pub const PHASE2_AND_LATER_TABLES: [&str; 14] = [
    "reference_items",
    "skill_runs",
    "embeddings",
    "embedding_jobs",
    "paragraph_labels",
    "postread_outputs",
    "self_check_attempts",
    "translations",
    "knowledge_packs",
    "knowledge_pack_imports",
    "folders",
    "word_book_entries",
    "sentence_book_entries",
    "translation_marks",
];

#[derive(Debug, Clone)]
pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
}

impl Migration {
    pub fn checksum(&self) -> String {
        sha256_hex(self.sql.as_bytes())
    }
}

pub const MIGRATIONS: &[Migration] = &[Migration {
    version: 1,
    name: "0001_phase1_core",
    sql: include_str!("../migrations/0001_phase1_core.sql"),
}, Migration {
    version: 2,
    name: "0002_phase2_reference",
    sql: include_str!("../migrations/0002_phase2_reference.sql"),
}, Migration {
    version: 3,
    name: "0003_phase4_paragraph_labels",
    sql: include_str!("../migrations/0003_phase4_paragraph_labels.sql"),
}, Migration {
    version: 4,
    name: "0004_phase5_postread_selfcheck",
    sql: include_str!("../migrations/0004_phase5_postread_selfcheck.sql"),
}, Migration {
    version: 5,
    name: "0005_phase6_translations",
    sql: include_str!("../migrations/0005_phase6_translations.sql"),
}, Migration {
    version: 6,
    name: "0006_v03_knowledge_base",
    sql: include_str!("../migrations/0006_v03_knowledge_base.sql"),
}, Migration {
    version: 7,
    name: "0007_v06_learning",
    sql: include_str!("../migrations/0007_v06_learning.sql"),
}];

#[derive(Debug, Clone, Serialize)]
pub struct AppliedMigration {
    pub version: i64,
    pub name: String,
    pub checksum: String,
    pub applied_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MigrationReport {
    pub from_version: i64,
    pub to_version: i64,
    pub noop: bool,
    pub applied: Vec<AppliedMigration>,
    pub backup_path: Option<String>,
    pub backup_sha256: Option<String>,
    pub journal_mode: String,
    pub foreign_key_violations: usize,
    pub integrity_check: String,
    pub db_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DbError {
    pub kind: String,
    pub message: String,
}

impl DbError {
    pub fn new(kind: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            message: message.into(),
        }
    }
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for DbError {}

pub type DbResult<T> = Result<T, DbError>;

fn err(kind: &str, context: &str, e: impl fmt::Display) -> DbError {
    DbError::new(kind, format!("{context}: {e}"))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn sha256_file(path: &Path) -> DbResult<String> {
    let bytes = fs::read(path).map_err(|e| err("io", &format!("read {}", path.display()), e))?;
    Ok(sha256_hex(&bytes))
}

fn table_exists(conn: &Connection, name: &str) -> DbResult<bool> {
    let exists: i64 = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            params![name],
            |row| row.get(0),
        )
        .map_err(|e| err("sql", "check sqlite_master", e))?;
    Ok(exists != 0)
}

fn user_table_names(conn: &Connection) -> DbResult<Vec<String>> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(|e| err("sql", "prepare table list", e))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| err("sql", "query table list", e))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row.map_err(|e| err("sql", "read table list", e))?);
    }
    Ok(names)
}

fn has_any_application_tables(conn: &Connection) -> DbResult<bool> {
    Ok(!user_table_names(conn)?.is_empty())
}

fn journal_mode(conn: &Connection) -> DbResult<String> {
    conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .map_err(|e| err("sql", "read journal_mode", e))
}

fn set_wal(conn: &Connection) -> DbResult<String> {
    let mode: String = conn
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .map_err(|e| err("sql", "set journal_mode=WAL", e))?;
    conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;")
        .map_err(|e| err("sql", "set SQLite pragmas", e))?;
    Ok(mode)
}

fn verify_database(conn: &Connection) -> DbResult<(usize, String)> {
    let mut fk_stmt = conn
        .prepare("PRAGMA foreign_key_check")
        .map_err(|e| err("integrity", "prepare foreign_key_check", e))?;
    let fk_rows = fk_stmt
        .query_map([], |_| Ok(()))
        .map_err(|e| err("integrity", "run foreign_key_check", e))?;
    let mut fk_count = 0usize;
    for row in fk_rows {
        row.map_err(|e| err("integrity", "read foreign_key_check", e))?;
        fk_count += 1;
    }
    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|e| err("integrity", "run integrity_check", e))?;
    Ok((fk_count, integrity))
}

fn ensure_managed_or_empty_database(conn: &Connection) -> DbResult<()> {
    if table_exists(conn, SCHEMA_MIGRATIONS_TABLE)? {
        return Ok(());
    }
    if has_any_application_tables(conn)? {
        let names = user_table_names(conn)?.join(", ");
        return Err(DbError::new(
            "legacy_or_foreign_database",
            format!(
                "refusing to migrate an unmanaged database (no {SCHEMA_MIGRATIONS_TABLE}; tables: {names}). \
                 This includes the Phase 0 spike database; use a new formal database instead."
            ),
        ));
    }
    Ok(())
}

fn current_user_version(conn: &Connection) -> DbResult<i64> {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| err("sql", "read user_version", e))
}

fn read_applied(conn: &Connection) -> DbResult<Vec<AppliedMigration>> {
    let mut stmt = conn
        .prepare(
            "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version",
        )
        .map_err(|e| err("sql", "prepare applied migrations", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(AppliedMigration {
                version: row.get(0)?,
                name: row.get(1)?,
                checksum: row.get(2)?,
                applied_at: row.get(3)?,
            })
        })
        .map_err(|e| err("sql", "query applied migrations", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| err("sql", "read applied migration", e))?);
    }
    Ok(out)
}

/// Read the applied migrations (read-only) for app status / evidence.
pub fn applied_migrations(conn: &Connection) -> DbResult<Vec<AppliedMigration>> {
    read_applied(conn)
}

fn validate_known_migrations(migrations: &[Migration]) -> DbResult<()> {
    let mut last = 0i64;
    for migration in migrations {
        if migration.version <= last {
            return Err(DbError::new(
                "invalid_migration_catalog",
                "migration versions must be strictly increasing",
            ));
        }
        last = migration.version;
    }
    Ok(())
}

fn validate_applied(
    migrations: &[Migration],
    applied: &[AppliedMigration],
) -> DbResult<()> {
    let mut expected_versions = Vec::new();
    for migration in migrations {
        expected_versions.push(migration.version);
    }
    for row in applied {
        let Some(known) = migrations.iter().find(|m| m.version == row.version) else {
            return Err(DbError::new(
                "newer_database",
                format!(
                    "database has migration version {} which this app does not know; refusing downgrade",
                    row.version
                ),
            ));
        };
        if known.name != row.name || known.checksum() != row.checksum {
            return Err(DbError::new(
                "checksum_mismatch",
                format!(
                    "applied migration {} ({}) does not match embedded migration {} ({}); refusing to continue",
                    row.version, row.name, known.name, known.version
                ),
            ));
        }
    }
    let applied_versions: Vec<i64> = applied.iter().map(|row| row.version).collect();
    let prefix: Vec<i64> = expected_versions
        .iter()
        .take(applied_versions.len())
        .copied()
        .collect();
    if applied_versions != prefix {
        return Err(DbError::new(
            "invalid_migration_state",
            format!(
                "applied migration versions {:?} are not a prefix of known versions {:?}",
                applied_versions, expected_versions
            ),
        ));
    }
    Ok(())
}

fn db_file_path(conn: &Connection) -> DbResult<Option<PathBuf>> {
    let mut stmt = conn
        .prepare("PRAGMA database_list")
        .map_err(|e| err("sql", "prepare database_list", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| err("sql", "query database_list", e))?;
    for row in rows {
        let (seq, name, file) = row.map_err(|e| err("sql", "read database_list", e))?;
        if seq == 0 && name == "main" && !file.is_empty() {
            return Ok(Some(PathBuf::from(file)));
        }
    }
    Ok(None)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn make_backup_path(
    db_file: &Path,
    backup_dir: &Path,
    from_version: i64,
    to_version: i64,
) -> PathBuf {
    let stem = db_file
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("research-reader");
    let base = format!(
        "{stem}-pre-v{from_version}-to-v{to_version}-{}",
        now_millis()
    );
    let mut candidate = backup_dir.join(format!("{base}.sqlite3"));
    let mut suffix = 1u32;
    while candidate.exists() {
        candidate = backup_dir.join(format!("{base}-{suffix}.sqlite3"));
        suffix += 1;
    }
    candidate
}

fn backup_database(
    conn: &Connection,
    db_file: &Path,
    backup_dir: &Path,
    from_version: i64,
    to_version: i64,
) -> DbResult<(PathBuf, String)> {
    fs::create_dir_all(backup_dir)
        .map_err(|e| err("backup", &format!("create {}", backup_dir.display()), e))?;
    let backup_path = make_backup_path(db_file, backup_dir, from_version, to_version);
    let backup_string = backup_path
        .to_str()
        .ok_or_else(|| DbError::new("backup", "backup path is not valid UTF-8"))?
        .to_string();
    // VACUUM INTO produces a consistent snapshot, including WAL content.
    conn.execute("VACUUM INTO ?1", params![backup_string])
        .map_err(|e| err("backup", &format!("VACUUM INTO {}", backup_path.display()), e))?;
    let backup_sha = sha256_file(&backup_path)?;
    // Prove the backup is readable before touching the live database.
    let check = Connection::open_with_flags(
        &backup_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| err("backup", "open backup for verification", e))?;
    let (_, integrity) = verify_database(&check)?;
    if integrity != "ok" {
        return Err(DbError::new(
            "backup",
            format!("backup integrity_check returned {integrity}"),
        ));
    }
    Ok((backup_path, backup_sha))
}

/// Apply embedded production migrations.
pub fn apply_migrations(
    conn: &mut Connection,
    backup_dir: &Path,
) -> DbResult<MigrationReport> {
    apply_migrations_with(conn, MIGRATIONS, backup_dir)
}

/// Apply an explicit migration catalog.  Used by tests/evidence to simulate
/// upgrades and failures without putting test migrations in the production DB.
pub fn apply_migrations_with(
    conn: &mut Connection,
    migrations: &[Migration],
    backup_dir: &Path,
) -> DbResult<MigrationReport> {
    validate_known_migrations(migrations)?;
    conn.execute_batch("PRAGMA foreign_keys=ON;")
        .map_err(|e| err("sql", "enable foreign_keys", e))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|e| err("sql", "set busy_timeout", e))?;

    // IMPORTANT: do this before setting WAL or creating anything so an old
    // Phase 0 spike DB / foreign DB is never modified or misidentified.
    ensure_managed_or_empty_database(conn)?;

    let db_file = db_file_path(conn)?;

    // Set WAL only after the legacy/foreign guard and before writes.
    let _ = set_wal(conn)?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            checksum TEXT NOT NULL,
            applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );",
    )
    .map_err(|e| err("sql", "create schema_migrations", e))?;

    let applied = read_applied(conn)?;
    validate_applied(migrations, &applied)?;
    let from_version = applied.last().map(|row| row.version).unwrap_or(0);
    let target_version = migrations.last().map(|m| m.version).unwrap_or(0);
    let pending: Vec<&Migration> = migrations
        .iter()
        .filter(|migration| migration.version > from_version)
        .collect();

    if pending.is_empty() {
        let (fk_count, integrity) = verify_database(conn)?;
        if fk_count > 0 || integrity != "ok" {
            return Err(DbError::new(
                "integrity_failed",
                format!("foreign_key_violations={fk_count}, integrity_check={integrity}"),
            ));
        }
        let current = current_user_version_or_applied(conn, &applied)?;
        return Ok(MigrationReport {
            from_version: current,
            to_version: current,
            noop: true,
            applied: Vec::new(),
            backup_path: None,
            backup_sha256: None,
            journal_mode: journal_mode(conn)?,
            foreign_key_violations: fk_count,
            integrity_check: integrity,
            db_path: db_file
                .as_ref()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
        });
    }

    let db_file = db_file.ok_or_else(|| {
        DbError::new(
            "backup_unavailable",
            "cannot back up an in-memory/temporary database before migrating",
        )
    })?;
    let (backup_path, backup_sha) =
        backup_database(conn, &db_file, backup_dir, from_version, target_version)?;

    let mut applied_now = Vec::new();
    for migration in pending {
        let tx = conn
            .transaction()
            .map_err(|e| err("apply", "begin migration transaction", e))?;
        if let Err(e) = tx.execute_batch(migration.sql) {
            return Err(DbError::new(
                "apply_failed",
                format!(
                    "migration {} ({}) failed and was rolled back: {e}",
                    migration.name, migration.version
                ),
            ));
        }
        let checksum = migration.checksum();
        tx.execute(
            "INSERT INTO schema_migrations (version, name, checksum) VALUES (?1, ?2, ?3)",
            params![migration.version, migration.name, checksum],
        )
        .map_err(|e| err("apply", "record applied migration", e))?;
        tx.execute_batch(&format!("PRAGMA user_version = {};", migration.version))
            .map_err(|e| err("apply", "set user_version", e))?;
        tx.commit()
            .map_err(|e| err("apply", "commit migration transaction", e))?;
        let applied_at: String = conn
            .query_row(
                "SELECT applied_at FROM schema_migrations WHERE version = ?1",
                params![migration.version],
                |row| row.get(0),
            )
            .map_err(|e| err("apply", "read applied_at", e))?;
        applied_now.push(AppliedMigration {
            version: migration.version,
            name: migration.name.to_string(),
            checksum,
            applied_at,
        });
    }

    let (fk_count, integrity) = verify_database(conn)?;
    if fk_count > 0 || integrity != "ok" {
        return Err(DbError::new(
            "integrity_failed",
            format!(
                "post-migration check failed: foreign_key_violations={fk_count}, integrity_check={integrity}; backup at {}",
                backup_path.display()
            ),
        ));
    }
    Ok(MigrationReport {
        from_version,
        to_version: current_user_version(conn)?,
        noop: false,
        applied: applied_now,
        backup_path: Some(backup_path.to_string_lossy().to_string()),
        backup_sha256: Some(backup_sha),
        journal_mode: journal_mode(conn)?,
        foreign_key_violations: fk_count,
        integrity_check: integrity,
        db_path: db_file.to_string_lossy().to_string(),
    })
}

fn current_user_version_or_applied(
    conn: &Connection,
    applied: &[AppliedMigration],
) -> DbResult<i64> {
    let v = current_user_version(conn)?;
    if v > 0 || applied.is_empty() {
        return Ok(v);
    }
    Ok(applied.last().map(|m| m.version).unwrap_or(0))
}

/// Open a database, apply pending migrations, and return the live connection.
pub fn open_and_migrate(
    db_path: &Path,
    backup_dir: &Path,
) -> DbResult<(Connection, MigrationReport)> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| err("io", &format!("create {}", parent.display()), e))?;
    }
    let mut conn = Connection::open(db_path)
        .map_err(|e| err("open", &format!("open {}", db_path.display()), e))?;
    let report = apply_migrations(&mut conn, backup_dir)?;
    Ok((conn, report))
}

#[derive(Debug, Clone, Serialize)]
pub struct TableSnapshot {
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SchemaSnapshot {
    pub business_tables: Vec<TableSnapshot>,
    pub all_user_tables: Vec<String>,
    pub fts_tables: Vec<String>,
    pub fts_shadow_tables: Vec<String>,
    pub views: Vec<String>,
    pub user_indexes: Vec<String>,
    pub triggers: Vec<String>,
    pub forbidden_phase2_tables_present: Vec<String>,
    pub schema_migrations_present: bool,
    pub user_version: i64,
}

/// Read-only inventory used by Phase 1 evidence (not a migration operation).
pub fn schema_snapshot(conn: &Connection) -> DbResult<SchemaSnapshot> {
    let all_user_tables = user_table_names(conn)?;
    let mut fts_tables = Vec::new();
    let mut fts_shadow_tables = Vec::new();
    let mut business_names = Vec::new();
    for expected in PHASE1_BUSINESS_TABLES {
        if all_user_tables.iter().any(|name| name == expected) {
            business_names.push(expected.to_string());
        }
    }
    for expected in PHASE2_BUSINESS_TABLES {
        if all_user_tables.iter().any(|name| name == expected) {
            business_names.push(expected.to_string());
        }
    }
    for expected in PHASE4_BUSINESS_TABLES {
        if all_user_tables.iter().any(|name| name == expected) {
            business_names.push(expected.to_string());
        }
    }
    for expected in PHASE5_BUSINESS_TABLES {
        if all_user_tables.iter().any(|name| name == expected) {
            business_names.push(expected.to_string());
        }
    }
    for expected in PHASE6_BUSINESS_TABLES {
        if all_user_tables.iter().any(|name| name == expected) {
            business_names.push(expected.to_string());
        }
    }
    for expected in PHASE7_KNOWLEDGE_TABLES {
        if all_user_tables.iter().any(|name| name == expected) {
            business_names.push(expected.to_string());
        }
    }
    for expected in PHASE8_LEARNING_TABLES {
        if all_user_tables.iter().any(|name| name == expected) {
            business_names.push(expected.to_string());
        }
    }
    for name in &all_user_tables {
        let is_fts = name == "document_blocks_fts" || name == "reference_items_fts";
        let is_fts_shadow = name.starts_with("document_blocks_fts_") || name.starts_with("reference_items_fts_");
        if is_fts {
            fts_tables.push(name.clone());
        } else if is_fts_shadow {
            fts_shadow_tables.push(name.clone());
        } else if name != SCHEMA_MIGRATIONS_TABLE && !business_names.iter().any(|known| known == name) {
            business_names.push(name.clone());
        }
    }
    fts_shadow_tables.sort();

    let mut business_tables = Vec::new();
    for name in &business_names {
        business_tables.push(TableSnapshot {
            name: name.clone(),
            columns: table_columns(conn, name)?,
        });
    }

    let views = object_names(conn, "view")?;
    let triggers = object_names(conn, "trigger")?;
    let user_indexes = index_names(conn)?;
    let forbidden_phase2_tables_present: Vec<String> = PHASE2_AND_LATER_TABLES
        .iter()
        .filter(|name| all_user_tables.iter().any(|t| t == *name))
        .map(|s| s.to_string())
        .collect();

    Ok(SchemaSnapshot {
        business_tables,
        all_user_tables,
        fts_tables,
        fts_shadow_tables,
        views,
        user_indexes,
        triggers,
        forbidden_phase2_tables_present,
        schema_migrations_present: table_exists(conn, SCHEMA_MIGRATIONS_TABLE)?,
        user_version: current_user_version(conn)?,
    })
}

fn table_columns(conn: &Connection, table: &str) -> DbResult<Vec<String>> {
    let quoted = table.replace('"', "\"\"");
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info(\"{quoted}\")"))
        .map_err(|e| err("sql", "prepare table_info", e))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| err("sql", "query table_info", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| err("sql", "read table_info", e))?);
    }
    Ok(out)
}

fn object_names(conn: &Connection, kind: &str) -> DbResult<Vec<String>> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type=?1 AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(|e| err("sql", "prepare object names", e))?;
    let rows = stmt
        .query_map(params![kind], |row| row.get::<_, String>(0))
        .map_err(|e| err("sql", "query object names", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| err("sql", "read object name", e))?);
    }
    Ok(out)
}

fn index_names(conn: &Connection) -> DbResult<Vec<String>> {
    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map_err(|e| err("sql", "prepare index names", e))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| err("sql", "query index names", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| err("sql", "read index name", e))?);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(0);

    fn temp_root(label: &str) -> PathBuf {
        let id = NEXT_TEST_ID.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "research-reader-p1-test-{label}-{}-{}-{}",
            std::process::id(),
            now_millis(),
            id
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn open_migrated(root: &Path) -> (Connection, MigrationReport) {
        let db_path = root.join("research-reader.sqlite3");
        let backup_dir = root.join("backups");
        open_and_migrate(&db_path, &backup_dir).unwrap()
    }

    fn insert_document(conn: &Connection) -> &'static str {
        conn.execute_batch(
            "INSERT INTO documents (
                id, title, source_filename, stored_path, sha256, page_count,
                text_layer_status, metadata_origin
             ) VALUES (
                'doc_test', 'Test document', 'test.pdf', 'docs/test.pdf',
                'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                1, 'ok', 'pdf'
             );
             INSERT INTO document_pages (
                id, document_id, page_index, width_pt, height_pt, has_text_layer,
                extraction_status, extractor_version
             ) VALUES (
                'page_test', 'doc_test', 1, 595.28, 841.89, 1, 'extracted', 'text-layer.v1'
             );",
        )
        .unwrap();
        "doc_test"
    }

    #[test]
    fn fresh_migration_creates_phase1_phase2_and_phase4_schema() {
        let root = temp_root("fresh");
        let (conn, report) = open_migrated(&root);
        assert!(!report.noop);
        assert_eq!(report.from_version, 0);
        assert_eq!(report.to_version, 7);
        assert_eq!(report.integrity_check, "ok");
        assert_eq!(report.foreign_key_violations, 0);
        assert_eq!(report.applied.len(), 7);
        assert!(report.backup_path.as_ref().is_some_and(|p| Path::new(p).exists()));
        let snap = schema_snapshot(&conn).unwrap();
        assert_eq!(snap.business_tables.len(), 22);
        let names: Vec<&str> = snap.business_tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(&names[..8], &PHASE1_BUSINESS_TABLES);
        assert_eq!(&names[8..12], &PHASE2_BUSINESS_TABLES);
        assert_eq!(&names[12..13], &PHASE4_BUSINESS_TABLES);
        assert_eq!(&names[13..15], &PHASE5_BUSINESS_TABLES);
        assert_eq!(&names[15..16], &PHASE6_BUSINESS_TABLES);
        assert_eq!(&names[16..18], &PHASE7_KNOWLEDGE_TABLES);
        assert_eq!(&names[18..], &PHASE8_LEARNING_TABLES);
        assert_eq!(snap.fts_tables, vec!["document_blocks_fts".to_string(), "reference_items_fts".to_string()]);
        assert_eq!(snap.views.len(), 4);
        assert_eq!(snap.user_version, 7);
        let settings: i64 = conn
            .query_row("SELECT COUNT(*) FROM app_settings", [], |r| r.get(0))
            .unwrap();
        assert_eq!(settings, 8);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn second_migration_run_is_noop_and_has_no_new_backup() {
        let root = temp_root("noop");
        let db_path = root.join("research-reader.sqlite3");
        let backup_dir = root.join("backups");
        let (mut conn, first) = open_and_migrate(&db_path, &backup_dir).unwrap();
        let second = apply_migrations(&mut conn, &backup_dir).unwrap();
        assert!(second.noop);
        assert!(second.applied.is_empty());
        assert!(second.backup_path.is_none());
        assert_eq!(first.to_version, second.to_version);
        let backups = fs::read_dir(&backup_dir).unwrap().count();
        assert_eq!(backups, 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn upgrade_from_v1_preserves_existing_rows_and_creates_v2() {
        let root = temp_root("upgrade-v1-v2");
        let db_path = root.join("research-reader.sqlite3");
        let backup_dir = root.join("backups");
        let mut conn = Connection::open(&db_path).unwrap();
        apply_migrations_with(&mut conn, &[MIGRATIONS[0].clone()], &backup_dir).unwrap();
        insert_document(&conn);
        drop(conn);
        let (conn, report) = open_and_migrate(&db_path, &backup_dir).unwrap();
        assert_eq!(report.from_version, 1);
        assert_eq!(report.to_version, 7);
        assert_eq!(report.applied.len(), 6);
        assert!(report.backup_path.as_ref().is_some_and(|p| Path::new(p).exists()));
        let doc: i64 = conn.query_row("SELECT COUNT(*) FROM documents WHERE id='doc_test'", [], |r| r.get(0)).unwrap();
        let v2: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('reference_items','skill_runs','embeddings','embedding_jobs','paragraph_labels','postread_outputs','self_check_attempts','translations','knowledge_packs','knowledge_pack_imports','folders','word_book_entries','sentence_book_entries','translation_marks')", [], |r| r.get(0)).unwrap();
        let views: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='view'", [], |r| r.get(0)).unwrap();
        assert_eq!(doc, 1); assert_eq!(v2, 14); assert_eq!(views, 4);
        assert_eq!(report.integrity_check, "ok"); assert_eq!(report.foreign_key_violations, 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn checksum_mismatch_fails_closed() {
        let root = temp_root("checksum");
        let db_path = root.join("research-reader.sqlite3");
        let backup_dir = root.join("backups");
        let (mut conn, _) = open_and_migrate(&db_path, &backup_dir).unwrap();
        conn.execute("UPDATE schema_migrations SET checksum='tampered' WHERE version=1", [])
            .unwrap();
        let error = apply_migrations(&mut conn, &backup_dir).unwrap_err();
        assert_eq!(error.kind, "checksum_mismatch");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn failed_migration_rolls_back_and_keeps_backup() {
        let root = temp_root("rollback");
        let db_path = root.join("research-reader.sqlite3");
        let backup_dir = root.join("backups");
        // Start at v1 explicitly so the custom failing v2 catalog is pending.
        let mut conn = Connection::open(&db_path).unwrap();
        apply_migrations_with(&mut conn, &[MIGRATIONS[0].clone()], &backup_dir).unwrap();
        insert_document(&conn);
        const V2_FAIL: Migration = Migration {
            version: 2,
            name: "test_fail_v2",
            sql: "CREATE TABLE should_not_exist (id INTEGER); INSERT INTO no_such_table VALUES (1);",
        };
        let catalog = [MIGRATIONS[0].clone(), V2_FAIL];
        let error = apply_migrations_with(&mut conn, &catalog, &backup_dir).unwrap_err();
        assert_eq!(error.kind, "apply_failed");
        let exists: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='should_not_exist')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(exists, 0);
        let versions: Vec<i64> = {
            let mut stmt = conn
                .prepare("SELECT version FROM schema_migrations ORDER BY version")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(versions, vec![1]);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM documents WHERE id='doc_test'", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(fs::read_dir(&backup_dir).unwrap().count() >= 2);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn legacy_database_is_rejected_without_modification() {
        let root = temp_root("legacy");
        let legacy_path = root.join("spike.sqlite3");
        {
            let conn = Connection::open(&legacy_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE documents (id INTEGER PRIMARY KEY, name TEXT);
                 CREATE TABLE chunks (id INTEGER PRIMARY KEY, text TEXT);
                 CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT);
                 INSERT INTO documents(name) VALUES ('old spike');",
            )
            .unwrap();
        }
        let before = sha256_file(&legacy_path).unwrap();
        let error = open_and_migrate(&legacy_path, &root.join("backups")).unwrap_err();
        assert_eq!(error.kind, "legacy_or_foreign_database");
        let after = sha256_file(&legacy_path).unwrap();
        assert_eq!(before, after);
        let conn = Connection::open(&legacy_path).unwrap();
        let has_migrations: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='schema_migrations')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_migrations, 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn newer_database_is_rejected() {
        let root = temp_root("newer");
        let db_path = root.join("research-reader.sqlite3");
        let backup_dir = root.join("backups");
        let (mut conn, _) = open_and_migrate(&db_path, &backup_dir).unwrap();
        let empty: &[Migration] = &[];
        let error = apply_migrations_with(&mut conn, empty, &backup_dir).unwrap_err();
        assert_eq!(error.kind, "newer_database");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn fts_follows_block_insert_update_delete() {
        let root = temp_root("fts");
        let (conn, _) = open_migrated(&root);
        insert_document(&conn);
        conn.execute(
            "INSERT INTO document_blocks (
                id, document_id, page_index, order_index, text, text_hash, rects_json, kind, confidence
             ) VALUES (?1, 'doc_test', 1, 0, ?2, ?3, '[]', 'body', 0.9)",
            params![
                "blk_test",
                "The findings show a significant effect.",
                sha256_hex(b"The findings show a significant effect.")
            ],
        )
        .unwrap();
        let count = |sql: &str| -> i64 {
            conn.query_row(sql, [], |r| r.get(0)).unwrap()
        };
        assert_eq!(count("SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'findings'"), 1);
        conn.execute("UPDATE document_blocks SET text='Revised wording about results.' WHERE id='blk_test'", []).unwrap();
        assert_eq!(count("SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'findings'"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'Revised'"), 1);
        conn.execute("DELETE FROM document_blocks WHERE id='blk_test'", []).unwrap();
        assert_eq!(count("SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'Revised'"), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn key_constraints_and_cascades_work() {
        let root = temp_root("constraints");
        let (conn, _) = open_migrated(&root);
        insert_document(&conn);
        let ts = "2026-12-25T00:00:00.000Z";
        assert!(conn
            .execute(
                "INSERT INTO model_providers (id, role, label, base_url, model) VALUES ('p1','chat','c','http://localhost','m')",
                [],
            )
            .is_ok());
        assert!(conn
            .execute(
                "INSERT INTO model_providers (id, role, label, base_url, model) VALUES ('p2','chat','c','http://localhost','m')",
                [],
            )
            .is_err());
        assert!(conn
            .execute(
                "INSERT INTO reading_sessions (id, document_id, goal_text, goal_saved_at, initial_mode, current_mode, status) VALUES ('s1','doc_test','goal',?1,'learning','learning','in_progress')",
                params![ts],
            )
            .is_ok());
        assert!(conn
            .execute(
                "INSERT INTO reading_sessions (id, document_id, goal_text, goal_saved_at, initial_mode, current_mode, status) VALUES ('s2','doc_test','goal2',?1,'learning','learning','in_progress')",
                params![ts],
            )
            .is_err());
        assert!(conn
            .execute(
                "INSERT INTO learning_events (id, event_type, dedupe_key) VALUES ('e1','session_started','dedupe-1')",
                [],
            )
            .is_ok());
        assert!(conn
            .execute(
                "INSERT INTO learning_events (id, event_type, dedupe_key) VALUES ('e2','session_started','dedupe-1')",
                [],
            )
            .is_err());
        let too_long = "x".repeat(1201);
        assert!(conn
            .execute(
                "INSERT INTO document_blocks (id, document_id, page_index, order_index, text, text_hash, kind, confidence) VALUES ('b_long','doc_test',1,0,?1,?2,'body',0.5)",
                params![too_long, sha256_hex(too_long.as_bytes())],
            )
            .is_err());
        // A highlight whose anchor quote does not match quote must be rejected.
        let bad_anchor = r#"{"schema_version":"anchor.v1","quote":"other"}"#;
        assert!(conn
            .execute(
                "INSERT INTO highlights (id, document_id, quote, quote_hash, anchor_json, kind) VALUES ('h_bad','doc_test','real quote',?1,?2,'highlight')",
                params![sha256_hex(b"real quote"), bad_anchor],
            )
            .is_err());
        let good_anchor = r#"{"schema_version":"anchor.v1","quote":"real quote"}"#;
        conn.execute(
            "INSERT INTO highlights (id, document_id, quote, quote_hash, anchor_json, kind) VALUES ('h_ok','doc_test','real quote',?1,?2,'highlight')",
            params![sha256_hex(b"real quote"), good_anchor],
        )
        .unwrap();
        conn.execute("DELETE FROM documents WHERE id='doc_test'", []).unwrap();
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM highlights", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM reading_sessions", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        let _ = fs::remove_dir_all(root);
    }
}
