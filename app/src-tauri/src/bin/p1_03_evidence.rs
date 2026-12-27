//! P1-03 evidence generator (test-only tool).
//!
//! Consumes `import-fixtures.json` (PDF.js page metadata) and
//! `extraction-fixtures.json` (shared TS block extractor output), imports real
//! fixture bytes into a temporary DB and verifies stored blocks + FTS.

use research_reader_lib::blocks::{self, BlockInput};
use research_reader_lib::db;
use research_reader_lib::import::{self, ImportPageInput};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn temp_root() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "research-reader-p1-03-evidence-{}-{}",
        std::process::id(),
        now_millis()
    ));
    fs::create_dir_all(&path).expect("create temp root");
    path
}

fn fts_count(conn: &Connection, document_id: &str, query: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM document_blocks_fts f
         JOIN document_blocks b ON b.rowid = f.rowid
         WHERE f.document_blocks_fts MATCH ?1 AND b.document_id = ?2",
        params![query, document_id],
        |r| r.get(0),
    )
    .unwrap_or(-1)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut fixtures_dir = None;
    let mut import_meta = None;
    let mut blocks_meta = None;
    let mut out_dir = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--fixtures-dir" => { i += 1; fixtures_dir = args.get(i).map(PathBuf::from); }
            "--import-metadata" => { i += 1; import_meta = args.get(i).map(PathBuf::from); }
            "--blocks-metadata" => { i += 1; blocks_meta = args.get(i).map(PathBuf::from); }
            "--out-dir" => { i += 1; out_dir = args.get(i).map(PathBuf::from); }
            other => { eprintln!("unknown argument: {other}"); std::process::exit(2); }
        }
        i += 1;
    }
    let (Some(fixtures_dir), Some(import_meta), Some(blocks_meta), Some(out_dir)) =
        (fixtures_dir, import_meta, blocks_meta, out_dir)
    else {
        eprintln!("--fixtures-dir, --import-metadata, --blocks-metadata and --out-dir are required");
        std::process::exit(2);
    };
    if let Err(error) = run(&fixtures_dir, &import_meta, &blocks_meta, &out_dir) {
        eprintln!("p1-03 evidence failed: {error}");
        std::process::exit(1);
    }
}

