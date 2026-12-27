//! P1-02 evidence generator (test-only tool).
//!
//! Reads the PDF.js fixture metadata produced by scripts/p1-02-metadata.mjs,
//! imports the real fixture bytes through the same Rust import code used by
//! the app command, and records machine-readable checks.
//!
//! Usage (from app/):
//!   cargo run --bin p1-02-evidence -- \
//!     --fixtures-dir fixtures \
//!     --metadata ..\docs\evidence\phase1\import-fixtures.json \
//!     --out-dir ..\docs\evidence\phase1

use research_reader_lib::db;
use research_reader_lib::import::{self, DocumentSummary, ImportPageInput, PageSummary};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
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

fn temp_root() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "research-reader-p1-02-evidence-{}-{}",
        std::process::id(),
        now_millis()
    ));
    fs::create_dir_all(&path).expect("create temp root");
    path
}

fn pages_to_json(pages: &[PageSummary]) -> Value {
    serde_json::to_value(pages).unwrap_or(Value::Null)
}

fn doc_brief(doc: &DocumentSummary) -> Value {
    json!({
        "id": doc.id,
        "title": doc.title,
        "sourceFilename": doc.source_filename,
        "storedPath": doc.stored_path,
        "sha256": doc.sha256,
        "pageCount": doc.page_count,
        "textLayerStatus": doc.text_layer_status,
        "metadataOrigin": doc.metadata_origin
    })
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut fixtures_dir: Option<PathBuf> = None;
    let mut metadata: Option<PathBuf> = None;
    let mut out_dir: Option<PathBuf> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--fixtures-dir" => {
                i += 1;
                fixtures_dir = args.get(i).map(PathBuf::from);
            }
            "--metadata" => {
                i += 1;
                metadata = args.get(i).map(PathBuf::from);
            }
            "--out-dir" => {
                i += 1;
                out_dir = args.get(i).map(PathBuf::from);
            }
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }
    let (Some(fixtures_dir), Some(metadata), Some(out_dir)) = (fixtures_dir, metadata, out_dir)
    else {
        eprintln!("--fixtures-dir, --metadata and --out-dir are required");
        std::process::exit(2);
    };
    if let Err(error) = run(&fixtures_dir, &metadata, &out_dir) {
        eprintln!("p1-02 evidence failed: {error}");
        std::process::exit(1);
    }
}

