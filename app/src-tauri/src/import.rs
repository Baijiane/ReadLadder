//! P1-02: controlled PDF import, hash/dedupe, storage copy and page metadata.
//!
//! The frontend uses PDF.js to read page dimensions and text-layer presence,
//! then passes the immutable bytes and page metadata here.  The backend owns
//! validation, hashing, content-addressed storage, dedupe and the DB transaction.

use crate::db;
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PDF_DIR: &str = "pdfs";
pub const EXTRACTOR_VERSION: &str = "pdfjs-6.5.438/text-layer-v1";
pub const MAX_IMPORT_BYTES: usize = 250 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPageInput {
    pub page_index: i64,
    pub width_pt: f64,
    pub height_pt: f64,
    pub rotation: i64,
    pub has_text_layer: bool,
    pub extraction_status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSummary {
    pub id: String,
    pub page_index: i64,
    pub printed_label: Option<String>,
    pub width_pt: f64,
    pub height_pt: f64,
    pub rotation: i64,
    pub has_text_layer: bool,
    pub extraction_status: String,
    pub extractor_version: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSummary {
    pub id: String,
    pub title: String,
    pub authors_json: String,
    pub year: Option<i64>,
    pub venue: Option<String>,
    pub doi: Option<String>,
    pub source_filename: String,
    pub stored_path: String,
    pub sha256: String,
    pub page_count: i64,
    pub text_layer_status: String,
    pub metadata_origin: String,
    pub created_at: String,
    pub last_opened_at: Option<String>,
    /// v0.6 library folder (NULL = uncategorized). Serde-defaulted so older
    /// payloads without these fields still deserialize.
    #[serde(default)]
    pub folder_id: Option<String>,
    /// filename | auto | user
    #[serde(default = "default_title_source")]
    pub title_source: String,
}

fn default_title_source() -> String {
    "filename".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    /// `imported` or `duplicate`.
    pub status: String,
    pub document: DocumentSummary,
    pub pages: Vec<PageSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportError {
    pub kind: String,
    pub message: String,
}

impl ImportError {
    fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            kind: kind.to_string(),
            message: message.into(),
        }
    }
}

impl fmt::Display for ImportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for ImportError {}

pub type ImportResult<T> = Result<T, ImportError>;

fn err(kind: &str, context: &str, e: impl fmt::Display) -> ImportError {
    ImportError::new(kind, format!("{context}: {e}"))
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn sanitize_source_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(255)
        .collect::<String>();
    if base.is_empty() {
        "document.pdf".to_string()
    } else {
        base
    }
}

fn title_from_filename(source_filename: &str) -> String {
    let stem = Path::new(source_filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .unwrap_or("");
    if stem.is_empty() {
        "Untitled".to_string()
    } else {
        stem.chars().take(512).collect()
    }
}

fn validate_pages(pages: &[ImportPageInput]) -> ImportResult<()> {
    if pages.is_empty() {
        return Err(ImportError::new(
            "invalid_pages",
            "page metadata is empty; the PDF could not be parsed into pages",
        ));
    }
    if pages.len() > 10_000 {
        return Err(ImportError::new(
            "invalid_pages",
            "too many pages for Phase 1 import (maximum 10000)",
        ));
    }
    for (index, page) in pages.iter().enumerate() {
        let expected = index as i64 + 1;
        if page.page_index != expected {
            return Err(ImportError::new(
                "invalid_pages",
                format!(
                    "page_index must be contiguous 1-based; expected {expected}, got {}",
                    page.page_index
                ),
            ));
        }
        if !page.width_pt.is_finite() || !page.height_pt.is_finite() || page.width_pt <= 0.0 || page.height_pt <= 0.0 {
            return Err(ImportError::new(
                "invalid_pages",
                format!("page {expected} has invalid dimensions"),
            ));
        }
        if !matches!(page.rotation, 0 | 90 | 180 | 270) {
            return Err(ImportError::new(
                "invalid_pages",
                format!("page {expected} has invalid rotation {}", page.rotation),
            ));
        }
        if !matches!(page.extraction_status.as_str(), "extracted" | "no_text" | "error") {
            return Err(ImportError::new(
                "invalid_pages",
                format!("page {expected} has invalid extraction_status"),
            ));
        }
        let expected_text_flag = page.extraction_status == "extracted";
        if page.has_text_layer != expected_text_flag {
            return Err(ImportError::new(
                "invalid_pages",
                format!(
                    "page {expected} has_text_layer={} inconsistent with extraction_status={}",
                    page.has_text_layer, page.extraction_status
                ),
            ));
        }
    }
    Ok(())
}

fn text_layer_status(pages: &[ImportPageInput]) -> &'static str {
    let extracted = pages
        .iter()
        .filter(|p| p.extraction_status == "extracted")
        .count();
    if extracted == 0 {
        "none"
    } else if extracted == pages.len() {
        "ok"
    } else {
        "partial"
    }
}

fn document_columns() -> &'static str {
    "id, title, authors_json, year, venue, doi, source_filename, stored_path, sha256, \
     page_count, text_layer_status, metadata_origin, created_at, last_opened_at, folder_id, title_source"
}