fn run(
    fixtures_dir: &Path,
    import_meta_path: &Path,
    blocks_meta_path: &Path,
    out_dir: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(out_dir)?;
    let import_meta: Value = serde_json::from_str(&fs::read_to_string(import_meta_path)?)?;
    let blocks_meta: Value = serde_json::from_str(&fs::read_to_string(blocks_meta_path)?)?;
    let import_fixtures = import_meta["fixtures"].as_array().ok_or("import fixtures missing")?;
    let block_fixtures = blocks_meta["fixtures"].as_array().ok_or("block fixtures missing")?;
    let expected_counts: std::collections::BTreeMap<&str, usize> = [
        ("single-column.pdf", 13),
        ("two-column.pdf", 18),
        ("ligature-hyphenation.pdf", 12),
        ("no-text.pdf", 0),
        ("partial-text.pdf", 1),
    ]
    .into_iter()
    .collect();
    let root = temp_root();
    let data_dir = root.join("data");
    let mut conn: Connection = db::open_and_migrate(
        &data_dir.join(db::DB_FILENAME),
        &data_dir.join("backups"),
    )?
    .0;
    let generated_at: String = conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))?;
    let mut checks = Vec::new();
    let mut fixture_results = Vec::new();
    let mut hashes_before = std::collections::BTreeMap::new();
    let mut doc_ids: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for bf in block_fixtures {
        let file = bf["file"].as_str().ok_or("block fixture missing file")?;
        let bytes = fs::read(fixtures_dir.join(file))?;
        let sha = db::sha256_hex(&bytes);
        hashes_before.insert(file.to_string(), sha.clone());
        let parse_ok = bf["parseOk"].as_bool().unwrap_or(false);
        if !parse_ok {
            fixture_results.push(json!({"file": file, "parseOk": false, "blocks": 0}));
            continue;
        }
        let meta = import_fixtures.iter().find(|f| f["file"] == file).ok_or("import metadata missing")?;
        let pages: Vec<ImportPageInput> = serde_json::from_value(meta["pages"].clone())?;
        let blocks: Vec<BlockInput> = serde_json::from_value(bf["blocks"].clone())?;
        let imported = import::import_pdf(&mut conn, &data_dir, file, &bytes, &pages)?;
        let doc_id = imported.document.id.clone();
        doc_ids.insert(file.to_string(), doc_id.clone());
        let write = blocks::replace_document_blocks(
            &mut conn,
            &doc_id,
            bf["extractorVersion"].as_str().unwrap_or(blocks::BLOCK_EXTRACTOR_VERSION),
            &blocks,
        )?;
        let expected = expected_counts.get(file).copied().unwrap_or(usize::MAX);
        let db_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM document_blocks WHERE document_id = ?1",
            params![doc_id],
            |r| r.get(0),
        )?;
        // Validate persisted ordering, lengths, rects and exact text/hash.
        let mut stmt = conn.prepare(
            "SELECT id, page_index, order_index, parent_block_id, text, text_hash, rects_json, kind, confidence
             FROM document_blocks WHERE document_id = ?1 ORDER BY page_index, order_index",
        )?;
        let rows = stmt.query_map(params![doc_id], |r| {
            Ok((
                r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?,
                r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, f64>(8)?,
            ))
        })?;
        let mut stored = Vec::new();
        for row in rows { stored.push(row?); }
        let mut expected_order_ok = true;
        let mut cursor: std::collections::BTreeMap<i64, i64> = std::collections::BTreeMap::new();
        let mut text_ok = stored.len() == blocks.len();
        for (idx, row) in stored.iter().enumerate() {
            let (_, page, order, parent, text, hash, rects_json, _kind, _conf) = row;
            let expected_order = *cursor.get(page).unwrap_or(&0);
            if *order != expected_order { expected_order_ok = false; }
            cursor.insert(*page, expected_order + 1);
            if text.chars().count() > blocks::BLOCK_MAX_CHARS || text.is_empty() || parent.is_some() {
                text_ok = false;
            }
            if db::sha256_hex(text.as_bytes()) != *hash || !rects_json.starts_with('[') { text_ok = false; }
            if idx < blocks.len()
                && (blocks[idx].text.as_str() != text.as_str()
                    || blocks[idx].kind.as_str() != _kind.as_str())
            {
                text_ok = false;
            }
        }
        checks.push(json!({
            "id": format!("blocks_stored_{file}"),
            "passed": write.stored_block_count == expected && db_count == expected as i64 && text_ok && expected_order_ok,
            "detail": format!("expected={expected} stored={} db_count={db_count} text_ok={text_ok} order_ok={expected_order_ok}", write.stored_block_count)
        }));
        let fts_evidence = if expected > 0 {
            let q = if file == "two-column.pdf" {
                "\"left column marker\""
            } else if file == "partial-text.pdf" {
                "Page"
            } else {
                "evidence"
            };
            let hits = fts_count(&conn, &doc_id, q);
            checks.push(json!({"id": format!("fts_hits_{file}"), "passed": hits > 0, "detail": format!("query={q} hits={hits}")}));
            json!({"query": q, "hits": hits})
        } else {
            let hits = fts_count(&conn, &doc_id, "Page");
            checks.push(json!({"id": "fts_empty_no_text", "passed": hits == 0, "detail": format!("no-text fts hits={hits}")}));
            json!({"query": "Page", "hits": hits})
        };
        let per_page: std::collections::BTreeMap<i64, i64> = stored.iter().fold(Default::default(), |mut acc, r| { *acc.entry(r.1).or_default() += 1; acc });
        fixture_results.push(json!({
            "file": file, "documentId": doc_id, "parseOk": true,
            "expectedBlocks": expected, "storedBlocks": db_count,
            "blocksPerPage": per_page, "fts": fts_evidence,
            "textLayerStatus": imported.document.text_layer_status,
            "extractorVersion": write.extractor_version
        }));
    }
    let total_blocks: i64 = conn.query_row("SELECT COUNT(*) FROM document_blocks", [], |r| r.get(0))?;
    let headings: i64 = conn.query_row("SELECT COUNT(*) FROM document_blocks WHERE kind IN ('heading')", [], |r| r.get(0))?;
    checks.push(json!({"id": "total_blocks_44_heading_5", "passed": total_blocks == 44 && headings == 5, "detail": format!("total={total_blocks} headings={headings}")}));
    // Two-column reading order: page 1 left-column marker must precede right-column evidence.
    let two_id = doc_ids.get("two-column.pdf").cloned().unwrap_or_default();
    let left_idx: Option<i64> = conn.query_row(
        "SELECT MIN(order_index) FROM document_blocks WHERE document_id=?1 AND page_index=1 AND text LIKE '%left column marker%'",
        params![two_id], |r| r.get(0),
    )?;
    let right_idx: Option<i64> = conn.query_row(
        "SELECT MIN(order_index) FROM document_blocks WHERE document_id=?1 AND page_index=1 AND text LIKE '%right column evidence%'",
        params![two_id], |r| r.get(0),
    )?;
    checks.push(json!({"id": "two_column_reading_order_left_before_right", "passed": matches!((left_idx,right_idx),(Some(l),Some(r)) if l < r), "detail": format!("left={left_idx:?} right={right_idx:?}")}));
    // Idempotent replacement for two-column: same count + FTS remains consistent.
    if let Some(blocks_meta_file) = block_fixtures.iter().find(|f| f["file"] == "two-column.pdf") {
        let blocks: Vec<BlockInput> = serde_json::from_value(blocks_meta_file["blocks"].clone())?;
        let before = total_blocks;
        let before_fts = fts_count(&conn, &two_id, "\"left column marker\"");
        blocks::replace_document_blocks(&mut conn, &two_id, blocks::BLOCK_EXTRACTOR_VERSION, &blocks)?;
        let after: i64 = conn.query_row("SELECT COUNT(*) FROM document_blocks WHERE document_id=?1", params![two_id], |r| r.get(0))?;
        let after_fts = fts_count(&conn, &two_id, "\"left column marker\"");
        checks.push(json!({"id": "block_replacement_idempotent", "passed": before_fts == after_fts && after == 18, "detail": format!("before_total={before} after_two_column={after} fts_before={before_fts} fts_after={after_fts}")}));
    }
    // No-text and partial pages: no blocks for page 2 of partial, none for no-text.
    let none_blocks: i64 = conn.query_row(
        "SELECT COUNT(*) FROM document_blocks b JOIN documents d ON d.id=b.document_id WHERE d.source_filename='no-text.pdf'",
        [], |r| r.get(0),
    )?;
    let partial_page2: i64 = conn.query_row(
        "SELECT COUNT(*) FROM document_blocks b JOIN documents d ON d.id=b.document_id WHERE d.source_filename='partial-text.pdf' AND b.page_index=2",
        [], |r| r.get(0),
    )?;
    checks.push(json!({"id": "no_text_and_partial_pages_have_no_blocks", "passed": none_blocks == 0 && partial_page2 == 0, "detail": format!("no_text_blocks={none_blocks} partial_page2_blocks={partial_page2}")}));
    // Original fixture hashes unchanged.
    let mut originals_ok = true;
    for (file, before) in &hashes_before {
        let after = db::sha256_file(&fixtures_dir.join(file)).unwrap_or_default();
        if &after != before { originals_ok = false; }
    }
    checks.push(json!({"id": "original_fixtures_unchanged", "passed": originals_ok, "detail": "all fixture hashes before/after match"}));
    // Long-block split sanity (same function used by replace).
    let long = "A sentence with enough words to exceed the block limit. ".repeat(30);
    let chunks = blocks::split_block_text(&long);
    checks.push(json!({"id": "oversized_text_split_limit", "passed": chunks.len() > 1 && chunks.iter().all(|c| c.chars().count() <= 1200), "detail": format!("chunks={} max_len={}", chunks.len(), chunks.iter().map(|c| c.chars().count()).max().unwrap_or(0))}));
    let failures: Vec<Value> = checks.iter().filter(|c| c["passed"] != true).cloned().collect();
    let overall = failures.is_empty();
    let report = json!({
        "schema_version": "p1-03-extraction-evidence.v1",
        "task": "P1-03",
        "generated_at": generated_at,
        "pdfjs_version": "6.5.438",
        "algorithm_source": "src/pdfBlocks.ts (shared with WebView; Node 24 type stripping evidence)",
        "overall_pass": overall,
        "checks_total": checks.len(),
        "checks_passed": checks.iter().filter(|c| c["passed"] == true).count(),
        "checks": checks,
        "failures": failures,
        "fixtures": fixture_results,
        "total_blocks": total_blocks,
        "heading_blocks": headings,
        "notes": [
            "Blocks are deterministic paragraph candidates (heuristic; not AI); body/heading/caption classification is heuristic.",
            "Text is stored with raw ligatures/hyphenation and newline joins; no OCR; no-text pages have zero blocks.",
            "FTS is the v1 document_blocks_fts derived table, kept in sync by triggers; reference-library FTS normalization is Phase 2."
        ]
    });
    fs::write(out_dir.join("extraction-report.json"), serde_json::to_string_pretty(&report)?)?;
    println!(
        "P1-03 evidence: overall_pass={} checks={}/{} blocks={} headings={} out_dir={}",
        overall,
        checks.iter().filter(|c| c["passed"] == true).count(),
        checks.len(),
        total_blocks,
        headings,
        out_dir.display()
    );
    drop(conn);
    let _ = fs::remove_dir_all(&root);
    if !overall {
        for c in &checks { if c["passed"] != true { eprintln!("FAIL {}: {}", c["id"], c["detail"]); } }
        return Err("P1-03 checks failed".into());
    }
    Ok(())
}