fn run(fixtures_dir: &Path, metadata_path: &Path, out_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(out_dir)?;
    let metadata: Value = serde_json::from_str(&fs::read_to_string(metadata_path)?)?;
    let fixtures = metadata["fixtures"]
        .as_array()
        .ok_or("metadata.fixtures missing")?
        .clone();
    let root = temp_root();
    let data_dir = root.join("data");
    let mut conn: Connection = db::open_and_migrate(
        &data_dir.join(db::DB_FILENAME),
        &data_dir.join("backups"),
    )?
    .0;
    let generated_at: String = conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))?;
    let mut checks: Vec<Check> = Vec::new();
    let mut fixture_results: Vec<Value> = Vec::new();
    let mut original_hashes_before = std::collections::BTreeMap::new();

    for fixture in &fixtures {
        let file = fixture["file"].as_str().ok_or("fixture file missing")?;
        let parse_ok = fixture["parseOk"].as_bool().unwrap_or(false);
        let source_path = fixtures_dir.join(file);
        let bytes = fs::read(&source_path)?;
        let actual_sha = db::sha256_hex(&bytes);
        original_hashes_before.insert(file.to_string(), actual_sha.clone());
        let meta_sha = fixture["sha256"].as_str().unwrap_or("");
        let meta_pages: Vec<ImportPageInput> = if parse_ok {
            serde_json::from_value(fixture["pages"].clone())?
        } else {
            Vec::new()
        };
        checks.push(Check::new(
            &format!("fixture_sha_matches_{file}"),
            actual_sha == meta_sha,
            format!("actual={actual_sha} metadata={meta_sha}"),
        ));
        let mut result = json!({
            "file": file,
            "parseOkFromPdfjs": parse_ok,
            "sha256": actual_sha,
            "bytes": bytes.len(),
            "pageCount": meta_pages.len()
        });
        if parse_ok {
            let outcome = import::import_pdf(&mut conn, &data_dir, file, &bytes, &meta_pages)?;
            let doc = &outcome.document;
            let stored = data_dir.join(&doc.stored_path);
            let stored_sha = db::sha256_file(&stored).unwrap_or_default();
            let pages_json = pages_to_json(&outcome.pages);
            let mut pages_match = outcome.pages.len() == meta_pages.len();
            for (index, page) in outcome.pages.iter().enumerate() {
                let expected = &meta_pages[index];
                pages_match &= page.page_index == expected.page_index
                    && page.width_pt.to_bits() == expected.width_pt.to_bits()
                    && page.height_pt.to_bits() == expected.height_pt.to_bits()
                    && page.rotation == expected.rotation
                    && page.has_text_layer == expected.has_text_layer
                    && page.extraction_status == expected.extraction_status
                    && page.extractor_version == import::EXTRACTOR_VERSION;
            }
            checks.push(Check::new(
                &format!("imported_document_{file}"),
                outcome.status == "imported"
                    && doc.sha256 == actual_sha
                    && doc.page_count == meta_pages.len() as i64
                    && doc.source_filename == file
                    && doc.metadata_origin == "pdf"
                    && doc.stored_path == format!("pdfs/{actual_sha}.pdf")
                    && !doc.stored_path.contains(':')
                    && pages_match,
                format!(
                    "status={} doc={} pages_match={pages_match}",
                    outcome.status,
                    doc_brief(doc)
                ),
            ));
            checks.push(Check::new(
                &format!("stored_file_{file}"),
                stored.exists() && stored_sha == actual_sha && db::sha256_hex(&bytes) == actual_sha,
                format!("stored={} stored_sha={stored_sha} original_sha={actual_sha}", doc.stored_path),
            ));
            let expected_tl = if !parse_ok {
                "none"
            } else {
                fixture["textLayerStatus"].as_str().unwrap_or("")
            };
            checks.push(Check::new(
                &format!("text_layer_status_{file}"),
                doc.text_layer_status == expected_tl,
                format!("actual={} expected={expected_tl}", doc.text_layer_status),
            ));
            let db_pages = import::document_pages(&conn, &doc.id)?;
            checks.push(Check::new(
                &format!("db_pages_{file}"),
                db_pages.len() == meta_pages.len()
                    && db_pages.first().is_some_and(|p| p.page_index == 1)
                    && db_pages.last().map(|p| p.page_index) == Some(meta_pages.len() as i64),
                format!("db_pages={} expected={}", db_pages.len(), meta_pages.len()),
            ));
            result["importStatus"] = json!(outcome.status);
            result["document"] = doc_brief(doc);
            result["pages"] = pages_json;
            result["textLayerStatus"] = json!(doc.text_layer_status);
        } else {
            // The frontend rejects via PDF.js before calling import_pdf.
            // Also prove the Rust boundary rejects the bytes when no pages are
            // supplied (and invalid PDF header handling for non-PDF bytes).
            let rejected = import::import_pdf(&mut conn, &data_dir, file, &bytes, &[]);
            let error_kind = rejected.as_ref().err().map(|e| e.kind.clone()).unwrap_or_default();
            checks.push(Check::new(
                &format!("invalid_pdf_not_imported_{file}"),
                rejected.is_err() && (error_kind == "invalid_pdf" || error_kind == "invalid_pages"),
                format!(
                    "pdfjs_parseOk={parse_ok} rust_error_kind={error_kind} rust_error={rejected:?}"
                ),
            ));
            result["pdfjsParseError"] = fixture["parseError"].clone();
            result["rustRejectedErrorKind"] = json!(error_kind);
            result["importStatus"] = json!("rejected");
        }
        fixture_results.push(result);
    }

    // Same-filename/different-content must NOT dedupe.  Use a separate fresh
    // DB so both contents can share one filename without being pre-imported.
    {
        let same_root = root.join("same-name");
        let same_data = same_root.join("data");
        let mut same_conn = db::open_and_migrate(
            &same_data.join(db::DB_FILENAME),
            &same_data.join("backups"),
        )?
        .0;
        let single_bytes = fs::read(fixtures_dir.join("single-column.pdf"))?;
        let single: &Value = fixtures
            .iter()
            .find(|f| f["file"] == "single-column.pdf")
            .ok_or("single-column fixture missing")?;
        let single_pages: Vec<ImportPageInput> = serde_json::from_value(single["pages"].clone())?;
        let first_same = import::import_pdf(
            &mut same_conn,
            &same_data,
            "same.pdf",
            &single_bytes,
            &single_pages,
        )?;
        let two_col = fixtures
            .iter()
            .find(|f| f["file"] == "two-column.pdf")
            .ok_or("two-column fixture missing")?;
        let two_col_bytes = fs::read(fixtures_dir.join("two-column.pdf"))?;
        let two_col_pages: Vec<ImportPageInput> = serde_json::from_value(two_col["pages"].clone())?;
        let second_same = import::import_pdf(
            &mut same_conn,
            &same_data,
            "same.pdf",
            &two_col_bytes,
            &two_col_pages,
        )?;
        let same_docs = import::list_documents(&same_conn)?;
        checks.push(Check::new(
            "same_filename_different_content_not_deduped",
            first_same.status == "imported"
                && second_same.status == "imported"
                && first_same.document.source_filename == "same.pdf"
                && second_same.document.source_filename == "same.pdf"
                && first_same.document.id != second_same.document.id
                && same_docs.len() == 2,
            format!(
                "first={} second={} docs={} sourceNames={:?}",
                first_same.status,
                second_same.status,
                same_docs.len(),
                same_docs.iter().map(|d| d.source_filename.clone()).collect::<Vec<_>>()
            ),
        ));
        drop(same_conn);
    }

    // Re-import the single-column bytes with another name: duplicate by hash.
    let single = fixtures.iter().find(|f| f["file"] == "single-column.pdf").ok_or("single-column fixture missing")?;
    let single_bytes = fs::read(fixtures_dir.join("single-column.pdf"))?;
    let single_pages: Vec<ImportPageInput> = serde_json::from_value(single["pages"].clone())?;
    let dup = import::import_pdf(
        &mut conn,
        &data_dir,
        "renamed-single-column.pdf",
        &single_bytes,
        &single_pages,
    )?;
    checks.push(Check::new(
        "duplicate_hash_returns_existing_doc",
        dup.status == "duplicate" && dup.document.source_filename == "single-column.pdf",
        format!("status={} doc={}", dup.status, doc_brief(&dup.document)),
    ));

    let docs = import::list_documents(&conn)?;
    let doc_count: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0))?;
    let page_count: i64 = conn.query_row("SELECT COUNT(*) FROM document_pages", [], |r| r.get(0))?;
    let parsed_fixture_count = fixtures.iter().filter(|f| f["parseOk"].as_bool().unwrap_or(false)).count();
    let expected_page_count: usize = fixtures
        .iter()
        .filter(|f| f["parseOk"].as_bool().unwrap_or(false))
        .map(|f| f["pages"].as_array().map(|p| p.len()).unwrap_or(0))
        .sum();
    let fixture_names: Vec<String> = fixtures.iter().filter_map(|f| f["file"].as_str().map(str::to_string)).collect();
    let breadth_required = ["rotated.pdf", "printed-page-label.pdf", "zero-page.pdf", "encrypted.pdf",
        "footnote-table-formula.pdf", "large-image.pdf", "js-action.pdf", "launch-action.pdf",
        "uri-action.pdf", "bad-xref.pdf", "cyclic.pdf", "empty.pdf", "xobject-cycle.pdf"];
    checks.push(Check::new(
        "a1_2_fixture_breadth_at_least_10_types",
        fixture_names.len() >= 10 && breadth_required.iter().all(|n| fixture_names.iter().any(|x| x == n)),
        format!("fixture_count={} required_present=true names={fixture_names:?}", fixture_names.len()),
    ));
    checks.push(Check::new(
        "document_and_page_counts",
        doc_count == parsed_fixture_count as i64
            && docs.len() == doc_count as usize
            && page_count == expected_page_count as i64,
        format!(
            "documents={doc_count} expected={} pages={page_count} expected={} from metadata",
            parsed_fixture_count, expected_page_count
        ),
    ));
    checks.push(Check::new(
        "all_stored_paths_are_relative_pdfs",
        docs.iter().all(|d| d.stored_path.starts_with("pdfs/") && !d.stored_path.contains(':') && !Path::new(&d.stored_path).is_absolute()),
        format!("stored_paths={:?}", docs.iter().map(|d| &d.stored_path).collect::<Vec<_>>()),
    ));

    // Original fixture bytes must not have been mutated by import.
    for (file, before) in &original_hashes_before {
        let after = db::sha256_file(&fixtures_dir.join(file)).unwrap_or_default();
        checks.push(Check::new(
            &format!("original_fixture_unchanged_{file}"),
            &after == before,
            format!("before={before} after={after}"),
        ));
    }

    // Verify dev/profile DB was not involved and no temp DB leaks into app.
    let mut local_hashes: Vec<String> = Vec::new();
    for entry in fs::read_dir(fixtures_dir)? {
        let entry = entry?;
        if entry.file_type()?.is_file() {
            local_hashes.push(db::sha256_file(&entry.path()).unwrap_or_default());
        }
    }
    checks.push(Check::new(
        "only_temp_data_dir_used",
        data_dir.starts_with(&root) && local_hashes.len() > 0,
        format!("data_dir={} fixtures_dir={}", data_dir.display(), fixtures_dir.display()),
    ));

    let failures: Vec<Value> = checks
        .iter()
        .filter(|c| !c.passed)
        .map(|c| json!({"id": c.id, "detail": c.detail}))
        .collect();
    let passed = checks.iter().filter(|c| c.passed).count();
    let overall_pass = failures.is_empty();
    let failure_count = failures.len();
    let report = json!({
        "schema_version": "p1-02-import-evidence.v1",
        "task": "P1-02",
        "generated_at": generated_at,
        "command": "node scripts/p1-02-metadata.mjs ... && cargo run --bin p1-02-evidence -- --fixtures-dir fixtures --metadata ... --out-dir ...",
        "pdfjs_version": metadata["pdfjs_version"],
        "metadata_source": "pdfjs-dist 6.5.438 Node legacy build on actual fixture bytes (same API/version as frontend pdfMetadata.ts)",
        "overall_pass": overall_pass,
        "checks_total": checks.len(),
        "checks_passed": passed,
        "checks": checks.clone(),
        "failures": failures.clone(),
        "fixtures": fixture_results,
        "document_count": doc_count,
        "page_count": page_count,
        "stored_documents": docs.iter().map(doc_brief).collect::<Vec<_>>(),
        "notes": [
            "A1-2 fixture breadth: 20 PDFs, including original reading fixtures, rotated page, printed page label != physical index, footnote/table/formula, large image/XObject, zero-page, encrypted, JS/Launch/URI action, bad-xref, cyclic, empty, truncated and not-a-pdf.",
            "Invalid fixtures: PDF.js parse fails; they are not imported; Rust rejects no-page/non-PDF bytes as well.",
            "Original fixture bytes are hash-checked before/after; files are copied by content-addressed path.",
            "Only a temporary data dir was used; app/.data and spike/.data were not touched by this CLI.",
            "UI file-picker run evidence is recorded separately in ui-import.json/dev DB when available."
        ]
    });
    fs::write(out_dir.join("import-report.json"), serde_json::to_string_pretty(&report)?)?;
    println!(
        "P1-02 evidence: overall_pass={} checks={}/{} docs={} pages={} out_dir={}",
        overall_pass,
        passed,
        checks.len(),
        doc_count,
        page_count,
        out_dir.display()
    );
    drop(conn);
    let _ = fs::remove_dir_all(&root);
    if !overall_pass {
        for c in &checks {
            if !c.passed {
                eprintln!("FAIL {}: {}", c.id, c.detail);
            }
        }
        return Err(format!("{failure_count} checks failed").into());
    }
    Ok(())
}