fn map_document(row: &Row<'_>) -> rusqlite::Result<DocumentSummary> {
    Ok(DocumentSummary {
        id: row.get(0)?,
        title: row.get(1)?,
        authors_json: row.get(2)?,
        year: row.get(3)?,
        venue: row.get(4)?,
        doi: row.get(5)?,
        source_filename: row.get(6)?,
        stored_path: row.get(7)?,
        sha256: row.get(8)?,
        page_count: row.get(9)?,
        text_layer_status: row.get(10)?,
        metadata_origin: row.get(11)?,
        created_at: row.get(12)?,
        last_opened_at: row.get(13)?,
        folder_id: row.get(14)?,
        title_source: row.get(15)?,
    })
}

fn find_document_by_sha(conn: &Connection, sha256: &str) -> ImportResult<Option<DocumentSummary>> {
    let sql = format!(
        "SELECT {} FROM documents WHERE sha256 = ?1",
        document_columns()
    );
    conn.query_row(&sql, params![sha256], map_document)
        .optional()
        .map_err(|e| err("db", "query document by sha256", e))
}

pub fn get_document(conn: &Connection, document_id: &str) -> ImportResult<DocumentSummary> {
    let sql = format!("SELECT {} FROM documents WHERE id = ?1", document_columns());
    conn.query_row(&sql, params![document_id], map_document)
        .optional()
        .map_err(|e| err("db", "query document", e))?
        .ok_or_else(|| ImportError::new("not_found", format!("document {document_id} not found")))
}

pub fn document_pages(conn: &Connection, document_id: &str) -> ImportResult<Vec<PageSummary>> {
    let mut stmt = conn
        .prepare(
            "SELECT id, page_index, printed_label, width_pt, height_pt, rotation, \
             has_text_layer, extraction_status, extractor_version, created_at \
             FROM document_pages WHERE document_id = ?1 ORDER BY page_index",
        )
        .map_err(|e| err("db", "prepare page list", e))?;
    let rows = stmt
        .query_map(params![document_id], |row| {
            Ok(PageSummary {
                id: row.get(0)?,
                page_index: row.get(1)?,
                printed_label: row.get(2)?,
                width_pt: row.get(3)?,
                height_pt: row.get(4)?,
                rotation: row.get(5)?,
                has_text_layer: row.get::<_, i64>(6)? != 0,
                extraction_status: row.get(7)?,
                extractor_version: row.get(8)?,
                created_at: row.get(9)?,
            })
        })
        .map_err(|e| err("db", "query document pages", e))?;
    let mut pages = Vec::new();
    for page in rows {
        pages.push(page.map_err(|e| err("db", "read page", e))?);
    }
    Ok(pages)
}

pub fn list_documents(conn: &Connection) -> ImportResult<Vec<DocumentSummary>> {
    let sql = format!(
        "SELECT {} FROM documents ORDER BY created_at DESC, id",
        document_columns()
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| err("db", "prepare document list", e))?;
    let rows = stmt
        .query_map([], map_document)
        .map_err(|e| err("db", "query document list", e))?;
    let mut docs = Vec::new();
    for doc in rows {
        docs.push(doc.map_err(|e| err("db", "read document", e))?);
    }
    Ok(docs)
}

/// Read the stored PDF bytes for a document after verifying its content hash.
pub fn read_document_pdf(
    conn: &Connection,
    data_dir: &Path,
    document_id: &str,
) -> ImportResult<Vec<u8>> {
    let doc = get_document(conn, document_id)?;
    if !doc.stored_path.starts_with(&format!("{PDF_DIR}/"))
        || doc.stored_path.contains("..")
        || doc.stored_path.contains(':')
    {
        return Err(ImportError::new("storage", "stored_path is not a safe relative PDF path"));
    }
    let path = data_dir.join(&doc.stored_path);
    let bytes = fs::read(&path)
        .map_err(|e| err("storage", &format!("read {}", path.display()), e))?;
    let sha = db::sha256_hex(&bytes);
    if sha != doc.sha256 {
        return Err(ImportError::new(
            "storage",
            format!("stored PDF hash mismatch for {document_id}"),
        ));
    }
    Ok(bytes)
}

fn persist_pdf_file(data_dir: &Path, sha256: &str, bytes: &[u8]) -> ImportResult<(PathBuf, bool)> {
    let pdf_dir = data_dir.join(PDF_DIR);
    fs::create_dir_all(&pdf_dir)
        .map_err(|e| err("storage", &format!("create {}", pdf_dir.display()), e))?;
    let final_path = pdf_dir.join(format!("{sha256}.pdf"));
    if final_path.exists() {
        // Content-addressed path: if an orphan/previous copy has the same
        // hash, reuse it; otherwise fail closed rather than overwrite.
        let existing = db::sha256_file(&final_path)
            .map_err(|e| err("storage", "hash existing stored PDF", e))?;
        if existing == sha256 {
            return Ok((final_path, false));
        }
        return Err(ImportError::new(
            "storage_conflict",
            format!(
                "stored path {} exists with a different hash; refusing overwrite",
                final_path.display()
            ),
        ));
    }
    let temp_path = pdf_dir.join(format!(
        ".{sha256}.{}.{}.tmp",
        std::process::id(),
        now_millis()
    ));
    fs::write(&temp_path, bytes)
        .map_err(|e| err("storage", &format!("write {}", temp_path.display()), e))?;
    let temp_sha = db::sha256_file(&temp_path)
        .map_err(|e| err("storage", "hash temp PDF", e))?;
    if temp_sha != sha256 {
        let _ = fs::remove_file(&temp_path);
        return Err(ImportError::new(
            "storage",
            "temp PDF hash changed while copying; refusing to commit",
        ));
    }
    match fs::rename(&temp_path, &final_path) {
        Ok(()) => Ok((final_path, true)),
        Err(error) => {
            let _ = fs::remove_file(&temp_path);
            // Another concurrent import may have created the same content-addressed file.
            if final_path.exists() {
                let existing = db::sha256_file(&final_path).unwrap_or_default();
                if existing == sha256 {
                    return Ok((final_path, false));
                }
            }
            Err(err(
                "storage",
                &format!("move temp PDF to {}", final_path.display()),
                error,
            ))
        }
    }
}

pub fn import_pdf(
    conn: &mut Connection,
    data_dir: &Path,
    raw_file_name: &str,
    bytes: &[u8],
    pages: &[ImportPageInput],
) -> ImportResult<ImportOutcome> {
    import_pdf_with_title(conn, data_dir, raw_file_name, bytes, pages, None)
}

/// v0.6: same as `import_pdf` but accepts a title suggested by the importer
/// (the first-page title extracted in the UI). A non-empty suggestion wins and
/// is recorded as title_source = "auto"; otherwise the old filename behaviour
/// applies and title_source = "filename". Duplicate imports keep the stored
/// document unchanged.
pub fn import_pdf_with_title(
    conn: &mut Connection,
    data_dir: &Path,
    raw_file_name: &str,
    bytes: &[u8],
    pages: &[ImportPageInput],
    suggested_title: Option<&str>,
) -> ImportResult<ImportOutcome> {
    if bytes.len() < 5 || !bytes.starts_with(b"%PDF-") {
        return Err(ImportError::new(
            "invalid_pdf",
            "file does not start with a PDF header (%PDF-)",
        ));
    }
    if bytes.len() > MAX_IMPORT_BYTES {
        return Err(ImportError::new(
            "too_large",
            format!(
                "PDF is {} bytes; Phase 1 import limit is {} bytes",
                bytes.len(),
                MAX_IMPORT_BYTES
            ),
        ));
    }
    validate_pages(pages)?;
    let sha256 = db::sha256_hex(bytes);
    let source_filename = sanitize_source_filename(raw_file_name);
    let doc_id = format!("doc_{}", &sha256[..24]);
    let page_count = pages.len() as i64;
    let tl_status = text_layer_status(pages).to_string();
    let suggested = suggested_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "));
    let (title, title_source) = match suggested {
        Some(value) => (value.chars().take(300).collect::<String>(), "auto"),
        None => (title_from_filename(&source_filename), "filename"),
    };
    let stored_rel = format!("{PDF_DIR}/{sha256}.pdf");

    // Check duplicate first (no file write on a no-op re-import).
    if let Some(existing) = find_document_by_sha(conn, &sha256)? {
        let existing_pages = document_pages(conn, &existing.id)?;
        // Repair only the stored copy if its file disappeared; do not mutate
        // document metadata/title on a duplicate import.
        if !data_dir.join(&existing.stored_path).exists() {
            let _ = persist_pdf_file(data_dir, &sha256, bytes)?;
        }
        return Ok(ImportOutcome {
            status: "duplicate".to_string(),
            document: existing,
            pages: existing_pages,
        });
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| err("db", "begin import transaction", e))?;

    // Re-check inside the write transaction to guard concurrent imports.
    if let Some(existing) = find_document_by_sha(&tx, &sha256)? {
        let existing_pages = document_pages(&tx, &existing.id)?;
        tx.commit()
            .map_err(|e| err("db", "commit duplicate import check", e))?;
        return Ok(ImportOutcome {
            status: "duplicate".to_string(),
            document: existing,
            pages: existing_pages,
        });
    }

    let (final_path, created_file) = persist_pdf_file(data_dir, &sha256, bytes)?;

    let insert_result: Result<(), rusqlite::Error> = (|| {
        tx.execute(
            "INSERT INTO documents (
                id, title, authors_json, year, venue, doi, source_filename, stored_path,
                sha256, page_count, text_layer_status, metadata_origin, title_source
             ) VALUES (?1, ?2, '[]', NULL, NULL, NULL, ?3, ?4, ?5, ?6, ?7, 'pdf', ?8)",
            params![
                doc_id,
                title,
                source_filename,
                stored_rel,
                sha256,
                page_count,
                tl_status,
                title_source
            ],
        )?;
        for page in pages {
            let page_id = format!("page_{}_{:04}", &sha256[..16], page.page_index);
            tx.execute(
                "INSERT INTO document_pages (
                    id, document_id, page_index, printed_label, width_pt, height_pt,
                    rotation, has_text_layer, extraction_status, extractor_version
                 ) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    page_id,
                    doc_id,
                    page.page_index,
                    page.width_pt,
                    page.height_pt,
                    page.rotation,
                    if page.has_text_layer { 1 } else { 0 },
                    page.extraction_status,
                    EXTRACTOR_VERSION
                ],
            )?;
        }
        Ok(())
    })();

    if let Err(error) = insert_result {
        drop(tx);
        if created_file {
            let _ = fs::remove_file(&final_path);
        }
        return Err(err("db", "insert document/pages", error));
    }

    if let Err(error) = tx.commit() {
        if created_file {
            let _ = fs::remove_file(&final_path);
        }
        return Err(err("db", "commit import transaction", error));
    }

    let document = get_document(conn, &doc_id)?;
    let stored_pages = document_pages(conn, &doc_id)?;
    Ok(ImportOutcome {
        status: "imported".to_string(),
        document,
        pages: stored_pages,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(0);

    fn temp_root(label: &str) -> PathBuf {
        let id = NEXT_TEST_ID.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "research-reader-p1-02-{label}-{}-{}-{}",
            std::process::id(),
            now_millis(),
            id
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn migrated(data_dir: &Path) -> Connection {
        let db_path = data_dir.join(db::DB_FILENAME);
        db::open_and_migrate(&db_path, &data_dir.join("backups"))
            .unwrap()
            .0
    }

    fn page(index: i64, status: &str) -> ImportPageInput {
        let has_text = status == "extracted";
        ImportPageInput {
            page_index: index,
            width_pt: 595.28,
            height_pt: 841.89,
            rotation: 0,
            has_text_layer: has_text,
            extraction_status: status.to_string(),
        }
    }

    fn pdf_bytes(tag: &str) -> Vec<u8> {
        format!("%PDF-1.7\n% {tag}\n%%EOF\n").into_bytes()
    }

    #[test]
    fn import_writes_document_pages_and_content_addressed_file() {
        let root = temp_root("happy");
        let data_dir = root.join("data");
        let mut conn = migrated(&data_dir);
        let bytes = pdf_bytes("happy");
        let original_sha = db::sha256_hex(&bytes);
        let pages = vec![page(1, "extracted"), page(2, "extracted")];
        let out = import_pdf(&mut conn, &data_dir, "paper.pdf", &bytes, &pages).unwrap();
        assert_eq!(out.status, "imported");
        assert_eq!(out.document.title, "paper");
        assert_eq!(out.document.page_count, 2);
        assert_eq!(out.document.text_layer_status, "ok");
        assert_eq!(out.document.stored_path, format!("pdfs/{original_sha}.pdf"));
        assert_eq!(out.document.sha256, original_sha);
        assert_eq!(out.document.metadata_origin, "pdf");
        assert_eq!(out.pages.len(), 2);
        assert_eq!(out.pages[0].page_index, 1);
        assert_eq!(out.pages[1].page_index, 2);
        assert!(out.pages[0].has_text_layer);
        let stored = data_dir.join(&out.document.stored_path);
        assert!(stored.exists());
        assert_eq!(db::sha256_file(&stored).unwrap(), original_sha);
        assert_eq!(db::sha256_hex(&bytes), original_sha);
        // stored_path is relative, never an absolute drive path.
        assert!(!out.document.stored_path.contains(':'));
        assert!(!Path::new(&out.document.stored_path).is_absolute());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn suggested_title_sets_auto_source_and_plain_import_stays_filename() {
        let root = temp_root("suggested-title");
        let data_dir = root.join("data");
        let mut conn = migrated(&data_dir);

        // A non-empty suggestion wins and is recorded as title_source = "auto".
        let auto_bytes = pdf_bytes("auto-title");
        let auto = import_pdf_with_title(
            &mut conn,
            &data_dir,
            "download (3).pdf",
            &auto_bytes,
            &[page(1, "extracted")],
            Some("  Deep   Learning for   Science  "),
        )
        .unwrap();
        assert_eq!(auto.status, "imported");
        assert_eq!(auto.document.title, "Deep Learning for Science");
        assert_eq!(auto.document.title_source, "auto");
        assert_eq!(auto.document.folder_id, None);

        // Blank suggestions keep the legacy filename title/source.
        let filename_bytes = pdf_bytes("filename-title");
        let plain = import_pdf_with_title(
            &mut conn,
            &data_dir,
            "plain-paper.pdf",
            &filename_bytes,
            &[page(1, "extracted")],
            Some("   "),
        )
        .unwrap();
        assert_eq!(plain.status, "imported");
        assert_eq!(plain.document.title, "plain-paper");
        assert_eq!(plain.document.title_source, "filename");
        assert_eq!(plain.document.folder_id, None);

        // Duplicate imports never rewrite the stored title or title_source.
        let dup = import_pdf_with_title(
            &mut conn,
            &data_dir,
            "renamed.pdf",
            &filename_bytes,
            &[page(1, "extracted")],
            Some("Another Title"),
        )
        .unwrap();
        assert_eq!(dup.status, "duplicate");
        assert_eq!(dup.document.title, "plain-paper");
        assert_eq!(dup.document.title_source, "filename");

        // New DocumentSummary fields serialize camelCase for the frontend.
        let listed = list_documents(&conn).unwrap();
        assert_eq!(listed.len(), 2);
        let serialized = serde_json::to_value(&auto.document).unwrap();
        assert_eq!(serialized["titleSource"], "auto");
        assert_eq!(serialized["title_source"], serde_json::Value::Null);
        assert!(serialized.get("folderId").is_some());
        assert!(serialized["folderId"].is_null());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn duplicate_hash_returns_existing_document_without_new_row() {
        let root = temp_root("dedupe");
        let data_dir = root.join("data");
        let mut conn = migrated(&data_dir);
        let bytes = pdf_bytes("dedupe");
        let first = import_pdf(&mut conn, &data_dir, "paper.pdf", &bytes, &[page(1, "extracted")]).unwrap();
        let second = import_pdf(&mut conn, &data_dir, "renamed copy.pdf", &bytes, &[page(1, "extracted")]).unwrap();
        assert_eq!(first.status, "imported");
        assert_eq!(second.status, "duplicate");
        assert_eq!(second.document.id, first.document.id);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 1);
        let page_count: i64 = conn.query_row("SELECT COUNT(*) FROM document_pages", [], |r| r.get(0)).unwrap();
        assert_eq!(page_count, 1);
        assert_eq!(list_documents(&conn).unwrap().len(), 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn same_filename_different_content_is_not_deduped() {
        let root = temp_root("same-name");
        let data_dir = root.join("data");
        let mut conn = migrated(&data_dir);
        let a = import_pdf(&mut conn, &data_dir, "same.pdf", &pdf_bytes("a"), &[page(1, "extracted")]).unwrap();
        let b = import_pdf(&mut conn, &data_dir, "same.pdf", &pdf_bytes("b"), &[page(1, "extracted")]).unwrap();
        assert_eq!(a.status, "imported");
        assert_eq!(b.status, "imported");
        assert_ne!(a.document.id, b.document.id);
        assert_eq!(a.document.source_filename, "same.pdf");
        assert_eq!(b.document.source_filename, "same.pdf");
        assert_eq!(list_documents(&conn).unwrap().len(), 2);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn text_layer_status_ok_partial_none_and_page_status_mapping() {
        let root = temp_root("text-layer");
        let data_dir = root.join("data");
        let mut conn = migrated(&data_dir);
        let ok = import_pdf(&mut conn, &data_dir, "ok.pdf", &pdf_bytes("ok"), &[page(1, "extracted")]).unwrap();
        assert_eq!(ok.document.text_layer_status, "ok");
        let none = import_pdf(&mut conn, &data_dir, "none.pdf", &pdf_bytes("none"), &[page(1, "no_text")]).unwrap();
        assert_eq!(none.document.text_layer_status, "none");
        assert!(!none.pages[0].has_text_layer);
        let partial = import_pdf(&mut conn, &data_dir, "partial.pdf", &pdf_bytes("partial"), &[page(1, "extracted"), page(2, "no_text")])
            .unwrap();
        assert_eq!(partial.document.text_layer_status, "partial");
        let error = import_pdf(&mut conn, &data_dir, "error.pdf", &pdf_bytes("error"), &[page(1, "error")]).unwrap();
        assert_eq!(error.document.text_layer_status, "none");
        assert_eq!(error.pages[0].extraction_status, "error");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn invalid_inputs_are_rejected_without_side_effects() {
        let root = temp_root("invalid");
        let data_dir = root.join("data");
        let mut conn = migrated(&data_dir);
        let bytes = pdf_bytes("invalid");
        let bad_header = import_pdf(&mut conn, &data_dir, "bad.pdf", b"not a pdf", &[page(1, "extracted")]);
        assert_eq!(bad_header.unwrap_err().kind, "invalid_pdf");
        let mut bad_page = page(1, "extracted");
        bad_page.page_index = 0;
        let bad_index = import_pdf(&mut conn, &data_dir, "bad.pdf", &bytes, &[bad_page]);
        assert_eq!(bad_index.unwrap_err().kind, "invalid_pages");
        let mut bad_dims = page(1, "extracted");
        bad_dims.width_pt = f64::NAN;
        let err_dims = import_pdf(&mut conn, &data_dir, "bad.pdf", &bytes, &[bad_dims]);
        assert_eq!(err_dims.unwrap_err().kind, "invalid_pages");
        let err_empty = import_pdf(&mut conn, &data_dir, "bad.pdf", &bytes, &[]);
        assert_eq!(err_empty.unwrap_err().kind, "invalid_pages");
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 0);
        assert!(!data_dir.join("pdfs").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn filename_is_sanitized_and_cannot_escape_storage_dir() {
        let root = temp_root("filename");
        let data_dir = root.join("data");
        let mut conn = migrated(&data_dir);
        let out = import_pdf(
            &mut conn,
            &data_dir,
            r"..\..\evil/../../paper.pdf",
            &pdf_bytes("filename"),
            &[page(1, "extracted")],
        )
        .unwrap();
        assert_eq!(out.document.source_filename, "paper.pdf");
        assert!(!out.document.source_filename.contains('/'));
        assert!(!out.document.source_filename.contains('\\'));
        let out_control = import_pdf(
            &mut conn,
            &data_dir,
            "../../pa\u{0000}per.pdf",
            &pdf_bytes("filename-control"),
            &[page(1, "extracted")],
        )
        .unwrap();
        assert_eq!(out_control.document.source_filename, "paper.pdf");
        assert!(data_dir.join(&out.document.stored_path).exists());
        let _ = fs::remove_dir_all(root);
    }
}
